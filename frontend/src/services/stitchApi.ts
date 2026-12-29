import { API_BASE_URL } from "../config/api";
import { readSSE } from "../utils/sse";

export type ModelMode = "local" | "cloud";
export type CloudState = "unconfigured" | "asleep" | "starting" | "ready" | "unavailable";

export interface CloudStatus {
  /** Large models on Groq, or the local models on a GPU that starts on demand. */
  provider: "groq" | "gpu";
  model: string;
  state: CloudState;
  error?: string;
}

export interface StitchStatus {
  local: {
    chat: "ready" | "missing" | "offline";
    chatModel: string;
    translation: "disabled" | "missing" | "stopped" | "running" | "failed";
  };
  cloud: CloudStatus;
}

export interface LessonRequest {
  topic: string;
  grade: string;
  subject: string;
}

export interface RunOptions {
  mode: ModelMode;
  /** Let the model reason before it answers: slower, sometimes better. */
  think?: boolean;
}

export type StitchEvent =
  | { type: "status"; state: "starting" | "ready" }
  | { type: "thinking" | "response"; content: string }
  | { type: "complete"; content: string; thinkingText: string }
  | { type: "error"; error: string };

export type TranslationEvent =
  | { type: "status"; state: "starting" | "ready" }
  | { type: "progress"; text: string; done: number; total: number }
  | { type: "complete"; text: string }
  | { type: "error"; error: string };

export interface StitchSession {
  userId: string;
  sessionId: string;
  sessionName?: string;
  topic: string;
  grade: string;
  subject: string;
  customGrade?: string;
  customSubject?: string;
  englishContent: string;
  thinkingText?: string;
  translatedContent: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

export type StitchSessionData = Partial<
  Omit<StitchSession, "userId" | "sessionId" | "createdAt" | "updatedAt">
>;

export interface StitchSessionListItem {
  sessionId: string;
  sessionName?: string;
  topic: string;
  grade: string;
  subject: string;
  hasContent: boolean;
  translationCount: number;
  createdAt: string;
  updatedAt: string;
}

export class StitchApiError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "StitchApiError";
  }
}

async function request(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/api/stitch${path}`, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new StitchApiError("Cannot reach the MasterG server. Check that it is running.");
  }
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new StitchApiError(data?.error || `Request failed (${response.status})`, response.status);
  }
  return response;
}

const json = async <T>(...args: Parameters<typeof request>): Promise<T> => (await request(...args)).json();

/** Send events to `onEvent`. Throws on an error event, or if the stream ends before "complete". */
async function stream<T extends { type: string }>(
  path: string,
  body: object,
  onEvent: (event: T) => void,
  signal?: AbortSignal
): Promise<void> {
  const response = await request("POST", path, { ...body, stream: true }, signal);
  let complete = false;
  await readSSE<T>(response.body!, (event) => {
    if (signal?.aborted) return;
    if (event.type === "error") throw new StitchApiError((event as unknown as { error: string }).error);
    if (event.type === "complete") complete = true;
    onEvent(event);
  });
  signal?.throwIfAborted();
  if (!complete) throw new StitchApiError("The connection was lost before the end.");
}

const sessionPath = (userId: string, sessionId = "") =>
  `/sessions/${encodeURIComponent(userId)}${sessionId && `/${encodeURIComponent(sessionId)}`}`;

export const stitchAPI = {
  status: () => json<StitchStatus & { connected: boolean }>("GET", "/status"),

  /** Load a model before it is needed. */
  warm: (mode: ModelMode, model: "chat" | "translation" = "chat") =>
    json<{ cloud: CloudStatus }>("POST", "/warm", { mode, model }),

  generate: (lesson: LessonRequest, options: RunOptions, onEvent: (event: StitchEvent) => void, signal?: AbortSignal) =>
    stream("/generate", { ...lesson, ...options }, onEvent, signal),

  refine: (
    content: string,
    refineQuery: string,
    options: RunOptions,
    onEvent: (event: StitchEvent) => void,
    signal?: AbortSignal
  ) => stream("/refine", { content, refineQuery, ...options }, onEvent, signal),

  translate: (
    text: string,
    targetLanguage: string,
    mode: ModelMode,
    onEvent: (event: TranslationEvent) => void,
    signal?: AbortSignal
  ) => stream("/translate", { text, targetLanguage, mode }, onEvent, signal),

  /** A finished translation, for short text. */
  async translateText(
    text: string,
    targetLanguage: string,
    { sourceLanguage = "en", signal }: { sourceLanguage?: string; signal?: AbortSignal } = {}
  ): Promise<string> {
    const body = { text, sourceLanguage, targetLanguage };
    return (await json<{ translated: string }>("POST", "/translate", body, signal)).translated;
  },

  sessions: async (userId: string) =>
    (await json<{ sessions: StitchSessionListItem[] }>("GET", sessionPath(userId))).sessions,

  session: async (userId: string, sessionId: string) =>
    (await json<{ session: StitchSession }>("GET", sessionPath(userId, sessionId))).session,

  saveSession: async (userId: string, sessionId: string, data: StitchSessionData) =>
    void (await request("POST", sessionPath(userId, sessionId), data)),

  deleteSession: async (userId: string, sessionId: string) =>
    void (await request("DELETE", sessionPath(userId, sessionId))),
};

export type StitchAPI = typeof stitchAPI;
