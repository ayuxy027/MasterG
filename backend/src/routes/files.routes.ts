import { publicMessage, Request, Response, Router } from "../http";
import path from 'path';
import { documentService } from '../services/document.service';
import { fileStorageService } from '../services/fileStorage.service';

const router = new Router();

/**
 * GET /api/files/:fileId/preview
 * Serve converted PDF preview for PPT files
 */
router.get('/:fileId/preview', async (req: Request, res: Response) => {
    try {
        const { fileId } = req.params;
        const { userId, sessionId } = req.query;

        if (!userId || !sessionId) {
            res.status(400).json({ error: 'userId and sessionId required' });
            return;
        }

        const previewPdfPath = await fileStorageService.getPreviewPath(
            userId as string,
            sessionId as string,
            fileId
        );

        if (!previewPdfPath) {
            // No preview PDF available, return 404
            res.status(404).json({
                error: 'Preview PDF not available',
                message: 'LibreOffice conversion was not available during upload. Use text preview instead.'
            });
            return;
        }

        // Set headers for PDF
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Cache-Control', 'private, max-age=3600');
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Access-Control-Allow-Origin', '*');

        res.sendFile(Bun.file(previewPdfPath));

    } catch (error: any) {
        console.error('Preview PDF error:', error);
        res.status(500).json({ error: publicMessage(error, 'Failed to serve preview') });
    }
});

/**
 * GET /api/files/:fileId
 * Serve file for preview
 */
router.get('/:fileId', async (req: Request, res: Response) => {
    try {
        const { fileId } = req.params;
        const { userId, sessionId } = req.query;

        if (!userId || !sessionId) {
            res.status(400).json({ error: 'userId and sessionId required' });
            return;
        }

        const filePath = await fileStorageService.getFilePath(
            userId as string,
            sessionId as string,
            fileId
        );

        if (!filePath) {
            const known = await documentService.getFileInfo(fileId);
            res.status(404).json({
                error: known ? 'File not found on disk' : 'File not found in database',
            });
            return;
        }

        // Verify ownership via documentService
        const fileInfo = await documentService.getFileInfo(fileId);
        if (fileInfo && (fileInfo.userId !== userId || fileInfo.sessionId !== sessionId)) {
            res.status(403).json({ error: 'Access denied' });
            return;
        }

        const ext = path.extname(filePath).toLowerCase();

        // Determine MIME type
        const mimeTypes: Record<string, string> = {
            '.pdf': 'application/pdf',
            '.txt': 'text/plain',
            '.doc': 'application/msword',
            '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            '.ppt': 'application/vnd.ms-powerpoint',
            '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
            // Image formats
            '.jpg': 'image/jpeg',
            '.jpeg': 'image/jpeg',
            '.jfif': 'image/jpeg',
            '.jpe': 'image/jpeg',
            '.png': 'image/png',
            '.gif': 'image/gif',
            '.webp': 'image/webp',
            '.bmp': 'image/bmp',
            '.svg': 'image/svg+xml',
            '.ico': 'image/x-icon',
            '.tiff': 'image/tiff',
            '.tif': 'image/tiff',
            '.avif': 'image/avif',
            '.heic': 'image/heic',
            '.heif': 'image/heif',
        };

        const mimeType = fileInfo?.mimeType || mimeTypes[ext] || 'application/octet-stream';
        const fileName = fileInfo?.fileName || `file${ext}`;

        // Set headers for inline display (not download)
        // Without a charset browsers misread Indian scripts in text files.
        res.setHeader('Content-Type', mimeType === 'text/plain' ? 'text/plain; charset=utf-8' : mimeType);

        // Only set Content-Disposition for file types that should download
        // PDFs and images should display inline without Content-Disposition
        const downloadTypes = ['.doc', '.docx', '.ppt', '.pptx', '.txt'];
        if (downloadTypes.includes(ext)) {
            res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(fileName).replace(/['()*]/g, escape)}`);
        }

        // Cache control
        res.setHeader('Cache-Control', 'private, max-age=3600');

        // Enable range requests for better streaming
        res.setHeader('Accept-Ranges', 'bytes');

        // CORS headers for cross-origin access
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

        // For embedding in iframes
        res.setHeader('X-Content-Type-Options', 'nosniff');

        res.sendFile(Bun.file(filePath));

    } catch (error: any) {
        console.error('File serve error:', error);
        res.status(500).json({ error: publicMessage(error, 'Failed to serve file') });
    }
});

/**
 * GET /api/files/:fileId/content
 * Get file content as text (for TXT files - reads from disk)
 */
router.get('/:fileId/content', async (req: Request, res: Response) => {
    try {
        const { fileId } = req.params;
        const { userId, sessionId } = req.query;

        if (!userId || !sessionId) {
            res.status(400).json({ error: 'userId and sessionId required' });
            return;
        }

        // Find file path
        const filePath = await fileStorageService.getFilePath(
            userId as string,
            sessionId as string,
            fileId
        );

        if (!filePath) {
            res.status(404).json({ error: 'File not found' });
            return;
        }

        // Read content
        const content = await Bun.file(filePath).text();

        // Get file info for name
        const fileInfo = await documentService.getFileInfo(fileId);

        res.json({
            success: true,
            content,
            fileName: fileInfo?.fileName || `file.txt`,
        });

    } catch (error: any) {
        console.error('File content error:', error);
        res.status(500).json({ error: publicMessage(error, 'Failed to read file content') });
    }
});

/**
 * GET /api/files/:fileId/text
 * Get extracted text content from the database (for PPT, DOC files)
 * This returns the text that was extracted during upload
 */
router.get('/:fileId/text', async (req: Request, res: Response) => {
    try {
        const { fileId } = req.params;
        const { userId, sessionId } = req.query;

        if (!userId || !sessionId) {
            res.status(400).json({ error: 'userId and sessionId required' });
            return;
        }

        const fileInfo = await documentService.getFileInfo(fileId);

        if (!fileInfo) {
            res.status(404).json({ error: 'Document not found in database' });
            return;
        }

        // Verify ownership
        if (fileInfo.userId !== userId || fileInfo.sessionId !== sessionId) {
            res.status(403).json({ error: 'Access denied' });
            return;
        }

        const fullContent = await documentService.getFullContent(fileId);

        if (!fullContent) {
            res.status(404).json({ error: 'No extracted text found for this document' });
            return;
        }

        res.json({
            success: true,
            content: fullContent,
            fileName: fileInfo.fileName,
            mimeType: fileInfo.mimeType,
            pageCount: fileInfo.pageCount,
        });

    } catch (error: any) {
        console.error('Get extracted text error:', error);
        res.status(500).json({ error: publicMessage(error, 'Failed to get extracted text') });
    }
});

/**
 * GET /api/files/:fileId/info
 * Get file metadata
 */
router.get('/:fileId/info', async (req: Request, res: Response) => {
    try {
        const { fileId } = req.params;
        const { userId, sessionId } = req.query;

        if (!userId || !sessionId) {
            res.status(400).json({ error: 'userId and sessionId required' });
            return;
        }

        const fileInfo = await documentService.getFileInfo(fileId);

        if (!fileInfo) {
            res.status(404).json({ error: 'File not found' });
            return;
        }

        if (fileInfo.userId !== userId || fileInfo.sessionId !== sessionId) {
            res.status(403).json({ error: 'Access denied' });
            return;
        }

        res.json({
            success: true,
            file: {
                fileId: fileInfo.fileId,
                fileName: fileInfo.fileName,
                mimeType: fileInfo.mimeType,
                pageCount: fileInfo.pageCount,
                language: fileInfo.language,
                uploadedAt: fileInfo.createdAt,
            },
        });

    } catch (error: any) {
        console.error('File info error:', error);
        res.status(500).json({ error: publicMessage(error, 'Failed to get file info') });
    }
});

export default router;
