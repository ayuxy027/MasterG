import { mkdirSync } from 'fs';
import path from 'path';
import Tesseract from 'tesseract.js';

/** Holds eng.traineddata, downloaded once by `bun run setup:ocr` or the first image. */
const LANGUAGE_DIR = path.resolve(import.meta.dir, '../../data/ocr');

/**
 * Loading the engine and its language data costs far more than one image, so
 * one worker is shared and shut down after a while without work.
 */
export class OCRService {
  idleMs = 60_000;
  private worker: ReturnType<typeof Tesseract.createWorker> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** Images are read one at a time; this settles when the last one is done. */
  private queue: Promise<unknown> = Promise.resolve();
  private pending = 0;
  /** Rejects whatever is waiting on the current worker. */
  private fail: (error: Error) => void = () => {};

  /**
   * Extract text from an image using OCR
   */
  async extractText(filePath: string): Promise<string> {
    this.clearIdleTimer();
    this.pending++;
    const job = this.queue.then(() => this.recognize(filePath));
    this.queue = job.catch(() => {});

    try {
      const text = (await job).trim();
      if (!text) {
        throw new Error('No text content found in image');
      }
      return text;
    } catch (error) {
      console.error('OCR extraction error:', error);
      throw new Error(`Failed to extract text from image: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      if (--this.pending === 0) {
        this.idleTimer = setTimeout(() => void this.shutdown(), this.idleMs);
        this.idleTimer.unref();
      }
    }
  }

  /** Download the language data if it is not here yet, so that images work offline later. */
  async prepare(): Promise<void> {
    const failed = new Promise<never>((_, reject) => (this.fail = reject));
    await Promise.race([this.start(), failed]);
    await this.shutdown();
  }

  private start(): ReturnType<typeof Tesseract.createWorker> {
    mkdirSync(LANGUAGE_DIR, { recursive: true });
    return (this.worker ??= Tesseract.createWorker('eng', undefined, {
      cachePath: LANGUAGE_DIR,
      errorHandler: (error: unknown) => this.fail(new Error(String(error))),
    }));
  }

  /** Stop the worker. The next image starts a new one. */
  async shutdown(): Promise<void> {
    this.clearIdleTimer();
    const worker = this.worker;
    this.worker = null;
    await worker?.then((w) => w.terminate()).catch(() => {});
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private async recognize(filePath: string): Promise<string> {
    // Without this a language that fails to load would never settle, and a bad
    // image would throw outside any handler.
    const failed = new Promise<never>((_, reject) => (this.fail = reject));
    failed.catch(() => {});
    try {
      const worker = await Promise.race([this.start(), failed]);
      const { data } = await Promise.race([worker.recognize(filePath), failed]);
      return data.text ?? '';
    } catch (error) {
      // Do not reuse a worker that failed, and do not wait for one that never started.
      void this.shutdown();
      throw error instanceof Error ? error : new Error(String(error));
    }
  }
}

export const ocrService = new OCRService();
