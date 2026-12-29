import { Request, Response, publicMessage } from "../http";
import {
  lmrService,
  resolveLanguageName,
  type LMRContent,
} from "../services/lmr.service";
import { LanguageCode } from "../config/constants";
import { uploadController } from "./upload.controller";
import { db, fromJson, now, toJson } from "../db";
import { SupportedLanguageCode } from "../services/language.service";

type Part = keyof LMRContent;

/** A generated part, kept with the language and tone it was made for. */
interface Cached<T> {
  language: string;
  tone?: string;
  data: T;
}

const COLUMNS: Record<Part, string> = {
  summary: "summary_json",
  questions: "questions_json",
  quiz: "quiz_json",
  recallNotes: "recall_notes_json",
};

function readCache<K extends Part>(
  fileId: string,
  part: K,
  language: string,
  tone?: string
): LMRContent[K] | undefined {
  const row = db
    .query(`SELECT ${COLUMNS[part]} AS json FROM lmr_history WHERE file_id = $fileId`)
    .get({ fileId }) as { json: string | null } | null;
  const cached = fromJson<Cached<LMRContent[K]> | null>(row?.json, null);
  if (!cached || cached.language !== resolveLanguageName(language)) return;
  if (tone !== undefined && cached.tone !== tone) return;
  return cached.data;
}

/** Does nothing for a file that was not uploaded through LMR. */
function writeCache<K extends Part>(
  fileId: string,
  part: K,
  data: LMRContent[K],
  language: string,
  tone?: string
): void {
  // An empty list is a failed generation: ask the model again next time
  if (Array.isArray(data) && data.length === 0) return;
  try {
    db.query(
      `UPDATE lmr_history SET ${COLUMNS[part]} = $json, language = $language,
         tone = COALESCE($tone, tone), updated_at = $at WHERE file_id = $fileId`
    ).run({
      fileId,
      json: toJson({ language: resolveLanguageName(language), tone, data }),
      language,
      tone: tone ?? null,
      at: now(),
    });
  } catch (error) {
    console.error("LMR cache write failed:", (error as Error).message);
  }
}

/** Serve all four parts, generating and saving the ones not cached. */
function allContent(
  fileId: string,
  language: string,
  signal: AbortSignal,
  summaryTone?: string
): Promise<LMRContent> {
  const cached: Partial<LMRContent> = {
    summary: readCache(fileId, "summary", language, summaryTone),
    questions: readCache(fileId, "questions", language),
    quiz: readCache(fileId, "quiz", language),
    recallNotes: readCache(fileId, "recallNotes", language),
  };
  return lmrService.getAllContent(
    fileId,
    language as LanguageCode,
    cached,
    signal,
    (part, value) =>
      writeCache(fileId, part, value, language, part === "summary" ? "professional" : undefined)
  );
}

interface HistoryRow {
  id: string;
  file_id: string;
  file_name: string;
  user_id: string | null;
  session_id: string | null;
  language: string;
  tone: string;
  summary_json: string | null;
  questions_json: string | null;
  quiz_json: string | null;
  recall_notes_json: string | null;
  created_at: number;
  updated_at: number;
}

function toHistory(row: HistoryRow) {
  const data = <T>(json: string | null) =>
    fromJson<Cached<T> | null>(json, null)?.data;
  return {
    _id: row.id,
    fileId: row.file_id,
    fileName: row.file_name,
    userId: row.user_id ?? undefined,
    sessionId: row.session_id ?? undefined,
    language: row.language,
    tone: row.tone,
    hasSummary: row.summary_json !== null,
    hasQuestions: row.questions_json !== null,
    hasQuiz: row.quiz_json !== null,
    hasRecallNotes: row.recall_notes_json !== null,
    summary: data(row.summary_json),
    questions: data(row.questions_json) ?? [],
    quiz: data(row.quiz_json) ?? [],
    recallNotes: data(row.recall_notes_json) ?? [],
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  };
}

export class LMRController {
  /**
   * Upload and process document for LMR
   * Reuses the existing upload functionality
   */
  async uploadDocument(req: Request, res: Response): Promise<void> {
    try {
      // Store original json function
      const originalJson = res.json.bind(res);

      // Override json to intercept response and save history
      res.json = function (body: any) {
        if (body.success && body.fileId) {
          try {
            db.query(
              `INSERT OR IGNORE INTO lmr_history
                 (id, file_id, file_name, user_id, session_id, created_at, updated_at)
               VALUES ($id, $fileId, $fileName, $userId, $sessionId, $at, $at)`
            ).run({
              id: crypto.randomUUID(),
              fileId: body.fileId,
              fileName: body.fileName || req.file?.originalname || "Unknown",
              userId: req.body.userId ?? null,
              sessionId: req.body.sessionId ?? null,
              at: now(),
            });
          } catch (error) {
            console.error("LMR history write failed:", (error as Error).message);
          }
        }
        return originalJson(body);
      };

      // Delegate to existing upload controller
      await uploadController.uploadFile(req, res);
    } catch (error) {
      res.status(500).json({
        success: false,
        error:
          publicMessage(error, "Failed to upload document"),
      });
    }
  }

  /**
   * Generate summary for a document
   */
  async generateSummary(req: Request, res: Response): Promise<void> {
    try {
      const { fileId, language = "english", tone = "professional" } = req.body;

      if (!fileId) {
        res.status(400).json({
          success: false,
          error: "fileId is required",
        });
        return;
      }

      const cached = readCache(fileId, "summary", language, tone);
      if (cached) {
        res.status(200).json({ success: true, data: cached });
        return;
      }

      const summary = await lmrService.generateSummary(
        fileId,
        language as LanguageCode,
        tone,
        req.signal
      );
      writeCache(fileId, "summary", summary, language, tone);

      res.status(200).json({
        success: true,
        data: summary,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error:
          publicMessage(error, "Failed to generate summary"),
      });
    }
  }

  /**
   * Generate questions for a document
   */
  async generateQuestions(req: Request, res: Response): Promise<void> {
    try {
      const { fileId, language = "english", count = 10 } = req.body;

      if (!fileId) {
        res.status(400).json({
          success: false,
          error: "fileId is required",
        });
        return;
      }

      const cached = readCache(fileId, "questions", language);
      if (cached) {
        res.status(200).json({ success: true, data: cached });
        return;
      }

      const questions = await lmrService.generateQuestions(
        fileId,
        language as LanguageCode,
        parseInt(count) || 10,
        req.signal
      );
      writeCache(fileId, "questions", questions, language);

      res.status(200).json({
        success: true,
        data: questions,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error:
          publicMessage(error, "Failed to generate questions"),
      });
    }
  }

  /**
   * Generate quiz for a document
   */
  async generateQuiz(req: Request, res: Response): Promise<void> {
    try {
      const { fileId, language = "english", count = 10 } = req.body;

      if (!fileId) {
        res.status(400).json({
          success: false,
          error: "fileId is required",
        });
        return;
      }

      const cached = readCache(fileId, "quiz", language);
      if (cached) {
        res.status(200).json({ success: true, data: cached });
        return;
      }

      const quiz = await lmrService.generateQuiz(
        fileId,
        language as LanguageCode,
        parseInt(count) || 10,
        req.signal
      );
      writeCache(fileId, "quiz", quiz, language);

      res.status(200).json({
        success: true,
        data: quiz,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error:
          publicMessage(error, "Failed to generate quiz"),
      });
    }
  }

  /**
   * Generate recall notes for a document
   */
  async generateRecallNotes(req: Request, res: Response): Promise<void> {
    try {
      const { fileId, language = "english" } = req.body;

      if (!fileId) {
        res.status(400).json({
          success: false,
          error: "fileId is required",
        });
        return;
      }

      const cached = readCache(fileId, "recallNotes", language);
      if (cached) {
        res.status(200).json({ success: true, data: cached });
        return;
      }

      const recallNotes = await lmrService.generateRecallNotes(
        fileId,
        language as LanguageCode,
        req.signal
      );
      writeCache(fileId, "recallNotes", recallNotes, language);

      res.status(200).json({
        success: true,
        data: recallNotes,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error:
          publicMessage(error, "Failed to generate recall notes"),
      });
    }
  }

  /**
   * Generate all content at once
   */
  async generateAllContent(req: Request, res: Response): Promise<void> {
    try {
      const { fileId, language = "english" } = req.body;

      if (!fileId) {
        res.status(400).json({
          success: false,
          error: "fileId is required",
        });
        return;
      }


      const content = await allContent(fileId, language, req.signal, "professional");

      res.status(200).json({
        success: true,
        data: content,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error:
          publicMessage(error, "Failed to generate content"),
      });
    }
  }

  /**
   * Get LMR history for a user or session
   */
  async getHistory(req: Request, res: Response): Promise<void> {
    try {
      const { userId, sessionId, limit = 10 } = req.query;

      if (!userId && !sessionId) {
        res.status(400).json({
          success: false,
          error: "userId or sessionId is required",
        });
        return;
      }

      const filters: string[] = [];
      if (userId) filters.push("user_id = $userId");
      if (sessionId) filters.push("session_id = $sessionId");
      const max = Math.min(100, Math.max(1, parseInt(limit as string) || 10));

      const rows = db
        .query(
          `SELECT id, file_id, file_name, user_id, session_id, language, tone,
                  summary_json, questions_json, quiz_json, recall_notes_json,
                  created_at, updated_at
           FROM lmr_history WHERE ${filters.join(" AND ")}
           ORDER BY created_at DESC LIMIT $max`
        )
        .all({
          max,
          ...(userId ? { userId: String(userId) } : {}),
          ...(sessionId ? { sessionId: String(sessionId) } : {}),
        }) as HistoryRow[];
      const history = rows.map(toHistory);

      res.status(200).json({
        success: true,
        data: history,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error:
          publicMessage(error, "Failed to fetch history"),
      });
    }
  }

  /**
   * Delete a history entry
   */
  async deleteHistory(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;

      if (!id) {
        res.status(400).json({
          success: false,
          error: "History ID is required",
        });
        return;
      }

      const { changes } = db.query("DELETE FROM lmr_history WHERE id = $id").run({ id });

      if (changes === 0) {
        res.status(404).json({
          success: false,
          error: "History entry not found",
        });
        return;
      }

      res.status(200).json({
        success: true,
        message: "History entry deleted successfully",
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error:
          publicMessage(error, "Failed to delete history"),
      });
    }
  }

  /**
   * Translate LMR content to target language using NLLB-200
   */
  async translateContent(req: Request, res: Response): Promise<void> {
    try {
      const { content, targetLanguage } = req.body;

      if (!content) {
        res.status(400).json({
          success: false,
          error: "content is required",
        });
        return;
      }

      if (!targetLanguage) {
        res.status(400).json({
          success: false,
          error: "targetLanguage is required",
        });
        return;
      }

      // English doesn't need translation
      if (targetLanguage === 'en' || targetLanguage === 'english') {
        res.status(200).json({
          success: true,
          data: content,
        });
        return;
      }

      const translated = await lmrService.translateContent(
        content,
        targetLanguage as SupportedLanguageCode,
        req.signal
      );

      res.status(200).json({
        success: true,
        data: translated,
      });
    } catch (error) {
      console.error("Translation error:", error);
      res.status(500).json({
        success: false,
        error:
          publicMessage(error, "Failed to translate content"),
      });
    }
  }
}

export const lmrController = new LMRController();
