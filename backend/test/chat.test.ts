import { afterAll, afterEach, beforeAll, describe, expect, mock, spyOn, test } from "bun:test";
import { db } from "../src/db";
import { RAG_CONSTANTS } from "../src/config/ragConstants";
import { HttpError, http } from "../src/http/client";
import { asyncRAGOrchestratorService } from "../src/services/asyncRAGOrchestrator.service";
import { Router, serve } from "../src/http";
import chatRoutes from "../src/routes/chat.routes";
import queryRoutes from "../src/routes/query.routes";
import { chatService } from "../src/services/chat.service";
import { decisionEngineService } from "../src/services/decisionEngine.service";
import { fileStorageService } from "../src/services/fileStorage.service";
import { ollamaChatService } from "../src/services/ollamaChat.service";
import { ollamaEmbeddingService } from "../src/services/ollamaEmbedding.service";
import { syncRAGPipelineService } from "../src/services/syncRAGPipeline.service";
import { vectorDBService } from "../src/services/vectordb.service";

let server: ReturnType<typeof serve>;
let base: string;

beforeAll(() => {
  const router = new Router();
  router.use("/api/chats", chatRoutes);
  router.use("/api/query", queryRoutes);
  server = serve(router, 0);
  base = `http://localhost:${server.port}`;
});
afterAll(() => server.stop(true));
afterEach(() => mock.restore());

const post = (path: string, body: unknown, signal?: AbortSignal) =>
  fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });

const store = (collection: string, fileId: string, fileName: string) =>
  vectorDBService.storeChunks(
    [
      {
        id: `${collection}-${fileId}`,
        content: `text of ${fileName}`,
        metadata: { fileId, fileName, chunkIndex: 0, page: 1, timestamp: "" },
      },
    ],
    [[1, 0]],
    collection
  );

const mockRag = () => {
  spyOn(ollamaChatService, "classifyQuery").mockResolvedValue({
    type: "RAG",
    reason: "",
    estimatedOutputTokens: 100,
  });
  spyOn(ollamaEmbeddingService, "generateEmbedding").mockResolvedValue([1, 0]);
};

describe("chat history", () => {
  test("appends create the session and reads stay capped", async () => {
    const add = (i: number) =>
      chatService.addMessage("cap", "s", { role: "user", content: `m${i}` });
    db.transaction(() => {
      for (let i = 0; i < 1005; i++) add(i);
    })();
    const session = await chatService.getOrCreateSession("cap", "s");
    expect(session.messages).toHaveLength(1000);
    expect(session.messages[0].content).toBe("m5");
    expect(session.messages.at(-1)!.content).toBe("m1004");
    const [listed] = await chatService.getAllSessionsForUser("cap");
    expect(listed.messageCount).toBe(1005);
    expect(listed.lastMessage).toBe("m1004");
  });

  test("session routes keep their shape", async () => {
    await chatService.addMessage("shape", "s", { role: "assistant", content: "x".repeat(150) });
    const list = await (await fetch(`${base}/api/chats?userId=shape`)).json();
    expect(list.sessions[0]).toMatchObject({
      sessionId: "s",
      collectionName: "chat_shape_s",
      messageCount: 1,
      lastMessage: "x".repeat(100),
    });
    expect(new Date(list.sessions[0].updatedAt).toISOString()).toBe(list.sessions[0].updatedAt);

    const detail = await (await fetch(`${base}/api/chats/s?userId=shape`)).json();
    expect(detail.session).toMatchObject({ language: "hi", grade: "12" });
    expect(detail.session.messages[0]).toMatchObject({ sources: [], translatedContent: null });
    expect(detail.documentCount).toBe(0);
  });

  test("a translation lands on the newest message with that text", async () => {
    for (const content of ["same", "same"]) {
      await chatService.addMessage("tr", "s", { role: "assistant", content });
    }
    await chatService.saveMessageTranslation("tr", "s", "same", "वही", "hi");
    const messages = await chatService.getRecentMessages("tr", "s");
    expect(messages.map((m) => m.translatedContent)).toEqual([null, "वही"]);
  });

  test("deleting a session removes its documents, pages, vectors and files", async () => {
    const files = spyOn(fileStorageService, "deleteSessionFiles").mockResolvedValue();
    await chatService.addMessage("del", "s", { role: "user", content: "hi" });
    db.query(
      `INSERT INTO documents (file_id, file_name, user_id, session_id, created_at)
       VALUES ('del-file', 'a.pdf', 'del', 's', 0)`
    ).run();
    db.query(
      "INSERT INTO document_pages (file_id, page_number, content) VALUES ('del-file', 1, 'p')"
    ).run();
    store("chat_del_s", "del-file", "a.pdf");

    const response = await fetch(`${base}/api/chats/s?userId=del`, { method: "DELETE" });
    expect(response.status).toBe(200);
    const left = (table: string, where: string) =>
      db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get()!.n;
    expect(left("chat_messages", "user_id = 'del'")).toBe(0);
    expect(left("documents", "user_id = 'del'")).toBe(0);
    expect(left("document_pages", "file_id = 'del-file'")).toBe(0);
    expect(vectorDBService.count("chat_del_s")).toBe(0);
    expect(files).toHaveBeenCalledWith("del", "s");
  });

  test("an id that would escape the storage directory deletes no files", async () => {
    const files = spyOn(fileStorageService, "deleteSessionFiles").mockResolvedValue();
    await chatService.deleteSession("..", "files");
    await chatService.deleteSession("u", "../..");
    expect(files).not.toHaveBeenCalled();
  });
});

describe("retrieval", () => {
  test("files picked with @ limit the search", async () => {
    store("pick", "pick-1", "one.pdf");
    store("pick", "pick-2", "two.pdf");
    mockRag();
    spyOn(ollamaChatService, "generateWithMaxOutput").mockResolvedValue({ answer: "ok" });
    const result = await syncRAGPipelineService.process("q", [], "pick", "10", {
      fileIds: ["pick-2"],
    });
    expect(result.sources.map((s) => s.pdfName)).toEqual(["two.pdf"]);
  });

  test("an e-mail address is not a strict @ mention", async () => {
    store("mail", "mail-1", "notes.pdf");
    spyOn(ollamaEmbeddingService, "generateEmbedding").mockResolvedValue([1, 0]);
    spyOn(ollamaChatService, "generateEducationalAnswer").mockResolvedValue({ answer: "ok" });
    const ask = (q: string) => decisionEngineService.handleRAGQuery(q, [], "mail");
    expect((await ask("who is a@b.com")).answer).toBe("ok");
    expect((await ask("sum up @missing")).metadata.error).toBe("Document not found");
    expect((await ask("sum up @notes.pdf")).sources).toHaveLength(1);
  });
});

describe("query stream", () => {
  const events = (text: string) =>
    text
      .split("\n\n")
      .filter(Boolean)
      .map((block) => JSON.parse(block.slice("data: ".length)));

  test("text chunks join to exactly the stored answer", async () => {
    const answer = "one two three four five six seven";
    spyOn(syncRAGPipelineService, "process").mockResolvedValue({
      answer,
      sources: [{ pdfName: "a.pdf", pageNo: 1 }],
      metadata: { layer: "RAG_FULL" } as any,
    });
    const response = await post("/api/query/stream", { query: "q", userId: "st", sessionId: "s" });
    const sent = events(await response.text());
    expect(sent.map((e) => e.type)).toEqual([
      "layer",
      "layer",
      "text",
      "text",
      "text",
      "source",
      "done",
    ]);
    expect(sent.map((e) => e.content ?? "").join("")).toBe(answer);
    const messages = await chatService.getRecentMessages("st", "s");
    expect(messages.map((m) => m.content)).toEqual(["q", answer]);
  });

  test("leaving stops the model calls and stores no answer", async () => {
    mockRag();
    store("chat_gone_s", "gone-1", "a.pdf");
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    spyOn(ollamaEmbeddingService, "generateEmbedding").mockImplementation(async () => {
      started.resolve();
      await release.promise;
      return [1, 0];
    });
    const generate = spyOn(ollamaChatService, "generateWithMaxOutput").mockResolvedValue({
      answer: "late",
    });
    const run = spyOn(syncRAGPipelineService, "process");
    const client = new AbortController();
    const request = post(
      "/api/query/stream",
      { query: "q", userId: "gone", sessionId: "s" },
      client.signal
    )
      .then((r) => r.text())
      .catch(() => "");
    await started.promise;
    client.abort();
    await request;
    const signal = run.mock.calls[0][4]!.signal!;
    while (!signal.aborted) await Bun.sleep(5);
    release.resolve();
    await (run.mock.results[0].value as Promise<unknown>).catch(() => {});

    expect(generate).not.toHaveBeenCalled();
    const messages = await chatService.getRecentMessages("gone", "s");
    expect(messages.map((m) => m.role)).toEqual(["user"]);
  });
});

describe("classification", () => {
  const route = async (query: string) => {
    spyOn(http, "post").mockRejectedValue(new Error("no model"));
    const result = await ollamaChatService.classifyQuery(query, true, []);
    mock.restore();
    return result.type;
  };

  test("questions in Indian languages are not gibberish", async () => {
    for (const query of ["प्रकाश संश्लेषण क्या है?", "ஒளிச்சேர்க்கை என்றால் என்ன?", "কোষ কী"]) {
      expect(await route(query)).toBe("RAG");
    }
    expect(await route("12345 !!")).toBe("SIMPLE");
  });

  test("a word that only starts like a greeting is a question", async () => {
    for (const query of ["history of Mughals", "hydrogen bonds", "byte size"]) {
      expect(await route(query)).toBe("RAG");
    }
    for (const query of ["hi", "hello!", "thanks a lot"]) expect(await route(query)).toBe("GREETING");
  });

  test("a stopped model is an error, not a greeting", async () => {
    spyOn(http, "post").mockRejectedValue(new HttpError("refused", "ECONNREFUSED"));
    await expect(ollamaChatService.handleSimpleQuery("Newton's third law", "en", [])).rejects.toThrow(
      "Ollama is not running"
    );
  });

  test("a tiny token estimate from the router does not cut the answer off", async () => {
    store("tiny", "tiny-1", "a.pdf");
    mockRag();
    spyOn(ollamaChatService, "classifyQuery").mockResolvedValue({
      type: "RAG",
      reason: "",
      estimatedOutputTokens: 30,
    });
    const generate = spyOn(ollamaChatService, "generateWithMaxOutput").mockResolvedValue({ answer: "ok" });
    await syncRAGPipelineService.process("q", [], "tiny");
    expect(generate.mock.calls[0][1]).toBe(RAG_CONSTANTS.MAX_OUT_MIN);
  });
});

describe("a chat deleted while it is answering", () => {
  for (const path of ["/api/query", "/api/query/stream"]) {
    test(path, async () => {
      spyOn(fileStorageService, "deleteSessionFiles").mockResolvedValue();
      spyOn(syncRAGPipelineService, "process").mockImplementation(async () => {
        await chatService.deleteSession("zombie", path);
        return { answer: "late", sources: [], metadata: { layer: "RAG_FULL" } as any };
      });
      await (await post(path, { query: "q", userId: "zombie", sessionId: path })).text();
      expect(await chatService.getAllSessionsForUser("zombie")).toEqual([]);
    });
  }

  test("/api/chats/query", async () => {
    spyOn(fileStorageService, "deleteSessionFiles").mockResolvedValue();
    spyOn(asyncRAGOrchestratorService, "processQuery").mockImplementation(async () => {
      await chatService.deleteSession("zombie", "s");
      return { answer: "late", sources: [], metadata: {} as any };
    });
    await (await post("/api/chats/query", { query: "q", userId: "zombie", sessionId: "s" })).text();
    expect(await chatService.getAllSessionsForUser("zombie")).toEqual([]);
  });
});
