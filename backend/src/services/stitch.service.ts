import { db, fromJson, now } from "../db";

export interface StitchSessionData {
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
  markdownEnabled?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export type StitchSessionUpdate = Partial<
  Omit<StitchSessionData, "userId" | "sessionId" | "createdAt" | "updatedAt">
>;

interface StitchRow {
  session_name: string | null;
  topic: string;
  grade: string;
  subject: string;
  custom_grade: string | null;
  custom_subject: string | null;
  english_content: string;
  thinking_text: string | null;
  translations_json: string;
  markdown_enabled: number;
  created_at: number;
  updated_at: number;
}

function toSession(userId: string, sessionId: string, row: StitchRow): StitchSessionData {
  return {
    userId,
    sessionId,
    sessionName: row.session_name || undefined,
    topic: row.topic,
    grade: row.grade,
    subject: row.subject,
    customGrade: row.custom_grade || undefined,
    customSubject: row.custom_subject || undefined,
    englishContent: row.english_content,
    thinkingText: row.thinking_text || undefined,
    translatedContent: fromJson<Record<string, string>>(row.translations_json, {}),
    markdownEnabled: row.markdown_enabled === 1,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  };
}

const findRow = (userId: string, sessionId: string): StitchRow | null =>
  db
    .query<StitchRow, { userId: string; sessionId: string }>(
      `SELECT session_name, topic, grade, subject, custom_grade, custom_subject,
              english_content, thinking_text, translations_json, markdown_enabled,
              created_at, updated_at
       FROM stitch_sessions WHERE user_id = $userId AND session_id = $sessionId`
    )
    .get({ userId, sessionId });

function autoName(row: StitchRow): string | null {
  if (!row.topic) return null;
  const grade = row.custom_grade || (row.grade ? `Class ${row.grade}` : "");
  const subject = row.custom_subject || row.subject || "General";
  return `${row.topic}${grade ? ` - ${grade}` : ""} - ${subject}`;
}

/** Apply the fields that were sent with a usable type; keep all the others. */
function merge(row: StitchRow, data: StitchSessionUpdate): StitchRow {
  const next = { ...row };
  const input = data as Record<string, unknown>;

  for (const [field, column] of [
    ["topic", "topic"],
    ["grade", "grade"],
    ["subject", "subject"],
    ["englishContent", "english_content"],
  ] as const) {
    const value = input[field];
    if (typeof value === "string" || typeof value === "number") next[column] = String(value);
  }

  for (const [field, column] of [
    ["customGrade", "custom_grade"],
    ["customSubject", "custom_subject"],
    ["thinkingText", "thinking_text"],
  ] as const) {
    const value = input[field];
    if (typeof value === "string" || value === null) next[column] = value as string | null;
  }

  const translations = input.translatedContent;
  if (translations && typeof translations === "object" && !Array.isArray(translations)) {
    next.translations_json = JSON.stringify(
      Object.fromEntries(
        Object.entries(translations).filter(([, text]) => typeof text === "string")
      )
    );
  }

  if (typeof data.markdownEnabled === "boolean") {
    next.markdown_enabled = data.markdownEnabled ? 1 : 0;
  }

  // A name the user chose survives auto-save; a generated one follows the topic.
  if (typeof data.sessionName === "string" && data.sessionName) {
    next.session_name = data.sessionName;
  } else if (!row.session_name || row.session_name === autoName(row)) {
    next.session_name = autoName(next) ?? row.session_name;
  }

  return next;
}

export class StitchService {
  /**
   * Save or update a Stitch session
   */
  async saveSession(
    userId: string,
    sessionId: string,
    data: StitchSessionUpdate
  ): Promise<StitchSessionData> {
    const save = db.transaction(() => {
      const time = now();
      const row = merge(
        findRow(userId, sessionId) ?? {
          session_name: null,
          topic: "",
          grade: "",
          subject: "",
          custom_grade: null,
          custom_subject: null,
          english_content: "",
          thinking_text: null,
          translations_json: "{}",
          markdown_enabled: 0,
          created_at: time,
          updated_at: time,
        },
        data
      );
      row.updated_at = time;

      db.query(
        `INSERT INTO stitch_sessions (
           user_id, session_id, session_name, topic, grade, subject, custom_grade,
           custom_subject, english_content, thinking_text, translations_json,
           markdown_enabled, created_at, updated_at
         ) VALUES (
           $userId, $sessionId, $session_name, $topic, $grade, $subject, $custom_grade,
           $custom_subject, $english_content, $thinking_text, $translations_json,
           $markdown_enabled, $created_at, $updated_at
         )
         ON CONFLICT (user_id, session_id) DO UPDATE SET
           session_name = excluded.session_name, topic = excluded.topic,
           grade = excluded.grade, subject = excluded.subject,
           custom_grade = excluded.custom_grade, custom_subject = excluded.custom_subject,
           english_content = excluded.english_content, thinking_text = excluded.thinking_text,
           translations_json = excluded.translations_json,
           markdown_enabled = excluded.markdown_enabled, updated_at = excluded.updated_at`
      ).run({ userId, sessionId, ...row });

      return toSession(userId, sessionId, row);
    });
    return save();
  }

  /**
   * Get a Stitch session
   */
  async getSession(
    userId: string,
    sessionId: string
  ): Promise<StitchSessionData | null> {
    const row = findRow(userId, sessionId);
    return row ? toSession(userId, sessionId, row) : null;
  }

  /**
   * Get all sessions for a user
   */
  async getAllSessionsForUser(userId: string): Promise<
    Array<{
      sessionId: string;
      sessionName?: string;
      topic: string;
      grade: string;
      subject: string;
      hasContent: boolean;
      translationCount: number;
      createdAt: Date;
      updatedAt: Date;
    }>
  > {
    // The list needs two facts about the content, not the content itself
    const rows = db
      .query<any, { userId: string }>(
        `SELECT session_id, session_name, topic, grade, subject, created_at, updated_at,
                trim(english_content, char(9, 10, 11, 12, 13, 32)) <> '' AS has_content,
                (SELECT count(*) FROM json_each(translations_json)) AS translation_count
         FROM stitch_sessions WHERE user_id = $userId ORDER BY updated_at DESC`
      )
      .all({ userId });

    return rows.map((row) => ({
      sessionId: row.session_id,
      sessionName: row.session_name || undefined,
      topic: row.topic,
      grade: row.grade,
      subject: row.subject,
      hasContent: row.has_content === 1,
      translationCount: row.translation_count,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at),
    }));
  }

  /**
   * Delete a Stitch session
   */
  async deleteSession(userId: string, sessionId: string): Promise<void> {
    db.query(
      "DELETE FROM stitch_sessions WHERE user_id = $userId AND session_id = $sessionId"
    ).run({ userId, sessionId });
  }

  /**
   * Update session name
   */
  async updateSessionName(
    userId: string,
    sessionId: string,
    sessionName: string
  ): Promise<void> {
    db.query(
      `UPDATE stitch_sessions SET session_name = $sessionName, updated_at = $time
       WHERE user_id = $userId AND session_id = $sessionId`
    ).run({ userId, sessionId, sessionName, time: now() });
  }
}

export const stitchService = new StitchService();
