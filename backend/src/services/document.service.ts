import { db, now } from "../db";

export interface FileInfo {
  fileId: string;
  fileName: string;
  mimeType: string;
  userId: string;
  sessionId: string;
  pageCount: number;
  language?: string;
  createdAt: Date;
}

export interface DocumentPage {
  pageNumber: number;
  content: string;
}

interface InfoRow {
  fileId: string;
  fileName: string;
  mimeType: string;
  userId: string;
  sessionId: string;
  pageCount: number;
  language: string | null;
  createdAt: number;
}

// Metadata only: page text is never read here (the count comes from the index).
const SELECT_INFO = `
  SELECT file_id AS fileId, file_name AS fileName, mime_type AS mimeType,
         user_id AS userId, session_id AS sessionId, language, created_at AS createdAt,
         (SELECT count(*) FROM document_pages p WHERE p.file_id = d.file_id) AS pageCount
  FROM documents d`;

const toInfo = (row: InfoRow): FileInfo => ({
  ...row,
  pageCount: row.pageCount || 1,
  language: row.language ?? undefined,
  createdAt: new Date(row.createdAt),
});

export class DocumentService {
  /**
   * Store a document and its pages, replacing any earlier copy. Empty pages are
   * skipped, and nothing is stored when all of them are empty. Synchronous, so
   * it can take part in a caller's transaction.
   */
  storePages(
    fileId: string,
    fileName: string,
    pages: DocumentPage[],
    userId: string,
    sessionId: string,
    language?: string,
    mimeType?: string
  ): void {
    const filled = pages.filter((page) => page.content?.trim());
    if (filled.length === 0) return;

    db.transaction(() => {
      db.query("DELETE FROM documents WHERE file_id = $fileId").run({ fileId });
      db.query(
        `INSERT INTO documents (file_id, file_name, mime_type, user_id, session_id, language, created_at)
         VALUES ($fileId, $fileName, $mimeType, $userId, $sessionId, $language, $createdAt)`
      ).run({
        fileId,
        fileName,
        mimeType: mimeType || "application/pdf",
        userId,
        sessionId,
        language: language ?? null,
        createdAt: now(),
      });
      const insert = db.query(
        `INSERT INTO document_pages (file_id, page_number, content)
         VALUES ($fileId, $pageNumber, $content)`
      );
      for (const { pageNumber, content } of filled) {
        insert.run({ fileId, pageNumber, content: content.trim() });
      }
    })();
  }

  async getAllPages(fileId: string): Promise<DocumentPage[]> {
    return db
      .query<DocumentPage, any>(
        `SELECT page_number AS pageNumber, content FROM document_pages
         WHERE file_id = $fileId ORDER BY page_number`
      )
      .all({ fileId });
  }

  /** Text for the preview, with the page boundaries marked. */
  async getFullContent(fileId: string): Promise<string | null> {
    const pages = await this.getAllPages(fileId);
    return pages.map((page) => page.content).join("\n\n--- Page Break ---\n\n") || null;
  }

  /** Delete a document, only if it belongs to this user and session. */
  async deleteDocument(fileId: string, userId: string, sessionId: string): Promise<void> {
    // The pages go with it (ON DELETE CASCADE).
    db.query(
      `DELETE FROM documents
       WHERE file_id = $fileId AND user_id = $userId AND session_id = $sessionId`
    ).run({ fileId, userId, sessionId });
  }

  async getFileInfo(fileId: string): Promise<FileInfo | null> {
    const row = db
      .query<InfoRow, any>(`${SELECT_INFO} WHERE file_id = $fileId`)
      .get({ fileId });
    return row ? toInfo(row) : null;
  }
}

export const documentService = new DocumentService();
