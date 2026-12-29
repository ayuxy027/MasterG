import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { zip } from "./zip";
import Tesseract from "tesseract.js";
import env from "../src/config/env";
import { db } from "../src/db";
import { Router, serve } from "../src/http";
import { documentService } from "../src/services/document.service";
import { fileStorageService } from "../src/services/fileStorage.service";
import { chunkingService } from "../src/services/chunking.service";
import { chatService } from "../src/services/chat.service";
import { ocrService } from "../src/services/ocr.service";
import { ollamaEmbeddingService } from "../src/services/ollamaEmbedding.service";
import { textExtractorService } from "../src/services/textExtractor.service";
import { vectorDBService } from "../src/services/vectordb.service";
import { countTokens, splitRecursively } from "../src/utils/tokenCounter";
import { extractDocxText, extractPptxSlides } from "../src/utils/office";

const root = mkdtempSync(path.join(tmpdir(), "masterg-docs-"));
const uploadDir = path.join(root, "temp");
const storageDir = path.join(root, "files");
const previous = { upload: env.UPLOAD_DIR, storage: process.env.FILE_STORAGE_DIR };
let server: ReturnType<typeof serve>;
let base: string;

const embed = async (texts: string[]) => texts.map((text) => ({ text, embedding: [1, 0] }));

beforeAll(async () => {
  env.UPLOAD_DIR = uploadDir;
  process.env.FILE_STORAGE_DIR = storageDir;
  const api = new Router()
    .use("/api/upload", (await import("../src/routes/upload.routes")).default)
    .use("/api/browse", (await import("../src/routes/browse.routes")).default)
    .use("/api/files", (await import("../src/routes/files.routes")).default);
  server = serve(api, 0);
  base = `http://localhost:${server.port}/api`;
});

afterAll(() => {
  server.stop(true);
  env.UPLOAD_DIR = previous.upload;
  if (previous.storage === undefined) delete process.env.FILE_STORAGE_DIR;
  else process.env.FILE_STORAGE_DIR = previous.storage;
  rmSync(root, { recursive: true, force: true });
});

async function upload(text: string, userId = "u1", sessionId = "s1") {
  const form = new FormData();
  form.set("userId", userId);
  form.set("sessionId", sessionId);
  form.set("file", new File([text], "notes.txt", { type: "text/plain" }));
  const response = await fetch(`${base}/upload`, { method: "POST", body: form });
  return { status: response.status, body: (await response.json()) as any };
}

const tempFiles = () => readdirSync(uploadDir);
const rows = () => db.query<{ n: number }, []>("SELECT count(*) AS n FROM documents").get()!.n;

describe("splitting", () => {
  const paragraph = (i: number) => `Paragraph ${i}. ` + "Water boils at one hundred degrees. ".repeat(i % 7);
  const text = [
    ...Array.from({ length: 50 }, (_, i) => paragraph(i)),
    "A single very long paragraph. ".repeat(500),
    "x".repeat(20000),
    "नमस्ते दुनिया। ".repeat(400),
    "😀".repeat(3000),
  ].join("\n\n");

  test("loses and repeats nothing, within the limit", () => {
    const chunks = splitRecursively(text, 400);
    expect(chunks.join("")).toBe(text);
    for (const chunk of chunks) expect(countTokens(chunk)).toBeLessThanOrEqual(400);
  });

  test("special token text is ordinary text", () => {
    expect(countTokens("a <|endoftext|> b")).toBeGreaterThan(3);
  });

  test("createChunks keeps every word, even with long overlaps", async () => {
    const hindi = Array.from({ length: 600 }, (_, i) => `शब्द${i}`).join(" ");
    const chunks = await chunkingService.createChunks(hindi, "a.txt", "f", 1);
    const seen = new Set(chunks.flatMap((chunk) => chunk.content.split(/\s+/)));
    expect(seen.size).toBe(600);
  });
});

describe("documents", () => {
  test("metadata, content and scoped delete", async () => {
    documentService.storePages(
      "doc-a",
      "a.pdf",
      [{ pageNumber: 2, content: " two " }, { pageNumber: 1, content: "one" }, { pageNumber: 3, content: "  " }],
      "owner",
      "sess"
    );
    documentService.storePages("doc-b", "b.txt", [{ pageNumber: 1, content: "bee" }], "owner", "sess", "en", "text/plain");

    const info = (await documentService.getFileInfo("doc-a"))!;
    expect(info).toMatchObject({ pageCount: 2, mimeType: "application/pdf", language: undefined });
    expect(info.createdAt).toBeInstanceOf(Date);
    expect(await documentService.getFullContent("doc-a")).toBe("one\n\n--- Page Break ---\n\ntwo");

    await documentService.deleteDocument("doc-a", "intruder", "sess");
    expect(await documentService.getFileInfo("doc-a")).not.toBeNull();
    await documentService.deleteDocument("doc-a", "owner", "sess");
    expect(await documentService.getFileInfo("doc-a")).toBeNull();
    expect(await documentService.getAllPages("doc-a")).toEqual([]);
  });

  test("text pages do not cut surrogate pairs", async () => {
    const file = path.join(root, "emoji.txt");
    await Bun.write(file, "a" + "😀".repeat(2000));
    const { pages, text } = await textExtractorService.extract(file, "text/plain");
    expect(pages.map((p) => p.text).join("")).toBe(text);
    for (const page of pages) expect(page.text.isWellFormed()).toBe(true);
  });

  test("Word text keeps paragraphs, tabs, equations and other scripts", () => {
    const document = zip({
      "word/document.xml":
        '<w:p><w:pPr><w:tabs><w:tab w:val="left"/></w:tabs></w:pPr><w:r><w:t>a &amp; b</w:t><w:tab/><w:t xml:space="preserve"> प्रकाश</w:t></w:r></w:p>' +
        "<w:p><m:r><m:t>x+1</m:t></m:r><mc:Fallback><w:t>old copy</w:t></mc:Fallback></w:p>",
    });
    expect(extractDocxText(document)).toBe("a & b\t प्रकाश\n\nx+1\n\n");
    expect(() => extractDocxText(new ArrayBuffer(0))).toThrow("not a valid Office document");
    expect(() => extractDocxText(zip({ "a.txt": "a" }))).toThrow("not a Word document");
  });

  test("slides become pages, with the notes linked to each", async () => {
    const xml = (text: string) => `<p><a:p ><a:t>${text}</a:t></a:p></p>`;
    const deck = zip({
      "ppt/slides/slide1.xml": xml("See Slide 2"),
      "ppt/slides/slide2.xml": xml("Second"),
      "ppt/slides/_rels/slide1.xml.rels": "<Relationships/>",
      "ppt/slides/_rels/slide2.xml.rels": '<Relationships><Relationship Target="../notesSlides/notesSlide1.xml"/></Relationships>',
      "ppt/notesSlides/notesSlide1.xml": xml("Note for second"),
    });
    expect(extractPptxSlides(deck)).toEqual([
      "See Slide 2",
      "Second\nNote for second",
    ]);
  });
});

describe("HTTP", () => {
  test("upload stores everything, serves it and deletes it with its preview", async () => {
    const model = spyOn(ollamaEmbeddingService, "generateEmbeddings").mockImplementation(embed);
    const { status, body } = await upload("Plants make food from light.");
    model.mockRestore();
    expect(status).toBe(200);
    expect(body).toMatchObject({ success: true, chunksCreated: 1, hasPreviewPdf: false, previewUrl: null });
    expect(tempFiles()).toEqual([]);

    const id = body.fileId as string;
    const q = "userId=u1&sessionId=s1";
    const info = (await (await fetch(`${base}/files/${id}/info?${q}`)).json()) as any;
    expect(info.file).toMatchObject({ fileName: "notes.txt", pageCount: 1 });
    expect(new Date(info.file.uploadedAt).toISOString()).toBe(info.file.uploadedAt);
    expect(await (await fetch(`${base}/files/${id}?${q}`)).text()).toBe("Plants make food from light.");

    await Bun.write(path.join(storageDir, "u1", "s1", `${id}_preview.pdf`), "%PDF");
    expect((await fetch(`${base}/files/${id}/preview?${q}`)).status).toBe(200);
    // A prefix of the id is not the id.
    expect((await fetch(`${base}/files/${id.slice(0, 8)}?${q}`)).status).toBe(404);

    // Someone else cannot delete the rows.
    await fetch(`${base}/browse/files/${id}?userId=u2&sessionId=s1`, { method: "DELETE" });
    expect(await documentService.getFileInfo(id)).not.toBeNull();

    const removed = await fetch(`${base}/browse/files/${id}?${q}`, { method: "DELETE" });
    expect(removed.status).toBe(200);
    expect(await documentService.getFileInfo(id)).toBeNull();
    expect(readdirSync(path.join(storageDir, "u1", "s1"))).toEqual([]);
  });

  test("path traversal is refused", async () => {
    await Bun.write(path.join(root, "secret.txt"), "secret");
    for (const url of [
      `${base}/files/secret?userId=..&sessionId=.`,
      `${base}/files/secret/content?userId=${encodeURIComponent("../..")}&sessionId=x`,
      `${base}/files/${encodeURIComponent("../../secret")}?userId=u1&sessionId=s1`,
      `${base}/files/secret/preview?userId=..&sessionId=..`,
    ]) {
      expect((await fetch(url)).status).toBe(404);
    }
    const { status } = await upload("x", "../../escape", "s1");
    expect(status).toBe(400);
    expect(tempFiles()).toEqual([]);
    expect(fileStorageService.storeFile("id", "nowhere", "..", "s", "a.txt", "text/plain")).rejects.toThrow();
  });

  test("a failed upload leaves no rows, files or temp file", async () => {
    const before = rows();
    const model = spyOn(ollamaEmbeddingService, "generateEmbeddings").mockRejectedValue(new Error("model down"));
    expect(await upload("text", "u3")).toEqual({ status: 500, body: { success: false, error: "model down" } });

    model.mockImplementation(embed);
    const vectors = spyOn(vectorDBService, "storeChunks").mockImplementation((() => {
      throw new Error("disk full");
    }) as any);
    expect((await upload("text", "u3")).status).toBe(500);
    vectors.mockRestore();
    model.mockRestore();

    expect(rows()).toBe(before);
    expect(readdirSync(path.join(storageDir, "u3", "s1"))).toEqual([]);
    expect(tempFiles()).toEqual([]);
  });
});

describe("OCR", () => {
  test("shares one worker, stops it when idle and replaces a failed one", async () => {
    let terminated = 0;
    let broken = false;
    const create = spyOn(Tesseract, "createWorker").mockImplementation((async () => ({
      recognize: async () => {
        if (broken) throw new Error("corrupt");
        return { data: { text: " words " } };
      },
      terminate: async () => void terminated++,
    })) as any);

    ocrService.idleMs = 20;
    expect(await Promise.all([ocrService.extractText("a"), ocrService.extractText("b")])).toEqual(["words", "words"]);
    expect(create).toHaveBeenCalledTimes(1);
    await Bun.sleep(60);
    expect(terminated).toBe(1);

    broken = true;
    expect(ocrService.extractText("c")).rejects.toThrow("corrupt");
    await Bun.sleep(5);
    broken = false;
    expect(await ocrService.extractText("d")).toBe("words");
    expect(create).toHaveBeenCalledTimes(3);
    await ocrService.shutdown();
    create.mockRestore();
    ocrService.idleMs = 60_000;
  });
});

describe("bad uploads", () => {
  async function send(file: File, sessionId: string) {
    const form = new FormData();
    form.set("userId", "bad");
    form.set("sessionId", sessionId);
    form.set("file", file);
    const response = await fetch(`${base}/upload`, { method: "POST", body: form });
    return { status: response.status, body: (await response.json()) as any };
  }
  const stored = (sessionId: string) => {
    try {
      return readdirSync(path.join(storageDir, "bad", sessionId));
    } catch {
      return [];
    }
  };

  test("a file with no text is refused and leaves nothing", async () => {
    const model = spyOn(ollamaEmbeddingService, "generateEmbeddings").mockImplementation(embed);
    for (const content of ["", "  \n\n "]) {
      const { status, body } = await send(new File([content], "a.txt", { type: "text/plain" }), "empty");
      expect(status).toBe(400);
      expect(body.error).toContain("No text");
    }
    model.mockRestore();
    expect(stored("empty")).toEqual([]);
    expect(tempFiles()).toEqual([]);
  });

  test("deleting the chat during an upload leaves nothing behind", async () => {
    const before = rows();
    const model = spyOn(ollamaEmbeddingService, "generateEmbeddings").mockImplementation(async (texts) => {
      await chatService.deleteSession("bad", "gone");
      return embed(texts);
    });
    const { status } = await send(new File(["cells"], "a.txt", { type: "text/plain" }), "gone");
    model.mockRestore();
    expect(status).toBe(409);
    expect(rows()).toBe(before);
    expect(vectorDBService.count("chat_bad_gone")).toBe(0);
    expect(stored("gone")).toEqual([]);
    expect(tempFiles()).toEqual([]);
  });

  test("UTF-16 text is read, and binary data is not indexed as text", async () => {
    const file = path.join(root, "utf16.txt");
    const little = Buffer.from("\uFEFFनमस्ते cells", "utf16le");
    for (const bytes of [little, Buffer.from(little).swap16()]) {
      await Bun.write(file, bytes);
      expect((await textExtractorService.extract(file, "text/plain")).text).toBe("नमस्ते cells");
    }
    await Bun.write(file, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 13]));
    expect(textExtractorService.extract(file, "text/plain")).rejects.toThrow("not a text file");
  });

  test("old or password protected Office files say what to do", async () => {
    const file = path.join(root, "old.doc");
    await Bun.write(file, new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]));
    for (const type of ["application/msword", "application/vnd.ms-powerpoint"]) {
      expect(textExtractorService.extract(file, type)).rejects.toThrow("password");
    }
  });

  test("an impossible character reference does not fail the document", () => {
    const document = zip({ "word/document.xml": "<w:p><w:t>a&#99999999;b &#x41;</w:t></w:p>" });
    expect(extractDocxText(document)).toBe("a&#99999999;b A\n\n");
  });

  test("uncompressed parts count towards the unpacked size limit", () => {
    // Thirty slides that all point at one stored 8 MB part.
    const data = Buffer.alloc(8 * 1024 * 1024, 32);
    const local = Buffer.alloc(30);
    local.write("PK\x03\x04", "latin1");
    const directory = Array.from({ length: 30 }, (_, i) => {
      const name = Buffer.from(`ppt/slides/slide${i + 1}.xml`);
      const entry = Buffer.alloc(46);
      entry.write("PK\x01\x02", "latin1");
      entry.writeUInt32LE(data.length, 20);
      entry.writeUInt16LE(name.length, 28);
      return Buffer.concat([entry, name]);
    });
    const end = Buffer.alloc(22);
    end.write("PK\x05\x06", "latin1");
    end.writeUInt16LE(directory.length, 10);
    end.writeUInt32LE(local.length + data.length, 16);
    const bomb = new Uint8Array(Buffer.concat([local, data, ...directory, end])).buffer;
    expect(() => extractPptxSlides(bomb)).toThrow("too large");
  });

  test("the reason embedding failed reaches the user", async () => {
    const service = ollamaEmbeddingService as any;
    const url = service.baseUrl;
    service.baseUrl = "http://localhost:1";
    const failure = await ollamaEmbeddingService.generateEmbeddings(["a"]).catch((e) => e.message);
    service.baseUrl = url;
    expect(failure).toContain("Ollama is not running");
  });
});
