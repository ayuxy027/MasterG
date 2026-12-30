import type {
  ModelMode,
  StitchAPI,
  StitchEvent,
  StitchSessionListItem,
  StitchStatus,
} from "../../services/stitchApi";
import { createAutosaver } from "../../utils/autosaver";

export interface LessonForm {
  topic: string;
  grade: string;
  subject: string;
}

export type Phase = "idle" | "waiting" | "starting" | "thinking" | "writing";

/** A translation under way. While it waits its turn, total is 0. */
export interface TranslationJob {
  text: string;
  done: number;
  total: number;
}

export interface StitchState {
  mode: ModelMode;
  think: boolean;
  status: StitchStatus | null;
  serverError: string | null;

  sessionId: string;
  sessions: StitchSessionListItem[] | null;
  opening: boolean;

  form: LessonForm;
  /** What the lesson on screen was made from. The form may have changed since. */
  lesson: LessonForm | null;
  english: string;
  thinking: string;
  phase: Phase;
  error: string | null;

  /** "en", or the language on screen. */
  tab: string;
  translations: Record<string, string>;
  jobs: Record<string, TranslationJob>;
  translationErrors: Record<string, string>;
}

export type Notify = (message: string, type?: "success" | "error" | "info") => void;

const EMPTY_FORM: LessonForm = { topic: "", grade: "8", subject: "science" };

const emptyLesson = () => ({
  lesson: null,
  english: "",
  thinking: "",
  phase: "idle" as Phase,
  error: null,
  tab: "en",
  translations: {},
  jobs: {},
  translationErrors: {},
});

/** Screen updates while text streams in. Faster than this only costs battery. */
const REPAINT_MS = 80;
const SAVE_MS = 1500;
/** The cloud has room for several translations at once. A laptop does not. */
const PARALLEL: Record<ModelMode, number> = { local: 1, cloud: 3 };

const messageOf = (error: unknown) => (error instanceof Error ? error.message : "Something went wrong");

const without = <T,>(record: Record<string, T>, key: string): Record<string, T> => {
  const rest = { ...record };
  delete rest[key];
  return rest;
};

/** Everything the Stitch page does, without React: writing, translating and saving lessons. */
export class StitchStore {
  state: StitchState;
  private readonly listeners = new Set<() => void>();
  private writing: AbortController | null = null;
  private readonly translating = new Map<string, AbortController>();
  /** Languages waiting for their turn, next one first. */
  private queue: string[] = [];
  private opened = 0;
  private readonly saver;

  constructor(
    private readonly api: StitchAPI,
    private readonly userId: string,
    private readonly newId: () => string,
    private readonly notify: Notify = () => {},
    settings: { mode?: ModelMode; think?: boolean } = {}
  ) {
    this.state = {
      mode: settings.mode ?? "local",
      think: settings.think ?? false,
      status: null,
      serverError: null,
      sessionId: newId(),
      sessions: null,
      opening: false,
      form: EMPTY_FORM,
      ...emptyLesson(),
    };
    this.saver = createAutosaver<Parameters<StitchAPI["saveSession"]>[2]>(async (id, data) => {
      try {
        await api.saveSession(userId, id, data);
      } catch (error) {
        this.notify(`Could not save the lesson to the history: ${messageOf(error)}`, "error");
        throw error;
      }
      await this.loadSessions();
    }, SAVE_MS);
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  getState = () => this.state;

  private set(change: Partial<StitchState>): void {
    this.state = { ...this.state, ...change };
    this.listeners.forEach((listener) => listener());
  }

  // Models

  async refreshStatus(): Promise<void> {
    try {
      const { local, cloud } = await this.api.status();
      // The history could not load while the server was away.
      if (this.state.serverError) void this.loadSessions();
      this.set({ status: { local, cloud }, serverError: null });
    } catch (error) {
      this.set({ status: null, serverError: messageOf(error) });
    }
  }

  setMode(mode: ModelMode): void {
    if (mode !== this.state.mode) this.set({ mode, error: null });
  }

  setThink(think: boolean): void {
    this.set({ think });
  }

  /** Load the model while the user is still typing. */
  async warm(model: "chat" | "translation" = "chat"): Promise<void> {
    const { mode, status } = this.state;
    if (mode === "cloud" && status?.cloud.state === "unconfigured") return;
    try {
      const { cloud } = await this.api.warm(mode, model);
      if (this.state.status) this.set({ status: { ...this.state.status, cloud } });
    } catch {
      // Only a head start. The real request reports the problem.
    }
  }

  private cloudState(state: "starting" | "ready"): void {
    const { status } = this.state;
    if (status) this.set({ status: { ...status, cloud: { ...status.cloud, state, error: undefined } } });
  }

  // Writing

  setForm(change: Partial<LessonForm>): void {
    this.set({ form: { ...this.state.form, ...change } });
  }

  async generate(): Promise<void> {
    const form = { ...this.state.form, topic: this.state.form.topic.trim(), subject: this.state.form.subject.trim() };
    if (!form.topic || !form.subject || this.writing) return;
    // The lesson on screen, or the one still being opened, stays in the history.
    if (this.state.english || this.state.opening) this.leaveSession();
    this.set({ ...emptyLesson(), lesson: form });
    const { mode, think } = this.state;
    await this.write((onEvent, signal) => this.api.generate(form, { mode, think }, onEvent, signal));
  }

  async refine(request: string): Promise<boolean> {
    const { english, thinking, translations, mode, think } = this.state;
    if (!english || !request.trim() || this.writing) return false;
    const unfinished = Object.keys(this.state.jobs);
    this.stopTranslating();
    this.set({ tab: "en" });
    const finished = await this.write((onEvent, signal) =>
      this.api.refine(english, request.trim(), { mode, think }, onEvent, signal)
    );
    if (finished === null) return false; // Another lesson is open now.
    if (!finished) {
      // Half a change is worth less than the lesson it would replace.
      this.set({ english, thinking });
      unfinished.forEach((language) => this.enqueue(language));
      this.save();
      this.translateNext();
      return false;
    }
    // Only the sentences that changed are translated again; the server remembers the rest.
    const languages = new Set([...Object.keys(translations), ...unfinished]);
    this.set({ translations: {} });
    languages.forEach((language) => this.enqueue(language));
    this.save();
    this.translateNext();
    return true;
  }

  stop(): void {
    this.writing?.abort();
  }

  /** True when finished, false when stopped or failed, null when the lesson was left. */
  private async write(
    run: (onEvent: (event: StitchEvent) => void, signal: AbortSignal) => Promise<void>
  ): Promise<boolean | null> {
    const controller = new AbortController();
    this.writing = controller;
    this.set({ phase: "waiting", error: null, english: "", thinking: "" });

    let english = "";
    let thinking = "";
    let timer: ReturnType<typeof setTimeout> | null = null;
    const paint = () => {
      timer = null;
      if (this.writing === controller) this.set({ english, thinking, phase: english ? "writing" : "thinking" });
    };

    let result: boolean | null = false;
    let error: string | null = null;
    try {
      await run((event) => {
        if (this.writing !== controller) return;
        if (event.type === "status") {
          this.cloudState(event.state);
          this.set({ phase: event.state === "starting" ? "starting" : "waiting" });
        } else if (event.type === "complete") {
          english = event.content;
          thinking = event.thinkingText;
        } else if (event.type === "thinking") {
          thinking += event.content;
          timer ??= setTimeout(paint, REPAINT_MS);
        } else if (event.type === "response") {
          english += event.content;
          timer ??= setTimeout(paint, REPAINT_MS);
        }
      }, controller.signal);
      result = true;
    } catch (caught) {
      if (!controller.signal.aborted) error = messageOf(caught);
    }
    if (timer) clearTimeout(timer);
    if (this.writing !== controller) return null;
    this.writing = null;
    this.set({ english, thinking, phase: "idle", error });
    if (error) void this.refreshStatus();
    if (result) void this.warm("translation");
    this.save();
    return result;
  }

  // Translating

  setTab(tab: string): void {
    this.set({ tab });
  }

  /** Show a language, translating it first if needed. It goes ahead of any waiting ones. */
  translate(language: string): void {
    this.set({ tab: language });
    if (language === "en" || this.state.translations[language] || this.translating.has(language)) return;
    this.queue = this.queue.filter((waiting) => waiting !== language);
    this.enqueue(language, true);
    this.translateNext();
  }

  translateAll(languages: string[]): void {
    for (const language of languages) {
      const { translations, jobs } = this.state;
      if (language !== "en" && !translations[language] && !jobs[language]) this.enqueue(language);
    }
    this.translateNext();
  }

  /** Stop one language, or all of them. Finished ones stay. */
  stopTranslating(language?: string): void {
    const stopped = language ? [language] : Object.keys(this.state.jobs);
    this.queue = this.queue.filter((waiting) => !stopped.includes(waiting));
    let { jobs } = this.state;
    for (const each of stopped) {
      this.translating.get(each)?.abort();
      this.translating.delete(each);
      jobs = without(jobs, each);
    }
    this.set({ jobs, tab: stopped.includes(this.state.tab) ? "en" : this.state.tab });
    this.translateNext();
  }

  private enqueue(language: string, first = false): void {
    if (first) this.queue.unshift(language);
    else this.queue.push(language);
    this.set({
      jobs: { ...this.state.jobs, [language]: { text: "", done: 0, total: 0 } },
      translationErrors: without(this.state.translationErrors, language),
    });
  }

  private translateNext(): void {
    if (this.writing || !this.state.english) return;
    while (this.queue.length > 0 && this.translating.size < PARALLEL[this.state.mode]) {
      void this.runTranslation(this.queue.shift()!);
    }
  }

  private async runTranslation(language: string): Promise<void> {
    const controller = new AbortController();
    this.translating.set(language, controller);
    const current = () => this.translating.get(language) === controller;
    let translated: string | null = null;
    let error: string | null = null;
    try {
      await this.api.translate(
        this.state.english,
        language,
        this.state.mode,
        (event) => {
          if (!current()) return;
          if (event.type === "status") this.cloudState(event.state);
          else if (event.type === "complete") translated = event.text;
          else if (event.type === "progress") {
            const { text, done, total } = event;
            this.set({ jobs: { ...this.state.jobs, [language]: { text, done, total } } });
          }
        },
        controller.signal
      );
    } catch (caught) {
      error = messageOf(caught);
    }
    if (!current()) return;
    this.translating.delete(language);
    const { jobs, translations, translationErrors } = this.state;
    this.set({
      jobs: without(jobs, language),
      translations: translated === null ? translations : { ...translations, [language]: translated },
      translationErrors: error ? { ...translationErrors, [language]: error } : translationErrors,
    });
    if (translated !== null) this.save();
    this.translateNext();
  }

  // Sessions

  private save(): void {
    const { sessionId, lesson, english, thinking, translations } = this.state;
    if (!lesson || !english) return;
    this.saver.schedule(sessionId, {
      ...lesson,
      englishContent: english,
      thinkingText: thinking,
      translatedContent: translations,
    });
  }

  async loadSessions(): Promise<void> {
    try {
      this.set({ sessions: await this.api.sessions(this.userId) });
    } catch (error) {
      console.error("Could not load the history:", error);
      this.set({ sessions: this.state.sessions ?? [] });
    }
  }

  /** Stop all work and send what is not saved yet. */
  private leaveSession(): void {
    this.opened++;
    const running = this.writing;
    this.writing = null;
    running?.abort();
    this.translating.forEach((controller) => controller.abort());
    this.translating.clear();
    this.queue = [];
    void this.saver.flush();
    this.set({ sessionId: this.newId(), opening: false, ...emptyLesson() });
  }

  newLesson(): void {
    this.leaveSession();
    this.setForm({ topic: "" });
  }

  async open(sessionId: string): Promise<void> {
    if (sessionId === this.state.sessionId) return;
    this.leaveSession();
    this.set({ sessionId, opening: true });
    const opened = this.opened;
    try {
      await this.saver.flush();
      const session = await this.api.session(this.userId, sessionId);
      if (opened !== this.opened) return;
      const form = {
        topic: session.topic,
        grade: session.customGrade || session.grade || EMPTY_FORM.grade,
        subject: session.customSubject || session.subject || EMPTY_FORM.subject,
      };
      this.set({
        opening: false,
        form,
        lesson: form,
        english: session.englishContent,
        thinking: session.thinkingText ?? "",
        translations: session.translatedContent ?? {},
      });
    } catch (error) {
      if (opened !== this.opened) return;
      this.leaveSession();
      this.set({ error: messageOf(error) });
    }
  }

  async remove(sessionId: string): Promise<void> {
    if (sessionId === this.state.sessionId) {
      this.saver.cancel();
      this.leaveSession();
    }
    try {
      // A save still on its way would bring the session back.
      await this.saver.flush();
      await this.api.deleteSession(this.userId, sessionId);
      this.set({ sessions: (this.state.sessions ?? []).filter((session) => session.sessionId !== sessionId) });
    } catch (error) {
      this.notify(`Could not delete the lesson: ${messageOf(error)}`, "error");
    }
  }

  /** The page is closing. */
  dispose(): void {
    this.leaveSession();
  }
}
