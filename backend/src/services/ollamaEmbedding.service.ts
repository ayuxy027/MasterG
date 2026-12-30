import { setTimeout as delay } from "node:timers/promises";
import { http, isHttpError } from "../http/client";
import { EmbeddingResult } from "../types";
import env from "../config/env";

/** /api/embed returns unit vectors, so everything else is scaled to match. */
function toUnit(vector: unknown): number[] {
  if (!Array.isArray(vector) || vector.length === 0) {
    throw new Error("Invalid embedding response from Ollama");
  }
  const length = Math.hypot(...(vector as number[]));
  return length > 0 ? (vector as number[]).map((v) => v / length) : vector;
}

/**
 * Ollama Embedding Service
 * Uses local Ollama with embeddinggemma model for vector embeddings
 * Completely offline - no external API calls
 */
export class OllamaEmbeddingService {
  private baseUrl: string;
  private model: string;
  private readonly BATCH_SIZE = 16; // Bounds memory use of a local model
  private readonly MAX_RETRIES = 3;
  private readonly RETRY_DELAY = 1000; // 1 second

  constructor() {
    this.baseUrl = env.OLLAMA_URL;
    this.model = env.OLLAMA_EMBED_MODEL;
  }

  /**
   * Check if Ollama is running and the embedding model is available
   */
  async checkConnection(): Promise<boolean> {
    try {
      const response = await http.get(`${this.baseUrl}/api/tags`, {
        timeout: 5001,
      });

      const models = response.data.models || [];
      const hasEmbeddingModel = models.some(
        (m: any) => m.name === this.model || m.name.startsWith("embeddinggemma")
      );

      if (!hasEmbeddingModel) {
        console.warn(`⚠️ Embedding model "${this.model}" not found in Ollama`);
        return false;
      }

      return true;
    } catch (error) {
      console.error("Ollama embedding connection check failed:", error);
      return false;
    }
  }

  /**
   * Generate embedding for a single text using Ollama
   */
  async generateEmbedding(
    text: string,
    options?: { signal?: AbortSignal }
  ): Promise<number[]> {
    const [embedding] = await this.embedBatch([text], options?.signal);
    return embedding;
  }

  /**
   * Generate embeddings for multiple texts with batching
   */
  async generateEmbeddings(
    texts: string[],
    options?: { signal?: AbortSignal }
  ): Promise<EmbeddingResult[]> {
    try {
      const results: EmbeddingResult[] = [];
      for (let i = 0; i < texts.length; i += this.BATCH_SIZE) {
        const batch = texts.slice(i, i + this.BATCH_SIZE);
        const embeddings = await this.embedBatch(batch, options?.signal);
        batch.forEach((text, j) => results.push({ embedding: embeddings[j], text }));
      }
      return results;
    } catch (error: any) {
      options?.signal?.throwIfAborted();
      console.error("Batch Ollama embedding error:", error.message);
      // The message says what to do, such as starting Ollama.
      throw error;
    }
  }

  private async requestEmbeddings(
    texts: string[],
    signal?: AbortSignal
  ): Promise<number[][]> {
    try {
      const response = await http.post(
        `${this.baseUrl}/api/embed`,
        { model: this.model, input: texts },
        { timeout: 120000, signal }
      );
      const embeddings = response.data.embeddings;
      if (!Array.isArray(embeddings) || embeddings.length !== texts.length) {
        throw new Error("Invalid embedding response from Ollama");
      }
      return embeddings.map(toUnit);
    } catch (error) {
      if (!isHttpError(error) || error.response?.status !== 404) throw error;
    }

    // Ollama before 0.3 has no batch endpoint
    const embeddings: number[][] = [];
    for (const prompt of texts) {
      const response = await http.post(
        `${this.baseUrl}/api/embeddings`,
        { model: this.model, prompt },
        { timeout: 60000, signal }
      );
      embeddings.push(toUnit(response.data.embedding));
    }
    return embeddings;
  }

  /** One batch, retried on timeouts and dropped connections. */
  private async embedBatch(
    texts: string[],
    signal?: AbortSignal
  ): Promise<number[][]> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.requestEmbeddings(texts, signal);
      } catch (error: any) {
        signal?.throwIfAborted();
        if (error.code === "ECONNREFUSED") {
          throw new Error(
            "Ollama is not running. Please start Ollama with: ollama serve"
          );
        }
        const temporary = error.code === "ETIMEDOUT" || error.code === "ECONNRESET";
        if (!temporary || attempt >= this.MAX_RETRIES) {
          const message = error.response?.data?.error || error.message;
          console.error("Ollama embedding error:", message);
          throw new Error(`Ollama embedding failed: ${message}`);
        }
        console.warn(`Retry ${attempt + 1}/${this.MAX_RETRIES} for Ollama embedding...`);
        await delay(this.RETRY_DELAY * (attempt + 1), undefined, { signal });
      }
    }
  }
}

export const ollamaEmbeddingService = new OllamaEmbeddingService();
