import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { MEMORY_ROOT } from "../config.js";

export const digest = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function openStore(readOnly = false) {
  const directory = join(MEMORY_ROOT, "storage", "granola");
  if (!readOnly) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, "meetings.sqlite"), { readOnly });
  db.exec("PRAGMA busy_timeout=5000");
  if (!readOnly)
    db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS meetings(id TEXT PRIMARY KEY, title TEXT, date TEXT, revision TEXT, deleted INTEGER, transcript_deleted INTEGER, cloud_id TEXT, complete INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS attendees(meeting TEXT,email TEXT,name TEXT,role TEXT,PRIMARY KEY(meeting,email,name,role));
    CREATE INDEX IF NOT EXISTS attendee_email ON attendees(email,meeting);
    CREATE TABLE IF NOT EXISTS passages(ref TEXT PRIMARY KEY,meeting TEXT,kind TEXT,position INTEGER,stamp TEXT,speaker TEXT,body TEXT);
    CREATE INDEX IF NOT EXISTS meeting_passages ON passages(meeting,kind,position);
    CREATE VIRTUAL TABLE IF NOT EXISTS words USING fts5(body,content='passages',content_rowid='rowid');
    CREATE TRIGGER IF NOT EXISTS index_passage AFTER INSERT ON passages BEGIN INSERT INTO words(rowid,body) VALUES(new.rowid,new.body); END;
    CREATE TRIGGER IF NOT EXISTS remove_passage AFTER DELETE ON passages BEGIN INSERT INTO words(words,rowid,body) VALUES('delete',old.rowid,old.body); END;
    CREATE TABLE IF NOT EXISTS cached_segments(meeting TEXT,segment TEXT,ref TEXT,PRIMARY KEY(meeting,segment));
    CREATE TABLE IF NOT EXISTS transcript_attempts(meeting TEXT PRIMARY KEY, attempted INTEGER, status TEXT);
    CREATE TABLE IF NOT EXISTS transcript_jobs(meeting TEXT PRIMARY KEY, revision TEXT NOT NULL, due INTEGER NOT NULL, followup INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS fetch_leases(meeting TEXT PRIMARY KEY,owner TEXT,until INTEGER);
  `);
  return db;
}
export function transaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = fn();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
export function addPassage(db, meeting, kind, position, stamp, speaker, body) {
  if (typeof body !== "string" || !body.trim()) return;
  const ref = digest([meeting, kind, position, stamp, speaker, body]).slice(
    0,
    32,
  );
  db.prepare("INSERT OR IGNORE INTO passages VALUES(?,?,?,?,?,?,?)").run(
    ref,
    meeting,
    kind,
    position,
    stamp,
    speaker,
    body,
  );
}
