import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { transaction, addPassage, digest } from "./store.js";
import { profile, readDek, decryptJsonFile } from "./capture.js";

// Granola keeps full transcripts server-side; the desktop cache holds at most
// a trailing window. We reach the server the way the desktop app does: the
// internal api.granola.ai endpoints, keyed by the SAME desktop document UUID
// the local snapshot already stores, authenticated with the account access
// token. There is no separate note-id namespace and no discovery step.
//
// The access token is read fresh from Granola's own stored-accounts.json.enc
// on every request (decrypted with the data key). The running app refreshes it
// in place; we never call the refresh endpoint ourselves, because its refresh
// tokens are single-use and spending one would invalidate the live app
// session. When the app is closed long enough for the token to expire we
// simply report cloud_authorization_needed and let the job wait.

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function accessToken() {
  try {
    const key = readDek();
    if (!key) return null;
    const acc = decryptJsonFile(
      join(profile, "stored-accounts.json.enc"),
      key,
    );
    const token = acc?.accountsById?.[acc.currentUserId]?.tokens?.access_token;
    if (typeof token !== "string" || !token) return null;
    const payload = token.split(".")[1];
    if (payload) {
      const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
      // Treat a token within 30s of expiry as unusable rather than racing it.
      if (claims.exp && claims.exp * 1000 <= Date.now() + 30_000) return null;
    }
    return token;
  } catch {
    return null;
  }
}

async function request(path, token, body, signal) {
  const url =
    "https://api.granola.ai/" + (/^v\d+\//.test(path) ? path : "v1/" + path);
  const r = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      "X-Client-Version": "7.907.0",
      "X-Granola-Platform": "darwin",
      "Accept-Encoding": "gzip",
    },
    body: JSON.stringify(body),
    redirect: "error",
    signal,
  });
  if (!r.ok) throw Error("http_" + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  // We set Accept-Encoding ourselves, so undici does not auto-inflate; detect
  // the gzip magic and decompress, falling back to identity.
  const text =
    buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b
      ? gunzipSync(buf).toString()
      : buf.toString();
  return JSON.parse(text);
}

const getJSON = (v) => (typeof v === "string" ? JSON.parse(v) : v || {});

// Plain text of a panel: ProseMirror JSON (one line per block), else the HTML
// the server also keeps, with tags dropped.
function panelText(panel) {
  const lines = [];
  const walk = (node) => {
    if (!node || typeof node !== "object") return "";
    if (typeof node.text === "string") return node.text;
    const kids = Array.isArray(node.content) ? node.content : [];
    if (kids.some((k) => k && (typeof k.text === "string" || k.type === "hardBreak"))) {
      const line = kids.map((k) => (k.type === "hardBreak" ? " " : walk(k))).join("").trim();
      if (line) lines.push(line);
      return "";
    }
    kids.forEach(walk);
    return "";
  };
  walk(getJSON(panel.content));
  if (lines.length) return lines.join("\n");
  return typeof panel.original_content === "string"
    ? panel.original_content
        .replace(/<\/(p|li|h\d|div)>|<br\s*\/?>/gi, "\n")
        .replace(/<[^>]+>/g, "")
        .replace(/&nbsp;/g, " ")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .trim()
    : "";
}

// The meeting list, read from Granola's servers in the shape capture() takes
// from the local database. Since app 7.907 the saved data key no longer opens
// granola.db, so the server is the source for documents and panels; the local
// cache file (still readable) only contributes its live transcript window.
// Panels are refetched only for documents whose update stamps moved (or hourly).
const panelMemo = new Map();
export async function cloudSnapshot({
  token = accessToken(),
  read = request,
  transcripts = {},
  now = Date.now(),
} = {}) {
  if (!token) throw Error("cloud_authorization_needed");
  const docs = [],
    deletedIds = new Set();
  for (let offset = 0; ; offset += 100) {
    const page = await read(
      "v2/get-documents",
      token,
      { limit: 100, offset, include_last_viewed_panel: true },
      AbortSignal.timeout(60000),
    );
    if (!Array.isArray(page?.docs)) throw Error("invalid_document_list");
    docs.push(...page.docs.filter((d) => d && UUID.test(d.id)));
    for (const id of page.deleted || [])
      if (typeof id === "string" && UUID.test(id)) deletedIds.add(id);
    if (page.docs.length < 100) break;
  }
  const panels = [];
  for (const d of docs) {
    if (d.deleted_at) continue;
    const stamp = [d.updated_at, d.last_viewed_panel?.content_updated_at].join("/");
    let memo = panelMemo.get(d.id);
    if (!memo || memo.stamp !== stamp || now - memo.at > 3600_000) {
      const list = await read(
        "get-document-panels",
        token,
        { document_id: d.id },
        AbortSignal.timeout(60000),
      );
      if (!Array.isArray(list)) throw Error("invalid_panel_list");
      memo = {
        stamp,
        at: now,
        texts: list
          .filter((p) => p && !p.deleted_at)
          .map(panelText)
          .filter(Boolean),
      };
      panelMemo.set(d.id, memo);
    }
    for (const text of memo.texts) panels.push({ id: d.id, text });
  }
  return {
    docs: docs.map((d) => ({
      id: d.id,
      title: d.title,
      date: d.created_at,
      deleted: d.deleted_at,
      trashed: d.was_trashed,
      removed: d.transcript_deleted_at,
      notes: d.notes_plain,
      markdown: d.notes_markdown,
      summary: d.summary,
      people: d.people,
      event: d.google_calendar_event,
    })),
    panels,
    emails: [],
    deletedIds: [...deletedIds],
    transcripts,
  };
}

// Resolve a meeting that is not in the local snapshot (e.g. older or on a fresh
// machine) by its desktop UUID. get-documents-batch returns the same document
// rows the local database mirrors. Publication uses INSERT OR IGNORE so an
// intervening local tombstone always wins.
export async function fillMeeting(
  db,
  id,
  { token = accessToken(), read = request } = {},
) {
  if (!UUID.test(id)) return { status: "invalid_meeting_id" };
  if (!token) return { status: "cloud_authorization_needed" };
  try {
    const res = await read(
      "get-documents-batch",
      token,
      { document_ids: [id] },
      AbortSignal.timeout(60000),
    );
    const doc = (res?.docs || []).find((d) => d && d.id === id);
    if (!doc || doc.deleted_at) return { status: "cloud_meeting_unavailable" };
    const people = getJSON(doc.people),
      event = getJSON(doc.google_calendar_event);
    const date = event.start?.dateTime || event.start?.date || doc.created_at;
    return transaction(db, () => {
      const inserted = db
        .prepare(
          "INSERT OR IGNORE INTO meetings(id,title,date,revision,deleted,transcript_deleted) VALUES(?,?,?,?,0,0)",
        )
        .run(id, doc.title || "", date, digest(doc));
      if (inserted.changes) {
        for (const [kind, body] of [
          ["notes", doc.notes_markdown || doc.notes_plain],
          ["summary", typeof doc.summary === "string" ? doc.summary : null],
        ])
          if (typeof body === "string")
            body
              .split(/\n+/)
              .forEach((line, i) =>
                addPassage(db, id, kind, i, "", "", line.trim()),
              );
        const roster = [];
        const person = (p, role) => {
          if (!p || typeof p !== "object") return;
          const email = (p.email || "").trim().toLowerCase(),
            name = p.displayName || p.name || "";
          if (email || name) roster.push([email, name, role]);
        };
        for (const p of people.attendees || []) person(p, "listed");
        for (const p of event.attendees || []) person(p, "invited");
        person(event.organizer, "organizer");
        person(people.creator, "note creator");
        for (const row of roster)
          db.prepare("INSERT OR IGNORE INTO attendees VALUES(?,?,?,?)").run(
            id,
            ...row,
          );
      }
      return { status: "cloud_meeting_resolved", id };
    });
  } catch (e) {
    return {
      status: /^http_\d{3}$/.test(e.message) ? e.message : "cloud_fetch_failed",
    };
  }
}

export async function fillTranscript(
  db,
  id,
  { token = accessToken(), read = request, refresh = false } = {},
) {
  const meeting = db
    .prepare(
      "SELECT * FROM meetings WHERE id=? AND deleted=0 AND transcript_deleted=0",
    )
    .get(id);
  if (!meeting) return "unavailable";
  if (meeting.complete && !refresh) return "complete";
  if (!token) return "cloud_authorization_needed";
  const owner = randomUUID(),
    now = Date.now();
  const lease = db
    .prepare(
      `INSERT INTO fetch_leases VALUES(?,?,?) ON CONFLICT(meeting) DO UPDATE SET owner=excluded.owner,until=excluded.until WHERE until<?`,
    )
    .run(id, owner, now + 65000, now);
  if (!lease.changes) return "fetch_in_progress";
  const signal = AbortSignal.timeout(60000);
  try {
    // The endpoint takes the desktop UUID directly and returns the complete,
    // finalized transcript as one flat array — no pagination, no windowing.
    let segments;
    try {
      segments = await read(
        "get-document-transcript",
        token,
        { document_id: id },
        signal,
      );
    } catch (e) {
      if (e.message === "http_404") return "cloud_meeting_unavailable";
      throw e;
    }
    if (
      !Array.isArray(segments) ||
      segments.some((s) => typeof s?.text !== "string")
    )
      throw Error("invalid_transcript");
    if (!segments.length) return "cloud_transcript_empty";
    return transaction(db, () => {
      const current = db
        .prepare(
          "SELECT revision,deleted,transcript_deleted FROM meetings WHERE id=?",
        )
        .get(id);
      if (
        !current ||
        current.deleted ||
        current.transcript_deleted ||
        current.revision !== meeting.revision
      )
        return "meeting_changed";
      db.prepare(
        "DELETE FROM passages WHERE meeting=? AND kind='transcript'",
      ).run(id);
      segments.forEach((s, i) =>
        addPassage(
          db,
          id,
          "transcript",
          Date.parse(s.start_timestamp) || i,
          s.start_timestamp || "",
          s.detected_speaker_name || s.source || "unknown",
          s.text,
        ),
      );
      db.prepare("UPDATE meetings SET complete=1 WHERE id=?").run(id);
      return "complete";
    });
  } catch (e) {
    return /^http_\d{3}$/.test(e.message) ? e.message : "cloud_fetch_failed";
  } finally {
    db.prepare("DELETE FROM fetch_leases WHERE meeting=? AND owner=?").run(
      id,
      owner,
    );
  }
}
