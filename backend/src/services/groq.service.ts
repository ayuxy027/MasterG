import env from "../config/env";
import { http, isHttpError, readLines } from "../http/client";
import { idleTimeout } from "./ollama.service";

export interface GroqOptions {
  url?: string;
  key?: string;
  models?: string[];
  /** Longest to wait for the per-minute limit before giving up. */
  maxWaitMs?: number;
}

type Chunk = { type: "thinking" | "response"; content: string };

interface RunOptions {
  temperature?: number;
  think?: boolean;
  signal?: AbortSignal;
}

const IDLE_MS = 30_000;

/** A failure already worded for the teacher. */
class GroqError extends Error {}

/**
 * Large open models on Groq, the fast cloud option for writing lessons. Needs a key and
 * internet, and sends the request to Groq. Translation is always NLLB-200, never Groq.
 */
export class GroqService {
  private readonly url: string;
  private readonly key: string;
  /** Best first. Each has its own limits, so the next one takes over when one is used up. */
  readonly models: string[];
  private readonly maxWaitMs: number;
  private failure: string | null = null;

  constructor(options: GroqOptions = {}) {
    this.url = options.url ?? "https://api.groq.com/openai/v1";
    this.key = options.key ?? env.GROQ_API_KEY;
    this.models = options.models ?? ["openai/gpt-oss-120b", "openai/gpt-oss-20b"];
    this.maxWaitMs = options.maxWaitMs ?? 90_000;
  }

  get enabled(): boolean {
    return this.key !== "";
  }

  /** Why the last request failed, until one succeeds. */
  get error(): string | undefined {
    return this.failure ?? undefined;
  }

  async generateTextContent(prompt: string, options: RunOptions = {}): Promise<string> {
    let text = "";
    for await (const chunk of this.generateStream(prompt, options)) {
      if (chunk.type === "response") text += chunk.content;
    }
    if (!text.trim()) throw new Error("The model returned no text. Please try again.");
    return text.trim();
  }

  async *generateStream(prompt: string, options: RunOptions = {}): AsyncGenerator<Chunk, void, unknown> {
    const { signal, think = false, temperature = 0.7 } = options;
    const idle = idleTimeout(IDLE_MS, signal);
    try {
      const body = await this.open(
        {
          messages: [{ role: "user", content: prompt }],
          temperature,
          max_completion_tokens: 4096,
          reasoning_effort: think ? "medium" : "low",
          include_reasoning: think,
          stream: true,
        },
        idle
      );
      let finished = false;
      for await (const line of readLines(body)) {
        idle.touch();
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") break;
        const event = JSON.parse(data);
        // Groq's own wording names the account, and a teacher cannot act on it.
        if (event.error) throw new GroqError("Groq stopped with an error. Try again, or use This computer.");
        const choice = event.choices?.[0];
        if (choice?.delta?.reasoning) yield { type: "thinking", content: choice.delta.reasoning };
        if (choice?.delta?.content) yield { type: "response", content: choice.delta.content };
        if (choice?.finish_reason === "length") throw new GroqError("The answer was too long for Groq and was cut off.");
        if (choice?.finish_reason) finished = true;
      }
      if (!finished) throw new GroqError("Groq stopped before the answer was finished. Try again, or use This computer.");
      this.failure = null;
    } catch (error) {
      signal?.throwIfAborted();
      this.failure = this.explain(idle.reason ?? error);
      throw new Error(this.failure);
    } finally {
      idle.done();
    }
  }

  /** Start a request on the first model that has room, waiting for a short limit to pass. */
  private async open(
    body: object,
    { signal, touch }: { signal: AbortSignal; touch: () => void }
  ): Promise<ReadableStream<Uint8Array>> {
    const deadline = performance.now() + this.maxWaitMs;
    for (let round = 0; ; round++) {
      let limited: unknown;
      let wait = Infinity;
      for (const model of this.models) {
        try {
          const { data } = await http.post<ReadableStream<Uint8Array>>(
            `${this.url}/chat/completions`,
            { model, ...body },
            { headers: { Authorization: `Bearer ${this.key}` }, responseType: "stream", signal }
          );
          return data;
        } catch (error) {
          const status = isHttpError(error) ? error.response?.status : undefined;
          if (status !== 429 && status !== 503) throw error;
          limited = error;
          wait = Math.min(wait, retryAfter(error));
        }
      }
      if (performance.now() + wait > deadline) throw limited;
      // A wait that keeps being too short would use up the day's requests, so each is longer.
      if (round > 0) wait = Math.max(wait, Math.min(1000 * 2 ** (round - 1), deadline - performance.now()));
      // Waiting for the limit is not silence from the model.
      const end = performance.now() + wait;
      while (performance.now() < end) {
        signal.throwIfAborted();
        touch();
        await Bun.sleep(Math.min(250, Math.max(0, end - performance.now())));
      }
    }
  }

  private explain(error: unknown): string {
    const local = "Use This computer instead.";
    if (error instanceof GroqError) return error.message;
    if ((error as Error).name === "TimeoutError") return `Groq stopped answering. Try again, or use This computer.`;
    if (error instanceof SyntaxError) return "Groq sent an answer that could not be read. Try again, or use This computer.";
    if (!isHttpError(error)) {
      return "The connection to Groq was lost before the answer was finished. Check the internet connection, or use This computer.";
    }
    const status = error.response?.status;
    if (status === 401 || status === 403) return "Groq rejected the key. Check GROQ_API_KEY in backend/.env.";
    if (status === 429) return `The Groq limit is used up for now. ${local}`;
    if (status === 413) return `This text is too long for Groq. ${local}`;
    if (status) return `Groq answered with an error (${status}). ${local}`;
    return `Groq cannot be reached. Check the internet connection, or use This computer.`;
  }
}

/** Milliseconds until a limited model takes requests again. */
function retryAfter(error: unknown): number {
  const message: string = (isHttpError(error) && error.response?.data?.error?.message) || "";
  const match = /try again in (?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)s)?(?:([\d.]+)ms)?/.exec(message);
  if (!match || !match.slice(1).some(Boolean)) return 5000;
  const [hours, minutes, seconds, ms] = match.slice(1).map((part) => Number(part ?? 0));
  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + ms + 250;
}

export const groqService = new GroqService();
