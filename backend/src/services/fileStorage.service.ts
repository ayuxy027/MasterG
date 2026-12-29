import { copyFile, mkdir, readdir, rename, rm } from 'fs/promises';
import path from 'path';
import { isPathSegment, safeExtension } from '../utils/paths';

export interface StoredFile {
    fileId: string;
    userId: string;
    sessionId: string;
    fileName: string;
    originalName: string;
    mimeType: string;
    filePath: string;
    fileSize: number;
    storedAt: Date;
}

/**
 * File Storage Service
 * Manages persistent file storage for document preview.
 * Ids come from requests, so every one is checked before it becomes a path.
 */
class FileStorageService {
    private get baseDir(): string {
        return process.env.FILE_STORAGE_DIR || path.join(process.cwd(), 'uploads', 'files');
    }

    private getSessionPath(userId: string, sessionId: string): string {
        if (!isPathSegment(userId) || !isPathSegment(sessionId)) {
            throw new Error('Invalid userId or sessionId');
        }
        return path.join(this.baseDir, userId, sessionId);
    }

    /**
     * Move an uploaded temp file into permanent storage as <fileId><ext>.
     */
    async storeFile(
        fileId: string,
        tempPath: string,
        userId: string,
        sessionId: string,
        originalName: string,
        mimeType: string
    ): Promise<StoredFile> {
        if (!isPathSegment(fileId)) throw new Error('Invalid fileId');
        const fileName = `${fileId}${safeExtension(originalName)}`;
        const sessionPath = this.getSessionPath(userId, sessionId);
        await mkdir(sessionPath, { recursive: true });
        const filePath = path.join(sessionPath, fileName);

        try {
            await rename(tempPath, filePath);
        } catch (error: any) {
            // The temp folder is on another volume.
            if (error.code !== 'EXDEV') throw error;
            await copyFile(tempPath, filePath);
            await rm(tempPath, { force: true });
        }

        return {
            fileId,
            userId,
            sessionId,
            fileName,
            originalName,
            mimeType,
            filePath,
            fileSize: Bun.file(filePath).size,
            storedAt: new Date(),
        };
    }

    /**
     * Path of the stored file with exactly this id, or null.
     */
    async getFilePath(userId: string, sessionId: string, fileId: string): Promise<string | null> {
        if (!isPathSegment(userId) || !isPathSegment(sessionId) || !isPathSegment(fileId)) {
            return null;
        }
        const sessionPath = this.getSessionPath(userId, sessionId);
        try {
            const files = await readdir(sessionPath);
            const match = files.find((name) => name === fileId || path.parse(name).name === fileId);
            return match ? path.join(sessionPath, match) : null;
        } catch (error: any) {
            if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
            throw error;
        }
    }

    /**
     * Path of the PDF rendering of a presentation, or null.
     */
    async getPreviewPath(userId: string, sessionId: string, fileId: string): Promise<string | null> {
        return this.getFilePath(userId, sessionId, `${fileId}_preview`);
    }

    /**
     * Delete an uploaded file together with its PDF preview.
     */
    async deleteDocumentFiles(userId: string, sessionId: string, fileId: string): Promise<void> {
        const paths = await Promise.all([
            this.getFilePath(userId, sessionId, fileId),
            this.getPreviewPath(userId, sessionId, fileId),
        ]);
        await Promise.all(paths.map((filePath) => filePath && rm(filePath, { force: true })));
    }

    /**
     * Delete all files in a session
     */
    async deleteSessionFiles(userId: string, sessionId: string): Promise<void> {
        try {
            await rm(this.getSessionPath(userId, sessionId), { recursive: true, force: true });
        } catch (error) {
            console.error('Failed to delete session files:', error);
        }
    }
}

export const fileStorageService = new FileStorageService();
