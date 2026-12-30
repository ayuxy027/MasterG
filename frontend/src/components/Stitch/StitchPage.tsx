import { useEffect, useState, useSyncExternalStore } from "react";
import LessonForm from "./LessonForm";
import LessonView from "./LessonView";
import ModelPicker from "./ModelPicker";
import StitchSessionSidebar from "./StitchSessionSidebar";
import { StitchStore } from "./stitchStore";
import { ToastContainer } from "../ui/Toast";
import { useToast } from "../../hooks/useToast";
import { stitchAPI, type ModelMode } from "../../services/stitchApi";
import { HOSTED } from "../../config/api";
import { generateSessionId, getOrCreateUserId } from "../../utils/identity";

const MODE_KEY = "masterg_stitch_mode";
const THINK_KEY = "masterg_stitch_think";

const PANEL = "bg-white rounded-2xl border border-gray-200 shadow-sm";

export default function StitchPage() {
  const { toasts, show, dismiss } = useToast();
  const [store] = useState(
    () =>
      new StitchStore(stitchAPI, getOrCreateUserId(), () => generateSessionId("stitch"), show, {
        mode: HOSTED || (localStorage.getItem(MODE_KEY) as ModelMode | null) === "cloud" ? "cloud" : "local",
        think: localStorage.getItem(THINK_KEY) === "1",
      })
  );
  const state = useSyncExternalStore(store.subscribe, store.getState);
  const { mode, think, status } = state;

  useEffect(() => {
    void store.refreshStatus();
    void store.loadSessions();
    const refresh = () => {
      if (document.visibilityState === "visible") void store.refreshStatus();
    };
    // Closing the tab does not unmount anything.
    const leave = () => store.dispose();
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("pagehide", leave);
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("pagehide", leave);
      store.dispose();
    };
  }, [store]);

  useEffect(() => {
    localStorage.setItem(MODE_KEY, mode);
    localStorage.setItem(THINK_KEY, think ? "1" : "0");
  }, [mode, think]);

  // Notice when a stopped server is back.
  const serverDown = state.serverError !== null;
  useEffect(() => {
    if (!serverDown) return;
    const timer = setInterval(() => void store.refreshStatus(), 3000);
    return () => clearInterval(timer);
  }, [store, serverDown]);

  // Follow the GPU while it starts, and notice when it has gone back to sleep.
  const cloudState = status?.cloud.state;
  useEffect(() => {
    if (mode !== "cloud" || (cloudState !== "starting" && cloudState !== "ready")) return;
    const timer = setInterval(() => void store.refreshStatus(), cloudState === "starting" ? 2000 : 20_000);
    return () => clearInterval(timer);
  }, [store, mode, cloudState]);

  return (
    <div className="flex-1">
      <main className="w-full max-w-7xl mx-auto px-4 sm:px-6 py-6 space-y-5">
        <header>
          <h1 className="text-2xl font-bold text-gray-900">Stitch</h1>
          <p className="text-sm text-gray-600">Write a lesson in English, then translate it into Indian languages.</p>
        </header>
        <div className="grid lg:grid-cols-[320px_minmax(0,1fr)] gap-5 items-start">
          <div className={`${PANEL} p-5 space-y-5 lg:sticky lg:top-24`}>
            <ModelPicker store={store} state={state} />
            <LessonForm store={store} state={state} />
          </div>
          <section aria-label="Lesson" className={`${PANEL} min-h-[28rem]`}>
            <LessonView store={store} state={state} notify={show} />
          </section>
        </div>
        <StitchSessionSidebar
          sessions={state.sessions ?? []}
          isLoading={state.sessions === null}
          currentSessionId={state.sessionId}
          onSessionSelect={(id) => void store.open(id)}
          onNewSession={() => store.newLesson()}
          onDeleteSession={(id) => void store.remove(id)}
        />
      </main>
      <ToastContainer toasts={toasts} onClose={dismiss} />
    </div>
  );
}
