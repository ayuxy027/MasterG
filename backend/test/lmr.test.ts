import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";

process.env.NLLB_ENABLED = "false"; // never start the Python process

const { env } = await import("../src/config/env");
const { serve } = await import("../src/http");
const { db } = await import("../src/db");
const router = (await import("../src/routes/lmr.routes")).default;
const { lmrService } = await import("../src/services/lmr.service");
const { documentService } = await import("../src/services/document.service");
const { ollamaChatService } = await import("../src/services/ollamaChat.service");
const { translationService } = await import("../src/services/translation.service");
const { uploadController } = await import("../src/controllers/upload.controller");

const uploadDir = mkdtempSync(path.join(tmpdir(), "masterg-lmr-"));
const previousDir = env.UPLOAD_DIR;
env.UPLOAD_DIR = uploadDir;
const server = serve(router, 0);
afterAll(() => {
  server.stop(true);
  env.UPLOAD_DIR = previousDir;
  rmSync(uploadDir, { recursive: true, force: true });
});

const summary = {
  introduction: "Intro.",
  summaryPoints: ["a[0][1] is True, None, False"],
  conclusion: "End.",
  keyTopics: [{ name: "Cells", description: "Units of life" }],
  importantConcepts: [{ name: "Osmosis", points: ["Water moves"] }],
};
const questions = [{ question: "Q?", answer: "A.", subject: "Bio", difficulty: "Easy" }];
const quiz = [{ question: "M?", options: ["a", "b", "c", "d"], correctAnswer: "2", explanation: "c" }];
const notes = [{ topic: "T", keyPoints: ["k"], quickFacts: ["f"], mnemonics: ["m"] }];

let prompts: string[] = [];
let running = 0;
let peak = 0;
let reply = (prompt: string): string => {
  if (prompt.startsWith("You are an expert content analyzer")) return '{"mainTopics":["x"]}';
  if (prompt.includes("LAST-MINUTE REVISION content")) return JSON.stringify(summary);
  if (prompt.includes("exam question creator")) return JSON.stringify(questions);
  if (prompt.includes("multiple-choice questions")) return JSON.stringify(quiz);
  return JSON.stringify(notes);
};
const defaultReply = reply;

const model = spyOn(ollamaChatService, "generateWithMaxOutput").mockImplementation(
  async (prompt: string) => {
    prompts.push(prompt);
    peak = Math.max(peak, ++running);
    await Bun.sleep(5);
    running--;
    return { answer: reply(prompt) };
  }
);
const pages = spyOn(documentService, "getAllPages").mockImplementation(async () => [
  { pageNumber: 1, content: "Cells are the units of life." },
]);

const call = async (path: string, body?: unknown, method = body ? "POST" : "GET") => {
  const res = await fetch(new URL(path, server.url), {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: (await res.json()) as any };
};

/** Upload through the route so the history row is written the real way. */
async function upload(fileId: string, userId = "u1") {
  const spy = spyOn(uploadController, "uploadFile").mockImplementation(async (_req, res) => {
    res.json({ success: true, fileId, fileName: "bio.pdf" });
  });
  const form = new FormData();
  form.append("file", new File(["x"], "bio.pdf", { type: "application/pdf" }));
  form.append("userId", userId);
  await fetch(new URL("/upload", server.url), { method: "POST", body: form });
  spy.mockRestore();
}

beforeEach(() => {
  db.run("DELETE FROM lmr_history");
  prompts = [];
  peak = 0;
  reply = defaultReply;
  model.mockClear();
  pages.mockClear();
});

describe("history and cache", () => {
  test("upload, generate, list and delete keep the response shape", async () => {
    await upload("f1");
    const first = await call("/generate/summary", { fileId: "f1", language: "en" });
    expect(first.status).toBe(200);
    // JSON valid as written is not rewritten by the repair step
    expect(first.json.data.summaryPoints).toEqual(summary.summaryPoints);

    const [entry] = (await call("/history?userId=u1")).json.data;
    expect(entry).toMatchObject({
      fileId: "f1",
      fileName: "bio.pdf",
      userId: "u1",
      language: "en",
      tone: "professional",
      hasSummary: true,
      hasQuiz: false,
      questions: [],
    });
    expect(new Date(entry.createdAt).toISOString()).toBe(entry.createdAt);

    expect((await call(`/history/${entry._id}`, undefined, "DELETE")).status).toBe(200);
    expect((await call(`/history/${entry._id}`, undefined, "DELETE")).status).toBe(404);
  });

  test("a second request is served from the cache, by code or by name", async () => {
    await upload("f1");
    await call("/generate/questions", { fileId: "f1", language: "en" });
    model.mockClear();
    const again = await call("/generate/questions", { fileId: "f1" }); // defaults to "english"
    expect(again.json.data).toHaveLength(1);
    expect(model).not.toHaveBeenCalled();
    expect(prompts[0]).toContain("in English");
  });

  test("changing the language of one part does not relabel the others", async () => {
    await upload("f1");
    await call("/generate/questions", { fileId: "f1", language: "en" });
    await call("/generate/summary", { fileId: "f1", language: "hi" });
    model.mockClear();
    await call("/generate/questions", { fileId: "f1", language: "hi" });
    expect(model).toHaveBeenCalled(); // the English questions are not Hindi ones
  });
});

describe("all content", () => {
  test("runs two generations at a time, reads the document once and saves", async () => {
    await upload("f1");
    const res = await call("/generate/all", { fileId: "f1", language: "en" });
    expect(res.status).toBe(200);
    expect(res.json.data.quiz[0].correctAnswer).toBe(2);
    expect(peak).toBe(2);
    expect(pages).toHaveBeenCalledTimes(1);
    expect(model).toHaveBeenCalledTimes(8);
  });

  test("a model failure is an error, is not retried and caches nothing", async () => {
    await upload("f1");
    reply = () => {
      throw new Error("Ollama is not running.");
    };
    const res = await call("/generate/summary", { fileId: "f1" });
    expect(res.status).toBe(500);
    expect(res.json.error).toContain("Ollama is not running");
    expect(model).toHaveBeenCalledTimes(1);
    expect((await call("/history?userId=u1")).json.data[0].hasSummary).toBe(false);
  });

  test("an aborted request stops before the next model call", async () => {
    const controller = new AbortController();
    reply = (prompt) => {
      controller.abort();
      return defaultReply(prompt);
    };
    await expect(
      lmrService.generateSummary("f1", "en", "professional", controller.signal)
    ).rejects.toThrow();
    expect(model).toHaveBeenCalledTimes(1);
  });
});

test("truncated JSON is closed in nesting order", async () => {
  reply = (prompt) =>
    prompt.startsWith("You are an expert content analyzer")
      ? "{}"
      : '[{"question":"one","correctAnswer":0,"options":["a","z"]},{"question":"two","correctAnswer":1,"options":["a","b';
  const result = await lmrService.generateQuiz("f1", "en", 2);
  expect(result.map((q) => q.question)).toEqual(["one", "two"]);
  expect(result[1].options).toEqual(["a", "b"]);
});

test("translation sends one string at a time, once each, and stops on abort", async () => {
  const enabled = env.NLLB_ENABLED;
  env.NLLB_ENABLED = true;
  const sent: string[] = [];
  let active = 0;
  let most = 0;
  const spy = spyOn(translationService, "translate").mockImplementation(async (text: string) => {
    sent.push(text);
    most = Math.max(most, ++active);
    await Bun.sleep(1);
    active--;
    return `hi:${text}`;
  });
  const content = {
    questions: [1, 2].map((id) => ({ ...questions[0], id, difficulty: "Easy" as const })),
  };

  const out = await lmrService.translateContent(content, "hi");
  expect(out.questions![1].subject).toBe("hi:Bio");
  expect(sent).toHaveLength(3);
  expect(most).toBe(1);

  const controller = new AbortController();
  sent.length = 0;
  spy.mockImplementation(async (text: string) => {
    sent.push(text);
    controller.abort();
    return text;
  });
  await expect(lmrService.translateContent(content, "hi", controller.signal)).rejects.toThrow();
  expect(sent).toHaveLength(1);

  // English is never passed off as the translation, and one failure is enough to stop.
  sent.length = 0;
  spy.mockImplementation(async (text: string) => {
    sent.push(text);
    throw new Error("NLLB is not installed");
  });
  await expect(lmrService.translateContent(content, "hi")).rejects.toThrow("not installed");
  await Bun.sleep(5);
  expect(sent).toHaveLength(1);
  spy.mockRestore();
  env.NLLB_ENABLED = enabled;
});

describe("badly shaped model JSON", () => {
  const answer = (json: unknown) => {
    reply = (prompt) =>
      prompt.startsWith("You are an expert content analyzer")
        ? '{"mainTopics":"cells","keyFacts":"one fact","importantConcepts":{}}'
        : JSON.stringify(json);
  };

  test("quiz answers given as letters or text are understood, unusable ones dropped", async () => {
    const options = ["red", "green", "blue", "black"];
    answer([
      null,
      "junk",
      { question: "letter", options, correctAnswer: "C" },
      { question: "text", options, correctAnswer: "green" },
      { question: "out of range", options, correctAnswer: 4 },
      { question: "no options", correctAnswer: 0 },
      { question: "object options", options: [{ text: "x" }, { text: "y" }], correctAnswer: 1 },
    ]);
    const result = await lmrService.generateQuiz("f1", "en", 2);
    expect(result.map((q) => [q.id, q.question, q.correctAnswer])).toEqual([
      [1, "letter", 2],
      [2, "text", 1],
      [3, "object options", 1],
    ]);
    expect(result[2].options).toEqual(["x", "y"]);
  });

  test("a reply with nothing usable is retried, then an error", async () => {
    for (const json of [[null, { nothing: 1 }], {}]) {
      answer(json);
      model.mockClear();
      await expect(lmrService.generateQuiz("f1", "en", 2)).rejects.toThrow("after 3 attempts");
      await expect(lmrService.generateQuestions("f1", "en", 2)).rejects.toThrow("after 3 attempts");
      await expect(lmrService.generateRecallNotes("f1", "en")).rejects.toThrow("after 3 attempts");
      await expect(lmrService.generateSummary("f1", "en")).rejects.toThrow("after 3 attempts");
    }
  });

  test("questions, notes and summaries only ever hold text", async () => {
    answer([{ question: { text: "Q" }, answer: ["A", "B"] }, null]);
    expect(await lmrService.generateQuestions("f1", "en", 2)).toMatchObject([{ id: 1, question: "Q", answer: "A B" }]);
    answer([null, { topic: "T", keyPoints: "only one" }]);
    expect(await lmrService.generateRecallNotes("f1", "en")).toMatchObject([{ topic: "T", keyPoints: ["only one"] }]);
    answer({ introduction: { text: "In" }, summaryPoints: "one point", keyTopics: {}, importantConcepts: [null, { name: "N", points: "p" }] });
    expect(await lmrService.generateSummary("f1", "en")).toMatchObject({
      introduction: "In",
      summaryPoints: ["one point"],
      keyTopics: [],
      importantConcepts: [{ name: "N", points: ["p"] }],
    });
  });
});
