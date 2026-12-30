import { http, isHttpError, readNdjson } from "../http/client";
import env from "../config/env";

export type GpuState = "unconfigured" | "asleep" | "starting" | "ready" | "unavailable";

export interface RemoteGpuOptions {
  url?: string;
  key?: string;
  secret?: string;
  /** How long the machine stays up without requests (scaledown_window in gpu/modal_app.py). */
  idleMs?: number;
  /** Longest a start may take, model loading included. */
  startTimeoutMs?: number;
  /** Longest silence in a translation before this computer takes over. */
  stallMs?: number;
}

/**
 * The GPU machine that runs the cloud models (see gpu/). It only exists while it is
 * used: the first request starts it, and it stops after a while without any.
 * Asking it anything keeps it running, so its state is worked out from here.
 */
export class RemoteGpuService {
  readonly url: string;
  readonly headers: Record<string, string>;
  private readonly idleMs: number;
  private readonly startTimeoutMs: number;
  private readonly stallMs: number;
  private starting: Promise<void> | null = null;
  private lastUsed = -Infinity;
  private failure: string | null = null;

  constructor(options: RemoteGpuOptions = {}) {
    this.url = (options.url ?? env.REMOTE_GPU_URL).replace(/\/+$/, "");
    const key = options.key ?? env.REMOTE_GPU_KEY;
    const secret = options.secret ?? env.REMOTE_GPU_SECRET;
    this.headers = key ? { "Modal-Key": key, "Modal-Secret": secret } : {};
    this.idleMs = options.idleMs ?? 120_000;
    this.startTimeoutMs = options.startTimeoutMs ?? 5 * 60_000;
    this.stallMs = options.stallMs ?? 60_000;
  }

  get state(): GpuState {
    if (!this.url) return "unconfigured";
    if (this.starting) return "starting";
    if (this.failure) return "unavailable";
    // Stop trusting it a little early: starting twice is cheap, a surprise wait is not.
    return performance.now() - this.lastUsed < this.idleMs * 0.9 ? "ready" : "asleep";
  }

  get error(): string | undefined {
    return this.failure ?? undefined;
  }

  /** Call when the machine has answered. */
  touch(): void {
    this.lastUsed = performance.now();
    this.failure = null;
  }

  /** Resolves once the models are loaded. Callers share one start, which outlives them. */
  async start(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!this.url) {
      throw new Error("Cloud mode is not set up. Set REMOTE_GPU_URL in backend/.env, or use Local.");
    }
    if (this.state === "ready") return;
    this.starting ??= this.waitUntilReady().finally(() => (this.starting = null));
    // Without a listener, a failure after every caller has left would be unhandled.
    this.starting.catch(() => {});
    if (!signal) return this.starting;

    const aborted = Promise.withResolvers<never>();
    const abort = () => aborted.reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    try {
      await Promise.race([this.starting, aborted.promise]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  private async waitUntilReady(): Promise<void> {
    const deadline = performance.now() + this.startTimeoutMs;
    for (;;) {
      try {
        await http.get(`${this.url}/health`, {
          headers: this.headers,
          timeout: Math.max(1000, deadline - performance.now()),
        });
        this.touch();
        return;
      } catch (error) {
        const status = isHttpError(error) ? error.response?.status : undefined;
        // 502 to 504: the machine is still coming up.
        if (status && status >= 502 && status <= 504 && performance.now() < deadline) {
          await Bun.sleep(1000);
          continue;
        }
        this.failure =
          status === 401 || status === 403
            ? "The cloud GPU rejected the key. Check REMOTE_GPU_KEY and REMOTE_GPU_SECRET."
            : `The cloud GPU did not start: ${(error as Error).message}`;
        throw new Error(this.failure);
      }
    }
  }

  /** Yields translations as the GPU finishes them, not in order. */
  async *translate(
    segments: string[],
    srcLang: string,
    tgtLang: string,
    signal?: AbortSignal
  ): AsyncGenerator<{ index: number; translated: string }[]> {
    await this.start(signal);
    const stalled = new AbortController();
    const timer = setTimeout(
      () => stalled.abort(new Error(`The cloud GPU sent nothing for ${this.stallMs / 1000}s`)),
      this.stallMs
    );
    try {
      const response = await http.post<ReadableStream<Uint8Array>>(
        `${this.url}/translate`,
        { segments, src_lang: srcLang, tgt_lang: tgtLang },
        {
          headers: this.headers,
          responseType: "stream",
          signal: signal ? AbortSignal.any([signal, stalled.signal]) : stalled.signal,
        }
      );
      for await (const line of readNdjson(response.data)) {
        timer.refresh();
        this.touch();
        if (line.error) throw new Error(line.error);
        if (line.done) return;
        yield [line];
      }
      throw new Error("The cloud GPU stopped before the translation was finished");
    } catch (error) {
      throw stalled.signal.reason ?? error;
    } finally {
      clearTimeout(timer);
      stalled.abort();
    }
  }
}

export const remoteGpuService = new RemoteGpuService();
