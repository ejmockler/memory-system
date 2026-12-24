#!/usr/bin/env node
// run-longmemeval-bench.mjs — LongMemEval against the real server.
//
// LongMemEval (Wu et al., ICLR 2025; file longmemeval_s_cleaned.json): 500
// questions, each with its OWN history of about 48 chat sessions (about 494
// turns) between one user and an assistant, session dates, a question date,
// and the ids of the sessions that hold the answer. Question types:
// single-session-user, single-session-assistant, single-session-preference,
// multi-session, temporal-reasoning, knowledge-update. Ids ending in `_abs`
// are abstention questions: the history does not hold the answer.
//
// ISOLATION. Nothing here touches the live memory root. Each question gets its
// own root under --roots (default ~/datasets/longmemeval/roots/<question_id>);
// the server runs with MEMORY_ROOT set to it and MEMORY_QUERYD=off. The only
// shared resource is the local embed server (about 2 turns a second, so one
// question takes about four minutes to ingest and the full set about a day;
// hence `sample`).
//
// Usage:
//   node mcp/scripts/run-longmemeval-bench.mjs sample [--data f] [--out sample.json]
//                         [--per-type N] [--knowledge-update N] [--abstention N]
//   node mcp/scripts/run-longmemeval-bench.mjs ingest [--data f] [--roots dir] [--sample sample.json] [--limit N]
//   node mcp/scripts/run-longmemeval-bench.mjs run    [--data f] [--roots dir] [--sample sample.json]
//                         [--env K=V ...] [--limit N] --out briefs.json
//   node mcp/scripts/run-longmemeval-bench.mjs oracle [--data f] [--sample sample.json] --out briefs.json
//
// sample: a fixed stratified choice (ordered by a hash of the question id, so
//   it does not depend on run order). Knowledge-update and abstention come
//   first in the list, so a partial ingest is useful.
// ingest: one memory per turn, "[<session date>] <role>: <text>", written with
//   memory_put; each session is its own conversation (thread). The rows are
//   then given their session time (date + 20 s per turn) and the production
//   embed and index builds run. Writes <root>/lme-ids.json. Skips a root that
//   already has it, so it can be stopped and resumed.
// run: one memory_recall per question at the question's date. Writes, per
//   question, the brief as the reader will see it and where each item came
//   from. Retrieval is scored at session level (the dataset's evidence unit):
//     session any / all — an item from any / every answer session is in the brief
//     turn any          — an item marked has_answer is in the brief
//   Reading and judging are separate (bench tools beside the dataset).
// oracle: the same output shape with the answer sessions themselves as the
//   brief. It is the reader's ceiling, not a retrieval result.
//
// This script is a measurement, not a gate: exit 0 means a file was written.

import { spawn, execFileSync } from "node:child_process";
import { streamLedgerLines } from "../lib/synthesis/_ledger-stream.js";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const HOME_DIR = join(homedir(), "datasets", "longmemeval");
export const TYPES = ["knowledge-update", "single-session-user", "single-session-assistant", "single-session-preference", "multi-session", "temporal-reasoning"];
const MAX_TEXT = 16000; // memory_put caps content at 16,384 characters

export const isAbstention = (q) => String(q.question_id).endsWith("_abs");
/** "2023/05/20 (Sat) 02:21" -> epoch ms (UTC), or null. */
export function parseDate(s) {
  const m = /^(\d{4})\/(\d{2})\/(\d{2})\s*(?:\([A-Za-z]+\))?\s*(\d{2}):(\d{2})/.exec(String(s || ""));
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : null;
}
export function turnText(date, turn) {
  return `[${date}] ${turn.role}: ${String(turn.content ?? "").slice(0, MAX_TEXT)}`;
}
/** Stratified sample, knowledge-update and abstention first. */
export function chooseSample(data, { perType = 12, knowledgeUpdate = 30, abstention = 20 } = {}) {
  const h = (q) => createHash("sha256").update(String(q.question_id)).digest("hex");
  const by = (f) => data.filter(f).sort((a, b) => (h(a) < h(b) ? -1 : 1));
  const out = [];
  out.push(...by((q) => !isAbstention(q) && q.question_type === "knowledge-update").slice(0, knowledgeUpdate));
  out.push(...by(isAbstention).slice(0, abstention));
  const rest = TYPES.slice(1).map((t) => by((q) => !isAbstention(q) && q.question_type === t).slice(0, perType));
  for (let i = 0; i < perType; i++) for (const l of rest) if (l[i]) out.push(l[i]);
  return out.map((q) => q.question_id);
}
/** Session-level and turn-level retrieval outcome for one brief. */
export function scoreBrief(answerSessions, got) {
  const want = new Set(answerSessions); const seen = new Set(got.filter((g) => g && want.has(g.s)).map((g) => g.s));
  return { session_any: seen.size > 0, session_all: want.size > 0 && seen.size === want.size, turn_any: got.some((g) => g && g.a === true) };
}

function startServer(root, extraEnv) {
  const base = JSON.parse(readFileSync(join(homedir(), ".claude.json"), "utf8")).mcpServers.memory.env;
  const env = { ...process.env, ...base, ...extraEnv, MEMORY_ROOT: root, MEMORY_QUERYD: "off", MEMORY_PUT_ENABLED: "1" };
  for (const k of Object.keys(env)) if (/_BASE_DIR$/.test(k)) delete env[k];
  const child = spawn(process.execPath, [join(REPO, "mcp", "server.js")], { env, stdio: ["pipe", "pipe", "ignore"] });
  let buf = ""; const waiters = new Map(); let nextId = 0;
  child.stdout.on("data", (d) => {
    buf += d; let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      try { const m = JSON.parse(line); if (waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id); } } catch { /* not a frame */ }
    }
  });
  const rpc = (method, params) => new Promise((res) => { const id = ++nextId; waiters.set(id, res); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
  return {
    init: async () => {
      await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "longmemeval-bench", version: "1" } });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    },
    call: async (name, args) => { const r = await rpc("tools/call", { name, arguments: args }); const text = r.result.content[0].text; return { text, json: JSON.parse(text) }; },
    stop: () => child.kill(),
  };
}

async function waitForEmbed() {
  for (let i = 0; i < 180; i++) {
    try { const r = await fetch("http://127.0.0.1:8359/health", { signal: AbortSignal.timeout(2000) }); if (r.ok) return true; } catch { /* recycling */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

async function ingestOne(q, root) {
  const idsPath = join(root, "lme-ids.json");
  if (existsSync(idsPath)) return false;
  rmSync(root, { recursive: true, force: true });
  for (const d of ["ledgers", "policy", "storage/sources", "telemetry", "connectors", "daemons", "hooks"]) mkdirSync(join(root, d), { recursive: true });
  chmodSync(join(root, "policy"), 0o700);
  const s = startServer(root, {}); await s.init();
  const ids = {}; const when = {}; let n = 0;
  for (const [si, session] of q.haystack_sessions.entries()) {
    const date = q.haystack_dates[si]; const t0 = parseDate(date);
    for (const [ti, t] of session.entries()) {
      const r = await s.call("memory_put", {
        content: turnText(date, t),
        provenance: { agent_id: "longmemeval", conversation_id: `lme-${q.question_id}-s${si}`, confidence: "high" },
        source_refs: [{ source: "manual", source_msg_id: `${q.question_id}:${si}:${ti}` }],
      });
      if (!r.json.ok) throw new Error(`memory_put failed for ${q.question_id}:${si}:${ti}: ${r.text.slice(0, 300)}`);
      const id = r.json.data.memory_event_id;
      ids[id] = { s: q.haystack_session_ids[si], t: ti, ...(t.has_answer === true ? { a: true } : {}) };
      if (t0 != null) when[id] = new Date(t0 + 20000 * ti).toISOString();
      n++;
    }
  }
  s.stop();
  // Give every row its session time; the put path stamps the time of writing.
  const ledger = join(root, "ledgers", "memory.jsonl");
  const rows = [];
  const scan = streamLedgerLines(ledger, (r) => {
    const iso = when[r.id];
    if (iso) {
      r.ts = iso; r.created_at = iso;
      for (const a of (r.features && r.features.time_anchors) || []) if (a.stamped_by === "cascade:row-ts") a.instant_iso = iso;
    }
    rows.push(r);
  });
  if (scan.readError != null || scan.skipped > 0 || scan.parsedLines !== scan.totalLines) throw new Error(`ledger scan incomplete for ${root}: ${JSON.stringify(scan)}`);
  writeFileSync(ledger, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", { mode: 0o600 });
  for (const f of readdirSync(join(root, "storage"))) if (f.endsWith(".cache.json")) rmSync(join(root, "storage", f));
  for (const f of ["ledgers/memory.jsonl.offsets", "ledgers/recall.jsonl"]) rmSync(join(root, f), { force: true });

  const node = process.execPath; const env = { ...process.env, MEMORY_ROOT: root };
  for (const k of Object.keys(env)) if (/_BASE_DIR$/.test(k)) delete env[k];
  const run = (args) => execFileSync(node, args, { env, cwd: join(REPO, "mcp"), stdio: ["ignore", "ignore", "ignore"], maxBuffer: 1 << 26 });
  run(["--input-type=module", "-e", `const m = await import(${JSON.stringify(join(REPO, "mcp/lib/synthesis/content-index.js"))}); const R = process.env.MEMORY_ROOT; await m.loadOrRebuildContentIndex({ ledgerPath: R + "/ledgers/memory.jsonl", cachePath: R + "/storage/content-index.cache.json" });`]);
  await waitForEmbed();
  run(["scripts/reembed-local-4096.mjs"]);
  run(["scripts/reembed-local-4096.mjs", "--build-hnsw"]);
  run(["scripts/rebuild-bm25-index.mjs", `--memory-root=${root}`]);
  writeFileSync(idsPath, JSON.stringify({ question_id: q.question_id, turns: n, ids }));
  return true;
}

const flag = (m) => (m.scope_of ? 2 : m.context_of || m.source_of ? 1 : 0);
const briefOf = (mem) => mem.map((m, k) => `${k + 1}. ${m.content}`).join("\n");

async function runOne(q, root, opts) {
  const meta = JSON.parse(readFileSync(join(root, "lme-ids.json"), "utf8"));
  const s = startServer(root, opts.env); await s.init();
  const qd = parseDate(q.question_date);
  let last = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    await waitForEmbed();
    const t0 = Date.now();
    const r = await s.call("memory_recall", {
      surrounding_context: { current_query: String(q.question), recent_turns: [], agent_role: "default", time: new Date(qd ?? Date.now()).toISOString() },
      conversation_id: `lme-q-${q.question_id}`, tail_items: 0,
    });
    last = { ...r, ms: Date.now() - t0 };
    if (r.json.ok && r.json.data.degraded_recall !== true) break;
  }
  s.stop();
  const d = last.json.ok ? last.json.data : {}; const mem = d.memories || [];
  const got = mem.map((m) => (meta.ids[m.id] ? { ...meta.ids[m.id], x: flag(m) } : null));
  return {
    key: q.question_id, type: q.question_type, abstention: isAbstention(q), question: String(q.question), question_date: q.question_date, answer: String(q.answer),
    brief: briefOf(mem), items: mem.length, chars: mem.reduce((a, m) => a + String(m.content).length, 0), ms: last.ms, got,
    ...scoreBrief(q.answer_session_ids, got), expanded: d.expanded || null,
    err: last.json.ok ? (d.degraded_recall ? "degraded" : null) : "fail",
  };
}

function oracleOne(q) {
  const want = new Set(q.answer_session_ids); const lines = [];
  for (const [si, session] of q.haystack_sessions.entries()) {
    if (!want.has(q.haystack_session_ids[si])) continue;
    for (const t of session) lines.push(turnText(q.haystack_dates[si], t));
  }
  return {
    key: q.question_id, type: q.question_type, abstention: isAbstention(q), question: String(q.question), question_date: q.question_date, answer: String(q.answer),
    brief: lines.map((l, k) => `${k + 1}. ${l}`).join("\n"), items: lines.length, chars: lines.reduce((a, l) => a + l.length, 0), ms: 0, got: [],
    session_any: true, session_all: true, turn_any: true, expanded: null, err: null,
  };
}

function summarize(rows) {
  const pct = (n, d) => (d ? `${(100 * n / d).toFixed(0)}%` : "-");
  const line = (name, rs) => {
    const ev = rs.filter((r) => !r.abstention); const ms = rs.map((r) => r.ms).sort((a, b) => a - b); const ch = rs.map((r) => r.chars).sort((a, b) => a - b);
    return `${name.padEnd(28)} n=${String(rs.length).padStart(3)}  session any ${pct(ev.filter((r) => r.session_any).length, ev.length)}  all ${pct(ev.filter((r) => r.session_all).length, ev.length)}  turn any ${pct(ev.filter((r) => r.turn_any).length, ev.length)}  chars p50 ${ch[ch.length >> 1] ?? 0}  ms p50 ${ms[ms.length >> 1] ?? 0}  err ${rs.filter((r) => r.err).length}`;
  };
  const out = [line("ALL (retrieval excl. abs)", rows)];
  for (const t of TYPES) { const rs = rows.filter((r) => r.type === t && !r.abstention); if (rs.length) out.push(line(t, rs)); }
  const abs = rows.filter((r) => r.abstention); if (abs.length) out.push(`${"abstention".padEnd(28)} n=${String(abs.length).padStart(3)}  (no evidence to retrieve)`);
  return out.join("\n");
}

async function main() {
  const [cmd, ...argv] = process.argv.slice(2);
  const o = { data: join(HOME_DIR, "longmemeval_s_cleaned.json"), roots: join(HOME_DIR, "roots"), sample: join(HOME_DIR, "sample.json"), env: {}, limit: 0, out: null, perType: 12, knowledgeUpdate: 30, abstention: 20 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]; const v = () => argv[++i];
    if (a === "--data") o.data = resolve(v());
    else if (a === "--roots") o.roots = resolve(v());
    else if (a === "--sample") o.sample = resolve(v());
    else if (a === "--out") o.out = resolve(v());
    else if (a === "--limit") o.limit = Number(v());
    else if (a === "--per-type") o.perType = Number(v());
    else if (a === "--knowledge-update") o.knowledgeUpdate = Number(v());
    else if (a === "--abstention") o.abstention = Number(v());
    else if (a === "--env") { const kv = v(); const eq = kv.indexOf("="); o.env[kv.slice(0, eq)] = kv.slice(eq + 1); }
    else { process.stderr.write(`unknown argument ${a}\n`); process.exit(1); }
  }
  if (!["sample", "ingest", "run", "oracle"].includes(cmd)) { process.stderr.write("usage: run-longmemeval-bench.mjs sample|ingest|run|oracle [options]\n"); process.exit(1); }
  const data = JSON.parse(readFileSync(o.data, "utf8")); const byId = new Map(data.map((q) => [q.question_id, q]));
  if (cmd === "sample") {
    const ids = chooseSample(data, o); writeFileSync(o.out || o.sample, JSON.stringify(ids));
    process.stdout.write(`${ids.length} questions -> ${o.out || o.sample}\n`); return;
  }
  let ids = JSON.parse(readFileSync(o.sample, "utf8")); if (o.limit > 0) ids = ids.slice(0, o.limit);
  if (cmd === "ingest") {
    mkdirSync(o.roots, { recursive: true });
    for (const [i, id] of ids.entries()) {
      const t0 = Date.now(); const did = await ingestOne(byId.get(id), join(o.roots, id));
      process.stderr.write(`${i + 1}/${ids.length} ${id} ${did ? `ingested in ${Math.round((Date.now() - t0) / 1000)} s` : "already ingested"}\n`);
    }
    return;
  }
  if (!o.out) { process.stderr.write("--out is required\n"); process.exit(1); }
  const rows = [];
  for (const id of ids) {
    const q = byId.get(id);
    if (cmd === "oracle") { rows.push(oracleOne(q)); continue; }
    const root = join(o.roots, id); if (!existsSync(join(root, "lme-ids.json"))) continue;
    rows.push(await runOne(q, root, o));
    if (rows.length % 10 === 0) { process.stderr.write(`  ${rows.length}\n`); writeFileSync(o.out, JSON.stringify(rows)); }
  }
  writeFileSync(o.out, JSON.stringify(rows));
  process.stdout.write(`${summarize(rows)}\n${o.out}: ${rows.length} questions; env ${JSON.stringify(o.env)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { process.stderr.write(`${e.stack || e}\n`); process.exit(1); });
}
