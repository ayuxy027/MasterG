import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { NLLBService, type NLLBServiceOptions } from "../src/services/nllb.service";
import { SpeechService } from "../src/services/speech.service";
import { PPTConversionService } from "../src/services/pptConversion.service";

const dir = mkdtempSync(path.join(tmpdir(), "masterg-proc-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function script(name: string, body: string): string {
  const file = path.join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

/** Stands in for nllb_server.py. Logs each request it receives. */
const fakeServer = path.join(dir, "server.ts");
writeFileSync(
  fakeServer,
  `import { appendFileSync, existsSync, writeFileSync } from "fs";
for await (const line of console) {
  const { segments, tgt_lang } = JSON.parse(line);
  const text = segments[0];
  appendFileSync(process.env.NLLB_MODEL_PATH + "/requests.log", text + "\\n");
  if (text === "crash") process.exit(1);
  const marker = process.env.NLLB_MODEL_PATH + "/crashed";
  if (text === "crash once" && !existsSync(marker)) {
    writeFileSync(marker, "");
    process.exit(1);
  }
  if (text === "hang") continue;
  await Bun.sleep(20);
  console.log("a library warning on stdout");
  console.log(JSON.stringify(text === "bad" ? { success: false, error: "no" } : { success: true, translated: segments.map((s) => tgt_lang + ":" + s) }));
}`
);

const services: NLLBService[] = [];
afterAll(() => services.forEach((service) => service.stop()));

function nllb(options: NLLBServiceOptions = {}) {
  const modelPath = mkdtempSync(path.join(dir, "model-"));
  for (const file of ["shared_vocabulary.txt", "sentencepiece.bpe.model", "model.bin"]) {
    writeFileSync(path.join(modelPath, file), "");
  }
  const service = new NLLBService({
    python: process.execPath,
    script: fakeServer,
    modelPath,
    ...options,
  });
  services.push(service);
  const sent = () => {
    const log = path.join(modelPath, "requests.log");
    return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  };
  return { service, sent };
}

const hindi = { srcLang: "eng_Latn", tgtLang: "hin_Deva" };

describe("nllb", () => {
  test("does not start without the model directory and says why", async () => {
    const { service } = nllb({ modelPath: path.join(dir, "missing") });
    await expect(service.translate(["a"], hindi)).rejects.toThrow("model not found");
    expect((service as any).server).toBeNull();
  });

  test("starts on the first translation, skips noise and survives a refusal", async () => {
    const { service, sent } = nllb();
    expect((service as any).server).toBeNull();
    const results = await Promise.all([["one", "1"], ["two"]].map((t) => service.translate(t, hindi)));
    expect(results).toEqual([["hin_Deva:one", "hin_Deva:1"], ["hin_Deva:two"]]);
    expect(sent()).toEqual(["one", "two"]);
    await expect(service.translate(["bad"], hindi)).rejects.toThrow("no");
    expect(await service.translate(["three"], hindi)).toEqual(["hin_Deva:three"]);
  });

  test("an abandoned request that is still queued is never sent", async () => {
    const { service, sent } = nllb();
    const gone = new AbortController();
    const first = service.translate(["first"], hindi);
    const dropped = service.translate(["dropped"], { ...hindi, signal: gone.signal });
    const last = service.translate(["last"], hindi);
    gone.abort(new Error("client left"));
    await expect(dropped).rejects.toThrow("client left");
    await Promise.all([first, last]);
    expect(sent()).toEqual(["first", "last"]);
  });

  test("a request whose process dies is tried once more in a new one", async () => {
    const { service, sent } = nllb({ backoffMs: 50 });
    const calls = [service.translate(["crash once"], hindi), service.translate(["next"], hindi)];
    expect(await Promise.all(calls)).toEqual([["hin_Deva:crash once"], ["hin_Deva:next"]]);
    expect(sent()).toEqual(["crash once", "crash once", "next"]);
  });

  test("a request that always kills the process fails alone", async () => {
    const { service, sent } = nllb({ backoffMs: 50 });
    const calls = [service.translate(["crash"], hindi), service.translate(["next"], hindi)];
    await expect(calls[0]).rejects.toThrow("exited");
    expect(await calls[1]).toEqual(["hin_Deva:next"]);
    expect(sent()).toEqual(["crash", "crash", "next"]);
  });

  test("a short wait after a failure is waited out, a long one is refused", async () => {
    const short = nllb({ backoffMs: 100 }).service;
    await expect(short.translate(["crash"], hindi)).rejects.toThrow("exited");
    expect(await short.translate(["again"], hindi)).toEqual(["hin_Deva:again"]);

    const long = nllb({ backoffMs: 100, maxWaitMs: 150 }).service;
    const calls = [long.translate(["crash"], hindi), long.translate(["next"], hindi)];
    await expect(calls[0]).rejects.toThrow("exited");
    // Two deaths in a row make the delay 200 ms.
    await expect(calls[1]).rejects.toThrow("retry in");
  });

  test("a download that was cut off counts as missing", async () => {
    const modelPath = mkdtempSync(path.join(dir, "partial-"));
    writeFileSync(path.join(modelPath, "model.bin.part"), "");
    const { service } = nllb({ modelPath });
    expect(service.state).toBe("missing");
    await expect(service.translate(["a"], hindi)).rejects.toThrow("setup_models.py");
  });

  test("half an emoji does not reach the process", async () => {
    const { service } = nllb();
    expect(await service.translate(["a \ud83c b"], hindi)).toEqual(["hin_Deva:a \ufffd b"]);
  });

  test("a process that dies while being written to fails the call, not the server", async () => {
    const { service } = nllb({ python: "/bin/sh", script: script("dies.sh", "sleep 0.2; exit 1") });
    // Larger than a pipe buffer, so the write is still pending when the process goes.
    await expect(service.translate(["x".repeat(5_000_000)], hindi)).rejects.toThrow("exited");
    await Bun.sleep(100);
  });

  test("a hung process is killed after the timeout", async () => {
    const { service, sent } = nllb({ timeoutMs: 1000 });
    await expect(service.translate(["hang"], hindi)).rejects.toThrow("exited");
    // Not tried again: it would only hang for as long once more.
    expect(sent()).toEqual(["hang"]);
  });

  test("stop fails pending calls and prevents a restart", async () => {
    const { service } = nllb();
    const pending = service.translate(["hang"], hindi);
    service.stop();
    await expect(pending).rejects.toThrow("stopped");
    await expect(service.translate(["x"], hindi)).rejects.toThrow("stopped");
  });
});

// The model and the tokenizer are stand-ins: the tokenizer splits at spaces, and the
// model answers with what it was given, an unknown token and the Indic look-alike of ":".
const modelCheck = `
import sys, types
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
seen = []
class Pieces:
  def encode(self, texts, out_type): return [t.split() for t in texts]
  def decode(self, tokens): return " ".join("??" if t == "<unk>" else t for t in tokens)
class Translator:
  def translate_batch(self, sources, **options):
    seen.extend(" ".join(s[1:-1]) for s in sources)
    return [types.SimpleNamespace(hypotheses=[["hin_Deva", "<unk>", *s[1:-1][:-1], s[-2].replace(":", chr(0x903))]]) for s in sources]
sys.modules["ctranslate2"] = types.ModuleType("ctranslate2")
sys.modules["sentencepiece"] = types.ModuleType("sentencepiece")
import threading
from nllb_model import NLLB
model = NLLB.__new__(NLLB)
model.device, model.languages, model.lock = "cpu", {"eng_Latn", "hin_Deva"}, threading.Lock()
model.pieces, model.translator = Pieces(), Translator()
out = list(model.translate([chr(0x201c) + "Sun" + chr(0x2019) + "s" + chr(0x201d) + " energy:"], "eng_Latn", "hin_Deva"))
assert seen == ['"Sun' + "'" + 's" energy:'], seen
assert out == [(0, '"Sun' + "'" + 's" energy:')], out
`;

test.skipIf(!Bun.which("python3"))("the model is given signs it knows and never shows an unknown one", () => {
  const proxy = path.resolve(import.meta.dir, "../proxy");
  const run = Bun.spawnSync(["python3", "-I", "-c", modelCheck, proxy]);
  expect(run.stderr.toString()).toBe("");
  expect(run.exitCode).toBe(0);
});

describe("speech", () => {
  const model = script("model.bin", "");
  // Writes <input>.txt like whisper-cli -otxt. The input is the 4th argument.
  const whisper = script("whisper-cli", 'echo " heard $(cat "$4") " > "$4.txt"');
  const temp = path.join(dir, "speech");
  const make = (options = {}) =>
    new SpeechService({ whisperPath: whisper, modelPath: model, tempDir: temp, ...options });

  test("concurrent uploads in the same millisecond keep their own audio", async () => {
    const service = make();
    const results = await Promise.all(
      ["a", "b", "c"].map((audio) => service.transcribeBuffer(Buffer.from(audio), "audio/wav"))
    );
    expect(results.map((r) => r.text)).toEqual(["heard a", "heard b", "heard c"]);
    expect(readdirSync(temp)).toEqual([]);
  });

  test("converts other formats with ffmpeg without a shell", async () => {
    // Copies the -i argument to the last argument.
    const ffmpeg = script("ffmpeg", 'in="$4"; for last; do :; done; cp "$in" "$last"');
    const result = await make({ ffmpegPath: ffmpeg }).transcribeBuffer(Buffer.from("w"), "audio/webm");
    expect(result.text).toBe("heard w");
    expect(readdirSync(temp)).toEqual([]);
  });

  test("kills a hung or abandoned run and removes its files", async () => {
    const hung = script("hung", "exec sleep 30");
    await expect(
      make({ whisperPath: hung, timeoutMs: 200 }).transcribeBuffer(Buffer.from("a"), "audio/wav")
    ).rejects.toThrow("timed out");

    const gone = new AbortController();
    setTimeout(() => gone.abort(new Error("client left")), 100);
    await expect(
      make({ whisperPath: hung }).transcribeBuffer(Buffer.from("a"), "audio/wav", gone.signal)
    ).rejects.toThrow("client left");
    expect(readdirSync(temp)).toEqual([]);
  });
});

describe("ppt preview", () => {
  // Arguments: --headless --convert-to pdf --outdir <dir> <input>
  const soffice = script("soffice", 'sleep 0.05; cat "$6" > "$5/$(basename "${6%.*}").pdf"');

  test("converts queued files into <fileId>_preview.pdf and leaves other PDFs alone", async () => {
    const out = mkdtempSync(path.join(dir, "session-"));
    writeFileSync(path.join(out, "deck.pdf"), "someone else's");
    writeFileSync(path.join(out, "deck.pptx"), "slides");
    const service = new PPTConversionService(soffice);
    const results = await Promise.all(
      ["x", "y"].map((id) => service.convertAndStore(path.join(out, "deck.pptx"), id, out))
    );
    expect(results.map((r) => r.pdfPath)).toEqual(
      ["x", "y"].map((id) => path.join(out, `${id}_preview.pdf`))
    );
    expect(readdirSync(out).sort()).toEqual(["deck.pdf", "deck.pptx", "x_preview.pdf", "y_preview.pdf"]);
    expect(readFileSync(path.join(out, "deck.pdf"), "utf8")).toBe("someone else's");
  });

  test("a hung conversion is killed with its children", async () => {
    const out = mkdtempSync(path.join(dir, "session-"));
    const hung = script("hung-soffice", `sleep 30 & echo $! > "${out}/child.pid"; wait`);
    const result = await new PPTConversionService(hung, 300).convertAndStore("deck.pptx", "z", out);
    expect(result.pdfPath).toBeNull();
    const pid = Number(readFileSync(path.join(out, "child.pid"), "utf8"));
    await Bun.sleep(100);
    // Gone, or a zombie waiting to be reaped.
    const stat = await Bun.file(`/proc/${pid}/stat`).text().catch(() => "");
    expect(stat === "" || / Z /.test(stat)).toBe(true);
    expect(readdirSync(out)).toEqual(["child.pid"]);
  });
});
