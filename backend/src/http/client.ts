/** Small client over Bun's native fetch, with timeouts and useful errors. */

export interface HttpOptions {
  headers?: Record<string, string>;
  timeout?: number;
  /** Cancels the call, for example when the client disconnects (req.signal). */
  signal?: AbortSignal;
  responseType?: "json" | "stream" | "arraybuffer";
}

export interface HttpResult<T = any> {
  status: number;
  data: T;
}

export class HttpError extends Error {
  constructor(
    message: string,
    /** ECONNREFUSED, ECONNRESET, ETIMEDOUT, ABORTED or HTTP_<status>. */
    public code: string,
    public response?: { status: number; data: any }
  ) {
    super(message);
  }
}

export const isHttpError = (error: unknown): error is HttpError =>
  error instanceof HttpError;

const REFUSED = new Set(["ConnectionRefused", "ECONNREFUSED", "FailedToOpenSocket"]);
const RESET = new Set(["ConnectionClosed", "ECONNRESET"]);

function toHttpError(error: any, url: string, timeout?: number): HttpError {
  if (error instanceof HttpError) return error;
  if (error?.name === "TimeoutError") {
    return new HttpError(`timeout of ${timeout}ms exceeded`, "ETIMEDOUT");
  }
  if (error?.name === "AbortError") return new HttpError("Request aborted", "ABORTED");
  const { origin } = new URL(url);
  if (REFUSED.has(error?.code)) {
    return new HttpError(`connect ECONNREFUSED ${origin}`, "ECONNREFUSED");
  }
  if (RESET.has(error?.code)) return new HttpError("socket hang up", "ECONNRESET");
  return new HttpError(error?.message ?? String(error), error?.code ?? "UNKNOWN");
}

function parse(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function request<T>(
  method: string,
  url: string,
  body: unknown,
  options: HttpOptions = {}
): Promise<HttpResult<T>> {
  const { headers, timeout, signal, responseType = "json" } = options;
  const signals = [signal, timeout ? AbortSignal.timeout(timeout) : undefined].filter(
    (s): s is AbortSignal => !!s
  );

  try {
    const response = await fetch(url, {
      method,
      headers: body === undefined ? headers : { "Content-Type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
    });

    if (!response.ok) {
      throw new HttpError(
        `Request failed with status code ${response.status}`,
        `HTTP_${response.status}`,
        { status: response.status, data: parse(await response.text()) }
      );
    }

    const data =
      responseType === "stream"
        ? response.body
        : responseType === "arraybuffer"
          ? await response.arrayBuffer()
          : parse(await response.text());
    return { status: response.status, data: data as T };
  } catch (error) {
    throw toHttpError(error, url, timeout);
  }
}

export const http = {
  get: <T = any>(url: string, options?: HttpOptions) =>
    request<T>("GET", url, undefined, options),
  post: <T = any>(url: string, body?: unknown, options?: HttpOptions) =>
    request<T>("POST", url, body, options),
};

/**
 * Yield complete lines from a byte stream. A line or a multi-byte character
 * split across network chunks is joined, never dropped.
 */
export async function* readLines(
  stream: ReadableStream<Uint8Array>
): AsyncGenerator<string, void, unknown> {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
    pending += decoder.decode(chunk, { stream: true });
    let start = 0;
    let end: number;
    while ((end = pending.indexOf("\n", start)) !== -1) {
      const line = pending.slice(start, end).trim();
      if (line) yield line;
      start = end + 1;
    }
    if (start > 0) pending = pending.slice(start);
  }
  pending = (pending + decoder.decode()).trim();
  if (pending) yield pending;
}

/** Newline-delimited JSON, as Ollama streams it. Invalid lines are skipped. */
export async function* readNdjson<T = any>(
  stream: ReadableStream<Uint8Array>
): AsyncGenerator<T, void, unknown> {
  for await (const line of readLines(stream)) {
    try {
      yield JSON.parse(line) as T;
    } catch {
      // Not JSON, ignore.
    }
  }
}
