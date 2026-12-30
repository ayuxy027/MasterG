import path from "path";
import { existsSync } from "fs";
import type { Subprocess } from "bun";
import { env } from "../config/env";
import { readLines } from "../http/client";

export interface NLLBTranslateOptions {
  srcLang: string; // e.g. eng_Latn
  tgtLang: string; // e.g. hin_Deva
  /** Give up on this call. A request nobody is waiting for is never sent. */
  signal?: AbortSignal;
}

export interface NLLBServiceOptions {
  python?: string;
  script?: string;
  modelPath?: string;
  /** Longest one request may take, start included, before the process is killed. */
  timeoutMs?: number;
  /** Delay before a restart, doubled after every failure up to the cap. */
  backoffMs?: number;
  maxBackoffMs?: number;
  /** A restart this close is waited for. A longer delay fails the request at once. */
  maxWaitMs?: number;
}

export type NLLBState = "disabled" | "missing" | "stopped" | "running" | "failed";

interface Job {
  payload: string;
  resolve: (translated: string[]) => void;
  reject: (error: Error) => void;
  /** Already lost one process. */
  retried?: boolean;
  abandoned?: boolean;
}

type Server = Subprocess<"pipe", "pipe", "pipe">;

const PROXY_DIR = path.resolve(import.meta.dir, "../../proxy");
/** What nllb_model.py reads. model.bin is the large one, downloaded last. */
const MODEL_FILES = ["shared_vocabulary.txt", "sentencepiece.bpe.model", "model.bin"];

function defaultPython(): string {
  const venv = path.join(
    PROXY_DIR,
    "venv",
    process.platform === "win32" ? "Scripts/python.exe" : "bin/python"
  );
  return existsSync(venv) ? venv : env.PYTHON_EXECUTABLE || "python3";
}

/**
 * Runs proxy/nllb_server.py and talks to it over stdin/stdout. The process is started
 * by the first request and serves one at a time. Use translationService for text:
 * this takes plain sentences.
 */
export class NLLBService {
  private readonly options: Required<NLLBServiceOptions>;
  private server: Server | null = null;
  private queue: Job[] = [];
  private active: Job | null = null;
  private timer?: ReturnType<typeof setTimeout>;
  private failures = 0;
  private retryAt = 0;
  private restart?: ReturnType<typeof setTimeout>;
  private timedOut = false;
  private stopped = false;

  constructor(options: NLLBServiceOptions = {}) {
    this.options = {
      python: options.python ?? defaultPython(),
      script: options.script ?? path.join(PROXY_DIR, "nllb_server.py"),
      modelPath: options.modelPath ?? path.join(PROXY_DIR, "models", "nllb-200-distilled-600M"),
      timeoutMs: options.timeoutMs ?? 10 * 60_000,
      backoffMs: options.backoffMs ?? 1000,
      maxBackoffMs: options.maxBackoffMs ?? 60_000,
      maxWaitMs: options.maxWaitMs ?? 5000,
    };
  }

  /** Known without starting the process, so a status check costs nothing. */
  get state(): NLLBState {
    if (!env.NLLB_ENABLED) return "disabled";
    if (this.server) return "running";
    if (this.missingFile()) return "missing";
    return this.failures > 0 ? "failed" : "stopped";
  }

  /** A cut download leaves the folder there but not all of the files. */
  private missingFile(): string | undefined {
    return MODEL_FILES.find((file) => !existsSync(path.join(this.options.modelPath, file)));
  }

  /** Load the model before it is needed. */
  warm(): void {
    if (this.state !== "stopped" && this.state !== "failed") return;
    try {
      this.start();
    } catch (error) {
      console.warn("NLLB did not start:", (error as Error).message);
    }
  }

  /** Stop the translation process and do not restart it. */
  stop(): void {
    this.stopped = true;
    this.server?.kill();
    this.server = null;
    this.failAll(new Error("NLLB service stopped"));
  }

  async translate(segments: string[], options: NLLBTranslateOptions): Promise<string[]> {
    if (!env.NLLB_ENABLED) {
      throw new Error("NLLB-200 is not enabled. Set NLLB_ENABLED=true to enable.");
    }
    const { srcLang, tgtLang, signal } = options;
    signal?.throwIfAborted();

    const { promise, ...settle } = Promise.withResolvers<string[]>();
    const job: Job = {
      // Half of an emoji, cut off somewhere, makes the tokenizer refuse the whole batch.
      payload:
        JSON.stringify({ segments: segments.map((s) => s.toWellFormed()), src_lang: srcLang, tgt_lang: tgtLang }) +
        "\n",
      ...settle,
    };
    const abort = () => {
      job.abandoned = true;
      const queued = this.queue.indexOf(job);
      if (queued !== -1) this.queue.splice(queued, 1);
      job.reject(signal!.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
    this.queue.push(job);
    this.pump();
    try {
      return await promise;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  /** Send the next queued request if the process is free. */
  private pump(): void {
    if (this.active || this.restart || this.queue.length === 0) return;
    const wait = this.server ? 0 : this.retryAt - Date.now();
    if (wait > 0 && wait <= this.options.maxWaitMs && !this.stopped) {
      this.restart = setTimeout(() => {
        this.restart = undefined;
        this.pump();
      }, wait);
      return;
    }
    try {
      const server = this.server ?? this.start();
      this.active = this.queue.shift()!;
      this.timedOut = false;
      this.timer = setTimeout(() => {
        this.timedOut = true;
        server.kill("SIGKILL");
      }, this.options.timeoutMs);
      this.send(server, this.active.payload);
    } catch (error) {
      this.failAll(error as Error);
    }
  }

  /**
   * A payload larger than the pipe buffer is written later. If the process dies
   * first, that rejects, and an unhandled rejection would end this server.
   */
  private send(server: Server, payload: string): void {
    const failed = () => server.kill("SIGKILL"); // watch() then fails the job
    for (const sent of [server.stdin.write(payload), server.stdin.flush()]) {
      if (sent instanceof Promise) sent.catch(failed);
    }
  }

  private start(): Server {
    const { python, script, modelPath } = this.options;
    if (this.stopped) throw new Error("NLLB service stopped");
    const missing = this.missingFile();
    if (missing) {
      throw new Error(
        `NLLB model not found at ${modelPath} (no ${missing}). Download it with proxy/setup_models.py.`
      );
    }
    const wait = this.retryAt - Date.now();
    if (wait > 0) {
      throw new Error(`NLLB server failed recently, retry in ${Math.ceil(wait / 1000)}s`);
    }

    console.log("Starting NLLB-200 server...");
    try {
      this.server = Bun.spawn([python, script], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          NLLB_MODEL_PATH: modelPath,
        },
      });
    } catch (error) {
      this.backOff();
      throw new Error(`NLLB server failed to start: ${(error as Error).message}`);
    }
    void this.watch(this.server);
    return this.server;
  }

  private async watch(server: Server): Promise<void> {
    void (async () => {
      // stderr must be drained or the process blocks once the pipe fills.
      for await (const line of readLines(server.stderr)) {
        if (/Loading|ready|error|✅/i.test(line)) console.log(`[NLLB] ${line}`);
      }
    })().catch(() => {});

    try {
      for await (const line of readLines(server.stdout)) this.receive(line);
    } catch (error) {
      console.error("NLLB output error:", (error as Error).message);
      server.kill("SIGKILL");
    }
    const code = await server.exited;

    if (this.server !== server) return;
    this.server = null;
    if (this.stopped) return;
    console.warn(`NLLB server exited with code ${code}`);
    this.backOff();
    this.retryActive(new Error("NLLB server exited"));
  }

  /**
   * The request a process died on gets one more, in a new process. A second death is
   * taken to be its own fault, and the requests behind it carry on.
   */
  private retryActive(error: Error): void {
    clearTimeout(this.timer);
    const job = this.active;
    this.active = null;
    if (job && !job.abandoned) {
      // One that hung would only hang again, for just as long.
      if (job.retried || this.timedOut) job.reject(error);
      else {
        job.retried = true;
        this.queue.unshift(job);
      }
    }
    this.pump();
  }

  private backOff(): void {
    const { backoffMs, maxBackoffMs } = this.options;
    this.retryAt = Date.now() + Math.min(maxBackoffMs, backoffMs * 2 ** this.failures++);
  }

  private receive(line: string): void {
    let reply: { success?: unknown; translated?: string[]; error?: string };
    try {
      reply = JSON.parse(line);
    } catch {
      return; // A library printing to stdout, not a reply.
    }
    const job = this.active;
    if (!job || typeof reply?.success !== "boolean") return;

    clearTimeout(this.timer);
    this.active = null;
    this.failures = 0;
    if (reply.success && reply.translated) job.resolve(reply.translated);
    else job.reject(new Error(reply.error || "NLLB translation failed"));
    this.pump();
  }

  private failAll(error: Error): void {
    clearTimeout(this.timer);
    clearTimeout(this.restart);
    this.restart = undefined;
    const jobs = this.active ? [this.active, ...this.queue] : this.queue;
    this.active = null;
    this.queue = [];
    for (const job of jobs) job.reject(error);
  }
}

export const nllbService = new NLLBService();
