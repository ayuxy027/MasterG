import { afterAll, beforeAll, describe, expect, mock, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "fs";
import net from "net";
import { tmpdir } from "os";
import path from "path";
import env from "../src/config/env";
import { Router, serve } from "../src/http";
import { uploadSingle } from "../src/http/upload";
import boardRoutes from "../src/routes/board.routes";
import filesRoutes from "../src/routes/files.routes";
import posterRoutes from "../src/routes/poster.routes";
import { documentService } from "../src/services/document.service";
import { fileStorageService } from "../src/services/fileStorage.service";
import { SpeechService } from "../src/services/speech.service";

const dir = mkdtempSync(path.join(tmpdir(), "masterg-server-"));
const uploads = path.join(dir, "uploads");
const previousStorage = process.env.FILE_STORAGE_DIR;
let server: ReturnType<typeof serve>;
let base: string;

beforeAll(() => {
  process.env.FILE_STORAGE_DIR = path.join(dir, "files");
  const router = new Router();
  router.use("/api/files", filesRoutes);
  router.use("/api/board", boardRoutes);
  router.use("/api/posters", posterRoutes);
  const upload = uploadSingle({
    field: "file",
    maxBytes: 1000,
    allowedTypes: ["text/plain"],
    rejectMessage: () => "no",
    dir: uploads,
  });
  router.post("/upload", upload, (req, res) => res.json(req.file));
  router.get("/broken", () => {
    new Database(":memory:").run("SELECT * FROM secret_table");
  });
  router.post("/slow", async (_req, res) => {
    await Bun.sleep(9000);
    res.json({ done: true });
  });
  server = serve(router, 0, 4);
  base = `http://localhost:${server.port}`;
});
afterAll(async () => {
  await server.stop(true);
  rmSync(dir, { recursive: true, force: true });
  if (previousStorage === undefined) delete process.env.FILE_STORAGE_DIR;
  else process.env.FILE_STORAGE_DIR = previousStorage;
});

const post = async (url: string, body: BodyInit, headers?: Record<string, string>) => {
  const res = await fetch(base + url, { method: "POST", body, headers });
  return { status: res.status, body: (await res.json()) as any };
};
const form = (name: string) => {
  const data = new FormData();
  data.append("file", new File(["hi"], name, { type: "text/plain" }));
  return data;
};

test("keys from .env or the shell do not reach tests", () => {
  expect([env.GROQ_API_KEY, env.REMOTE_GPU_URL, env.REMOTE_GPU_KEY, env.REMOTE_GPU_SECRET]).toEqual(
    ["", "", "", ""]
  );
});

describe("errors", () => {
  test("an over-long id is not found, without showing the storage path", async () => {
    const long = "a".repeat(400);
    for (const url of [
      `/api/files/x/content?userId=${long}&sessionId=s`,
      `/api/files/${long}?userId=u&sessionId=s`,
    ]) {
      const res = await fetch(base + url);
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain(dir);
    }
  });

  test("database errors keep table names to themselves", async () => {
    spyOn(console, "error").mockImplementation(() => {});
    const res = await fetch(`${base}/broken`);
    expect(await res.json()).toEqual({ success: false, error: "Internal server error" });
    mock.restore();
  });

  test("a broken multipart body is the caller's mistake", async () => {
    for (const type of ["multipart/form-data; boundary=zz", "multipart/form-data"]) {
      const { status, body } = await post("/upload", "garbage", { "Content-Type": type });
      expect([status, body.error]).toEqual([400, "Invalid form data"]);
    }
  });

  test("a prompt or category that is not text is rejected", async () => {
    const json = { "Content-Type": "application/json" };
    expect((await post("/api/board/generate", '{"prompt":5}', json)).status).toBe(400);
    expect((await post("/api/posters/generate", '{"query":"a","category":5}', json)).status).toBe(400);
  });

  test("missing speech tools are reported without server paths", async () => {
    spyOn(console, "error").mockImplementation(() => {});
    const service = new SpeechService({ whisperPath: path.join(dir, "none") });
    const error = await service.transcribeBuffer(Buffer.from("a"), "audio/wav").catch((e) => e);
    expect(error.message).toContain("Whisper CLI not found");
    expect(error.message).not.toContain(dir);
    mock.restore();
  });
});

describe("uploaded files", () => {
  test("an absurd extension is dropped, not fatal", async () => {
    for (const name of ["a." + "x".repeat(400), "a.t%00x"]) {
      const { status, body } = await post("/upload", form(name));
      expect(status).toBe(200);
      expect(path.extname(body.path)).toBe("");
    }
    const temp = path.join(dir, "temp");
    await Bun.write(temp, "x");
    const stored = await fileStorageService.storeFile(
      "id1", temp, "u", "s", "a." + "x".repeat(400), "text/plain"
    );
    expect(stored.fileName).toBe("id1");
  });

  test("a failed write leaves no half file behind", async () => {
    const before = existsSync(uploads) ? readdirSync(uploads).length : 0;
    const write = Bun.write;
    spyOn(console, "error").mockImplementation(() => {});
    spyOn(Bun, "write").mockImplementation((async (target: any) => {
      await write(target, "half");
      throw Object.assign(new Error(`ENOSPC: ${target}`), { code: "ENOSPC", syscall: "write" });
    }) as any);
    const { body } = await post("/upload", form("a.txt"));
    mock.restore();
    expect(body.error).toBe("The server's disk is full");
    expect(readdirSync(uploads)).toHaveLength(before);
  });

  test("text files declare UTF-8 and keep their Hindi name", async () => {
    await Bun.write(path.join(dir, "files/u/s/f1.txt"), "नमस्ते");
    spyOn(documentService, "getFileInfo").mockResolvedValue({
      userId: "u",
      sessionId: "s",
      mimeType: "text/plain",
      fileName: "पाठ (1).txt",
    } as any);
    const res = await fetch(`${base}/api/files/f1?userId=u&sessionId=s`);
    mock.restore();
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    const encoded = res.headers.get("content-disposition")!.split("filename*=UTF-8''")[1];
    expect(decodeURIComponent(encoded)).toBe("पाठ (1).txt");
    expect(await res.text()).toBe("नमस्ते");
  });
});

describe("slow clients", () => {
  test("a body that stops arriving is dropped", async () => {
    spyOn(console, "error").mockImplementation(() => {});
    const closed = Promise.withResolvers<void>();
    const socket = net.connect(server.port!, "localhost", () =>
      socket.write(
        "POST /slow HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"
      )
    );
    socket.on("data", () => {});
    socket.on("close", () => closed.resolve());
    await closed.promise;
    await Bun.sleep(20);
    mock.restore();
  }, 15000);

  test("a handler may still be silent for longer than the idle timeout", async () => {
    const { body } = await post("/slow", "{}", { "Content-Type": "application/json" });
    expect(body).toEqual({ done: true });
  }, 15000);
});

test("opening a locked database waits for the lock", async () => {
  const file = path.join(dir, "locked.db");
  const hold = `
    const { Database } = require("bun:sqlite");
    const db = new Database(process.argv[1], { create: true });
    db.run("CREATE TABLE t (x)");
    db.run("BEGIN EXCLUSIVE");
    console.log("locked");
    setTimeout(() => db.run("COMMIT"), 700);`;
  const holder = Bun.spawn([process.execPath, "-e", hold, file], { stdout: "pipe" });
  await holder.stdout.getReader().read();
  const open = Bun.spawn(
    [process.execPath, "-e", `await import(${JSON.stringify(path.join(import.meta.dir, "../src/db"))})`],
    { env: { ...process.env, MASTERG_DB_PATH: file }, stderr: "ignore" }
  );
  expect(await open.exited).toBe(0);
  await holder.exited;
});
