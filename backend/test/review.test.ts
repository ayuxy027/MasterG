/** Problems found in review. Each of these failed before its fix. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Router, serve } from "../src/http";
import { db } from "../src/db";
import chatRoutes from "../src/routes/chat.routes";
import queryRoutes from "../src/routes/query.routes";
import lmrRoutes from "../src/routes/lmr.routes";
import { ollamaChatService } from "../src/services/ollamaChat.service";
import { ollamaEmbeddingService } from "../src/services/ollamaEmbedding.service";
import { chatService } from "../src/services/chat.service";
import { documentService } from "../src/services/document.service";
import { vectorDBService } from "../src/services/vectordb.service";
import { decisionEngineService } from "../src/services/decisionEngine.service";
import { extractDocxText, extractPptxSlides } from "../src/utils/office";
import { zip } from "./zip";

describe("office text", () => {
  // Small once compressed, so an upload can carry megabytes of these.
  const quickly = (run: () => unknown) => {
    const start = performance.now();
    run();
    expect(performance.now() - start).toBeLessThan(1000);
  };

  test("unclosed tags do not stall the server", () => {
    for (const tag of ["<mc:Fallback>", "<w:t ", "<w:br "]) {
      quickly(() => extractDocxText(zip({ "word/document.xml": tag.repeat(60_000) })));
    }
    for (const tag of ["<a:p ", "<a:p><a:t "]) {
      quickly(() => extractPptxSlides(zip({ "ppt/slides/slide1.xml": tag.repeat(60_000) })));
    }
  });
});

describe("a huge question", () => {
  test("does not stall the server while @ and file names are looked for", async () => {
    for (const query of ["a".repeat(100_000), `in${" ".repeat(100_000)}x`, "@a ".repeat(30_000)]) {
      const start = performance.now();
      (decisionEngineService as any).extractMentionedDocuments(query);
      expect(performance.now() - start).toBeLessThan(500);
    }
    expect((decisionEngineService as any).extractMentionedDocuments("see file a.pdf and b.pdf")).toMatchObject({
      documents: ["a.pdf", "b.pdf"],
      isStrict: false,
    });
  });
});

describe("chat collections", () => {
  test("ids that sanitise alike do not share vectors", async () => {
    const a = await chatService.getCollectionName("a_b", "c");
    const b = await chatService.getCollectionName("a", "b_c");
    const c = await chatService.getCollectionName("a.b", "c");
    expect(new Set([a, b, c]).size).toBe(3);
  });
});

describe("a client that leaves stops the model call in flight", () => {
  let waiting = 0;
  let cancelled = 0;
  /** A model that never answers the path under test. */
  const model = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch(req) {
      waiting++;
      return new Promise<Response>((resolve) =>
        req.signal.addEventListener("abort", () => {
          cancelled++;
          resolve(new Response(""));
        })
      );
    },
  });
  const app = new Router();
  app.use("/api/chats", chatRoutes);
  app.use("/api/query", queryRoutes);
  app.use("/api/lmr", lmrRoutes);
  let api: ReturnType<typeof serve>;
  const services = [ollamaChatService, ollamaEmbeddingService] as any[];
  const urls = services.map((service) => service.baseUrl);

  beforeAll(async () => {
    api = serve(app, 0);
    services.forEach((service) => (service.baseUrl = `http://localhost:${model.port}`));
    documentService.storePages("leaver", "a.pdf", [{ pageNumber: 1, content: "cells" }], "u", "s");
    const collection = await chatService.getCollectionName("u", "s");
    vectorDBService.storeChunks(
      [{ id: "leaver-1", content: "cells", metadata: { fileId: "leaver", fileName: "a.pdf" } as any }],
      [[1, 0]],
      collection
    );
  });
  afterAll(() => {
    services.forEach((service, i) => (service.baseUrl = urls[i]));
    api.stop(true);
    model.stop(true);
    db.query("DELETE FROM documents WHERE file_id = 'leaver'").run();
  });

  const question = { query: "Explain how plant cells divide", userId: "u", sessionId: "s" };
  for (const [path, body] of [
    ["/api/query", question],
    ["/api/query/stream", question],
    ["/api/chats/query", question],
    ["/api/lmr/generate/summary", { fileId: "leaver" }],
    ["/api/lmr/generate/all", { fileId: "leaver" }],
  ] as const) {
    test(path, async () => {
      waiting = cancelled = 0;
      const client = new AbortController();
      const request = fetch(`http://localhost:${api.port}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: client.signal,
      })
        .then((response) => response.text())
        .catch(() => {});
      while (waiting === 0) await Bun.sleep(5);
      client.abort();
      await request;
      await Bun.sleep(150);
      expect(cancelled).toBe(waiting);
    });
  }
});
