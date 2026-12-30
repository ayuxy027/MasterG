import { Request, Response } from "../http";
import { vectorDBService } from '../services/vectordb.service';
import { chatService } from '../services/chat.service';
import { fileStorageService } from '../services/fileStorage.service';
import { documentService } from '../services/document.service';

export class BrowseController {
  /**
   * Get all documents from vector database for a specific chat session
   */
  async getAllDocuments(req: Request, res: Response): Promise<void> {
    try {
      const { userId, sessionId } = req.query;
      const limit = Math.min(Math.max(Math.trunc(Number(req.query.limit)) || 50, 1), 1000);
      const offset = Math.max(Math.trunc(Number(req.query.offset)) || 0, 0);

      if (!userId || !sessionId) {
        res.status(400).json({
          success: false,
          error: 'userId and sessionId are required',
        });
        return;
      }

      // Get the chat-specific collection name
      const collectionName = await chatService.getCollectionName(
        userId as string,
        sessionId as string
      );

      const documents = await vectorDBService.getAllDocuments(
        limit,
        offset,
        collectionName
      );

      res.status(200).json({
        success: true,
        ...documents,
      });
    } catch (error) {
      console.error('Browse controller error:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to fetch documents',
      });
    }
  }

  /**
   * Get unique files in the database for a specific chat session
   */
  async getFiles(req: Request, res: Response): Promise<void> {
    try {
      const { userId, sessionId } = req.query;

      if (!userId || !sessionId) {
        res.status(400).json({
          success: false,
          error: 'userId and sessionId are required',
        });
        return;
      }

      // Get the chat-specific collection name
      const collectionName = await chatService.getCollectionName(
        userId as string,
        sessionId as string
      );

      const files = await vectorDBService.getUniqueFiles(collectionName);

      res.status(200).json({
        success: true,
        files,
      });
    } catch (error) {
      console.error('Get files error:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to fetch files',
      });
    }
  }

  /**
   * Search documents by file ID in a specific chat session
   */
  async getDocumentsByFile(req: Request, res: Response): Promise<void> {
    try {
      const { fileId } = req.params;
      const { userId, sessionId } = req.query;

      if (!userId || !sessionId) {
        res.status(400).json({
          success: false,
          error: 'userId and sessionId are required',
        });
        return;
      }

      // Get the chat-specific collection name
      const collectionName = await chatService.getCollectionName(
        userId as string,
        sessionId as string
      );

      const result = await vectorDBService.getDocumentsByFileId(fileId, collectionName);

      res.status(200).json({
        success: true,
        ...result,
      });
    } catch (error) {
      console.error('Get documents by file error:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to fetch documents for file',
      });
    }
  }

  /**
   * Delete a file from the session: its vectors, its document rows and the
   * stored file with its preview.
   */
  async deleteFile(req: Request, res: Response): Promise<void> {
    try {
      const { fileId } = req.params;
      const { userId, sessionId } = req.query;

      if (!userId || !sessionId) {
        res.status(400).json({
          success: false,
          error: 'userId and sessionId are required',
        });
        return;
      }

      const collectionName = await chatService.getCollectionName(
        userId as string,
        sessionId as string
      );

      await vectorDBService.deleteByFileId(fileId, collectionName);
      await documentService.deleteDocument(fileId, userId as string, sessionId as string);
      await fileStorageService.deleteDocumentFiles(
        userId as string,
        sessionId as string,
        fileId
      );

      res.status(200).json({
        success: true,
        message: `File ${fileId} deleted successfully`,
      });
    } catch (error) {
      console.error('Delete file error:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to delete file',
      });
    }
  }
}

export const browseController = new BrowseController();
