/**
 * Thin routing layer over Bun.serve.
 *
 * Handlers keep the familiar (req, res) shape, but nothing from node:http is
 * involved: routes compile to Bun.serve's native router, bodies are parsed by
 * Bun, files are sent with Bun.file and streams are web ReadableStreams.
 */
import type { BunFile, BunRequest, Server } from "bun";

export type NextFunction = (err?: unknown) => void;
export type Handler = (req: Request, res: Response, next: NextFunction) => unknown;
export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS";

export interface UploadedFile {
  fieldname: string;
  originalname: string;
  mimetype: string;
  size: number;
  /** Set by disk uploads. */
  path?: string;
  filename?: string;
  /** Set by in-memory uploads. */
  buffer?: Buffer;
}

export class HttpStatusError extends Error {
  constructor(
    public statusCode: number,
    message: string,
    public details?: string
  ) {
    super(message);
  }
}

/** Largest JSON or form body accepted. Uploads have their own limit. */
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_REQUEST_BYTES = 64 * 1024 * 1024;

type Body = ConstructorParameters<typeof globalThis.Response>[0];

const encoder = new TextEncoder();

export class Request {
  body: any = {};
  file?: UploadedFile;
  readonly params: Record<string, string>;
  private _query?: Record<string, any>;
  private _headers?: Record<string, string>;

  constructor(
    readonly raw: BunRequest,
    /** Call once the body is in: from then on silence is the server working. */
    readonly bodyRead: () => void = () => {}
  ) {
    this.params = (raw.params as Record<string, string>) ?? {};
  }

  get method(): string {
    return this.raw.method;
  }

  get url(): string {
    return this.raw.url;
  }

  /** Aborts when the client disconnects. Pass it to upstream fetches. */
  get signal(): AbortSignal {
    return this.raw.signal;
  }

  get headers(): Record<string, string> {
    return (this._headers ??= Object.fromEntries(this.raw.headers));
  }

  get query(): Record<string, any> {
    if (this._query) return this._query;
    const query: Record<string, any> = {};
    const start = this.raw.url.indexOf("?");
    if (start !== -1) {
      for (const [key, value] of new URLSearchParams(this.raw.url.slice(start + 1))) {
        const existing = query[key];
        if (existing === undefined) query[key] = value;
        else if (Array.isArray(existing)) existing.push(value);
        else query[key] = [existing, value];
      }
    }
    return (this._query = query);
  }
}

export class Response {
  statusCode = 200;
  headersSent = false;
  /** True once the response is finished or the client has gone away. */
  closed = false;
  readonly headers: Headers;
  private controller?: ReadableStreamDefaultController<Uint8Array>;

  constructor(
    private readonly req: Request,
    private readonly deliver: (response: globalThis.Response) => void
  ) {
    this.headers = new Headers();
    const origin = req.raw.headers.get("origin");
    if (origin) {
      this.headers.set("Access-Control-Allow-Origin", origin);
      this.headers.set("Access-Control-Allow-Credentials", "true");
      this.headers.set("Access-Control-Expose-Headers", "Content-Type");
    }
    this.headers.set("Vary", "Origin");
  }

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  setHeader(name: string, value: string | number): this {
    this.headers.set(name, String(value));
    return this;
  }

  json(data: unknown): this {
    if (!this.headers.has("Content-Type")) {
      this.headers.set("Content-Type", "application/json; charset=utf-8");
    }
    return this.finish(JSON.stringify(data));
  }

  send(body: string | Uint8Array): this {
    if (!this.headers.has("Content-Type")) {
      this.headers.set(
        "Content-Type",
        typeof body === "string" ? "text/html; charset=utf-8" : "application/octet-stream"
      );
    }
    return this.finish(body as Body);
  }

  /** Send a file from disk, honouring single byte-range requests. */
  sendFile(file: BunFile): this {
    const size = file.size;
    this.headers.set("Accept-Ranges", "bytes");
    if (!this.headers.has("Content-Type")) this.headers.set("Content-Type", file.type);

    const range = /^bytes=(\d*)-(\d*)$/.exec(this.req.raw.headers.get("range") ?? "");
    if (range && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      if (start > end || start >= size) {
        this.headers.set("Content-Range", `bytes */${size}`);
        return this.status(416).finish(null);
      }
      this.headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
      return this.status(206).finish(file.slice(start, end + 1));
    }
    return this.finish(file);
  }

  /** Stream a chunk. Returns false once the client has disconnected. */
  write(chunk: string | Uint8Array): boolean {
    if (this.closed) return false;
    if (!this.controller) this.openStream();
    this.controller!.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
    return true;
  }

  end(chunk?: string | Uint8Array): this {
    if (this.closed) return this;
    if (!this.controller) return this.finish((chunk as Body) ?? null);
    if (chunk) this.write(chunk);
    this.closed = true;
    this.controller.close();
    return this;
  }

  private openStream(): void {
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.controller = controller;
      },
      cancel: () => {
        this.closed = true;
      },
    });
    this.headersSent = true;
    this.deliver(
      new globalThis.Response(stream, { status: this.statusCode, headers: this.headers })
    );
  }

  private finish(body: Body | BunFile): this {
    if (this.headersSent) return this;
    this.headersSent = true;
    this.closed = true;
    this.deliver(
      new globalThis.Response(body as Body, {
        status: this.statusCode,
        headers: this.headers,
      })
    );
    return this;
  }
}

interface Route {
  method: Method;
  path: string;
  handlers: Handler[];
}

export class Router {
  readonly routes: Route[] = [];

  private add(method: Method, path: string, handlers: Handler[]): this {
    this.routes.push({ method, path, handlers });
    return this;
  }

  get = (path: string, ...handlers: Handler[]) => this.add("GET", path, handlers);
  post = (path: string, ...handlers: Handler[]) => this.add("POST", path, handlers);
  put = (path: string, ...handlers: Handler[]) => this.add("PUT", path, handlers);
  patch = (path: string, ...handlers: Handler[]) => this.add("PATCH", path, handlers);
  delete = (path: string, ...handlers: Handler[]) => this.add("DELETE", path, handlers);

  /** Mount every route of another router under a prefix. */
  use(prefix: string, router: Router): this {
    for (const { method, path, handlers } of router.routes) {
      this.add(method, path === "/" ? prefix : prefix + path, handlers);
    }
    return this;
  }
}

async function parseBody(req: Request): Promise<void> {
  const { raw } = req;
  if (raw.method === "GET" || !raw.body) return;
  const type = raw.headers.get("content-type") ?? "";
  const isJson = type.includes("application/json");
  if (!isJson && !type.includes("application/x-www-form-urlencoded")) return;

  if (Number(raw.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
    throw new HttpStatusError(413, "request entity too large");
  }
  const text = await raw.text();
  if (text.length > MAX_BODY_BYTES) {
    throw new HttpStatusError(413, "request entity too large");
  }
  if (!text) return;
  if (isJson) {
    try {
      req.body = JSON.parse(text) ?? {};
    } catch (error) {
      throw new HttpStatusError(400, (error as Error).message);
    }
  } else {
    req.body = Object.fromEntries(new URLSearchParams(text));
  }
}

/** What a client may be told. File and database errors name paths and tables. */
export function publicMessage(error: any, fallback = "Internal server error"): string {
  if (error?.code === "ENOSPC" || error?.code === "SQLITE_FULL") return "The server's disk is full";
  if (error?.syscall || error?.name === "SQLiteError") return fallback;
  return error?.message || fallback;
}

function handleError(error: any, res: Response): void {
  // A bad request is the caller's mistake, not a fault here.
  if (!(error?.statusCode < 500)) console.error("Error:", error);
  if (res.headersSent) {
    res.end();
    return;
  }
  res.status(error?.statusCode || 500).json({
    success: false,
    error: publicMessage(error),
    details: error?.details || undefined,
  });
}

function compile(handlers: Handler[]) {
  return (raw: BunRequest, server: Server<unknown>): Promise<globalThis.Response> =>
    new Promise((resolve) => {
      // Model calls can stay silent for minutes, so no idle timeout while a
      // handler is working. Until the body is in, it still drops stalled clients.
      const req = new Request(raw, () => server.timeout(raw, 0));
      const res = new Response(req, resolve);

      void (async () => {
        try {
          await parseBody(req);
          // An upload handler reads multipart bodies and calls this itself.
          if (!raw.headers.get("content-type")?.includes("multipart/form-data")) req.bodyRead();
          for (const handler of handlers) {
            // A handler that sends a response ends the chain.
            await handler(req, res, (err) => {
              if (err) handleError(err, res);
            });
            if (res.headersSent) return;
          }
          if (!res.headersSent) throw new Error("Handler finished without a response");
        } catch (error) {
          handleError(error, res);
        }
      })();
    });
}

function preflight(raw: globalThis.Request): globalThis.Response {
  return new globalThis.Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": raw.headers.get("origin") ?? "*",
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS,PATCH",
      "Access-Control-Allow-Headers":
        "Content-Type,Authorization,X-Requested-With,Accept",
      "Access-Control-Max-Age": "86400",
      Vary: "Origin",
    },
  });
}

export function serve(router: Router, port: number, idleTimeout = 120): Server<unknown> {
  const routes: Record<string, Record<string, ReturnType<typeof compile>>> = {};
  for (const { method, path, handlers } of router.routes) {
    const handler = compile(handlers);
    const paths = path === "/" ? [path] : [path, `${path}/`];
    for (const p of paths) {
      const methods = (routes[p] ??= {});
      methods[method] ??= handler;
      if (method === "GET") methods.HEAD ??= handler;
    }
  }

  return Bun.serve({
    port,
    idleTimeout,
    maxRequestBodySize: MAX_REQUEST_BYTES,
    routes: routes as any,
    fetch(raw) {
      if (raw.method === "OPTIONS") return preflight(raw);
      const { pathname } = new URL(raw.url);
      return globalThis.Response.json(
        { success: false, error: `Cannot ${raw.method} ${pathname}` },
        {
          status: 404,
          headers: { "Access-Control-Allow-Origin": raw.headers.get("origin") ?? "*" },
        }
      );
    },
    error(error) {
      console.error("Unhandled server error:", error);
      return globalThis.Response.json(
        { success: false, error: "Internal server error" },
        { status: 500 }
      );
    },
  });
}
