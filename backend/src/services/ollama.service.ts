import { RAG_CONSTANTS } from "../config/ragConstants";
import { http, readNdjson } from "../http/client";
import env from "../config/env";
import { remoteGpuService } from "./remoteGpu.service";

export interface OllamaGenerateRequest {
  model: string;
  prompt: string;
  stream?: boolean;
  /** Let a reasoning model think first. */
  think?: boolean;
  /** Send the prompt as it is, without the model's template. */
  raw?: boolean;
  options?: {
    temperature?: number;
    top_p?: number;
    top_k?: number;
    num_predict?: number;
    num_ctx?: number;
  };
}

export interface OllamaGenerateResponse {
  model: string;
  created_at: string;
  response?: string; // Optional for streaming chunks
  thinking?: string; // DeepSeek R1 thinking process
  done: boolean;
  done_reason?: string;
  context?: number[];
  total_duration?: number;
  load_duration?: number;
  prompt_eval_count?: number;
  prompt_eval_duration?: number;
  eval_count?: number;
  eval_duration?: number;
}

export interface OllamaModel {
  name: string;
  modified_at: string;
  size: number;
  digest: string;
  details: {
    parent_model: string;
    format: string;
    family: string;
    families: string[];
    parameter_size: string;
    quantization_level: string;
  };
}

/**
 * A timeout on silence rather than on total duration: a slow model that is still
 * producing tokens is not cut off. done() also drops the upstream connection.
 */
export function idleTimeout(ms: number, signal?: AbortSignal) {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException(`No output from the model for ${ms / 1000}s`, "TimeoutError")),
    ms
  );
  return {
    signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    /** The timeout's own error, when it is what stopped the call. */
    get reason(): Error | undefined {
      return controller.signal.reason;
    },
    touch: () => void timer.refresh(),
    done: () => {
      clearTimeout(timer);
      controller.abort();
    },
  };
}

/**
 * DeepSeek-R1 reasons even with `think: false`, and then the reasoning is part of the
 * answer. Its own prompt format with the reasoning already closed does stop it.
 */
function promptFor(model: string, prompt: string, think?: boolean) {
  if (think !== false || !model.startsWith("deepseek-r1")) return { prompt, think };
  return { prompt: `<｜User｜>${prompt}<｜Assistant｜><think>\n\n</think>\n\n`, raw: true };
}

export class OllamaService {
  private defaultModel = env.OLLAMA_CHAT_MODEL;

  constructor(
    private baseUrl: string = env.OLLAMA_URL,
    private headers: Record<string, string> = {},
    private offline = "Ollama is not running. Start it with: ollama serve"
  ) {}

  /** What to do about a failure, if it is a known one. */
  private explain(error: any, model: string): string | undefined {
    if (error.code === "ECONNREFUSED") return this.offline;
    if (error.code === "ECONNRESET" || error.code === "ConnectionClosed") {
      return "The connection to the model was lost before the answer was finished. Please try again.";
    }
    const reason: unknown = error.response?.data?.error;
    if (typeof reason !== "string") return undefined;
    if (error.response.status === 404 && reason.includes("model")) {
      return `The model ${model} is not installed. Run: ollama pull ${model}`;
    }
    return `Ollama could not run the model: ${reason}`;
  }

  /** Load the chat model into memory without generating anything. */
  async load(): Promise<void> {
    await http.post(
      `${this.baseUrl}/api/generate`,
      { model: this.defaultModel, options: { num_ctx: RAG_CONSTANTS.LLM_CTX } },
      { headers: this.headers }
    );
  }

  /**
   * Check if Ollama is running and accessible
   */
  async checkConnection(): Promise<boolean> {
    try {
      const response = await http.get(`${this.baseUrl}/api/tags`, {
        headers: this.headers,
        timeout: 5000,
      });
      return response.status === 200;
    } catch (error) {
      console.error("Ollama connection check failed:", error);
      return false;
    }
  }

  /**
   * List available models
   */
  async listModels(): Promise<OllamaModel[]> {
    try {
      const response = await http.get(`${this.baseUrl}/api/tags`, {
        headers: this.headers,
        timeout: 10000,
      });
      return response.data.models || [];
    } catch (error: any) {
      console.error("Failed to list Ollama models:", error.message);
      throw new Error(`Failed to list models: ${error.message}`);
    }
  }

  /**
   * Generate plain educational content using Ollama
   */
  async generateTextContent(
    prompt: string,
    options?: {
      model?: string;
      temperature?: number;
      maxTokens?: number;
      think?: boolean;
      signal?: AbortSignal;
    }
  ): Promise<string> {
    const model = options?.model || this.defaultModel;
    try {
      const requestBody: OllamaGenerateRequest = {
        model,
        ...promptFor(model, prompt, options?.think),
        stream: false,
        options: {
          temperature: options?.temperature || 0.7,
          num_predict: options?.maxTokens || 4096,
          num_ctx: RAG_CONSTANTS.LLM_CTX,
        },
      };

      const response = await http.post<OllamaGenerateResponse>(
        `${this.baseUrl}/api/generate`,
        requestBody,
        {
          timeout: 120000, // 2 minutes for generation
          headers: this.headers,
          signal: options?.signal,
        }
      );

      if (!response.data.response) {
        throw new Error("No response from Ollama");
      }

      return response.data.response.trim();
    } catch (error: any) {
      options?.signal?.throwIfAborted();
      console.error("Ollama generation error:", error.message);
      const known = this.explain(error, model);
      if (known) throw new Error(known);
      if (error.code === "ETIMEDOUT") {
        throw new Error("Ollama request timed out. The model may be too slow.");
      }
      throw new Error(`Ollama generation failed: ${error.message}`);
    }
  }

  /**
   * Stream generation (for real-time updates)
   * Returns objects with type: 'thinking' | 'response' and content
   */
  async *generateStream(
    prompt: string,
    options?: {
      model?: string;
      temperature?: number;
      think?: boolean;
      signal?: AbortSignal;
      /** Fail when the answer hits the length limit, so half a lesson never passes for a whole one. */
      failWhenCut?: boolean;
    }
  ): AsyncGenerator<{ type: "thinking" | "response"; content: string }, void, unknown> {
    const idle = idleTimeout(300000, options?.signal);
    const model = options?.model || this.defaultModel;
    try {
      const requestBody: OllamaGenerateRequest = {
        model,
        ...promptFor(model, prompt, options?.think),
        stream: true,
        options: {
          temperature: options?.temperature || 0.7,
          num_predict: 4096,
          num_ctx: RAG_CONSTANTS.LLM_CTX,
        },
      };

      const response = await http.post<ReadableStream<Uint8Array>>(
        `${this.baseUrl}/api/generate`,
        requestBody,
        { headers: this.headers, responseType: "stream", signal: idle.signal }
      );

      for await (const data of readNdjson(response.data)) {
        idle.touch();
        // Ollama reports failures inside the stream, after the 200
        if (data.error) throw new Error(data.error);

        // DeepSeek R1 has separate thinking and response fields
        if (data.thinking) {
          yield { type: "thinking", content: data.thinking };
        }
        if (data.response) {
          yield { type: "response", content: data.response };
        }

        if (data.done) {
          if (options?.failWhenCut && data.done_reason === "length") {
            throw new Error("The answer was too long and was cut off.");
          }
          return;
        }
      }
      throw new Error("The model stream ended early");
    } catch (error: any) {
      options?.signal?.throwIfAborted();
      const { message } = idle.reason ?? error;
      console.error("Ollama stream error:", message);
      if (idle.reason) {
        throw new Error("The model did not answer for 5 minutes. It may be busy with another request. Please try again.");
      }
      throw new Error(this.explain(error, model) ?? `Ollama streaming failed: ${message}`);
    } finally {
      idle.done();
    }
  }
}

export const ollamaService = new OllamaService();

/** The same model on the cloud GPU. Call remoteGpuService.start() first. */
export const cloudOllamaService = new OllamaService(
  remoteGpuService.url,
  remoteGpuService.headers,
  "The cloud GPU cannot be reached. Try again, or use This computer."
);

