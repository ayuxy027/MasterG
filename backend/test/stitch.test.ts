import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { serve } from "../src/http";
import routes from "../src/routes/stitch.routes";
import { GroqService, groqService } from "../src/services/groq.service";
import { languageService } from "../src/services/language.service";
import { nllbService } from "../src/services/nllb.service";
import { cloudOllamaService, ollamaService } from "../src/services/ollama.service";
import { RemoteGpuService, remoteGpuService } from "../src/services/remoteGpu.service";
import { TranslationService, translationService } from "../src/services/translation.service";

const hindi = { srcLang: "eng_Latn", tgtLang: "hin_Deva" };

describe("translation", () => {
  let sent: string[][];
  let reply: (text: string) => string;
  const local = {
    translate: async (segments: string[], { signal }: { signal?: AbortSignal } = {}) => {
      signal?.throwIfAborted();
      sent.push(segments);
      return segments.map(reply);
    },
  };
  const cloud = {
    url: "http://gpu",
    async *translate(segments: string[]) {
      // Batches finish out of order.
      for (let i = segments.length - 1; i >= 0; i--) yield [{ index: i, translated: reply(segments[i]) }];
    },
  };
  const make = (cacheChars?: number) => new TranslationService(local as any, cloud as any, cacheChars);
  beforeEach(() => {
    sent = [];
    reply = (text) => text.toUpperCase();
  });

  test("fills in the document, first sentence first, on either machine", async () => {
    const lesson = `# Light\n\n${Array.from({ length: 12 }, (_, i) => `- Point ${"abcdefghijkl"[i]} is $x_${i}$ here.`).join("\n")}`;
    const seen = [];
    for await (const progress of make().stream(lesson, hindi)) seen.push(progress);
    expect(sent.map((batch) => batch.length)).toEqual([1, 8, 4]);
    expect(seen[0]).toMatchObject({ done: 1, total: 13 });
    expect(seen[0].text).toStartWith("# LIGHT\n\n- Point a is $x_0$ here.");
    expect(seen.at(-1)).toMatchObject({ done: 13, total: 13 });
    const result = seen.at(-1)!.text;
    expect(result).toContain("- POINT L IS $x_11$ HERE.");
    expect(await make().translate(lesson, { ...hindi, mode: "cloud" })).toBe(result);
  });

  test("a changed lesson sends only its new sentences; repeats are sent once", async () => {
    const service = make();
    await service.translate("One is here. Two is here. One is here.", hindi);
    expect(sent.flat()).toEqual(["One is here.", "Two is here."]);
    sent = [];
    expect(await service.translate("One is here. Three is here.", hindi)).toBe("ONE IS HERE. THREE IS HERE.");
    expect(sent.flat()).toEqual(["Three is here."]);
    await service.translate("One is here.", { ...hindi, tgtLang: "tam_Taml" });
    expect(sent.flat()).toEqual(["Three is here.", "One is here."]);
  });

  test("a formula the model lost comes back, and an empty answer keeps the original", async () => {
    reply = (text) => (text === "Skip me please." ? "" : text.replace(/\[\d+\]/g, "").toUpperCase());
    expect(await make().translate("The area is $a^2$ in total. Skip me please.", hindi)).toBe(
      "THE AREA IS $a^2$ IN TOTAL. Skip me please."
    );
  });

  test("the cache has a limit, and an abandoned call stops", async () => {
    const small = make(50);
    for (const text of ["Aa bb.", "Cc dd.", "Aa bb."]) await small.translate(text, hindi);
    expect(sent.flat()).toEqual(["Aa bb.", "Cc dd.", "Aa bb."]);
    const controller = new AbortController();
    reply = (text) => (controller.abort(new Error("left")), text);
    const long = Array.from({ length: 30 }, (_, i) => `Word ${"x".repeat(i + 2)}.`).join(" ");
    await expect(make().translate(long, { ...hindi, signal: controller.signal })).rejects.toThrow("left");
    expect(sent.at(-1)).toHaveLength(1);
  });

  test("a language the model does not know is an error, not English", () => {
    expect(() => languageService.toNLLBCode("brx" as any)).toThrow("does not know");
    expect(() => languageService.toNLLBCode("constructor" as any)).toThrow("does not know");
    expect(languageService.toNLLBCode("sat")).toBe("sat_Beng");
  });
});

describe("cloud GPU", () => {
  let lastPrompt = "";
  let healthCalls = 0;
  let coldAnswers = 0;
  let cancelled = 0;
  const gpu = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.headers.get("modal-key") !== "k" || req.headers.get("modal-secret") !== "s") {
        return new Response("no", { status: 401 });
      }
      const { pathname } = new URL(req.url);
      if (pathname === "/health") {
        healthCalls++;
        await Bun.sleep(20);
        return coldAnswers-- > 0 ? new Response("", { status: 503 }) : Response.json({ ready: true });
      }
      const body = await req.json();
      if (pathname === "/translate") {
        const lines = body.segments.map((text: string, index: number) => ({ index, translated: `${body.tgt_lang}:${text}` }));
        if (body.segments[0].includes("Cut")) lines.length = 1;
        else lines.push({ done: true });
        return new Response(lines.map((line: object) => JSON.stringify(line) + "\n").join(""));
      }
      if (body.prompt.includes("Endless")) {
        return new Response(
          new ReadableStream({
            async pull(controller) {
              controller.enqueue(new TextEncoder().encode('{"response":"a "}\n'));
              await Bun.sleep(5);
            },
            cancel: () => void cancelled++,
          })
        );
      }
      lastPrompt = body.prompt;
      return new Response(`{"response":"think:${body.think} "}\n{"response":"${body.model}"}\n{"done":true}\n`);
    },
  });
  const url = gpu.url.origin;
  const make = (options = {}) => new RemoteGpuService({ url, key: "k", secret: "s", ...options });
  const app = serve(routes, 0);
  afterAll(() => {
    app.stop(true);
    gpu.stop(true);
  });
  beforeEach(() => {
    healthCalls = coldAnswers = cancelled = 0;
    const fresh = make();
    Object.assign(remoteGpuService, fresh, { lastUsed: -Infinity, failure: null, starting: null });
    Object.assign(groqService, { key: "", failure: null }); // A key in .env must not reach the tests.
    Object.assign(cloudOllamaService, { baseUrl: url, headers: fresh.headers });
  });

  const post = (path: string, body: object, signal?: AbortSignal) =>
    fetch(new URL(path, app.url), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "cloud", ...body }),
      signal,
    });
  const events = async (response: Response) =>
    (await response.text()).trim().split("\n\n").map((event) => JSON.parse(event.slice(6)));

  test("starts once for everyone, waits while it is cold, then goes back to sleep", async () => {
    coldAnswers = 1;
    const service = make({ idleMs: 100 });
    expect(service.state).toBe("asleep");
    const left = new AbortController();
    const gone = service.start(left.signal);
    const both = Promise.all([service.start(), service.start()]);
    expect(service.state).toBe("starting");
    left.abort(new Error("left"));
    await expect(gone).rejects.toThrow("left");
    await both;
    expect(healthCalls).toBe(2);
    expect(service.state).toBe("ready");
    await Bun.sleep(100);
    expect(service.state).toBe("asleep");
  });

  test("a wrong key and a missing URL say what to fix, and can be retried", async () => {
    const wrong = make({ key: "x" });
    await expect(wrong.start()).rejects.toThrow("REMOTE_GPU_KEY");
    expect(wrong.state).toBe("unavailable");
    Object.assign(wrong, { headers: make().headers });
    await wrong.start();
    expect(wrong.state).toBe("ready");
    await expect(make({ url: "" }).start()).rejects.toThrow("not set up");
  });

  test("writes with the same model as local and says when it has to wait", async () => {
    const cold = await events(await post("/generate", { topic: "Light", stream: true, think: true }));
    expect(cold.map((event) => event.type)).toEqual(["status", "status", "response", "response", "complete"]);
    expect(cold.at(-1).content).toBe("think:true deepseek-r1:1.5b");
    const warm = await events(await post("/generate", { topic: "Light", stream: true }));
    expect(warm.map((event) => event.type)).toEqual(["response", "response", "complete"]);
    // DeepSeek-R1 ignores think: false, so it gets its own format with the reasoning closed.
    expect(lastPrompt).toEndWith("<｜Assistant｜><think>\n\n</think>\n\n");
    expect(healthCalls).toBe(1);
  });

  test("closing the page stops the GPU", async () => {
    await remoteGpuService.start();
    const page = new AbortController();
    const response = await post("/generate", { topic: "Endless", stream: true }, page.signal);
    await response.body!.getReader().read();
    page.abort();
    await Bun.sleep(100);
    expect(cancelled).toBe(1);
  });

  test("translates over the network, and this computer finishes what a cut connection left", async () => {
    const done = await events(await post("/translate", { text: "## Good day\n\nBye now.", targetLanguage: "ta", stream: true }));
    expect(done.at(-1)).toEqual({ type: "complete", text: "## tam_Taml:Good day\n\ntam_Taml:Bye now." });
    const nllb = spyOn(nllbService, "translate").mockImplementation(async (segments) => segments.map((text) => `here:${text}`));
    const cut = await events(await post("/translate", { text: "Cut off. Fine now.", targetLanguage: "ta", stream: true }));
    expect(cut.at(-1)).toEqual({ type: "complete", text: "tam_Taml:Cut off. here:Fine now." });
    nllb.mockRestore();
    const plain = await post("/translate", { text: "Good day", targetLanguage: "hi" });
    expect(await plain.json()).toEqual({ success: true, translated: "hin_Deva:Good day" });
  });

  test("bad requests are refused before anything starts", async () => {
    for (const [path, body] of [
      ["/generate", {}],
      ["/generate", { topic: 5 }],
      ["/generate", { topic: "a", grade: {} }],
      ["/refine", { content: "a" }],
      ["/translate", { text: " " }],
      ["/translate", { text: "a b", targetLanguage: "doi" }],
      ["/translate", { text: "a".repeat(60_000) }],
    ] as const) {
      const response = await post(path, { stream: true, ...body });
      expect([path, response.status]).toEqual([path, 400]);
    }
    expect(healthCalls).toBe(0);
  });

  test("the status costs nothing and warming answers at once", async () => {
    const translate = spyOn(translationService, "stream");
    const status = await (await fetch(new URL("/status", app.url))).json();
    expect(status.cloud.state).toBe("asleep");
    expect(healthCalls).toBe(0);
    expect(translate).not.toHaveBeenCalled();
    const warm = await post("/warm", {});
    expect(warm.status).toBe(202);
    expect((await warm.json()).cloud.state).toBe("starting");
    await remoteGpuService.start();
    expect(remoteGpuService.state).toBe("ready");
    translate.mockRestore();
  });
});

describe("Groq", () => {
  let requests: any[];
  let answer: (body: any) => Response;
  const stream = (text: string, finish = "stop") =>
    new Response(
      [...text.match(/[\s\S]{1,7}/g)!.map((content) => ({ choices: [{ delta: { content } }] })), { choices: [{ delta: {}, finish_reason: finish }] }]
        .map((event) => `data: ${JSON.stringify(event)}\n\n`)
        .join("") + "data: [DONE]\n\n"
    );
  const limited = (wait: string) =>
    Response.json({ error: { message: `Rate limit reached. Please try again in ${wait}. Upgrade` } }, { status: 429 });
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.headers.get("authorization") !== "Bearer k") return new Response("{}", { status: 401 });
      const body = await req.json();
      requests.push(body);
      return answer(body);
    },
  });
  const make = (options = {}) => new GroqService({ url: server.url.origin, key: "k", models: ["big", "small"], ...options });
  const app = serve(routes, 0);
  afterAll(() => {
    Object.assign(groqService, { key: "" });
    app.stop(true);
    server.stop(true);
  });
  beforeEach(() => {
    requests = [];
    answer = () => stream("# Light\nIt is fast.");
    Object.assign(groqService, make());
  });
  test("cloud mode writes with Groq, without a wait, and local mode never calls it", async () => {
    const post = (body: object) =>
      fetch(new URL("/generate", app.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ topic: "Light", stream: true, ...body }),
      }).then((response) => response.text());
    const events = (await post({ mode: "cloud" })).trim().split("\n\n").map((event) => JSON.parse(event.slice(6)));
    expect(events[0].type).toBe("response");
    expect(events.at(-1)).toMatchObject({ type: "complete", content: "# Light\nIt is fast." });
    const { cloud } = await (await fetch(new URL("/status", app.url))).json();
    expect(cloud).toEqual({ provider: "groq", model: "big", state: "ready" });
    expect(requests).toHaveLength(1);
    const local = spyOn(ollamaService, "generateStream").mockImplementation(async function* () {
      yield { type: "response", content: "here" };
    });
    await post({ mode: "local" });
    expect(requests).toHaveLength(1);
    local.mockRestore();
  });

  test("a used up model hands over to the next, and a short limit is waited for", async () => {
    answer = ({ model }) => (model === "big" ? limited("7m12s") : stream("ok"));
    expect(await make().generateTextContent("x")).toBe("ok");
    expect(requests.map(({ model }) => model)).toEqual(["big", "small"]);
    requests = [];
    answer = () => (requests.length <= 2 ? limited("20ms") : stream("ok"));
    expect(await make().generateTextContent("x")).toBe("ok");
    expect(requests).toHaveLength(3);
    answer = () => limited("7m12s");
    await expect(make().generateTextContent("x")).rejects.toThrow("limit is used up");
  });

  test("a bad key, no network and a cut answer say so, and success clears it", async () => {
    await expect(make({ key: "bad" }).generateTextContent("x")).rejects.toThrow("GROQ_API_KEY");
    await expect(make({ url: "http://127.0.0.1:1" }).generateTextContent("x")).rejects.toThrow("internet");
    const service = make();
    answer = () => stream("half", "length");
    await expect(service.generateTextContent("x")).rejects.toThrow("cut off");
    expect(service.error).toContain("cut off");
    answer = () => stream("whole");
    await service.generateTextContent("x");
    expect(service.error).toBeUndefined();
  });

  test("translation never goes to Groq, in either mode", async () => {
    const url = remoteGpuService.url;
    Object.assign(remoteGpuService, { url: "" });
    const nllb = spyOn(nllbService, "translate").mockImplementation(async (segments) => segments.map((text) => `nllb:${text}`));
    for (const mode of ["cloud", "local"]) {
      const response = await fetch(new URL("/translate", app.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: `Only ${mode} here.`, targetLanguage: "hi", mode }),
      });
      expect(await response.json()).toEqual({ success: true, translated: `nllb:Only ${mode} here.` });
    }
    expect(requests).toHaveLength(0);
    nllb.mockRestore();
    Object.assign(remoteGpuService, { url });
  });
});

describe("Groq failures", () => {
  let requests = 0;
  let answer: () => Response;
  const server = Bun.serve({ port: 0, fetch: () => (requests++, answer()) });
  const make = () => new GroqService({ url: server.url.origin, key: "k", models: ["big"], maxWaitMs: 2500 });
  const delta = 'data: {"choices":[{"delta":{"content":"a"}}]}\n\n';
  afterAll(() => server.stop(true));

  test("a broken answer is described in words a teacher can act on", async () => {
    for (const [body, message] of [
      [() => `${delta}data: {oops\n\n`, "could not be read"],
      [() => 'data: {"error":{"message":"Rate limit in organization org_1"}}\n\n', "stopped with an error. Try again"],
      [
        () =>
          new ReadableStream({
            async start(controller) {
              controller.enqueue(new TextEncoder().encode(delta));
              await Bun.sleep(30);
              controller.error(new Error("gone"));
            },
          }),
        "connection to Groq was lost",
      ],
    ] as const) {
      const quiet = spyOn(console, "error").mockImplementation(() => {});
      answer = () => new Response(body());
      const failure = await make().generateTextContent("x").catch((error) => error.message);
      expect(failure).toContain(message);
      expect(failure).not.toContain("org_1");
      quiet.mockRestore();
    }
  });

  test("a limit that names a tiny wait does not use up the day's requests", async () => {
    requests = 0;
    answer = () => Response.json({ error: { message: "Please try again in 1ms." } }, { status: 429 });
    await expect(make().generateTextContent("x")).rejects.toThrow("limit is used up");
    expect(requests).toBeLessThanOrEqual(6);
  });
});

describe("cloud GPU stall", () => {
  test("a translation that goes silent is given up, so this computer can finish", async () => {
    const gpu = Bun.serve({
      port: 0,
      fetch: (req) =>
        new URL(req.url).pathname === "/health"
          ? Response.json({})
          : new Response(
              new ReadableStream({
                start: (c) => c.enqueue(new TextEncoder().encode('{"index":0,"translated":"x"}\n')),
              })
            ),
    });
    const local = { translate: async (segments: string[]) => segments.map((text) => `here:${text}`) };
    const service = new TranslationService(local as any, new RemoteGpuService({ url: gpu.url.origin, stallMs: 100 }));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    expect(await service.translate("One is here. Two is here.", { ...hindi, mode: "cloud" })).toBe("x here:Two is here.");
    warn.mockRestore();
    gpu.stop(true);
  });
});
