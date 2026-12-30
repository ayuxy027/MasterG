import { expect, test } from "bun:test";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import LessonForm from "../src/components/Stitch/LessonForm";
import ModelPicker from "../src/components/Stitch/ModelPicker";
import StitchSessionSidebar from "../src/components/Stitch/StitchSessionSidebar";
import { StitchStore } from "../src/components/Stitch/stitchStore";
import type { StitchAPI } from "../src/services/stitchApi";

type Call = { name: string; args: any[]; emit: (event: any) => void; finish: () => void; fail: (message: string) => void };

function setup(overrides: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  const saved: Record<string, any> = { old: { topic: "Old", englishContent: "# Old", translatedContent: {} } };
  const notes: string[] = [];
  let loads = 0;
  const streamed = (name: string) => (...args: any[]) =>
    new Promise<void>((resolve, reject) => {
      const signal = args.at(-1) as AbortSignal;
      signal.addEventListener("abort", () => reject(signal.reason));
      calls.push({ name, args, emit: args.at(-2), finish: resolve, fail: (m) => reject(new Error(m)) });
    });
  const api = {
    status: async () => ({ local: {}, cloud: {} }),
    warm: async () => ({ cloud: {} }),
    generate: streamed("generate"),
    refine: streamed("refine"),
    translate: streamed("translate"),
    sessions: async () => (loads++, []),
    session: async (_: string, id: string) => (await Bun.sleep(5), saved[id]),
    saveSession: async (_: string, id: string, data: unknown) => void (saved[id] = data),
    deleteSession: async () => {},
    ...overrides,
  };
  let ids = 0;
  const store = new StitchStore(api as unknown as StitchAPI, "u", () => `s${++ids}`, (message) => void notes.push(message));
  store.setForm({ topic: "New" });
  const write = async (text: string) => {
    const done = store.generate();
    calls.at(-1)!.emit({ type: "complete", content: text, thinkingText: "" });
    calls.at(-1)!.finish();
    await done;
  };
  return { store, calls, saved, notes, write, loads: () => loads };
}

test("writing while a saved lesson is still opening does not overwrite it", async () => {
  const { store, saved, write } = setup();
  const opening = store.open("old");
  await write("# New");
  await opening;
  store.dispose();
  await Bun.sleep(10);
  expect(saved.old.englishContent).toBe("# Old");
  expect(Object.values(saved).map((s) => s.englishContent)).toContain("# New");
});

test("a lesson that cannot be saved is reported", async () => {
  const { store, notes, write } = setup({
    saveSession: async () => {
      throw new Error("disk full");
    },
  });
  await write("# New");
  store.dispose();
  await Bun.sleep(10);
  expect(notes).toEqual(["Could not save the lesson to the history: disk full"]);
});

test("the history loads again once the server is back", async () => {
  let up = false;
  const { store, loads } = setup({
    status: async () => {
      if (!up) throw new Error("Cannot reach the MasterG server.");
      return { local: {}, cloud: {} };
    },
  });
  await store.refreshStatus();
  up = true;
  await store.refreshStatus();
  await store.refreshStatus();
  expect(loads()).toBe(1);
});

test("changing a lesson keeps the translations that had not finished", async () => {
  for (const outcome of ["finish", "fail"] as const) {
    const { store, calls, write } = setup();
    await write("old");
    store.translateAll(["hi", "ta"]);
    const change = store.refine("simpler");
    if (outcome === "fail") calls.at(-1)!.fail("lost");
    else {
      calls.at(-1)!.emit({ type: "complete", content: "new", thinkingText: "" });
      calls.at(-1)!.finish();
    }
    await change;
    expect(Object.keys(store.state.jobs).sort()).toEqual(["hi", "ta"]);
    expect(calls.at(-1)!.args.slice(0, 2)).toEqual([outcome === "fail" ? "old" : "new", "hi"]);
  }
});

/** The elements a component returns, without a DOM. */
function elements(render: () => ReactNode): ReactElement<any>[] {
  let tree: ReactNode;
  const Probe = () => (tree = render());
  renderToStaticMarkup(<Probe />);
  const found: ReactElement<any>[] = [];
  const walk = (node: any) => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (node?.props) {
      found.push(node);
      walk(node.props.children);
    }
  };
  walk(tree);
  return found;
}

test("Stop is its own button, and the second click of a double click leaves the lesson running", () => {
  const { store } = setup();
  let stopped = 0;
  store.stop = () => void stopped++;
  const button = (phase: "idle" | "waiting") =>
    elements(() => LessonForm({ store, state: { ...store.state, phase } })).find((e) => e.type === "button")!;
  const stop = button("waiting");
  // Without different keys React reuses the element, and a click on Stop submits the form again.
  expect(stop.key).not.toBe(button("idle").key);
  stop.props.onClick({ detail: 2 });
  expect(stopped).toBe(0);
  stop.props.onClick({ detail: 1 });
  stop.props.onClick({ detail: 0 }); // keyboard
  expect(stopped).toBe(2);
});

test("cloud mode says when this computer cannot translate", () => {
  const { store } = setup();
  const text = (translation: string) => {
    const status = { local: { chat: "ready", chatModel: "m", translation }, cloud: { provider: "groq", model: "big", state: "ready" } };
    return renderToStaticMarkup(<ModelPicker store={store} state={{ ...store.state, mode: "cloud", status: status as any }} />);
  };
  for (const translation of ["missing", "disabled"]) expect(text(translation)).toContain("Translation is not installed");
  expect(text("failed")).toContain("Translation stopped");
  expect(text("running")).not.toContain("not installed");
});

test("history entries can be opened and deleted from the keyboard", () => {
  const session = { sessionId: "a", topic: "Light", grade: "8", subject: "s", hasContent: true, translationCount: 0, createdAt: "", updatedAt: new Date().toISOString() };
  const html = renderToStaticMarkup(
    <StitchSessionSidebar sessions={[session]} currentSessionId="a" isLoading={false} onSessionSelect={() => {}} onNewSession={() => {}} onDeleteSession={() => {}} />
  );
  expect(html).toMatch(/<h3[^>]*><button[^>]*>Light<\/button>/);
  expect(html).toContain('aria-label="Delete Light"');
});
