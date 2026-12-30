import { memo, useState } from "react";
import { Copy, Download, Languages, Loader2, X } from "lucide-react";
import LanguagePicker from "../ui/LanguagePicker";
import MarkdownRenderer from "../ui/MarkdownRenderer";
import { TRANSLATION_LANGUAGES, isRightToLeft, languageName } from "../../config/languages";
import type { Notify, Phase, StitchState, StitchStore } from "./stitchStore";

const PHASES: Record<Exclude<Phase, "idle">, string> = {
  waiting: "Reading your request…",
  starting: "Starting the cloud GPU. The first request after a break takes longer.",
  thinking: "Thinking…",
  writing: "Writing…",
};

const TOOL =
  "inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-sm text-gray-600 hover:bg-gray-100 hover:text-gray-900 disabled:opacity-40";

// Memoised: typing in the form or a tick in another language does not parse it again.
const Lesson = memo(MarkdownRenderer);

function download(text: string, name: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/markdown;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `${name.replace(/[^\p{L}\p{N}\p{M}]+/gu, "-").replace(/^-+|-+$/g, "")}.md`;
  link.click();
  URL.revokeObjectURL(url);
}

function Tab({ store, state, code }: { store: StitchStore; state: StitchState; code: string }) {
  const job = state.jobs[code];
  const failed = code in state.translationErrors;
  const selected = state.tab === code;
  return (
    <button
      role="tab"
      aria-selected={selected}
      onClick={() => store.setTab(code)}
      className={`inline-flex items-center gap-1.5 px-3 py-2 text-sm font-medium whitespace-nowrap border-b-2 ${
        selected ? "border-orange-500 text-orange-700" : "border-transparent text-gray-600 hover:text-gray-900"
      }`}
    >
      {languageName(code)}
      {job && (
        <span className="text-xs font-normal text-gray-500">
          {job.total > 0 ? `${Math.floor((job.done / job.total) * 100)}%` : "waiting"}
        </span>
      )}
      {failed && !job && <span className="text-xs font-normal text-red-600">failed</span>}
    </button>
  );
}

function Refine({ store, disabled }: { store: StitchStore; disabled: boolean }) {
  const [request, setRequest] = useState("");
  return (
    <form
      className="flex gap-2"
      onSubmit={async (event) => {
        event.preventDefault();
        // Kept if it fails, so it can be sent again.
        if (await store.refine(request)) setRequest("");
      }}
    >
      <input
        value={request}
        onChange={(event) => setRequest(event.target.value)}
        maxLength={2000}
        aria-label="Change the lesson"
        placeholder="Change something: add an example, make it simpler…"
        className="flex-1 min-w-0 px-3 py-2 text-sm border border-gray-300 rounded-lg focus:outline-none focus:border-orange-400 focus:ring-2 focus:ring-orange-200"
      />
      <button
        disabled={disabled || !request.trim()}
        className="px-4 py-2 text-sm font-semibold rounded-lg bg-gray-900 text-white hover:bg-gray-700 disabled:bg-gray-200 disabled:text-gray-500"
      >
        Change
      </button>
    </form>
  );
}

export default function LessonView({ store, state, notify }: { store: StitchStore; state: StitchState; notify: Notify }) {
  const { phase, tab, english, thinking, translations, jobs, translationErrors, lesson, error, opening } = state;
  const [target, setTarget] = useState("hi");
  const busy = phase !== "idle";
  const job = jobs[tab];
  const text = tab === "en" ? english : (translations[tab] ?? job?.text ?? "");
  const tabs = ["en", ...new Set([...Object.keys(translations), ...Object.keys(jobs), ...Object.keys(translationErrors)])];
  const jobCount = Object.keys(jobs).length;
  const problem = tab === "en" ? error : translationErrors[tab];

  if (!english && !thinking && !busy) {
    return (
      <div className="flex flex-col items-center justify-center min-h-80 h-full p-8 text-center text-gray-500">
        {error ? (
          <p role="alert" className="max-w-md text-sm text-red-700">{error}</p>
        ) : opening ? (
          <Loader2 className="w-6 h-6 animate-spin text-orange-500" aria-label="Opening the lesson" />
        ) : (
          <>
            <Languages className="w-10 h-10 mb-3 text-orange-300" />
            <p className="font-medium text-gray-700">Write a lesson once, teach it in {TRANSLATION_LANGUAGES.length + 1} languages</p>
            <p className="mt-1 text-sm">Enter a topic to start.</p>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full">
      <div className="flex items-end justify-between gap-2 px-4 border-b border-gray-200">
        <div role="tablist" className="flex overflow-x-auto">
          {tabs.map((code) => (
            <Tab key={code} store={store} state={state} code={code} />
          ))}
        </div>
        <div className="flex py-1 shrink-0">
          <button
            className={TOOL}
            disabled={!text || busy}
            aria-label="Copy"
            onClick={() =>
              navigator.clipboard.writeText(text).then(
                () => notify("Copied", "success"),
                () => notify("Could not copy", "error")
              )
            }
          >
            <Copy className="w-4 h-4" />
          </button>
          <button
            className={TOOL}
            disabled={!text || busy || !!job}
            aria-label="Download"
            onClick={() => download(text, `${lesson?.topic || "Lesson"} ${languageName(tab)}`)}
          >
            <Download className="w-4 h-4" />
          </button>
        </div>
      </div>

      <div className="flex-1 min-h-80 p-5 sm:p-6 overflow-y-auto">
        {problem && (
          <div role="alert" className="flex items-start justify-between gap-3 mb-4 p-3 text-sm text-red-800 bg-red-50 border border-red-200 rounded-lg">
            <span>{problem}</span>
            {tab !== "en" && !job && (
              <button className="font-semibold underline shrink-0" onClick={() => store.translate(tab)}>
                Try again
              </button>
            )}
          </div>
        )}
        {busy && (
          <p role="status" className="flex items-center gap-2 mb-4 text-sm text-gray-600">
            <Loader2 className="w-4 h-4 animate-spin text-orange-500" /> {PHASES[phase as Exclude<Phase, "idle">]}
          </p>
        )}
        {job && (
          <div className="flex items-center justify-between mb-4 text-sm text-gray-600">
            <span role="status" className="flex items-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin text-orange-500" />
              {job.total > 0
                ? `Translating: ${job.done} of ${job.total} sentences`
                : state.mode === "cloud" && state.status?.cloud.state === "starting"
                  ? PHASES.starting
                  : "Waiting for the translator…"}
            </span>
            <button className={TOOL} onClick={() => store.stopTranslating(tab)}>
              <X className="w-4 h-4" /> Stop
            </button>
          </div>
        )}
        {tab === "en" && thinking && (
          <details className="mb-4 text-sm text-gray-500" open={phase === "thinking"}>
            <summary className="cursor-pointer select-none">Reasoning</summary>
            <p className="mt-2 pl-3 max-h-64 overflow-y-auto whitespace-pre-wrap border-l-2 border-gray-200">{thinking}</p>
          </details>
        )}
        {text && (
          <div lang={tab} dir={isRightToLeft(tab) ? "rtl" : "ltr"} aria-busy={busy || !!job}>
            <Lesson content={text} fontSize={16} />
          </div>
        )}
      </div>

      {english && !busy && (
        <div className="space-y-3 p-4 border-t border-gray-200 bg-gray-50 rounded-b-2xl">
          <div className="flex flex-wrap items-center gap-2">
            <LanguagePicker
              className="w-44"
              options={TRANSLATION_LANGUAGES}
              value={target}
              onChange={setTarget}
              storageKey="masterg_stitch_recent_langs"
            />
            <button
              onClick={() => store.translate(target)}
              className="px-4 py-2 text-sm font-semibold rounded-lg bg-orange-500 text-white hover:bg-orange-600"
            >
              Translate
            </button>
            <button className={TOOL} onClick={() => store.translateAll(TRANSLATION_LANGUAGES.map(({ code }) => code))}>
              All languages
            </button>
            {jobCount > 1 && (
              <button className={TOOL} onClick={() => store.stopTranslating()}>
                <X className="w-4 h-4" /> Stop all ({jobCount})
              </button>
            )}
          </div>
          <Refine store={store} disabled={busy} />
        </div>
      )}
    </div>
  );
}
