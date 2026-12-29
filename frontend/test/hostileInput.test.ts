import { expect, test } from "bun:test";
import { applyStreamChunks } from "../src/components/AIChat/applyStreamChunks";
import { sanitizeDocx } from "../src/components/viewers/sanitizeDocx";
import { sendStreamingQuery } from "../src/services/chatApi";
import { createAutosaver } from "../src/utils/autosaver";
import { findMentions } from "../src/utils/mentions";
import { ensureStorage } from "../src/utils/safeStorage";
import { readSSE } from "../src/utils/sse";
import type { MessageUI } from "../src/types/chat";

test("a .docx cannot bring script into the page", () => {
  const symbol = { type: "symbol", char: '41;<img src=x onerror="alert(1)">' };
  const plain = { type: "symbol", char: "F041" };
  const shape = { type: "vmlElement", attrs: { width: "1", onload: "alert(1)", href: "javascript:1" } };
  const rels = [
    { targetMode: "External", target: "javascript:alert(1)" },
    { targetMode: "External", target: " JavaScript:alert(1)" },
    { targetMode: "External", target: "https://example.org" },
    { targetMode: "", target: "media/image1.png" },
  ];
  const document: any = { body: { children: [symbol, plain, shape] }, rels };
  document.body.parent = document; // the parsed tree has cycles
  sanitizeDocx(document);
  expect([symbol.char, plain.char]).toEqual(["20", "F041"]);
  expect(shape.attrs as object).toEqual({ width: "1" });
  expect(rels.map((rel) => rel.target)).toEqual(["#", "#", "https://example.org", "media/image1.png"]);
});

test("files with spaces in their names can be mentioned", () => {
  const names = ["notes.pdf", "my science notes.pdf", "a (1).docx"];
  const found = findMentions("see @my science notes.pdf, @a (1).docx and @notes.pdfx or @gone.txt", names);
  expect(found.map((m) => [m.text, m.fileName])).toEqual([
    ["@my science notes.pdf", "my science notes.pdf"],
    ["@a (1).docx", "a (1).docx"],
    ["@notes.pdfx", undefined],
    ["@gone.txt", undefined],
  ]);
  expect(findMentions("@x.txt", [])).toHaveLength(1);
});

const events = (...list: object[]) => list.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");

test("a reply that is cut off, or a server that is gone, is an error and not an answer", async () => {
  const real = globalThis.fetch;
  const reply = (body: string) => (globalThis.fetch = (async () => new Response(body)) as unknown as typeof fetch);
  try {
    reply(events({ type: "layer", layer: "processing" }));
    expect(sendStreamingQuery("u", "s", "q", () => {})).rejects.toThrow("connection was lost");
    reply(events({ type: "text", content: "a" }, { type: "done" }));
    await sendStreamingQuery("u", "s", "q", () => {});
    globalThis.fetch = (async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    expect(sendStreamingQuery("u", "s", "q", () => {})).rejects.toThrow("Cannot reach the MasterG server");
  } finally {
    globalThis.fetch = real;
  }
  const half: MessageUI = { id: "1", role: "assistant", content: "Half", timestamp: new Date() };
  expect(applyStreamChunks(half, [{ type: "error", error: "model gone" } as any]).content).toBe("Half\n\n*Error: model gone*");
});

test("a question carries the class picked on the page", async () => {
  const real = globalThis.fetch;
  let sent: any;
  globalThis.fetch = (async (_: string, init: RequestInit) => {
    sent = JSON.parse(init.body as string);
    return new Response(events({ type: "done" }));
  }) as unknown as typeof fetch;
  try {
    await sendStreamingQuery("u", "s", "q", () => {}, undefined, undefined, "7");
  } finally {
    globalThis.fetch = real;
  }
  expect(sent.grade).toBe("7");
});

test("events survive being split at any byte", async () => {
  const bytes = new TextEncoder().encode('data: {"t":"पानी"}\r\n\r\ndata: {"t":"b"}');
  for (let cut = 1; cut < bytes.length; cut++) {
    const got: unknown[] = [];
    await readSSE(
      new ReadableStream({
        start(c) {
          c.enqueue(bytes.slice(0, cut));
          c.enqueue(bytes.slice(cut));
          c.close();
        },
      }),
      (event) => got.push(event)
    );
    expect(got).toEqual([{ t: "पानी" }, { t: "b" }]);
  }
});

test("the autosaver knows when closing would lose work", async () => {
  let fail = false;
  const saver = createAutosaver<string>(async () => {
    if (fail) throw new Error("down");
  }, 5);
  saver.markSaved("a", "x");
  saver.schedule("a", "x");
  expect(saver.unsaved()).toBe(false);
  saver.schedule("a", "y");
  expect(saver.unsaved()).toBe(true);
  await saver.flush();
  await Bun.sleep(1);
  expect(saver.unsaved()).toBe(false);
  fail = true;
  await saver.saveNow("a", "z").catch(() => {});
  expect(saver.unsaved()).toBe(true);
  fail = false;
  await saver.saveNow("a", "z");
  await Bun.sleep(1);
  expect(saver.unsaved()).toBe(false);
});

test("a browser that blocks storage still gets a working one", () => {
  const blocked = Object.defineProperty({}, "localStorage", {
    configurable: true,
    get() {
      throw new DOMException("denied", "SecurityError");
    },
  }) as { localStorage: Storage };
  ensureStorage(blocked);
  blocked.localStorage.setItem("a", "1");
  expect(blocked.localStorage.getItem("a")).toBe("1");
  expect(blocked.localStorage.getItem("b")).toBeNull();
});
