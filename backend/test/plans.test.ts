import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { Router, serve } from "../src/http";
import { db } from "../src/db";
import planRoutes from "../src/routes/plan.routes";
import analyzeRoutes from "../src/routes/analyze.routes";
import treeRoutes from "../src/routes/documentTree.routes";
import { ollamaChatService } from "../src/services/ollamaChat.service";
import { translationService } from "../src/services/translation.service";
import { chatService } from "../src/services/chat.service";
import env from "../src/config/env";

let reply: (body: any) => string = () => "";
const prompts: string[] = [];
let upstream: ReturnType<typeof Bun.serve>;
let api: ReturnType<typeof serve>;
let chatUrl: string;
const ollamaUrl = env.OLLAMA_URL;

beforeAll(async () => {
  upstream = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as any;
      prompts.push(body.prompt);
      return Response.json({ response: reply(body) });
    },
  });
  const url = `http://localhost:${upstream.port}`;
  chatUrl = (ollamaChatService as any).baseUrl;
  (ollamaChatService as any).baseUrl = url;
  env.OLLAMA_URL = url;
  const app = new Router();
  app.use("/plan", planRoutes);
  app.use("/analyze", analyzeRoutes);
  app.use("/tree", treeRoutes);
  api = serve(app, 0);
});

afterAll(() => {
  (ollamaChatService as any).baseUrl = chatUrl;
  env.OLLAMA_URL = ollamaUrl;
  upstream.stop(true);
  api.stop(true);
});

const spies: { mockRestore(): void }[] = [];
afterEach(() => spies.splice(0).forEach((spy) => spy.mockRestore()));

async function call(path: string, body?: unknown) {
  const response = await fetch(`http://localhost:${api.port}${path}`, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: (await response.json()) as any };
}

function addDocument(fileId: string, userId: string, sessionId: string, pages: string[]) {
  db.query(
    `INSERT INTO documents (file_id, file_name, user_id, session_id, created_at)
     VALUES ($fileId, 'notes.pdf', $userId, $sessionId, 1)`
  ).run({ fileId, userId, sessionId });
  pages.forEach((content, index) => {
    db.query(
      "INSERT INTO document_pages (file_id, page_number, content) VALUES ($fileId, $page, $content)"
    ).run({ fileId, page: index + 1, content });
  });
}

describe("plans", () => {
  const session = { userId: "u", sessionId: "s" };

  test("generates from the session's PDF pages, capped, and returns the latest", async () => {
    expect((await call("/plan?userId=u&sessionId=s")).status).toBe(404);
    const none = await call("/plan/generate", session);
    expect(none.status).toBe(500);
    expect(none.body.error).toContain("No documents found");

    addDocument("f1", "u", "s", ["PAGE-ONE", "x".repeat(30000), "PAGE-THREE"]);
    reply = () => "<think>hm</think>THE PLAN";
    expect((await call("/plan/generate", session)).body).toEqual({ success: true, plan: "THE PLAN" });
    const prompt = prompts.at(-1)!;
    expect(prompt).toContain("--- Document: f1 ---\nPAGE-ONE\n\nxxx");
    expect(prompt).not.toContain("PAGE-THREE");

    const latest = await call("/plan?userId=u&sessionId=s");
    expect(latest.body).toMatchObject({ success: true, plan: "THE PLAN", translations: {} });
    expect(new Date(latest.body.createdAt).toISOString()).toBe(latest.body.createdAt);
  });

  test("translates once per language and refuses unknown languages", async () => {
    const translate = spyOn(translationService, "translate").mockImplementation(
      async (_text, options) => `in ${options.tgtLang}`
    );
    spies.push(translate);
    const to = (targetLang: string) => call("/plan/translate", { ...session, targetLang });

    const both = await Promise.all([to("hi"), to("ta")]);
    expect(both.map((r) => r.body.translatedPlan)).toEqual(["in hin_Deva", "in tam_Taml"]);
    expect((await to("hi")).body.translatedPlan).toBe("in hin_Deva");
    expect((await to("en")).body.translatedPlan).toBe("THE PLAN");
    expect((await to("mar_Deva")).body.translatedPlan).toBe("in mar_Deva");
    expect(translate).toHaveBeenCalledTimes(3);
    // Used to translate English into English and cache it as this language.
    expect((await to("xx")).status).toBe(400);

    expect((await call("/plan?userId=u&sessionId=s")).body.translations).toEqual({
      hi: "in hin_Deva",
      ta: "in tam_Taml",
      mar_Deva: "in mar_Deva",
    });
  });
});

describe("document analysis", () => {
  const ids = { userId: "a", sessionId: "b", documentId: "doc" };

  beforeAll(async () => {
    const collection = await chatService.getCollectionName("a", "b");
    for (let i = 0; i < 25; i++) {
      db.query(
        `INSERT INTO chunks (chunk_id, collection, file_id, file_name, content, metadata_json)
         VALUES ($id, $collection, 'doc', 'cell_biology.pdf', $content, '{}')`
      ).run({ id: `c${i}`, collection, content: `CHUNK-${i};` });
    }
  });

  test("topics use the first 15 chunks and survive junk from the model", async () => {
    reply = () => '[null,{"title":"Cells","estimatedMinutes":"long"}]';
    const { body } = await call("/analyze/extract-topics", ids);
    expect(body.topics.map((t: any) => [t.title, t.estimatedMinutes])).toEqual([
      ["Topic 1", 20],
      ["Cells", 20],
    ]);
    expect(prompts.at(-1)).toContain("CHUNK-14;");
    expect(prompts.at(-1)).not.toContain("CHUNK-15;");
    expect((await call("/analyze/extract-topics", { ...ids, documentId: "none" })).status).toBe(404);
  });

  test("a request without documentName falls back to the stored file name", async () => {
    reply = () => "not json";
    const topics = await call("/analyze/extract-topics", ids);
    expect(topics.body.topics[0].title).toBe("Introduction to cell biology");
    const tree = await call("/tree/extract", ids);
    expect(tree.status).toBe(200);
    expect(tree.body.rootNodes[0].title).toBe("Introduction to cell biology");
  });

  test("saves one tree per document and reads it back", async () => {
    const url = "/tree/get?userId=a&sessionId=b&documentId=doc";
    reply = () => '{"tree":[{"title":"Cells","weight":"high","estimatedMinutes":30,"children":[null]}]}';
    const made = await call("/tree/extract", { ...ids, documentName: "Bio.pdf" });
    expect(made.body).toMatchObject({ totalWeight: 40, totalEstimatedMinutes: 50 });

    const { success, documentId, ...saved } = made.body;
    expect((await call(url)).body).toEqual({ success: true, tree: { documentId: "doc", ...saved } });
    expect(db.query("SELECT count(*) AS n FROM document_trees").get()).toEqual({ n: 1 });
    expect((await call("/tree/get?userId=a&sessionId=b&documentId=none")).status).toBe(404);
  });
});

describe("model output and deletion", () => {
  test("objects in place of text never reach the page", async () => {
    const collection = await chatService.getCollectionName("shape", "s");
    db.query(
      `INSERT INTO chunks (chunk_id, collection, file_id, file_name, content, metadata_json)
       VALUES ('shape-1', $collection, 'shape', 'a.pdf', 'cells', '{}')`
    ).run({ collection });
    const ids = { userId: "shape", sessionId: "s", documentId: "shape" };

    reply = () => '[{"title":{"en":"x"},"description":["d"]}]';
    const [topic] = (await call("/analyze/extract-topics", ids)).body.topics;
    expect([topic.title, topic.description]).toEqual(["Topic 1", ""]);

    reply = () => '{"tree":[{"title":{"en":"x"},"description":{},"type":{},"keywords":[{"a":1},"k"]}]}';
    const [node] = (await call("/tree/extract", ids)).body.rootNodes;
    expect(node).toMatchObject({ title: "Section 1", description: "", type: "chapter", keywords: ["k"] });
  });

  test("nothing is saved for documents deleted while the model was working", async () => {
    addDocument("late", "late", "s", ["text"]);
    reply = () => {
      db.query("DELETE FROM documents WHERE file_id = 'late'").run();
      return "PLAN";
    };
    expect((await call("/plan/generate", { userId: "late", sessionId: "s" })).status).toBe(500);
    expect((await call("/plan?userId=late&sessionId=s")).status).toBe(404);

    const collection = await chatService.getCollectionName("late", "s");
    db.query(
      `INSERT INTO chunks (chunk_id, collection, file_id, file_name, content, metadata_json)
       VALUES ('late-1', $collection, 'late', 'a.pdf', 'cells', '{}')`
    ).run({ collection });
    reply = () => {
      db.query("DELETE FROM chunks WHERE chunk_id = 'late-1'").run();
      return '{"tree":[{"title":"Cells"}]}';
    };
    const ids = { userId: "late", sessionId: "s", documentId: "late" };
    expect((await call("/tree/extract", ids)).status).toBe(404);
    expect((await call("/tree/get?userId=late&sessionId=s&documentId=late")).status).toBe(404);
  });
});
