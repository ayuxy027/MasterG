import { Chunk, ChunkMetadata } from "../types";
import { RAG_CONSTANTS } from "../config/ragConstants";
import { languageService } from "./language.service";
import { countTokens, splitRecursively } from "../utils/tokenCounter";

/** The last words of the previous chunk, within the overlap budget. */
function overlapFrom(previous: string): string {
  const words = previous.trim().split(/\s+/).slice(-Math.floor(RAG_CONSTANTS.OVERLAP_TOK / 2));
  while (words.length && countTokens(words.join(' ')) > RAG_CONSTANTS.OVERLAP_TOK) {
    words.shift();
  }
  return words.join(' ');
}

export class ChunkingService {
  async createChunks(
    text: string,
    fileName: string,
    fileId: string,
    pageNumber: number,
    userId?: string
  ): Promise<Chunk[]> {
    const language = languageService.detectLanguage(text);

    const textChunks = splitRecursively(text, RAG_CONSTANTS.CHUNK_TOK);

    const chunks: Chunk[] = [];

    for (let i = 0; i < textChunks.length; i++) {
      const content = textChunks[i].trim();

      if (content.length === 0) continue;

      const overlapContent = i > 0 ? overlapFrom(textChunks[i - 1]) : '';
      const finalContent = overlapContent ? `${overlapContent} ${content}` : content;

      const metadata: ChunkMetadata = {
        fileName,
        fileId,
        page: pageNumber,
        chunkIndex: i,
        timestamp: new Date().toISOString(),
        userId,
        language,
      };

      chunks.push({
        id: crypto.randomUUID(),
        content: finalContent,
        metadata,
      });
    }

    return chunks;
  }
}

export const chunkingService = new ChunkingService();
