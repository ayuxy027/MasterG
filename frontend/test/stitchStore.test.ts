import { beforeEach, expect, test } from "bun:test";
import { StitchStore } from "../src/components/Stitch/stitchStore";
import type { StitchAPI } from "../src/services/stitchApi";

type Event = (event: any) => void;
interface Call { name: string; args: any[]; emit: Event; finish: () => void; fail: (message: string) => void; signal: AbortSignal }

let calls: Call[];
let saved: Record<string, any>;
let store: StitchStore;
let ids: number;

/** Every streamed request waits until the test finishes it. */
const streamed = (name: string) => (...args: any[]) =>
  new Promise<void>((resolve, reject) => {
    const signal = args.at(-1) as AbortSignal;
    const call = { name, args, emit: args.at(-2), signal, finish: resolve, fail: (m: string) => reject(new Error(m)) };
    signal.addEventListener("abort", () => reject(signal.reason));
    calls.push(call);
  });

const tick = (ms = 5) => Bun.sleep(ms);
const last = () => calls.at(-1)!;
const write = async (text: string) => {
  const done = store.generate();
  last().emit({ type: "complete", content: text, thinkingText: "" });
  last().finish();
  await done;
};
const translated = async (call: Call, text: string) => {
  call.emit({ type: "complete", text });
  call.finish();
  await tick();
};

beforeEach(() => {
  calls = [];
  saved = {};
  ids = 0;
  const api = {
    status: async () => ({ local: { chat: "ready", chatModel: "m", translation: "stopped" }, cloud: { state: "asleep" } }),
    warm: async () => ({ cloud: { state: "asleep" } }),
    generate: streamed("generate"),
    refine: streamed("refine"),
    translate: streamed("translate"),
    sessions: async () => Object.keys(saved).map((sessionId) => ({ sessionId })),
    session: async (_: string, id: string) => {
      await tick();
      if (!saved[id]) throw new Error("Session not found");
      return saved[id];
    },
    saveSession: async (_: string, id: string, data: any) => void (saved[id] = structuredClone(data)),
    deleteSession: async (_: string, id: string) => void delete saved[id],
  };
  store = new StitchStore(api as unknown as StitchAPI, "u", () => `s${++ids}`);
  store.setForm({ topic: "Light" });
});

test("a lesson streams in, is saved, and the next one does not overwrite it", async () => {
  const done = store.generate();
  expect(store.state.phase).toBe("waiting");
  last().emit({ type: "status", state: "starting" });
  expect(store.state.phase).toBe("starting");
  last().emit({ type: "response", content: "# Li" });
  await tick(100);
  expect(store.state).toMatchObject({ phase: "writing", english: "# Li" });
  last().emit({ type: "complete", content: "# Light", thinkingText: "hm" });
  last().finish();
  await done;
  expect(store.state).toMatchObject({ phase: "idle", english: "# Light", error: null });

  store.setForm({ topic: "Sound" });
  await write("# Sound");
  store.dispose();
  await tick();
  expect(saved.s1).toMatchObject({ topic: "Light", englishContent: "# Light", thinkingText: "hm" });
  expect(saved.s2).toMatchObject({ topic: "Sound", englishContent: "# Sound" });
});

test("stopping keeps what was written, a failure says why", async () => {
  let done = store.generate();
  last().emit({ type: "response", content: "half" });
  store.stop();
  await done;
  expect(store.state).toMatchObject({ phase: "idle", english: "half", error: null });

  done = store.generate();
  last().fail("GPU gone");
  await done;
  expect(store.state).toMatchObject({ phase: "idle", error: "GPU gone" });
});

test("a failed change gives the old lesson back; a finished one translates again", async () => {
  await write("old");
  store.translate("hi");
  await translated(last(), "पुराना");
  let change = store.refine("simpler");
  last().emit({ type: "response", content: "ne" });
  await tick(100);
  expect(store.state.english).toBe("ne");
  last().fail("lost");
  expect(await change).toBe(false);
  expect(store.state).toMatchObject({ english: "old", translations: { hi: "पुराना" }, error: "lost" });

  change = store.refine("simpler");
  last().emit({ type: "complete", content: "new", thinkingText: "" });
  last().finish();
  expect(await change).toBe(true);
  expect(last().args.slice(0, 3)).toEqual(["new", "hi", "local"]);
  await translated(last(), "नया");
  expect(store.state.translations).toEqual({ hi: "नया" });
});

test("translations wait their turn, the picked one goes first, one failure stops nothing", async () => {
  await write("text");
  store.translateAll(["hi", "ta", "te"]);
  store.translate("te");
  const running = () => calls.filter((call) => call.name === "translate").map((call) => call.args[1]);
  expect(running()).toEqual(["hi"]);
  last().emit({ type: "progress", text: "a", done: 1, total: 4 });
  expect(store.state.jobs.hi).toEqual({ text: "a", done: 1, total: 4 });
  last().fail("no");
  await tick();
  expect(running()).toEqual(["hi", "te"]);
  await translated(last(), "TE");
  expect(running()).toEqual(["hi", "te", "ta"]);
  expect(store.state).toMatchObject({ translations: { te: "TE" }, translationErrors: { hi: "no" } });
  const tamil = last();
  store.stopTranslating("ta");
  expect(tamil.signal.aborted).toBe(true);
  expect(store.state.jobs).toEqual({});
  await tick();
  expect(store.state.translationErrors.ta).toBeUndefined();
});

test("the cloud translates several languages at once", async () => {
  store.setMode("cloud");
  await write("text");
  store.translateAll(["hi", "ta", "te", "bn"]);
  expect(calls.filter((call) => call.name === "translate")).toHaveLength(3);
});

test("late results never reach another lesson", async () => {
  await write("one");
  store.translate("hi");
  const late = last();
  store.newLesson();
  expect(late.signal.aborted).toBe(true);
  late.emit({ type: "complete", text: "late" });
  await tick();
  expect(store.state).toMatchObject({ english: "", translations: {}, jobs: {} });

  const done = store.generate();
  const generation = last();
  const opening = store.open("s1");
  generation.emit({ type: "complete", content: "late", thinkingText: "" });
  await Promise.all([done, opening]);
  expect(store.state).toMatchObject({ sessionId: "s1", english: "one", form: { topic: "Light" }, opening: false });
  expect(saved.s1.englishContent).toBe("one");
});

test("quick clicks through the history end on the last one; a deleted lesson stays deleted", async () => {
  await write("one");
  store.setForm({ topic: "Two" });
  await write("two");
  store.newLesson();
  await tick();
  await Promise.all([store.open("s1"), store.open("s2")]);
  expect(store.state).toMatchObject({ sessionId: "s2", english: "two" });
  await store.remove("s2");
  store.dispose();
  await tick();
  expect(Object.keys(saved)).toEqual(["s1"]);
  await store.open("gone");
  expect(store.state.error).toBe("Session not found");
});
