import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { serve } from "../src/http";
import stitchRoutes from "../src/routes/stitch.routes";
import { ollamaService, idleTimeout } from "../src/services/ollama.service";
import { ollamaChatService } from "../src/services/ollamaChat.service";
import { ollamaEmbeddingService } from "../src/services/ollamaEmbedding.service";
import { stitchService } from "../src/services/stitch.service";

type Mock = (req: Request, path: string) => Response | Promise<Response>;
let handler: Mock;
let upstream: ReturnType<typeof Bun.serve>;
let api: ReturnType<typeof serve>;
const originals = new Map<any, string>();

beforeAll(() => {
  upstream = Bun.serve({ port: 0, fetch: (req) => handler(req, new URL(req.url).pathname) });
  api = serve(stitchRoutes, 0);
  for (const service of [ollamaService, ollamaChatService, ollamaEmbeddingService] as any[]) {
    originals.set(service, service.baseUrl);
    service.baseUrl = `http://localhost:${upstream.port}`;
  }
});

afterAll(() => {
  for (const [service, url] of originals) service.baseUrl = url;
  upstream.stop(true);
  api.stop(true);
});

const spies: { mockRestore(): void }[] = [];
afterEach(() => spies.splice(0).forEach((spy) => spy.mockRestore()));

const HINDI = ["प्रकाश", " संश्लेषण", " से पौधे", " भोजन बनाते हैं।", " ऑक्सीजन 🌱"];
const encode = (text: string) => new TextEncoder().encode(text);

/** The body in pieces of `size` bytes, which cuts lines and characters apart. */
function cut(text: string, size: number): Response {
  const bytes = encode(text);
  let at = 0;
  return new Response(
    new ReadableStream({
      async pull(controller) {
        if (at >= bytes.length) return controller.close();
        controller.enqueue(bytes.slice(at, (at += size)));
        await Bun.sleep(0);
      },
    })
  );
}

const ndjson =
  HINDI.map((response) => JSON.stringify({ response, done: false })).join("\n") +
  '\n{"done":true}\n';

/** A stream that sends one token and then stays open until it is cancelled. */
function hanging(onCancel: () => void): Mock {
  return (req) => {
    req.signal.addEventListener("abort", onCancel);
    return new Response(
      new ReadableStream({
        start: (c) => c.enqueue(encode('{"response":"a"}\n')),
        cancel: onCancel,
      })
    );
  };
}

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of source) items.push(item);
  return items;
}

const post = (path: string, body: unknown, init: RequestInit = {}) =>
  fetch(`http://localhost:${api.port}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    ...init,
  });

const events = async (response: Response) =>
  (await response.text())
    .split("\n\n")
    .filter(Boolean)
    .map((event) => JSON.parse(event.slice(6)));

describe("Ollama streaming", () => {
  test("loses no Hindi token wherever the bytes are cut", async () => {
    for (const size of [1, 2, 5, 7, 64]) {
      handler = () => cut(ndjson, size);
      const chunks = await collect(ollamaService.generateStream("x"));
      expect(chunks.map((c) => c.content)).toEqual(HINDI);
    }
  });

  test("reports an error sent inside the stream", async () => {
    handler = () => new Response('{"response":"a"}\n{"error":"model crashed"}\n');
    await expect(collect(ollamaService.generateStream("x"))).rejects.toThrow("model crashed");
  });

  test("reports a stream that ends before done", async () => {
    handler = () => new Response('{"response":"a"}\n');
    await expect(collect(ollamaService.generateStream("x"))).rejects.toThrow("ended early");
  });

  test("abort stops the upstream request", async () => {
    let cancelled = false;
    handler = hanging(() => (cancelled = true));
    const controller = new AbortController();
    const run = (async () => {
      for await (const _ of ollamaService.generateStream("x", { signal: controller.signal })) {
        controller.abort();
      }
    })();
    await expect(run).rejects.toThrow();
    await Bun.sleep(100);
    expect(cancelled).toBe(true);
  });

  test("idle timeout is restarted by output", async () => {
    const idle = idleTimeout(60);
    for (let i = 0; i < 4; i++) {
      await Bun.sleep(25);
      idle.touch();
    }
    expect(idle.signal.aborted).toBe(false);
    await Bun.sleep(100);
    expect(idle.reason?.name).toBe("TimeoutError");
    idle.done();
  });
});

describe("chat calls", () => {
  test("an aborted classification is not answered by the fallback", async () => {
    handler = () => Response.json({ response: "{}" });
    const run = ollamaChatService.classifyQuery("explain gravity", true, [], {
      signal: AbortSignal.abort(),
    });
    await expect(run).rejects.toThrow();
  });

  test("an unusable token estimate is replaced", async () => {
    handler = () => Response.json({ response: '{"type":"RAG","outputTokens":"lots"}' });
    const result = await ollamaChatService.classifyQuery("explain gravity", true, []);
    expect(result.estimatedOutputTokens).toBe(1000);
  });
});

describe("embeddings", () => {
  test("uses the batch endpoint with bounded batches, in order", async () => {
    const sizes: number[] = [];
    handler = async (req, path) => {
      expect(path).toBe("/api/embed");
      const { input } = (await req.json()) as { input: string[] };
      sizes.push(input.length);
      return Response.json({ embeddings: input.map((t) => [Number(t) || 0, 1]) });
    };
    const texts = Array.from({ length: 40 }, (_, i) => String(i));
    const results = await ollamaEmbeddingService.generateEmbeddings(texts);
    expect(sizes).toEqual([16, 16, 8]);
    expect(results.map((r) => r.text)).toEqual(texts);
    expect(results[3].embedding[0] / results[3].embedding[1]).toBeCloseTo(3);
  });

  test("falls back on 404 and returns unit vectors", async () => {
    const paths: string[] = [];
    handler = (_req, path) => {
      paths.push(path);
      return path === "/api/embed"
        ? new Response("404 page not found", { status: 404 })
        : Response.json({ embedding: [3, 4] });
    };
    expect(await ollamaEmbeddingService.generateEmbedding("a")).toEqual([0.6, 0.8]);
    expect(paths).toEqual(["/api/embed", "/api/embeddings"]);
  });

  test("keeps the model's error message", async () => {
    handler = () => Response.json({ error: 'model "x" not found' }, { status: 404 });
    await expect(ollamaEmbeddingService.generateEmbedding("a")).rejects.toThrow("not found");
  });
});

describe("stitch sessions", () => {
  const full = {
    topic: "Light",
    grade: "8",
    subject: "science",
    englishContent: "text",
    thinkingText: "why",
    translatedContent: { hi: "पाठ", ta: "உரை" },
    markdownEnabled: true,
  };

  test("a partial save keeps the fields it omits", async () => {
    const first = await stitchService.saveSession("u1", "s1", full);
    expect(first.sessionName).toBe("Light - Class 8 - science");
    const second = await stitchService.saveSession("u1", "s1", { englishContent: "new" });
    expect(second).toMatchObject({ ...full, englishContent: "new" });
    expect(second.createdAt).toEqual(first.createdAt);
    expect(await stitchService.getSession("u1", "s1")).toEqual(second);
  });

  test("auto-save does not undo a rename; a generated name follows the topic", async () => {
    await stitchService.saveSession("u2", "a", full);
    expect((await stitchService.saveSession("u2", "a", { ...full, topic: "Sound" })).sessionName)
      .toBe("Sound - Class 8 - science");
    await stitchService.updateSessionName("u2", "a", "My notes");
    expect((await stitchService.saveSession("u2", "a", full)).sessionName).toBe("My notes");
  });

  test("defaults, list summary, ISO dates and delete", async () => {
    await post("/sessions/u3/empty", {});
    await post("/sessions/u3/blank", { englishContent: " \n\t" });
    await Bun.sleep(2);
    await post("/sessions/u3/full", full);
    const base = `http://localhost:${api.port}/sessions/u3`;
    const { sessions } = (await (await fetch(base)).json()) as any;
    expect(sessions[0]).toMatchObject({ sessionId: "full", hasContent: true, translationCount: 2 });
    expect(sessions.slice(1).map((s: any) => [s.hasContent, s.translationCount])).toEqual([
      [false, 0],
      [false, 0],
    ]);
    expect(new Date(sessions[0].createdAt).toISOString()).toBe(sessions[0].createdAt);
    const { session } = (await (await fetch(`${base}/empty`)).json()) as any;
    expect(session).toMatchObject({ topic: "", translatedContent: {}, markdownEnabled: false });
    await fetch(`${base}/empty`, { method: "DELETE" });
    expect((await fetch(`${base}/empty`)).status).toBe(404);
  });

  test("a failed save is reported, not faked", async () => {
    spies.push(
      spyOn(stitchService, "saveSession").mockRejectedValue(new Error("disk full")),
      spyOn(console, "error").mockImplementation(() => {})
    );
    const response = await post("/sessions/u4/a", full);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ success: false, error: "disk full" });
  });
});

describe("Ollama failures", () => {
  const quiet = () => spies.push(spyOn(console, "error").mockImplementation(() => {}));

  test("a missing model says how to install it", async () => {
    quiet();
    handler = () => Response.json({ error: "model 'deepseek-r1:1.5b' not found" }, { status: 404 });
    await expect(collect(ollamaService.generateStream("x"))).rejects.toThrow("ollama pull deepseek-r1:1.5b");
    await expect(ollamaService.generateTextContent("x")).rejects.toThrow("ollama pull deepseek-r1:1.5b");
  });

  test("a stopped Ollama says how to start it", async () => {
    quiet();
    const service = ollamaService as any;
    const url = service.baseUrl;
    service.baseUrl = "http://127.0.0.1:1";
    await expect(collect(ollamaService.generateStream("x"))).rejects.toThrow("ollama serve");
    service.baseUrl = url;
  });

  test("a lesson cut at the length limit is an error, not a finished lesson", async () => {
    quiet();
    handler = () => new Response('{"response":"half"}\n{"done":true,"done_reason":"length"}\n');
    const sent = await events(await post("/refine", { content: "a lesson", refineQuery: "longer", stream: true }));
    expect(sent.map((event) => event.type)).toEqual(["response", "error"]);
    expect(sent[1].error).toContain("cut off");
    // Callers that can use part of an answer still get it.
    expect(await collect(ollamaService.generateStream("x"))).toHaveLength(1);
  });
});
