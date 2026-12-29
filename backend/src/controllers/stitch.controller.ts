import { HttpStatusError, Request, Response, publicMessage } from "../http";
import env from "../config/env";
import { groqService } from "../services/groq.service";
import { languageService } from "../services/language.service";
import { nllbService } from "../services/nllb.service";
import { cloudOllamaService, ollamaService } from "../services/ollama.service";
import { remoteGpuService } from "../services/remoteGpu.service";
import { lessonPrompt, refinePrompt } from "../services/stitchPrompt";
import { stitchService } from "../services/stitch.service";
import { translationService, type ModelMode } from "../services/translation.service";
import type { SupportedLanguageCode } from "../services/language.service";

/** Low, because a lesson should keep to facts and to the layout. */
const TEMPERATURE = 0.3;

const MAX_TEXT_LENGTH = 50_000;

const modeOf = (mode: unknown): ModelMode => (mode === "cloud" ? "cloud" : "local");

/** A required string from the request body, trimmed. */
function requireText(value: unknown, message: string, maxLength = MAX_TEXT_LENGTH): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new HttpStatusError(400, message);
  if (text.length > maxLength) {
    throw new HttpStatusError(400, `Text too long. Maximum length is ${maxLength} characters.`);
  }
  return text;
}

const nllbCode = (language: unknown, fallback: SupportedLanguageCode): string =>
  languageService.toNLLBCode((language || fallback) as SupportedLanguageCode);

type Send = (event: object) => boolean;

/** Answer with server-sent events. A failure becomes the last event. */
async function eventStream(req: Request, res: Response, run: (send: Send) => Promise<void>): Promise<void> {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("X-Accel-Buffering", "no"); // Disable buffering for nginx
  const send: Send = (event) => res.write(`data: ${JSON.stringify(event)}\n\n`);
  try {
    await run(send);
  } catch (error) {
    if (!req.signal.aborted) {
      send({ type: "error", error: publicMessage(error, "Something went wrong") });
    }
  }
  res.end();
}

/** What the cloud option is right now. Groq needs no starting. */
const cloudStatus = () =>
  groqService.enabled
    ? {
        provider: "groq",
        model: groqService.models[0],
        state: groqService.error ? "unavailable" : "ready",
        error: groqService.error,
      }
    : { provider: "gpu", model: env.OLLAMA_CHAT_MODEL, state: remoteGpuService.state, error: remoteGpuService.error };

/** Start the cloud GPU if needed, and tell the client when that means a wait. */
async function startGpu(signal: AbortSignal, send?: Send): Promise<void> {
  if (remoteGpuService.state === "ready") return;
  send?.({ type: "status", state: "starting" });
  await remoteGpuService.start(signal);
  send?.({ type: "status", state: "ready" });
}

export class StitchController {
  /**
   * What can be used right now. Never starts or loads anything, so the page can ask often.
   */
  async getStatus(req: Request, res: Response): Promise<void> {
    const models = await ollamaService.listModels().catch(() => null);
    const translation = nllbService.state;
    res.json({
      success: true,
      connected: models !== null,
      models: (models ?? []).map(({ name, size, modified_at }) => ({ name, size, modified: modified_at })),
      local: {
        chat:
          models === null
            ? "offline"
            : models.some(({ name }) => name === env.OLLAMA_CHAT_MODEL)
              ? "ready"
              : "missing",
        chatModel: env.OLLAMA_CHAT_MODEL,
        translation,
      },
      cloud: cloudStatus(),
    });
  }

  /** Whether local translation can be used. It is loaded by the first translation. */
  async getTranslationStatus(req: Request, res: Response): Promise<void> {
    const state = nllbService.state;
    // "failed" is the last run. The next translation starts it again.
    const connected = state !== "disabled" && state !== "missing";
    res.json({
      success: true,
      connected,
      enabled: state !== "disabled",
      state,
      error: connected ? undefined : `NLLB-200 is ${state}`,
    });
  }

  /**
   * Load a model before it is needed. Answers at once; the status shows progress.
   * Body: { mode: "local" | "cloud", model?: "chat" | "translation" }
   */
  async warm(req: Request, res: Response): Promise<void> {
    if (modeOf(req.body?.mode) === "cloud") {
      // A failure is kept in the state, which the page reads.
      if (!groqService.enabled || remoteGpuService.url) remoteGpuService.start().catch(() => {});
      // The computer is not busy writing, so the translator can load right away.
      if (translationService.place("cloud") === "local") nllbService.warm();
    } else if (req.body?.model === "translation") {
      nllbService.warm();
    } else {
      ollamaService.load().catch(() => {});
    }
    res.status(202).json({ success: true, cloud: cloudStatus() });
  }

  async generateContent(req: Request, res: Response): Promise<void> {
    const { topic, grade, subject } = req.body ?? {};
    const prompt = lessonPrompt({
      topic: requireText(topic, "Topic is required and must be a string").slice(0, 500),
      grade: grade ? requireText(grade, "Invalid grade format", 50) : "8",
      subject: subject ? requireText(subject, "Invalid subject format", 100) : "mathematics",
    });
    await this.answer(req, res, prompt);
  }

  async refineContent(req: Request, res: Response): Promise<void> {
    const { content, refineQuery } = req.body ?? {};
    const prompt = refinePrompt(
      requireText(content, "Content is required and must be a non-empty string"),
      requireText(refineQuery, "Refinement query is required and must be a non-empty string", 2000)
    );
    await this.answer(req, res, prompt);
  }

  /** Run a prompt on the chosen machine, as events or as one JSON answer. */
  private async answer(req: Request, res: Response, prompt: string): Promise<void> {
    const mode = modeOf(req.body.mode);
    const think = req.body.think === true;
    const model = mode !== "cloud" ? ollamaService : groqService.enabled ? groqService : cloudOllamaService;
    const { signal } = req;

    if (!req.body.stream) {
      if (model === cloudOllamaService) await startGpu(signal);
      const content = await model.generateTextContent(prompt, { think, temperature: TEMPERATURE, signal });
      res.json({ success: true, content, metadata: { mode, generatedAt: new Date().toISOString() } });
      return;
    }

    await eventStream(req, res, async (send) => {
      if (model === cloudOllamaService) await startGpu(signal, send);
      let content = "";
      let thinkingText = "";
      const options = { think, temperature: TEMPERATURE, signal, failWhenCut: true };
      for await (const chunk of model.generateStream(prompt, options)) {
        if (model === cloudOllamaService) remoteGpuService.touch();
        if (chunk.type === "thinking") thinkingText += chunk.content;
        else content += chunk.content;
        if (!send(chunk)) return;
      }
      if (!content.trim()) throw new Error("The model returned no text. Please try again.");
      send({ type: "complete", content, thinkingText, mode });
    });
  }

  /**
   * Translate Markdown, keeping its layout and formulas.
   * Body: { text, targetLanguage, sourceLanguage?, mode?, stream? }
   *
   * As a stream it sends { type: "progress", text, done, total } while the translation
   * fills in, then { type: "complete", text }.
   */
  async translateContent(req: Request, res: Response): Promise<void> {
    const { sourceLanguage, targetLanguage, stream } = req.body ?? {};
    const text = requireText(req.body?.text, "Text is required for translation and must be a non-empty string");
    const mode = modeOf(req.body.mode);
    const { signal } = req;
    const srcLang = nllbCode(sourceLanguage, "en");

    const options = { srcLang, tgtLang: nllbCode(targetLanguage, "hi"), mode, signal };
    const local = translationService.place(mode) === "local";
    if (local && !env.NLLB_ENABLED) {
      throw new HttpStatusError(503, "This translation runs on this computer, and that is turned off. Set NLLB_ENABLED=true.");
    }

    if (!stream) {
      res.json({ success: true, translated: await translationService.translate(text, options) });
      return;
    }

    await eventStream(req, res, async (send) => {
      // If the GPU does not start, translate() continues on this computer.
      if (!local) await startGpu(signal, send).catch(() => signal.throwIfAborted());
      let result = text;
      for await (const progress of translationService.stream(text, options)) {
        result = progress.text;
        if (!send({ type: "progress", ...progress })) return;
      }
      send({ type: "complete", text: result });
    });
  }

  async getAllSessions(req: Request, res: Response): Promise<void> {
    res.json({ success: true, sessions: await stitchService.getAllSessionsForUser(req.params.userId) });
  }

  async getSession(req: Request, res: Response): Promise<void> {
    const { userId, sessionId } = req.params;
    const session = await stitchService.getSession(userId, sessionId);
    if (!session) throw new HttpStatusError(404, "Session not found");
    res.json({ success: true, session });
  }

  async saveSession(req: Request, res: Response): Promise<void> {
    const { userId, sessionId } = req.params;
    if (!req.body || typeof req.body !== "object") throw new HttpStatusError(400, "Invalid session data");
    res.json({ success: true, session: await stitchService.saveSession(userId, sessionId, req.body) });
  }

  async deleteSession(req: Request, res: Response): Promise<void> {
    await stitchService.deleteSession(req.params.userId, req.params.sessionId);
    res.json({ success: true, message: "Session deleted successfully" });
  }

  async updateSessionName(req: Request, res: Response): Promise<void> {
    const { userId, sessionId } = req.params;
    const name = requireText(req.body?.sessionName, "sessionName is required and must be a string", 200);
    await stitchService.updateSessionName(userId, sessionId, name);
    res.json({ success: true, message: "Session name updated successfully" });
  }
}

export const stitchController = new StitchController();
