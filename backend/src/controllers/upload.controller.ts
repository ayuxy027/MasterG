import { rm } from "fs/promises";
import path from "path";
import { HttpStatusError, Request, Response, publicMessage } from "../http";
import { db } from "../db";
import { chunkingService } from "../services/chunking.service";
import { ollamaEmbeddingService } from "../services/ollamaEmbedding.service";
import { vectorDBService } from "../services/vectordb.service";
import { chatService } from "../services/chat.service";
import { documentService } from "../services/document.service";
import { languageService } from "../services/language.service";
import { fileStorageService } from "../services/fileStorage.service";
import { pptConversionService } from "../services/pptConversion.service";
import { textExtractorService } from "../services/textExtractor.service";
import { isPathSegment } from "../utils/paths";
import { Chunk, UploadResponse } from "../types";

export class UploadController {
  /**
   * Handle file upload and processing. Text is extracted and embedded first;
   * only then are the file, document rows and vectors written.
   */
  async uploadFile(req: Request, res: Response): Promise<void> {
    try {
      if (!req.file) {
        res.status(400).json({
          success: false,
          error: "No file uploaded",
        });
        return;
      }

      const file = req.file;
      const fileId = crypto.randomUUID();
      const userId = req.body.userId || "default-user";
      const sessionId = req.body.sessionId || "default-session";

      // Both become folder names.
      if (!isPathSegment(userId) || !isPathSegment(sessionId)) {
        res.status(400).json({ success: false, error: "Invalid userId or sessionId" });
        return;
      }

      const collectionName = await chatService.getCollectionName(
        userId,
        sessionId
      );

      let pages: Array<{ pageNumber: number; content: string }>;
      let language: string;
      const chunks: Chunk[] = [];

      try {
        const extraction = await textExtractorService.extract(file.path, file.mimetype);
        language = languageService.detectLanguage(extraction.text);
        pages = extraction.pages.map((page) => ({
          pageNumber: page.pageNumber,
          content: page.text,
        }));

        for (const { pageNumber, content } of pages) {
          if (!content.trim()) continue;
          const pageChunks = await chunkingService.createChunks(
            content,
            file.originalname,
            fileId,
            pageNumber,
            userId
          );
          for (const chunk of pageChunks) chunks.push(chunk);
        }
        // Stored anyway, it would be a file no list shows and nothing can use.
        if (chunks.length === 0) throw new Error("No text found in the file");
      } catch (extractError: any) {
        console.error("Text extraction failed:", extractError.message);
        res.status(400).json({
          success: false,
          error: `Failed to extract text: ${extractError.message}`,
        });
        return;
      }

      const embeddings = await ollamaEmbeddingService.generateEmbeddings(
        chunks.map((chunk) => chunk.content),
        { signal: req.signal }
      );
      req.signal.throwIfAborted();

      const storedFile = await fileStorageService.storeFile(
        fileId,
        file.path,
        userId,
        sessionId,
        file.originalname,
        file.mimetype
      );

      try {
        db.transaction(() => {
          if (!chatService.hasSession(userId, sessionId)) {
            throw new HttpStatusError(409, "The chat was deleted during the upload");
          }
          documentService.storePages(
            fileId,
            file.originalname,
            pages,
            userId,
            sessionId,
            language,
            file.mimetype
          );
          vectorDBService.storeChunks(
            chunks,
            embeddings.map((result) => result.embedding),
            collectionName
          );
        })();
      } catch (error) {
        await fileStorageService.deleteDocumentFiles(userId, sessionId, fileId);
        throw error;
      }

      // Convert PPT/PPTX to PDF for preview (if LibreOffice is available)
      let previewPdfPath: string | null = null;
      const isPPT =
        file.mimetype.includes("powerpoint") ||
        file.mimetype.includes("presentation") ||
        /\.pptx?$/i.test(file.originalname);

      if (isPPT) {
        try {
          const result = await pptConversionService.convertAndStore(
            storedFile.filePath,
            fileId,
            path.dirname(storedFile.filePath)
          );
          previewPdfPath = result.pdfPath;
        } catch (convError: any) {
          // The upload stands without a PDF preview.
          console.error("PPT conversion error:", convError.message);
        }
      }

      const owner = `userId=${encodeURIComponent(userId)}&sessionId=${encodeURIComponent(sessionId)}`;
      const response: UploadResponse & Record<string, unknown> = {
        success: true,
        fileId,
        fileName: file.originalname,
        chunksCreated: chunks.length,
        message: "File processed successfully",
        fileUrl: `/api/files/${fileId}?${owner}`,
        mimeType: file.mimetype,
        hasPreviewPdf: !!previewPdfPath,
        previewUrl: previewPdfPath ? `/api/files/${fileId}/preview?${owner}` : null,
      };

      res.status(200).json(response);
    } catch (error) {
      console.error("Upload controller error:", error);
      res.status(error instanceof HttpStatusError ? error.statusCode : 500).json({
        success: false,
        error: publicMessage(error, "Failed to process file"),
      });
    } finally {
      // Gone already when it was moved into storage.
      if (req.file?.path) {
        await rm(req.file.path, { force: true }).catch((error) =>
          console.error("Failed to remove the temp upload:", error)
        );
      }
    }
  }

  /**
   * Get upload stats
   */
  async getStats(req: Request, res: Response): Promise<void> {
    try {
      const stats = await vectorDBService.getStats();
      res.status(200).json({
        success: true,
        ...stats,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: "Failed to get stats",
      });
    }
  }
}

export const uploadController = new UploadController();
