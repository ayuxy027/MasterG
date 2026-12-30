import { db, fromJson, now, toJson } from "../db";
import { ChatHistory, ChatMessage } from "../types";
import { fileStorageService } from "./fileStorage.service";
import { vectorDBService } from "./vectordb.service";
import { isPathSegment } from "../utils/paths";

/** Most messages any read returns; older ones stay stored. */
const MAX_MESSAGES = 1000;

interface SessionRow {
  collection: string;
  language: string;
  grade: string;
  created_at: number;
  updated_at: number;
}

interface MessageRow {
  role: ChatMessage["role"];
  content: string;
  timestamp: number;
  sources_json: string | null;
  translated_content: string | null;
  translated_language: string | null;
}

/**
 * chat_<user>_<session>. Ids with "_" or characters that are replaced by it get
 * a hash as well: "a_b"+"c" and "a"+"b_c" must not share one vector collection.
 */
const collectionFor = (userId: string, sessionId: string): string => {
  const name = `chat_${userId}_${sessionId}`.replace(/[^a-zA-Z0-9_-]/g, "_");
  if (/^[a-zA-Z0-9-]*$/.test(userId + sessionId)) return name;
  return `${name}_${Bun.hash(JSON.stringify([userId, sessionId])).toString(36)}`;
};

const findSession = (userId: string, sessionId: string) =>
  db
    .query<SessionRow, any>(
      `SELECT collection, language, grade, created_at, updated_at FROM chat_sessions
       WHERE user_id = $userId AND session_id = $sessionId`
    )
    .get({ userId, sessionId });

/** Create the session row, or only move updated_at if it is already there. */
const touchSession = (userId: string, sessionId: string, at: number): void => {
  db.query(
    `INSERT INTO chat_sessions (user_id, session_id, collection, created_at, updated_at)
     VALUES ($userId, $sessionId, $collection, $at, $at)
     ON CONFLICT (user_id, session_id) DO UPDATE SET updated_at = excluded.updated_at`
  ).run({ userId, sessionId, collection: collectionFor(userId, sessionId), at });
};

export class ChatService {
  private ensureSession(userId: string, sessionId: string): SessionRow {
    let row = findSession(userId, sessionId);
    if (!row) {
      touchSession(userId, sessionId, now());
      row = findSession(userId, sessionId)!;
    }
    return row;
  }

  /** The session with its messages, created on first access. */
  async getOrCreateSession(
    userId: string,
    sessionId: string
  ): Promise<ChatHistory & { collectionName: string }> {
    const row = this.ensureSession(userId, sessionId);
    return {
      userId,
      sessionId,
      collectionName: row.collection,
      messages: await this.getRecentMessages(userId, sessionId, MAX_MESSAGES),
      language: row.language,
      grade: row.grade,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at),
    };
  }

  /** False once deleted. Work that took a while checks this before saving. */
  hasSession(userId: string, sessionId: string): boolean {
    return !!findSession(userId, sessionId);
  }

  /** Vector collection of a session, creating the session if needed. */
  async getCollectionName(userId: string, sessionId: string): Promise<string> {
    return this.ensureSession(userId, sessionId).collection;
  }

  /** The last `limit` messages, oldest first. */
  async getRecentMessages(
    userId: string,
    sessionId: string,
    limit: number = 10
  ): Promise<ChatMessage[]> {
    return db
      .query<MessageRow, any>(
        `SELECT role, content, timestamp, sources_json, translated_content, translated_language
         FROM chat_messages WHERE user_id = $userId AND session_id = $sessionId
         ORDER BY id DESC LIMIT $limit`
      )
      .all({ userId, sessionId, limit: Math.min(limit, MAX_MESSAGES) })
      .reverse()
      .map((row) => ({
        role: row.role,
        content: row.content,
        timestamp: new Date(row.timestamp),
        sources: fromJson(row.sources_json, []),
        translatedContent: row.translated_content,
        translatedLanguage: row.translated_language,
      }));
  }

  addMessage = db.transaction(
    (userId: string, sessionId: string, message: Omit<ChatMessage, "timestamp">): void => {
      const at = now();
      touchSession(userId, sessionId, at);
      db.query(
        `INSERT INTO chat_messages (user_id, session_id, role, content, timestamp, sources_json)
         VALUES ($userId, $sessionId, $role, $content, $at, $sources)`
      ).run({
        userId,
        sessionId,
        role: message.role,
        content: message.content,
        at,
        sources: toJson(message.sources),
      });
    }
  );

  async getAllSessionsForUser(userId: string): Promise<
    Array<{
      sessionId: string;
      collectionName: string;
      chatName?: string;
      messageCount: number;
      lastMessage?: string;
      createdAt: Date;
      updatedAt: Date;
    }>
  > {
    return db
      .query<any, any>(
        `SELECT s.session_id, s.collection, s.chat_name, s.created_at, s.updated_at,
           (SELECT count(*) FROM chat_messages m
             WHERE m.user_id = s.user_id AND m.session_id = s.session_id) AS message_count,
           (SELECT substr(m.content, 1, 100) FROM chat_messages m
             WHERE m.user_id = s.user_id AND m.session_id = s.session_id
             ORDER BY m.id DESC LIMIT 1) AS last_message
         FROM chat_sessions s WHERE s.user_id = $userId ORDER BY s.updated_at DESC`
      )
      .all({ userId })
      .map((row) => ({
        sessionId: row.session_id,
        collectionName: row.collection,
        chatName: row.chat_name || undefined,
        messageCount: row.message_count,
        lastMessage: row.last_message ?? undefined,
        createdAt: new Date(row.created_at),
        updatedAt: new Date(row.updated_at),
      }));
  }

  async updateChatName(userId: string, sessionId: string, chatName: string): Promise<void> {
    db.query(
      `UPDATE chat_sessions SET chat_name = $chatName, updated_at = $at
       WHERE user_id = $userId AND session_id = $sessionId`
    ).run({ userId, sessionId, chatName, at: now() });
  }

  async updateSessionSettings(
    userId: string,
    sessionId: string,
    settings: { language?: string; grade?: string }
  ): Promise<void> {
    db.query(
      `UPDATE chat_sessions SET language = coalesce($language, language),
         grade = coalesce($grade, grade), updated_at = $at
       WHERE user_id = $userId AND session_id = $sessionId`
    ).run({
      userId,
      sessionId,
      language: settings.language || null,
      grade: settings.grade || null,
      at: now(),
    });
  }

  /** Delete a session with its messages, documents, vectors and files. */
  async deleteSession(userId: string, sessionId: string): Promise<void> {
    db.transaction(() => {
      const collection =
        findSession(userId, sessionId)?.collection ?? collectionFor(userId, sessionId);
      const ids = { userId, sessionId };
      // Messages and document pages go with their parent rows (ON DELETE CASCADE).
      db.query(
        "DELETE FROM chat_sessions WHERE user_id = $userId AND session_id = $sessionId"
      ).run(ids);
      db.query("DELETE FROM documents WHERE user_id = $userId AND session_id = $sessionId").run(
        ids
      );
      db.query("DELETE FROM plans WHERE user_id = $userId AND session_id = $sessionId").run(ids);
      db.query(
        "DELETE FROM document_trees WHERE user_id = $userId AND session_id = $sessionId"
      ).run(ids);
      vectorDBService.deleteCollection(collection);
    })();

    // The files are removed recursively, so never let an id such as ".." through.
    if (isPathSegment(userId) && isPathSegment(sessionId)) {
      await fileStorageService.deleteSessionFiles(userId, sessionId);
    }
  }

  /**
   * Store a translation on the newest message with this text. The frontend has
   * no message ids, so the text is the only way to find it.
   */
  async saveMessageTranslation(
    userId: string,
    sessionId: string,
    originalContent: string,
    translatedContent: string,
    translatedLanguage: string
  ): Promise<void> {
    db.query(
      `UPDATE chat_messages SET translated_content = $translatedContent,
         translated_language = $translatedLanguage
       WHERE id = (SELECT id FROM chat_messages
         WHERE user_id = $userId AND session_id = $sessionId AND content = $originalContent
         ORDER BY id DESC LIMIT 1)`
    ).run({ userId, sessionId, originalContent, translatedContent, translatedLanguage });
  }
}

export const chatService = new ChatService();
