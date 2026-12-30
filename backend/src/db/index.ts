/**
 * Local database: one SQLite file through Bun's native driver.
 * Holds chats, documents, sessions and the vectors used for search.
 */
import { Database } from "bun:sqlite";
import { mkdirSync } from "fs";
import path from "path";
import { SCHEMA } from "./schema";

const DB_PATH =
  process.env.MASTERG_DB_PATH || path.resolve(import.meta.dir, "../../data/masterg.db");

function open(file: string): Database {
  if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
  const database = new Database(file, { create: true, strict: true });
  // First, so that the statements below wait for a lock instead of failing.
  database.run("PRAGMA busy_timeout = 5000");
  // WAL lets reads continue during a write. NORMAL is safe with WAL: a power cut
  // can lose the last commits but cannot corrupt the file.
  database.run("PRAGMA journal_mode = WAL");
  database.run("PRAGMA synchronous = NORMAL");
  database.run("PRAGMA foreign_keys = ON");
  database.run("PRAGMA temp_store = MEMORY");
  database.run("PRAGMA cache_size = -16000");
  database.run("PRAGMA mmap_size = 268435456");
  database.run(SCHEMA);
  return database;
}

/**
 * Shared connection. Use db.query(sql): it caches the prepared statement.
 * Named parameters are passed without a prefix: query("... $id").get({ id }).
 */
export const db = open(DB_PATH);

export function closeDatabase(): void {
  db.run("PRAGMA optimize");
  db.close();
}

/** Current time as stored in the database: milliseconds since the epoch. */
export const now = (): number => Date.now();

export const toJson = (value: unknown): string | null =>
  value === undefined || value === null ? null : JSON.stringify(value);

export const fromJson = <T>(text: string | null | undefined, fallback: T): T =>
  text ? (JSON.parse(text) as T) : fallback;
