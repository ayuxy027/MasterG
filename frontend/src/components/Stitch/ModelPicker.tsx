import { Cloud, Laptop } from "lucide-react";
import { HOSTED } from "../../config/api";
import type { ModelMode } from "../../services/stitchApi";
import type { StitchState, StitchStore } from "./stitchStore";

type Tone = "good" | "wait" | "bad" | "off";

const DOTS: Record<Tone, string> = {
  good: "bg-green-500",
  wait: "bg-amber-400 animate-pulse",
  bad: "bg-red-500",
  off: "bg-gray-300",
};

/** What the chosen place can do right now, and what to do about it if it cannot. */
function describe({ mode, status, serverError }: StitchState): { tone: Tone; text: string } {
  const translation = status?.local.translation;
  const noTranslation =
    translation === "missing" || translation === "disabled"
      ? "Translation is not installed: run proxy/setup_models.py."
      : translation === "failed"
        ? "Translation stopped and starts again when needed. If this stays, see the server log."
        : null;
  if (serverError) return { tone: "bad", text: serverError };
  if (!status) return { tone: "off", text: "Checking…" };
  if (mode === "cloud") {
    const { provider, model, state, error } = status.cloud;
    if (provider === "groq") {
      if (state !== "ready") return { tone: "bad", text: error ?? "Groq is not available." };
      // Groq only writes: this computer translates.
      if (noTranslation) return { tone: "wait", text: `Groq can write. ${noTranslation}` };
      return {
        tone: "good",
        text: `Groq writes with ${model.split("/").pop()} and needs internet. Meta NLLB-200 translates.`,
      };
    }
    switch (state) {
      case "ready":
        return { tone: "good", text: "GPU ready." };
      case "starting":
        return { tone: "wait", text: "GPU starting. You can already write your topic." };
      case "asleep":
        return { tone: "off", text: "GPU asleep. It starts when you need it and stops by itself." };
      case "unavailable":
        return { tone: "bad", text: error ?? "The cloud GPU is not available." };
      default:
        return { tone: "bad", text: "Not set up. Add GROQ_API_KEY to backend/.env." };
    }
  }
  const { chat, chatModel } = status.local;
  if (chat === "offline") return { tone: "bad", text: "Ollama is not running. Start it with: ollama serve" };
  if (chat === "missing") return { tone: "bad", text: `Model missing. Run: ollama pull ${chatModel}` };
  if (noTranslation) return { tone: "wait", text: `Writing is ready. ${noTranslation}` };
  return { tone: "good", text: "Ready. Works without internet." };
}

const PLACES: { mode: ModelMode; label: string; Icon: typeof Cloud }[] = [
  ...(HOSTED ? [] : [{ mode: "local" as const, label: "This computer", Icon: Laptop }]),
  { mode: "cloud", label: "Cloud", Icon: Cloud },
];

export default function ModelPicker({ store, state }: { store: StitchStore; state: StitchState }) {
  const busy = state.phase !== "idle" || Object.keys(state.jobs).length > 0;
  const { tone, text } = describe(state);

  return (
    <div>
      <div role="radiogroup" aria-label="Where the models run" className="grid grid-flow-col auto-cols-fr gap-1 p-1 bg-gray-100 rounded-lg">
        {PLACES.map(({ mode, label, Icon }) => (
          <button
            key={mode}
            type="button"
            role="radio"
            aria-checked={state.mode === mode}
            disabled={busy}
            onClick={() => {
              store.setMode(mode);
              void store.warm();
            }}
            className={`flex items-center justify-center gap-2 px-2 py-2 rounded-md text-sm font-medium disabled:cursor-not-allowed ${
              state.mode === mode ? "bg-white text-gray-900 shadow-sm" : "text-gray-600 hover:text-gray-900 disabled:opacity-50"
            }`}
          >
            <Icon className="w-4 h-4" /> {label}
          </button>
        ))}
      </div>
      <p className="flex items-start gap-2 mt-2.5 text-xs text-gray-600" role="status">
        <span className={`w-2 h-2 mt-1 shrink-0 rounded-full ${DOTS[tone]}`} />
        <span>{text}</span>
      </p>
    </div>
  );
}
