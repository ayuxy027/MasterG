import { db, now } from "../db";

export interface BoardSessionSummary {
  sessionId: string;
  sessionName: string | null;
  updatedAt: Date;
  cardCount: number;
  stickyNoteCount: number;
  drawingPathCount: number;
}

/** Fields of a save request. An omitted field keeps its stored value. */
export interface BoardSessionPatch {
  sessionName?: unknown;
  drawingPaths?: unknown;
  cards?: unknown;
  stickyNotes?: unknown;
  viewOffset?: unknown;
  zoom?: unknown;
}

interface BoardRow {
  user_id: string;
  session_id: string;
  session_name: string | null;
  drawing_json: string;
  cards_json: string;
  sticky_notes_json: string;
  view_x: number;
  view_y: number;
  zoom: number;
  created_at: number;
  updated_at: number;
}

const COLUMNS = `user_id, session_id, session_name, drawing_json, cards_json,
  sticky_notes_json, view_x, view_y, zoom, created_at, updated_at`;

const STICKY_DEFAULTS = {
  enableMarkdown: false,
  ruled: false,
  fontSize: 14,
  fontFamily: "Inter",
  isBold: false,
  isItalic: false,
  isUnderline: false,
};

/** JSON text for an array column, or null when the field was omitted. */
function arrayColumn(name: string, value: unknown, defaults?: object): string | null {
  if (value === undefined) return null;
  if (value === null) return "[]";
  if (!Array.isArray(value) || !value.every((item) => item !== null && typeof item === "object")) {
    throw new TypeError(`${name} must be an array of objects`);
  }
  return JSON.stringify(defaults ? value.map((item) => ({ ...defaults, ...item })) : value);
}

function numberColumn(name: string, value: unknown, fallback: number): number | null {
  if (value === undefined) return null;
  if (value === null) return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) throw new TypeError(`${name} must be a number`);
  return number;
}

/**
 * The session as the API returns it, already serialised: the stored arrays are
 * JSON text, so they go into the response without being parsed again.
 */
function serialize(row: BoardRow): string {
  const head = JSON.stringify({
    userId: row.user_id,
    sessionId: row.session_id,
    sessionName: row.session_name || undefined,
    viewOffset: { x: row.view_x, y: row.view_y },
    zoom: row.zoom || 1,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  });
  return `${head.slice(0, -1)},"drawingPaths":${row.drawing_json},"cards":${row.cards_json},"stickyNotes":${row.sticky_notes_json}}`;
}

export class BoardService {
  /** Create or update a session. Returns it as JSON text. */
  saveSession(userId: string, sessionId: string, data: BoardSessionPatch): string {
    const { sessionName, viewOffset } = data;
    if (sessionName != null && typeof sessionName !== "string" && typeof sessionName !== "number") {
      throw new TypeError("sessionName must be a string");
    }
    const offset = viewOffset as { x?: unknown; y?: unknown } | null | undefined;

    const row = db
      .query(
        `INSERT INTO board_sessions (${COLUMNS})
         VALUES ($userId, $sessionId, $name, COALESCE($drawing, '[]'), COALESCE($cards, '[]'),
                 COALESCE($notes, '[]'), COALESCE($x, 0), COALESCE($y, 0), COALESCE($zoom, 1), $at, $at)
         ON CONFLICT (user_id, session_id) DO UPDATE SET
           session_name = COALESCE($name, session_name),
           drawing_json = COALESCE($drawing, drawing_json),
           cards_json = COALESCE($cards, cards_json),
           sticky_notes_json = COALESCE($notes, sticky_notes_json),
           view_x = COALESCE($x, view_x),
           view_y = COALESCE($y, view_y),
           zoom = COALESCE($zoom, zoom),
           updated_at = $at
         RETURNING ${COLUMNS}`
      )
      .get({
        userId,
        sessionId,
        // An explicit null clears the name; "" reads back as no name.
        name: sessionName === undefined ? null : String(sessionName ?? ""),
        drawing: arrayColumn("drawingPaths", data.drawingPaths),
        cards: arrayColumn("cards", data.cards),
        notes: arrayColumn("stickyNotes", data.stickyNotes, STICKY_DEFAULTS),
        x: offset === undefined ? null : numberColumn("viewOffset.x", offset?.x ?? 0, 0),
        y: offset === undefined ? null : numberColumn("viewOffset.y", offset?.y ?? 0, 0),
        zoom: numberColumn("zoom", data.zoom, 1),
        at: now(),
      }) as BoardRow;

    return serialize(row);
  }

  /** The session as JSON text, or null when it does not exist. */
  getSession(userId: string, sessionId: string): string | null {
    const row = db
      .query(
        `SELECT ${COLUMNS} FROM board_sessions
         WHERE user_id = $userId AND session_id = $sessionId`
      )
      .get({ userId, sessionId }) as BoardRow | null;
    return row && serialize(row);
  }

  /** A user's sessions, newest first, with item counts instead of contents. */
  getAllSessionsForUser(userId: string): BoardSessionSummary[] {
    const rows = db
      .query(
        `SELECT session_id AS sessionId, session_name AS sessionName, updated_at AS updatedAt,
                json_array_length(cards_json) AS cardCount,
                json_array_length(sticky_notes_json) AS stickyNoteCount,
                json_array_length(drawing_json) AS drawingPathCount
         FROM board_sessions WHERE user_id = $userId ORDER BY updated_at DESC`
      )
      .all({ userId }) as Array<Omit<BoardSessionSummary, "updatedAt"> & { updatedAt: number }>;
    return rows.map((row) => ({ ...row, updatedAt: new Date(row.updatedAt) }));
  }

  deleteSession(userId: string, sessionId: string): boolean {
    return (
      db
        .query("DELETE FROM board_sessions WHERE user_id = $userId AND session_id = $sessionId")
        .run({ userId, sessionId }).changes > 0
    );
  }

  updateSessionName(userId: string, sessionId: string, sessionName: string): boolean {
    return (
      db
        .query(
          `UPDATE board_sessions SET session_name = $sessionName, updated_at = $at
           WHERE user_id = $userId AND session_id = $sessionId`
        )
        .run({ userId, sessionId, sessionName, at: now() }).changes > 0
    );
  }
}

export const boardService = new BoardService();
