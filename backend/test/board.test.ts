import { afterAll, afterEach, beforeAll, describe, expect, mock, spyOn, test } from "bun:test";
import { Router, serve } from "../src/http";
import boardRoutes from "../src/routes/board.routes";
import posterRoutes from "../src/routes/poster.routes";
import { ollamaService } from "../src/services/ollama.service";

let server: ReturnType<typeof serve>;
let base: string;

beforeAll(() => {
  const router = new Router();
  router.use("/api/board", boardRoutes);
  router.use("/api/posters", posterRoutes);
  server = serve(router, 0);
  base = `http://localhost:${server.port}`;
});
afterAll(() => server.stop(true));
afterEach(() => mock.restore());

const send = (method: string, path: string, body?: unknown, signal?: AbortSignal) =>
  fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
const json = async (method: string, path: string, body?: unknown) => {
  const res = await send(method, path, body);
  return { status: res.status, body: (await res.json()) as any };
};
const events = async (res: Response) =>
  (await res.text())
    .split("\n\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line.slice(6)));

type Chunk = { type: "thinking" | "response"; content: string };
const mockModel = (chunks: Chunk[]) =>
  spyOn(ollamaService, "generateStream").mockImplementation(async function* () {
    yield* chunks;
  });
const tokens = (text: string, size = 7): Chunk[] =>
  Array.from({ length: Math.ceil(text.length / size) }, (_, i) => ({
    type: "response",
    content: text.slice(i * size, (i + 1) * size),
  }));

describe("board sessions", () => {
  const path = "/api/board/sessions/u1/board_abcdefgh1234";
  const note = { id: "n1", x: 1, y: 2, text: 'say "hi" ✓', color: "#fff", width: 10, height: 10 };
  const drawing = [{ points: [{ x: 1.5, y: 2 }], color: "red", strokeWidth: 2, tool: "pen" }];

  test("save returns the session with defaults and no database ids", async () => {
    const { status, body } = await json("POST", path, { drawingPaths: drawing, stickyNotes: [note] });
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.session).toMatchObject({
      userId: "u1",
      drawingPaths: drawing,
      cards: [],
      viewOffset: { x: 0, y: 0 },
      zoom: 1,
    });
    expect(body.session.stickyNotes[0]).toMatchObject({ ...note, fontSize: 14, isBold: false });
    expect(new Date(body.session.createdAt).toISOString()).toBe(body.session.createdAt);
    expect(JSON.stringify(body)).not.toContain("_id");
    expect((await json("GET", path)).body.session).toEqual(body.session);
  });

  test("a partial save keeps omitted fields", async () => {
    await json("POST", path, { sessionName: "Physics", viewOffset: { x: 5, y: 6 }, zoom: 2 });
    const { body } = await json("POST", path, { cards: [{ id: "c1" }] });
    expect(body.session).toMatchObject({
      sessionName: "Physics",
      drawingPaths: drawing,
      viewOffset: { x: 5, y: 6 },
      zoom: 2,
      cards: [{ id: "c1" }],
    });
    expect(body.session.stickyNotes).toHaveLength(1);
  });

  test("the list has counts, names and newest first", async () => {
    await Bun.sleep(2);
    await json("POST", "/api/board/sessions/u1/board_zzzz99998888", {});
    const { body } = await json("GET", "/api/board/sessions/u1");
    expect(body.sessions.map((s: any) => s.sessionName)).toEqual(["Board 99998888", "Physics"]);
    expect(body.sessions[1]).toMatchObject({ cardCount: 1, stickyNoteCount: 1, drawingPathCount: 1 });
    expect(Object.keys(body.sessions[1]).sort()).toEqual(
      ["cardCount", "drawingPathCount", "sessionId", "sessionName", "stickyNoteCount", "updatedAt"]
    );
  });

  test("invalid data is rejected and nothing is changed", async () => {
    expect((await json("POST", path, { cards: "nope" })).status).toBe(500);
    expect((await json("POST", path, { zoom: "big" })).status).toBe(500);
    expect((await json("GET", path)).body.session.cards).toEqual([{ id: "c1" }]);
  });

  test("rename and delete", async () => {
    expect((await json("PATCH", `${path}/name`, { sessionName: "Maths" })).status).toBe(200);
    expect((await json("GET", path)).body.session.sessionName).toBe("Maths");
    expect((await json("DELETE", path)).status).toBe(200);
    expect((await json("GET", path)).status).toBe(404);
    expect((await json("DELETE", path)).status).toBe(404);
    expect((await json("PATCH", `${path}/name`, { sessionName: "x" })).status).toBe(404);
  });
});

describe("board generation", () => {
  const answer = JSON.stringify([
    { title: 'The "first" card', content: "One.\nTwo." },
    { title: "Second Card Here", content: "Three." },
  ]);

  test("each card event is sent once, with escapes decoded", async () => {
    mockModel([{ type: "thinking", content: "hmm" }, ...tokens(answer, 3)]);
    const list = await events(await send("POST", "/api/board/generate", { prompt: "atoms" }));
    const partial = list.filter((e) => e.type === "card");
    expect(partial.map((e) => e.cards.length)).toEqual([1, 2]);
    expect(partial[0].cards[0]).toMatchObject({ title: 'The "first" card', content: "One.\nTwo." });
    expect(partial[1].cards[0].id).toBe(partial[0].cards[0].id);
    expect(list.at(-1)).toMatchObject({ type: "complete", thinkingText: "hmm" });
    expect(list.at(-1).cards).toHaveLength(2);
  });

  test("streams through the real Ollama client", async () => {
    const realFetch = globalThis.fetch;
    spyOn(globalThis, "fetch").mockImplementation((async (input: any, init: any) => {
      if (String(input).startsWith(base)) return realFetch(input, init);
      return new Response('{"response":"Short "}\n{"response":"summary","done":true}\n');
    }) as any);
    const list = await events(
      await send("POST", "/api/board/action", { action: "summarize", cardContents: ["a"] })
    );
    expect(list.at(-1)).toEqual({ type: "complete", result: "Short summary" });
  });

  test("a huge card count is capped", async () => {
    mockModel(tokens("no json"));
    const { body } = await json("POST", "/api/board/generate", {
      prompt: "atoms",
      cardCount: 1e9,
      stream: false,
    });
    expect(body.cards).toHaveLength(12);
  });

  test("text actions throttle partials but send the whole answer", async () => {
    const text = "word ".repeat(400);
    mockModel(tokens(text, 5));
    const list = await events(
      await send("POST", "/api/board/action", { action: "summarize", cardContents: ["a"] })
    );
    const partial = list.filter((e) => e.type === "partial");
    expect(partial.length).toBeLessThan(10);
    expect(partial.at(-1).content).toBe(text);
    expect(list.at(-1)).toEqual({ type: "complete", result: text.trim() });
  });

  test("card actions pad to six cards", async () => {
    mockModel(tokens(answer));
    const list = await events(
      await send("POST", "/api/board/action", { action: "mindMap", cardContents: ["a"] })
    );
    expect(list.at(-1).cards).toHaveLength(6);
  });

  test("bad actions are 400", async () => {
    for (const body of [
      { action: "toString", cardContents: ["a"] },
      { action: "summarize", cardContents: "abc" },
    ]) {
      expect((await json("POST", "/api/board/action", body)).status).toBe(400);
    }
  });

  test("the model is released when the client leaves", async () => {
    const released = Promise.withResolvers<AbortSignal>();
    spyOn(ollamaService, "generateStream").mockImplementation(async function* (_prompt, options: any) {
      try {
        while (true) {
          yield { type: "thinking", content: "x" };
          await Bun.sleep(5);
        }
      } finally {
        released.resolve(options.signal);
      }
    });
    const abort = new AbortController();
    const res = await send("POST", "/api/board/generate", { prompt: "p" }, abort.signal);
    await res.body!.getReader().read();
    abort.abort();
    expect((await released.promise).aborted).toBe(true);
  });
});

describe("posters", () => {
  const realFetch = globalThis.fetch;
  /** Answer model and ComfyUI calls; requests to the test server pass through. */
  const mockUpstream = (comfy: (url: URL) => Response) => {
    const calls: URL[] = [];
    spyOn(globalThis, "fetch").mockImplementation((async (input: any, init: any) => {
      const url = new URL(String(input));
      if (String(input).startsWith(base)) return realFetch(input, init);
      calls.push(url);
      if (url.pathname === "/api/generate") {
        return Response.json({ response: '{"positive":"p","negative":"n"}' });
      }
      return comfy(url);
    }) as any);
    return calls;
  };
  const ok = (url: URL) => {
    if (url.pathname === "/prompt") return Response.json({ prompt_id: "job" });
    if (url.pathname.startsWith("/history")) {
      return Response.json({ job: { outputs: { 9: { images: [{ filename: "a b&c.png" }] } } } });
    }
    return new Response("img");
  };

  test("generates a poster and reuses the enhanced prompt", async () => {
    const calls = mockUpstream(ok);
    const first = await json("POST", "/api/posters/generate", { query: "water" });
    expect(first.body).toEqual({
      success: true,
      posters: [
        {
          imageBase64: btoa("img"),
          enhancedPrompt: "Positive: p\nNegative: n",
          mimeType: "image/png",
        },
      ],
      metadata: { category: "general-knowledge", language: "English", originalQuery: "water" },
    });
    expect(calls.find((u) => u.pathname === "/view")!.searchParams.get("filename")).toBe("a b&c.png");
    await json("POST", "/api/posters/generate", { query: "water" });
    expect(calls.filter((u) => u.pathname === "/api/generate")).toHaveLength(2);
  });

  test("a failed ComfyUI job is reported at once", async () => {
    mockUpstream((url) =>
      url.pathname === "/prompt"
        ? Response.json({ prompt_id: "job" })
        : Response.json({ job: { outputs: {}, status: { status_str: "error" } } })
    );
    const { status, body } = await json("POST", "/api/posters/generate", { query: "fire" });
    expect(status).toBe(500);
    expect(body.error).toContain("generation failed");
  });

  test("leaving removes the queued job", async () => {
    const queued = Promise.withResolvers<void>();
    const removed = Promise.withResolvers<void>();
    let deletion = false;
    mockUpstream((url) => {
      if (url.pathname === "/prompt") {
        queued.resolve();
        return Response.json({ prompt_id: "job" });
      }
      if (url.pathname === "/queue") {
        if (deletion) removed.resolve();
        deletion = true;
        return Response.json({ queue_running: [], queue_pending: [[0, "job"]] });
      }
      return Response.json({});
    });
    const abort = new AbortController();
    const request = send("POST", "/api/posters/generate", { query: "air" }, abort.signal);
    request.catch(() => {});
    await queued.promise;
    abort.abort();
    await removed.promise;
  });

  test("count must be a whole number from 1 to 4", async () => {
    for (const count of [0, 5, 2.5, "many"]) {
      expect((await json("POST", "/api/posters/generate", { query: "q", count })).status).toBe(400);
    }
  });
});
