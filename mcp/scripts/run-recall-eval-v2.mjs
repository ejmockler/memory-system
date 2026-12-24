#!/usr/bin/env node
// run-recall-eval-v2.mjs — measure memory_recall as the calling agent sees it.
//
// Drives the REAL stdio MCP server inside a replay overlay (clone of ledgers/
// policy/ storage/ telemetry/ connectors/; indices read live; no write reaches
// the live tree), over ledgers/recall-eval-goldset-v2.jsonl, and scores the
// COMPACT WIRE response an agent would receive.
//
//   node mcp/scripts/run-recall-eval-v2.mjs [--goldset path] [--env K=V ...]
//        [--limit N] [--followup] [--out path] [--time ISO]
//
// WHY NOT run-recall-replay.mjs. That runner scores by memory id within the
// first 12 surfaced items. Measured 2026-11-30: 102 of 237 goldens in the old
// set shared their text with another memory, and counting identical text as a
// hit moved reach from 40.3% to 55.6%. This runner:
//   - scores by TEXT: a surfaced item counts when its content equals the
//     golden's content (whitespace/case-normalised), or is a prefix of it of at
//     least 40 chars (brief items and tail heads can be cut);
//   - counts the brief and the headline tail separately;
//   - sends recent_turns when the row has them;
//   - a row may carry its own `time` (ISO), for queries such as "today";
//   - waits for the embed server before every query. It recycles every 128
//     requests and recall returns nothing useful while it is down; a burst run
//     that does not wait loses about a third of its queries.
//
// --env K=V     adds/overrides server env on top of ~/.claude.json's
//               mcpServers.memory.env (e.g. --env MEMORY_RECALL_DERIVED_MAX=3).
// --followup    on a miss, ask ONE more time with the row's `followup_query`
//               (if it has one) and recent_recall_ids set.
//
// Output: counts and rates only (never query or memory text) on stdout, and as
// JSON to --out. Exit 0 = a report was produced; this script is not a gate.

import { spawn } from "node:child_process";
import { existsSync, symlinkSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PREFIX_MIN = 40;

export const normText = (s) => (typeof s === "string" ? s : "").toLowerCase().replace(/\s+/g, " ").trim();
// Does a surfaced text (brief content or tail head) stand for the golden text?
export function textMatches(surfaced, golden) {
  const g = normText(golden);
  let s = normText(surfaced);
  if (s.endsWith("…")) s = s.slice(0, -1).trimEnd();
  if (g.length === 0 || s.length === 0) return false;
  if (s === g) return true;
  return s.length >= PREFIX_MIN && g.startsWith(s);
}
export function percentile(values, p) {
  if (values.length === 0) return null;
  const s = values.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))];
}

function parseArgs(argv) {
  const o = { goldset: join(REPO_ROOT, "ledgers", "recall-eval-goldset-v2.jsonl"), env: {}, limit: 0, followup: false, out: null, time: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]; const v = () => argv[++i];
    if (a === "--goldset") o.goldset = resolve(v());
    else if (a === "--env") { const kv = v(); const eq = kv.indexOf("="); o.env[kv.slice(0, eq)] = kv.slice(eq + 1); }
    else if (a === "--limit") o.limit = Number(v());
    else if (a === "--followup") o.followup = true;
    else if (a === "--out") o.out = resolve(v());
    else if (a === "--time") o.time = v();
    else { process.stderr.write(`unknown argument ${a}\n`); process.exit(1); }
  }
  return o;
}

async function embedUp() {
  try { const r = await fetch("http://127.0.0.1:8359/health", { signal: AbortSignal.timeout(2000) }); return r.ok; } catch { return false; }
}
async function waitForEmbed(maxMs = 120000) {
  const t0 = Date.now(); let waited = false;
  while (!(await embedUp())) {
    waited = true;
    if (Date.now() - t0 > maxMs) return { up: false, waited };
    await new Promise((r) => setTimeout(r, 1500));
  }
  if (waited) await new Promise((r) => setTimeout(r, 1500)); // let it finish loading
  return { up: true, waited };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const lines = readFileSync(opts.goldset, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const meta = lines.find((r) => typeof r.kind === "string" && r.kind.endsWith("_meta")) || {};
  let rows = lines.filter((r) => typeof r.query === "string" && typeof r.golden_fact_id === "string");
  if (opts.limit > 0) rows = rows.slice(0, opts.limit);
  const time = opts.time || meta.built_at || new Date().toISOString();

  const { buildOverlayRoot } = await import(join(REPO_ROOT, "mcp", "lib", "recall", "replay-overlay.js"));
  const tmp = mkdtempSync("/private/tmp/rr-eval2-"); const ov = join(tmp, "o"); mkdirSync(ov);
  const overlay = buildOverlayRoot({ liveRoot: REPO_ROOT, tmpDir: ov, queryd: "live" });
  // Slack rows are admitted to recall only while the revision index's recorded
  // identity (dev, inode, birth time) of storage/sources/slack.jsonl matches the
  // file on disk, and that file has exactly one link
  // (lib/recall/slack-revision-support.js). The overlay's clone is a new
  // inode, so inside an overlay the check fails closed and EVERY Slack memory
  // is withheld (measured 2026-11-30: Slack 0 of 14, an artefact). A hard link
  // is not an option: it raises the LIVE file's link count to 2 and trips the
  // same check for live recall while the overlay exists. So the overlay's
  // sources/ directory is replaced by a symlink to the live one. Recall only
  // reads there; the connectors that append to it do not run in this process.
  const sourcesLive = join(REPO_ROOT, "storage", "sources");
  const sourcesOverlay = join(overlay.env.STORAGE_BASE_DIR, "sources");
  if (existsSync(sourcesLive) && existsSync(sourcesOverlay)) {
    rmSync(sourcesOverlay, { recursive: true, force: true });
    symlinkSync(sourcesLive, sourcesOverlay);
  }
  const base = JSON.parse(readFileSync(join(homedir(), ".claude.json"), "utf8")).mcpServers.memory.env;
  const child = spawn(process.execPath, [join(REPO_ROOT, "mcp", "server.js")], {
    env: { ...process.env, ...base, ...opts.env, ...overlay.env }, stdio: ["pipe", "pipe", "ignore"],
  });
  let buf = ""; const waiters = new Map(); let nextId = 0;
  child.stdout.on("data", (d) => {
    buf += d; let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      try { const m = JSON.parse(line); if (waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id); } } catch { /* not a frame */ }
    }
  });
  const rpc = (method, params) => new Promise((res) => { const id = ++nextId; waiters.set(id, res); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
  const call = async (name, args) => { const text = (await rpc("tools/call", { name, arguments: args })).result.content[0].text; return { text, json: JSON.parse(text) }; };
  await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "recall-eval-v2", version: "1" } });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

  const recall = async (row, query, recent) => {
    const ctx = { current_query: query, recent_turns: Array.isArray(row.recent_turns) ? row.recent_turns : [], agent_role: "default", time: typeof row.time === "string" ? row.time : time };
    if (recent.length > 0) ctx.recent_recall_ids = recent;
    let last = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const e = await waitForEmbed();
      const t0 = Date.now();
      const r = await call("memory_recall", { surrounding_context: ctx, conversation_id: `eval2-${row.id}` });
      last = { ...r, ms: Date.now() - t0, embed_up: e.up };
      if (r.json.ok && r.json.data.degraded_recall !== true) break;
    }
    return last;
  };

  const obs = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const g = await call("memory_get", { id: row.golden_fact_id.split("#")[0] });
    const golden = g.json.ok ? g.json.data.content : null;
    const where = (d) => {
      const b = (d.memories || []).findIndex((m) => textMatches(m.content, golden));
      if (b >= 0) return { place: "brief", pos: b + 1 };
      const t = (d.tail || []).findIndex((m) => textMatches(m.head, golden));
      if (t >= 0) return { place: "tail", pos: t + 1 };
      return { place: "miss", pos: null };
    };
    const first = await recall(row, row.query, []);
    const d = first.json.ok ? first.json.data : {};
    const o = {
      id: row.id, source: row.source, style: row.style, golden_resolved: golden !== null,
      ok: first.json.ok === true, degraded: d.degraded_recall === true, ms: first.ms, chars: first.text.length,
      tail_chars: d.tail ? JSON.stringify(d.tail).length : 0, n_brief: (d.memories || []).length, n_tail: (d.tail || []).length,
      ...(golden !== null && first.json.ok ? where(d) : { place: "miss", pos: null }), followup: null,
    };
    if (opts.followup && o.place === "miss" && typeof row.followup_query === "string" && d.recall_id) {
      const second = await recall(row, row.followup_query, [d.recall_id]);
      o.followup = second.json.ok ? where(second.json.data).place : "miss";
    }
    obs.push(o);
    if ((i + 1) % 20 === 0) process.stderr.write(`  ${i + 1}/${rows.length}\n`);
  }
  child.kill(); rmSync(tmp, { recursive: true, force: true });

  const summarize = (list) => {
    const usable = list.filter((o) => o.ok && !o.degraded && o.golden_resolved);
    const n = usable.length; const c = (p) => usable.filter((o) => o.place === p).length;
    const rate = (x) => (n > 0 ? Number((x / n).toFixed(4)) : null);
    return {
      n_rows: list.length, n_usable: n, degraded: list.filter((o) => o.degraded).length, golden_unresolved: list.filter((o) => !o.golden_resolved).length,
      brief: c("brief"), tail: c("tail"), miss: c("miss"),
      brief_rate: rate(c("brief")), reach_rate: rate(c("brief") + c("tail")),
      brief_top3: usable.filter((o) => o.place === "brief" && o.pos <= 3).length,
      followup_recovered: usable.filter((o) => o.followup === "brief" || o.followup === "tail").length,
      chars_median: percentile(usable.map((o) => o.chars), 0.5), tail_chars_median: percentile(usable.map((o) => o.tail_chars), 0.5),
      latency_p50_ms: percentile(usable.map((o) => o.ms), 0.5), latency_p95_ms: percentile(usable.map((o) => o.ms), 0.95),
    };
  };
  const group = (key) => Object.fromEntries([...new Set(obs.map((o) => o[key]))].sort().map((k) => [k, summarize(obs.filter((o) => o[key] === k))]));
  const report = {
    kind: "recall_eval_v2_report", goldset: opts.goldset, time, env_overrides: Object.keys(opts.env).sort(), followup: opts.followup,
    scoring: `text equivalence (exact, or surfaced text is a >=${PREFIX_MIN}-char prefix of the golden), compact wire form`,
    all: summarize(obs), by_style: group("style"), by_source: group("source"),
    per_row: obs.map((o) => ({ id: o.id, place: o.place, pos: o.pos, followup: o.followup, degraded: o.degraded })),
  };
  if (opts.out) writeFileSync(opts.out, JSON.stringify(report, null, 2));
  const line = (name, s) => `${name.padEnd(18)} n=${String(s.n_usable).padStart(3)}  brief ${String(s.brief).padStart(3)} (${((s.brief_rate ?? 0) * 100).toFixed(0).padStart(3)}%)  +tail ${String(s.tail).padStart(2)}  reach ${((s.reach_rate ?? 0) * 100).toFixed(0).padStart(3)}%  miss ${String(s.miss).padStart(3)}`;
  process.stdout.write(`${line("ALL", report.all)}   top-3 ${report.all.brief_top3}; degraded ${report.all.degraded}; chars median ${report.all.chars_median} (tail ${report.all.tail_chars_median}); p50 ${report.all.latency_p50_ms} ms, p95 ${report.all.latency_p95_ms} ms\n`);
  for (const [k, s] of Object.entries(report.by_style)) process.stdout.write(`${line("style:" + k, s)}\n`);
  for (const [k, s] of Object.entries(report.by_source)) process.stdout.write(`${line(k, s)}\n`);
  if (opts.followup) process.stdout.write(`follow-up recovered ${report.all.followup_recovered} of the misses that had a follow-up query\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { process.stderr.write(`run-recall-eval-v2: ${e && e.stack ? e.stack : e}\n`); process.exit(1); });
}
