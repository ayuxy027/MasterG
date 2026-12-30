import { db } from "../db";
import { Chunk, ChunkMetadata } from "../types";
import env from "../config/env";

interface ChunkRow {
  id: number;
  chunk_id: string;
  content: string;
  metadata_json: string;
}

export interface SearchResult {
  documents: string[];
  metadatas: ChunkMetadata[];
  /** Squared L2 distance, smallest first. */
  distances: number[];
}

/** View a stored blob as floats, copying only when the bytes are not aligned. */
function toFloats(blob: Uint8Array): Float32Array {
  const aligned = blob.byteOffset % 4 === 0 ? blob : blob.slice();
  return new Float32Array(aligned.buffer, aligned.byteOffset, aligned.byteLength / 4);
}

/** Squared L2 distance that gives up once it can no longer beat `limit`. */
function squaredDistance(a: Float32Array, b: Float32Array, limit: number): number {
  let sum = 0;
  let i = 0;
  const end = a.length - (a.length % 16);
  while (i < end) {
    for (const stop = i + 16; i < stop; i += 4) {
      const d0 = a[i] - b[i];
      const d1 = a[i + 1] - b[i + 1];
      const d2 = a[i + 2] - b[i + 2];
      const d3 = a[i + 3] - b[i + 3];
      sum += d0 * d0 + d1 * d1 + d2 * d2 + d3 * d3;
    }
    if (sum > limit) return Infinity;
  }
  for (; i < a.length; i++) sum += (a[i] - b[i]) ** 2;
  return sum;
}

const parseMetadata = (row: { metadata_json: string }) =>
  JSON.parse(row.metadata_json) as ChunkMetadata;

/**
 * On-disk vector store in SQLite.
 *
 * Search is an exact scan of one collection. Collections belong to a single
 * chat, so they stay small enough that an approximate index would only add
 * memory use and lose accuracy.
 */
export class VectorDBService {
  storeChunks = db.transaction(
    (chunks: Chunk[], embeddings: number[][], collectionName?: string): void => {
      const collection = collectionName || env.VECTOR_COLLECTION;
      if (chunks.length !== embeddings.length) {
        throw new Error("Every chunk needs exactly one embedding");
      }
      const perFile = new Map<string, number>();
      for (const { metadata } of chunks) {
        perFile.set(metadata.fileId, (perFile.get(metadata.fileId) ?? 0) + 1);
      }

      const insertChunk = db.query<{ id: number }, any>(
        `INSERT INTO chunks (chunk_id, collection, file_id, file_name, page, content, metadata_json)
         VALUES ($chunkId, $collection, $fileId, $fileName, $page, $content, $metadata)
         RETURNING id`
      );
      const insertVector = db.query(
        `INSERT INTO chunk_vectors (id, collection, file_id, embedding)
         VALUES ($id, $collection, $fileId, $embedding)`
      );

      chunks.forEach((chunk, index) => {
        const { fullDocumentContent, ...metadata } = chunk.metadata;
        const { fileId, fileName, page } = metadata;
        const { id } = insertChunk.get({
          chunkId: chunk.id,
          collection,
          fileId,
          fileName,
          page: page ?? null,
          content: chunk.content,
          metadata: JSON.stringify({
            ...metadata,
            pdfGroup: fileId,
            totalChunksInPdf: perFile.get(fileId),
          }),
        })!;
        const floats = Float32Array.from(embeddings[index]);
        insertVector.run({
          id,
          collection,
          fileId,
          embedding: new Uint8Array(floats.buffer),
        });
      });
    }
  );

  queryChunks(
    queryEmbedding: number[],
    topK: number = 6,
    collectionName?: string,
    fileIds?: string[]
  ): SearchResult {
    const collection = collectionName || env.VECTOR_COLLECTION;
    const query = Float32Array.from(queryEmbedding);
    const filterFiles = !!fileIds?.length;
    const rows = db
      .query<{ id: number; embedding: Uint8Array }, any>(
        `SELECT id, embedding FROM chunk_vectors WHERE collection = $collection
         ${filterFiles ? "AND file_id IN (SELECT value FROM json_each($files))" : ""}`
      )
      .iterate(
        filterFiles ? { collection, files: JSON.stringify(fileIds) } : { collection }
      );

    // Best matches so far, nearest first.
    const best: { id: number; distance: number }[] = [];
    for (const row of rows) {
      const vector = toFloats(row.embedding);
      if (vector.length !== query.length) continue; // Stored by a different model.
      const limit = best.length < topK ? Infinity : best[topK - 1].distance;
      const distance = squaredDistance(query, vector, limit);
      if (distance >= limit) continue;
      let at = best.length;
      while (at > 0 && best[at - 1].distance > distance) at--;
      best.splice(at, 0, { id: row.id, distance });
      if (best.length > topK) best.pop();
    }

    const read = db.query<ChunkRow, any>("SELECT * FROM chunks WHERE id = $id");
    const matches = best.map(({ id }) => read.get({ id })!);
    return {
      documents: matches.map((row) => row.content),
      metadatas: matches.map(parseMetadata),
      distances: best.map(({ distance }) => distance),
    };
  }

  deleteByFileId(fileId: string, collectionName?: string): void {
    db.query("DELETE FROM chunks WHERE collection = $collection AND file_id = $fileId").run({
      collection: collectionName || env.VECTOR_COLLECTION,
      fileId,
    });
  }

  deleteCollection(collectionName: string): void {
    db.query("DELETE FROM chunks WHERE collection = $collection").run({
      collection: collectionName,
    });
  }

  count(collectionName?: string): number {
    return db
      .query<{ count: number }, any>(
        "SELECT count(*) AS count FROM chunks WHERE collection = $collection"
      )
      .get({ collection: collectionName || env.VECTOR_COLLECTION })!.count;
  }

  getStats(): { count: number } {
    return { count: this.count() };
  }

  getAllDocuments(limit: number = 50, offset: number = 0, collectionName?: string) {
    const collection = collectionName || env.VECTOR_COLLECTION;
    const rows = db
      .query<ChunkRow, any>(
        `SELECT * FROM chunks WHERE collection = $collection
         ORDER BY id LIMIT $limit OFFSET $offset`
      )
      .all({ collection, limit, offset });
    return { ...this.toResult(rows), total: this.count(collection) };
  }

  getUniqueFiles(
    collectionName?: string
  ): { fileName: string; fileId: string; count: number }[] {
    return db
      .query<{ fileName: string; fileId: string; count: number }, any>(
        `SELECT file_id AS fileId, file_name AS fileName, count(*) AS count
         FROM chunks WHERE collection = $collection
         GROUP BY file_id ORDER BY min(id)`
      )
      .all({ collection: collectionName || env.VECTOR_COLLECTION });
  }

  getDocumentsByFileId(fileId: string, collectionName?: string) {
    const rows = db
      .query<ChunkRow, any>(
        "SELECT * FROM chunks WHERE collection = $collection AND file_id = $fileId ORDER BY id"
      )
      .all({ collection: collectionName || env.VECTOR_COLLECTION, fileId });
    return this.toResult(rows);
  }

  private toResult(rows: ChunkRow[]) {
    return {
      documents: rows.map((row) => row.content),
      metadatas: rows.map(parseMetadata),
      ids: rows.map((row) => row.chunk_id),
    };
  }
}

export const vectorDBService = new VectorDBService();
