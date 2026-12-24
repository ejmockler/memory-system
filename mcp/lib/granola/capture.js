import fs from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { createDecipheriv } from "node:crypto";
import { MEMORY_ROOT } from "../config.js";
import { openStore, digest, transaction, addPassage } from "./store.js";

export const profile = join(homedir(), "Library/Application Support/Granola");
const getJSON = (v) => (typeof v === "string" ? JSON.parse(v) : v);
// Shared Granola-local decryption. The data key (DEK) lives at
// policy/granola-dek.env (0600, owner-only); readDek returns its hex or null
// when absent, and throws only when the file exists with unsafe permissions.
// decryptJsonFile opens any of Granola's AES-256-GCM `nonce|ct|tag` blobs
// (cache-v6, stored-accounts). cloud.js reuses both to read the access token.
export function readDek() {
  const keyFile = join(MEMORY_ROOT, "policy/granola-dek.env");
  let st;
  try {
    st = fs.lstatSync(keyFile);
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  if (!st.isFile() || st.uid !== process.getuid() || st.mode & 0o077)
    throw Error("Granola data key permissions");
  return (
    fs
      .readFileSync(keyFile, "utf8")
      .match(/^GRANOLA_DEK_HEX=([0-9a-f]{64})$/im)?.[1] || null
  );
}
export function decryptJsonFile(path, keyHex) {
  const bytes = fs.readFileSync(path);
  const cipher = createDecipheriv(
    "aes-256-gcm",
    Buffer.from(keyHex, "hex"),
    bytes.subarray(0, 12),
  );
  cipher.setAuthTag(bytes.subarray(-16));
  return JSON.parse(
    Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]),
  );
}
const sql = `select json_object('docs',(select json_group_array(json_object('id',id,'title',title,'date',created_at,'deleted',deleted_at,'trashed',was_trashed,'removed',transcript_deleted_at,'notes',notes_plain,'markdown',notes_markdown,'summary',summary,'people',people,'event',google_calendar_event)) from documents),
  'panels',(select json_group_array(json_object('id',p.document_id,'text',f.content_plain)) from document_panels p join document_panels_fts f on f.panel_id=p.id where p.deleted_at is null),
  'emails',(select json_group_array(json_object('id',document_id,'email',email)) from document_attendees));`;
// The live transcript window from the app's cache file, or {} when unreadable.
export function cachedTranscripts() {
  try {
    const key = readDek();
    if (!key) return {};
    const wrapper = decryptJsonFile(join(profile, "cache-v6.json.enc"), key);
    return getJSON(wrapper.cache)?.state?.transcripts || {};
  } catch {
    return {};
  }
}
// Local-database snapshot. Unused by the daemon since app 7.907 (the saved key
// no longer opens granola.db); kept for GRANOLA_SOURCE=local.
export function snapshot() {
  const key = readDek();
  if (!key) throw Error("Granola data key unavailable");
  const dir = fs.mkdtempSync(join(tmpdir(), "granola-snapshot-"));
  const files = ["granola.db", "granola.db-wal", "cache-v6.json.enc"];
  const stat = (name) => {
    try {
      const s = fs.statSync(join(profile, name), { bigint: true });
      return [s.ino, s.size, s.mtimeNs].join("/");
    } catch (e) {
      if (e.code === "ENOENT") return null;
      throw e;
    }
  };
  try {
    const before = files.map(stat);
    files.forEach((name, i) => {
      if (before[i])
        fs.copyFileSync(
          join(profile, name),
          join(dir, name),
          fs.constants.COPYFILE_FICLONE,
        );
    });
    if (files.some((name, i) => stat(name) !== before[i]))
      throw Error("Granola snapshot changed during capture");
    let output;
    try {
      output = execFileSync(
        "/opt/homebrew/bin/sqlcipher",
        ["-batch", "-bail", join(dir, "granola.db")],
        {
          input: `PRAGMA key="x'${key}'";\n${sql}`,
          encoding: "utf8",
          stdio: ["pipe", "pipe", "pipe"],
          maxBuffer: 128 * 1024 * 1024,
        },
      );
    } catch {
      throw Error("Granola database snapshot unreadable");
    }
    const data = JSON.parse(output.slice(output.indexOf("{")));
    for (const field of ["docs", "panels", "emails"])
      data[field] = getJSON(data[field]);
    let transcripts = {};
    if (before[2]) {
      const wrapper = decryptJsonFile(join(dir, files[2]), key);
      transcripts = getJSON(wrapper.cache).state.transcripts;
    }
    return { ...data, transcripts };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
export function capture(data = snapshot()) {
  const db = openStore();
  try {
    return transaction(db, () => {
      let changed = 0;
      for (const d of data.docs) {
        const people = getJSON(d.people) || {},
          event = getJSON(d.event) || {};
        const roster = [];
        function person(p, role) {
          if (!p || typeof p !== "object") return;
          const email = (p.email || "").trim().toLowerCase(),
            name = p.displayName || p.name || "";
          if (email || name) roster.push([email, name, role]);
        }
        for (const p of data.emails.filter((p) => p.id === d.id))
          person(p, "listed");
        for (const p of people.attendees || []) person(p, "listed");
        for (const p of event.attendees || []) person(p, "invited");
        person(event.organizer, "organizer");
        person(people.creator, "note creator");
        const panels = data.panels
          .filter((p) => p.id === d.id)
          .map((p) => p.text);
        const segments = data.transcripts[d.id] || [];
        const revision = digest([3, d, panels, roster, segments]);
        const old = db
          .prepare("SELECT revision,complete FROM meetings WHERE id=?")
          .get(d.id);
        if (old?.revision === revision) continue;
        const date = event.start?.dateTime || event.start?.date || d.date;
        const deleted = Number(Boolean(d.deleted || Number(d.trashed))),
          removed = Number(Boolean(d.removed));
        db.prepare(
          `INSERT INTO meetings(id,title,date,revision,deleted,transcript_deleted) VALUES(?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET title=excluded.title,date=excluded.date,revision=excluded.revision,deleted=excluded.deleted,transcript_deleted=excluded.transcript_deleted,
        complete=CASE WHEN excluded.deleted OR excluded.transcript_deleted THEN 0 ELSE complete END`,
        ).run(d.id, d.title || "", date, revision, deleted, removed);
        db.prepare("DELETE FROM attendees WHERE meeting=?").run(d.id);
        db.prepare(
          "DELETE FROM passages WHERE meeting=? AND (kind!='transcript' OR ?)",
        ).run(d.id, Number(!!(deleted || removed)));
        if (deleted || removed)
          db.prepare("DELETE FROM cached_segments WHERE meeting=?").run(d.id);
        if (!deleted) {
          for (const row of roster)
            db.prepare("INSERT OR IGNORE INTO attendees VALUES(?,?,?,?)").run(
              d.id,
              ...row,
            );
          for (const [kind, values] of [
            ["notes", [d.markdown || d.notes]],
            ["summary", [...panels, d.summary]],
          ]) {
            let n = 0;
            for (const value of new Set(values))
              if (typeof value === "string")
                for (const part of value.split(/\n+/))
                  addPassage(db, d.id, kind, n++, "", "", part.trim());
          }
          if (!removed && segments.length) {
            // A smaller app cache may contain only the latest window. Upsert by
            // original segment ID so eviction never erases earlier captured text.
            for (const s of segments) {
              if (s.document_id !== d.id || !s.text || !s.id) continue;
              const stamp = s.start_timestamp || "",
                speaker = s.detected_speaker_name || s.source || "unknown";
              const ref = digest([d.id, s.id, stamp, speaker, s.text]).slice(
                0,
                32,
              );
              const prior = db
                .prepare(
                  "SELECT ref FROM cached_segments WHERE meeting=? AND segment=?",
                )
                .get(d.id, s.id);
              if (prior?.ref === ref) continue;
              const oldRef =
                prior?.ref || digest([d.id, "cache", s.id]).slice(0, 32);
              db.prepare("DELETE FROM passages WHERE ref=?").run(oldRef);
              db.prepare("INSERT INTO passages VALUES(?,?,?,?,?,?,?)").run(
                ref,
                d.id,
                "transcript",
                Date.parse(stamp) || 0,
                stamp,
                speaker,
                s.text,
              );
              db.prepare(
                "INSERT OR REPLACE INTO cached_segments VALUES(?,?,?)",
              ).run(d.id, s.id, ref);
              if (old?.complete)
                db.prepare("UPDATE meetings SET complete=0 WHERE id=?").run(
                  d.id,
                );
            }
          }
        }
        if (deleted || removed) {
          db.prepare("DELETE FROM transcript_jobs WHERE meeting=?").run(d.id);
        } else {
          const due = Math.max(
            Date.now(),
            Date.parse(event.end?.dateTime || "") || 0,
          );
          db.prepare(
            "INSERT OR REPLACE INTO transcript_jobs VALUES(?,?,?,0)",
          ).run(d.id, revision, due);
        }
        changed++;
      }
      // Ids the server lists as deleted: tombstone the ones we hold.
      for (const id of data.deletedIds || []) {
        const held = db.prepare("SELECT deleted FROM meetings WHERE id=?").get(id);
        if (!held || held.deleted) continue;
        db.prepare("UPDATE meetings SET deleted=1,complete=0 WHERE id=?").run(id);
        for (const table of ["attendees", "passages", "cached_segments", "transcript_jobs"])
          db.prepare(`DELETE FROM ${table} WHERE meeting=?`).run(id);
        changed++;
      }
      return { meetings: data.docs.length, changed };
    });
  } finally {
    db.close();
  }
}
