import { openStore } from "../granola/store.js";
import { fillTranscript, fillMeeting } from "../granola/cloud.js";
import {
  buildContactSpine,
  resolvePerson,
} from "../messaging/contact-spine.js";
import { memoryLedgerPath } from "../config.js";
import { _scanLedger } from "../recall/hard-gates.js";
import { ok } from "../envelope.js";
import { ToolError, ERROR_CODES } from "../error-codes.js";

const NAME = "memory_granola";
const shape = {
  form: {
    type: "string",
    enum: ["meetings", "brief", "quote", "context", "attendees"],
  },
  query: {
    type: "string",
    maxLength: 500,
    description: "Topic or keywords. Omit for latest meetings.",
  },
  person: {
    type: "string",
    maxLength: 256,
    description:
      "Attendee name, email or resolved person ID. Filters meetings, never implies authorship.",
  },
  meeting_id: { type: "string", maxLength: 64 },
  passage_ref: { type: "string", maxLength: 32 },
  agent_role: { type: "string", maxLength: 80 },
  max_items: { type: "integer", minimum: 1, maximum: 20 },
  max_chars: { type: "integer", minimum: 320, maximum: 16000 },
  offline: { type: "boolean" },
};
const invalid = (m) => {
  throw new ToolError(ERROR_CODES.INVALID_ARGUMENTS, m);
};
function validate(a) {
  for (const [k, v] of Object.entries(a)) {
    const spec = shape[k];
    if (
      !spec ||
      (spec.type === "integer"
        ? !Number.isInteger(v) || v < spec.minimum || v > spec.maximum
        : typeof v !== spec.type) ||
      (spec.maxLength && v.length > spec.maxLength) ||
      (spec.enum && !spec.enum.includes(v))
    )
      invalid("Invalid " + k);
  }
}
function bounded(rows, status, items, chars) {
  const out = { status, items: [], truncated: false };
  for (const row of rows) {
    if (out.items.length === items) {
      out.truncated = true;
      break;
    }
    const next = { ...row };
    const remaining =
      chars - JSON.stringify(out).length - JSON.stringify(next).length - 3;
    if (remaining < 0) {
      if (!next.text || next.text.length + remaining < 24) {
        out.truncated = true;
        break;
      }
      next.text = next.text.slice(0, next.text.length + remaining - 1) + "…";
      out.truncated = true;
    }
    out.items.push(next);
    if (JSON.stringify(out).length > chars) {
      out.items.pop();
      out.truncated = true;
      break;
    }
  }
  return out;
}
function sharedAddresses(db) {
  return new Set(
    db
      .prepare(
        `SELECT a.email FROM attendees a JOIN meetings m ON m.id=a.meeting
    WHERE m.deleted=0 AND a.email!='' AND trim(a.name)!='' GROUP BY a.email
    HAVING count(DISTINCT lower(trim(a.name)))>1`,
      )
      .all()
      .map((r) => r.email),
  );
}
function shared(email, conflicts) {
  return (
    conflicts.has(email) ||
    /^(info|team|sales|support|contact|office|admin|hello)@/i.test(email)
  );
}
async function resolveFilter(db, input) {
  const q = input.trim().toLowerCase(),
    spine = await buildContactSpine();
  const rows = db
    .prepare(
      "SELECT DISTINCT a.email,a.name FROM attendees a JOIN meetings m ON m.id=a.meeting WHERE m.deleted=0",
    )
    .all();
  const conflicts = sharedAddresses(db);
  const groups = new Map();
  for (const r of rows) {
    const link =
      r.email && !shared(r.email, conflicts)
        ? resolvePerson(spine, r.email)
        : null;
    const id = link?.person_id || r.email || "name:" + r.name;
    const names = [r.name, link?.name]
      .filter(Boolean)
      .map((n) => n.toLowerCase());
    const match =
      q === id ||
      q === r.email ||
      names.some((n) => n === q || n.split(/\s+/).includes(q));
    if (!groups.has(id))
      groups.set(id, {
        id,
        name: link?.name || r.name || "",
        addresses: new Set(),
        match: false,
      });
    const group = groups.get(id);
    group.match ||= match;
    if (r.email && (!shared(r.email, conflicts) || q === r.email))
      group.addresses.add(r.email);
  }
  return [...groups.values()].filter((g) => g.match);
}
export async function retrieve(a) {
  validate(a);
  const form =
    a.form || (a.passage_ref ? "context" : a.query ? "brief" : "meetings");
  const max = a.max_items ?? (form === "meetings" ? 5 : 3),
    chars =
      a.max_chars ?? (/verif|audit/i.test(a.agent_role || "") ? 3200 : 1600);
  if (form === "context" && !a.passage_ref)
    invalid("context requires passage_ref");
  const db = openStore(true);
  try {
    const filter = ["m.deleted=0"],
      params = [];
    if (a.meeting_id) {
      let local = db
        .prepare("SELECT id,deleted FROM meetings WHERE id=? OR cloud_id=?")
        .get(a.meeting_id, a.meeting_id);
      if (!local) {
        if (a.offline)
          return bounded([], "meeting_missing_offline", max, chars);
        const writer = openStore();
        let repair;
        try {
          repair = await fillMeeting(writer, a.meeting_id);
        } finally {
          writer.close();
        }
        if (!repair.id) return bounded([], repair.status, max, chars);
        local = db
          .prepare("SELECT id,deleted FROM meetings WHERE id=?")
          .get(repair.id);
      }
      if (local.deleted) return bounded([], "meeting_deleted", max, chars);
      filter.push("m.id=?");
      params.push(local.id);
    }
    if (a.person) {
      const people = await resolveFilter(db, a.person);
      if (people.length !== 1 || !people[0].addresses.size)
        return bounded(
          people.map((p) => ({ id: p.id, name: p.name })),
          people.length
            ? "person_ambiguous_or_unverified"
            : "person_unresolved",
          max,
          chars,
        );
      filter.push(
        "EXISTS(SELECT 1 FROM attendees a WHERE a.meeting=m.id AND a.email IN(SELECT value FROM json_each(?)))",
      );
      params.push(JSON.stringify([...people[0].addresses]));
    }
    const where = filter.join(" AND ");
    const stop = new Set(
      "a an the is was were about who which what did we me in on to my of for and said last meeting meetings".split(
        " ",
      ),
    );
    const terms = [
      ...new Set((a.query || "").toLowerCase().match(/[\p{L}\p{N}]+/gu) || []),
    ]
      .filter((w) => !stop.has(w))
      .slice(0, 16);
    const match = terms.map((t) => '"' + t + '"').join(" OR ");
    if (form === "attendees") {
      if (!a.meeting_id) invalid("attendees requires meeting_id");
      const spine = await buildContactSpine();
      const conflicts = sharedAddresses(db);
      const roster = db
        .prepare(
          `SELECT DISTINCT a.email,a.name,a.role FROM attendees a JOIN meetings m ON m.id=a.meeting WHERE ${where} ORDER BY a.email,a.name,a.role`,
        )
        .all(...params);
      const rows = roster.map((r) => {
        const person =
          r.email && !shared(r.email, conflicts)
            ? resolvePerson(spine, r.email)
            : null;
        return {
          ...r,
          person_id: person?.person_id ?? null,
          contact_name: person?.name ?? null,
          evidence: person
            ? "exact email in contact directory"
            : "Granola roster only",
        };
      });
      return bounded(rows, "local", max, chars);
    }
    if (form === "meetings") {
      const topic = match
        ? " AND (instr(lower(m.title),lower(?))>0 OR m.id IN (SELECT p.meeting FROM words JOIN passages p ON words.rowid=p.rowid WHERE words MATCH ?))"
        : "";
      const rows = db
        .prepare(
          `SELECT m.id,m.title,m.date FROM meetings m WHERE ${where}${topic} ORDER BY m.date DESC,m.id LIMIT ?`,
        )
        .all(...params, ...(match ? [a.query, match] : []), max + 1);
      if (a.person)
        for (const row of rows) row.relationship = "listed in meeting roster";
      return bounded(rows, "local", max, chars);
    }
    const columns =
      "m.id AS meeting_id,m.title,p.kind,p.ref,p.stamp,p.speaker,p.body AS text";
    const from = "passages p JOIN meetings m ON m.id=p.meeting";
    if (form === "context") {
      const p = db
        .prepare(
          `SELECT p.meeting,p.kind,p.position FROM ${from} WHERE ${where} AND p.ref=?`,
        )
        .get(...params, a.passage_ref);
      if (!p) return bounded([], "passage_unavailable", max, chars);
      const rows = db
        .prepare(
          `SELECT ${columns},p.position FROM ${from} WHERE ${where} AND m.id=? AND p.kind=? ORDER BY (p.ref=?) DESC,abs(p.position-?),p.position,p.ref LIMIT ?`,
        )
        .all(...params, p.meeting, p.kind, a.passage_ref, p.position, max + 1);
      return bounded(rows, "local", max, chars);
    }
    const kind = form === "quote" ? " AND p.kind='transcript'" : "";
    function search() {
      const fts = match ? " JOIN words ON words.rowid=p.rowid" : "";
      const cond = match ? " AND words MATCH ?" : "";
      return db
        .prepare(
          `SELECT ${columns} FROM ${from}${fts} WHERE ${where}${kind}${cond}
        ORDER BY ${match ? "bm25(words)," : ""}m.date DESC,p.position,p.ref LIMIT ?`,
        )
        .all(...params, ...(match ? [match] : []), max + 1);
    }
    let rows = search(),
      status = "local";
    if (form === "quote" && !rows.length) {
      const candidates = db
        .prepare(
          `SELECT m.id,m.transcript_deleted,m.complete FROM meetings m WHERE ${where} LIMIT 2`,
        )
        .all(...params);
      if (candidates.length === 1) {
        const m = candidates[0];
        if (m.transcript_deleted) status = "transcript_deleted";
        else if (!m.complete) {
          status = "transcript_incomplete_offline";
          if (!a.offline) {
            const writer = openStore();
            try {
              status = await fillTranscript(writer, m.id);
            } finally {
              writer.close();
            }
            rows = search();
          }
        }
      } else if (candidates.length > 1)
        status = "select_meeting_for_cloud_lookup";
    }
    return bounded(rows, status, max, chars);
  } finally {
    db.close();
  }
}
function requireGranolaAccess() {
  const scan = _scanLedger(memoryLedgerPath());
  if (
    scan.revokedSources.has("granola") &&
    scan.exciseRows.some(
      (row) =>
        row.connector_revoke &&
        row.target_source === "granola" &&
        row.active_inline &&
        !scan.rescindedPolicyIds.has(row.policy_event_id),
    )
  )
    throw new ToolError(ERROR_CODES.CONSENT_BLOCKED, "Granola is revoked");
}
export const TOOL = {
  name: NAME,
  description:
    "Local Granola meetings. Use meetings for dates or person lookup, attendees with meeting_id for roles and exact email matches, brief for topic passages, quote for transcript evidence, context with a returned passage_ref for neighbors. Speaker labels are reported by the source. A roster match alone cannot identify a speaker. A transcript miss on one meeting may fetch from Granola unless offline.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: shape,
  },
  handler: async (a) => {
    requireGranolaAccess();
    const result = await retrieve(a);
    requireGranolaAccess();
    return ok(NAME, result);
  },
};
