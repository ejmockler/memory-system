#!/usr/bin/env node
// run-locomo-bench.mjs — LoCoMo retrieval benchmark against the real server.
//
// LoCoMo (snap-research/locomo, data/locomo10.json): 10 long two-person
// conversations and 1,986 questions, each with the ids of the dialogue turns
// that hold the answer. This script measures RETRIEVAL only: are the evidence
// turns in what memory_recall returns? No reader model, no judge model, so the
// number is repeatable.
//
// ISOLATION. Nothing here touches the live memory root. Each conversation gets
// its own root under --roots (default ~/datasets/locomo/roots/<sample_id>)
// with its own ledger and indices; the server runs with MEMORY_ROOT set to it
// and MEMORY_QUERYD=off (in-process indices). The only shared resource is the
// local embed server, which is stateless.
//
// Usage:
//   node mcp/scripts/run-locomo-bench.mjs ingest [--data file] [--roots dir] [--only sample_id]
//   node mcp/scripts/run-locomo-bench.mjs run    [--data file] [--roots dir] [--only sample_id]
//                                                [--env K=V ...] [--limit N] [--out file]
//
// ingest: one memory per turn — "[<session date>] <speaker>: <text>", plus the
//   image caption when the turn shares a picture — written with memory_put
//   (the production write path), then the production embed and index builds:
//   content index, reembed-local-4096.mjs, --build-hnsw, rebuild-bm25-index.mjs.
//   Writes <root>/locomo-ids.json (memory id -> turn id). Skips a root that
//   already has it.
// run: one memory_recall per question (compact wire form, the env in
//   ~/.claude.json plus --env overrides), scored per question:
//     any@k  — at least one evidence turn in the first k brief items
//     all@k  — every evidence turn in the first k brief items
//     reach  — same, counting the headline tail as well
//   A surfaced memory counts for a turn when it is that turn or has the same
//   text (recall collapses identical text). Category 5 (adversarial, no
//   answer) is reported separately; the headline is categories 1-4, the 1,540
//   questions most papers use. Questions without evidence ids are skipped.
//
// This script is a measurement, not a gate: exit 0 means a report was written.

import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const CATEGORY = { 1: "multi-hop", 2: "temporal", 3: "open-domain", 4: "single-hop", 5: "adversarial" };
const KS = [1, 3, 5, 10, 15];

export function turnText(conv, sessionKey, turn) {
  const date = conv[`${sessionKey}_date_time`] || "";
  const caption = typeof turn.blip_caption === "string" && turn.blip_caption ? ` [shares a photo: ${turn.blip_caption}]` : "";
  return `[${date}] ${turn.speaker}: ${turn.text ?? ""}${caption}`;
}
export function sessionsOf(conv) {
  return Object.keys(conv).filter((k) => /^session_\d+$/.test(k) && Array.isArray(conv[k]))
    .sort((a, b) => Number(a.split("_")[1]) - Number(b.split("_")[1]));
}
export const norm = (s) => (typeof s === "string" ? s.trim().replace(/\s+/g, " ").toLowerCase() : "");
/** Evidence ids as written in the dataset, tolerant of "D8:6; D9:17" forms. */
export function evidenceIds(q) {
  const out = [];
  for (const e of Array.isArray(q.evidence) ? q.evidence : []) {
    for (const m of String(e).matchAll(/D\d+:\d+/g)) out.push(m[0]);
  }
  return [...new Set(out)];
}
/** Score one question. ranked = turn-id lists per surfaced item (an item
 *  stands for every turn sharing its text), brief first, then tail. */
export function scoreQuestion(evidence, briefTurns, tailTurns) {
  const found = (lists) => evidence.filter((e) => lists.some((l) => l.includes(e))).length;
  const o = { n_evidence: evidence.length };
  for (const k of KS) {
    const f = found(briefTurns.slice(0, k));
    o[`any@${k}`] = f > 0; o[`all@${k}`] = f === evidence.length; o[`frac@${k}`] = f / evidence.length;
  }
  const f = found([...briefTurns, ...tailTurns]);
  o.any_reach = f > 0; o.all_reach = f === evidence.length; o.frac_reach = f / evidence.length;
  return o;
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
      await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "locomo-bench", version: "1" } });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    },
    call: async (name, args) => { const r = await rpc("tools/call", { name, arguments: args }); const text = r.result.content[0].text; return { text, json: JSON.parse(text) }; },
    stop: () => child.kill(),
  };
}

async function waitForEmbed() {
  for (let i = 0; i < 90; i++) {
    try { const r = await fetch("http://127.0.0.1:8359/health", { signal: AbortSignal.timeout(2000) }); if (r.ok) return true; } catch { /* recycling */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

async function ingestOne(sample, root) {
  const idsPath = join(root, "locomo-ids.json");
  if (existsSync(idsPath)) { process.stderr.write(`${sample.sample_id}: already ingested\n`); return; }
  for (const d of ["ledgers", "policy", "storage/sources", "telemetry", "connectors", "daemons", "hooks"]) mkdirSync(join(root, d), { recursive: true });
  chmodSync(join(root, "policy"), 0o700);
  const s = startServer(root, {}); await s.init();
  const conv = sample.conversation; const ids = {}; let n = 0;
  for (const sk of sessionsOf(conv)) {
    for (const t of conv[sk]) {
      const r = await s.call("memory_put", {
        content: turnText(conv, sk, t),
        provenance: { agent_id: "locomo", conversation_id: `locomo-${sample.sample_id}`, confidence: "high" },
        source_refs: [{ source: "manual", source_msg_id: `${sample.sample_id}:${t.dia_id}` }],
      });
      if (!r.json.ok) throw new Error(`memory_put failed for ${t.dia_id}: ${r.text.slice(0, 300)}`);
      ids[r.json.data.memory_event_id] = t.dia_id; n++;
    }
  }
  s.stop();
  const node = process.execPath; const env = { ...process.env, MEMORY_ROOT: root };
  for (const k of Object.keys(env)) if (/_BASE_DIR$/.test(k)) delete env[k];
  const run = (args) => execFileSync(node, args, { env, cwd: join(REPO, "mcp"), stdio: ["ignore", "ignore", "inherit"], maxBuffer: 1 << 26 });
  run(["--input-type=module", "-e", `const m = await import(${JSON.stringify(join(REPO, "mcp/lib/synthesis/content-index.js"))}); const R = process.env.MEMORY_ROOT; await m.loadOrRebuildContentIndex({ ledgerPath: R + "/ledgers/memory.jsonl", cachePath: R + "/storage/content-index.cache.json" });`]);
  await waitForEmbed();
  run(["scripts/reembed-local-4096.mjs"]);
  run(["scripts/reembed-local-4096.mjs", "--build-hnsw"]);
  run(["scripts/rebuild-bm25-index.mjs", `--memory-root=${root}`]);
  // The embed and index scripts exit non-zero on failure (execFileSync throws),
  // and print their own counts to stderr.
  writeFileSync(idsPath, JSON.stringify({ sample_id: sample.sample_id, turns: n, ids }));
  process.stderr.write(`${sample.sample_id}: ${n} turns\n`);
}

async function runOne(sample, root, opts, obs) {
  const meta = JSON.parse(readFileSync(join(root, "locomo-ids.json"), "utf8"));
  const conv = sample.conversation; const textOf = {};
  for (const sk of sessionsOf(conv)) for (const t of conv[sk]) textOf[t.dia_id] = norm(turnText(conv, sk, t));
  const turnsByText = new Map();
  for (const [dia, tx] of Object.entries(textOf)) { if (!turnsByText.has(tx)) turnsByText.set(tx, []); turnsByText.get(tx).push(dia); }
  const turnsFor = (id) => { const dia = meta.ids[id]; return dia ? turnsByText.get(textOf[dia]) || [dia] : []; };
  const s = startServer(root, opts.env); await s.init();
  let qs = sample.qa.map((q, i) => ({ q, i }));
  if (opts.limit > 0) qs = qs.slice(0, opts.limit);
  for (const { q, i } of qs) {
    const evidence = evidenceIds(q).filter((e) => textOf[e] !== undefined);
    if (evidence.length === 0) { obs.push({ sample: sample.sample_id, i, category: q.category, skipped: "no_evidence" }); continue; }
    let last = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      await waitForEmbed();
      const t0 = Date.now();
      const r = await s.call("memory_recall", {
        surrounding_context: { current_query: String(q.question), recent_turns: [], agent_role: "default", time: new Date().toISOString() },
        conversation_id: `locomo-${sample.sample_id}-q${i}`,
      });
      last = { ...r, ms: Date.now() - t0 };
      if (r.json.ok && r.json.data.degraded_recall !== true) break;
    }
    const d = last.json.ok ? last.json.data : {};
    obs.push({
      sample: sample.sample_id, i, category: q.category, ok: last.json.ok === true, degraded: d.degraded_recall === true,
      ms: last.ms, chars: last.text.length, n_brief: (d.memories || []).length, n_tail: (d.tail || []).length,
      ...scoreQuestion(evidence, (d.memories || []).map((m) => turnsFor(m.id)), (d.tail || []).map((m) => turnsFor(m.id))),
    });
  }
  s.stop();
  process.stderr.write(`${sample.sample_id}: ${qs.length} questions\n`);
}

function summarize(list) {
  const u = list.filter((o) => o.ok && !o.degraded);
  const n = u.length; const rate = (f) => (n ? Number((u.filter(f).length / n).toFixed(4)) : null);
  const mean = (f) => (n ? Number((u.reduce((a, o) => a + f(o), 0) / n).toFixed(4)) : null);
  const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)] : null; };
  const out = { n, degraded: list.filter((o) => o.degraded).length, skipped: list.filter((o) => o.skipped).length };
  for (const k of KS) { out[`any@${k}`] = rate((o) => o[`any@${k}`]); out[`all@${k}`] = rate((o) => o[`all@${k}`]); out[`evidence_recall@${k}`] = mean((o) => o[`frac@${k}`]); }
  out.any_reach = rate((o) => o.any_reach); out.all_reach = rate((o) => o.all_reach); out.evidence_recall_reach = mean((o) => o.frac_reach);
  out.chars_median = pct(u.map((o) => o.chars), 0.5); out.latency_p50_ms = pct(u.map((o) => o.ms), 0.5); out.latency_p95_ms = pct(u.map((o) => o.ms), 0.95);
  return out;
}

async function main() {
  const [cmd, ...argv] = process.argv.slice(2);
  const o = { data: join(homedir(), "datasets/locomo/locomo10.json"), roots: join(homedir(), "datasets/locomo/roots"), env: {}, limit: 0, out: null, only: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]; const v = () => argv[++i];
    if (a === "--data") o.data = resolve(v()); else if (a === "--roots") o.roots = resolve(v());
    else if (a === "--env") { const kv = v(); const eq = kv.indexOf("="); o.env[kv.slice(0, eq)] = kv.slice(eq + 1); }
    else if (a === "--limit") o.limit = Number(v()); else if (a === "--out") o.out = resolve(v()); else if (a === "--only") o.only = v();
    else throw new Error(`unknown argument ${a}`);
  }
  if (resolve(o.roots).startsWith(REPO)) throw new Error("--roots must be outside the memory-system repo");
  let samples = JSON.parse(readFileSync(o.data, "utf8"));
  if (o.only) samples = samples.filter((s) => s.sample_id === o.only);
  if (cmd === "ingest") {
    for (const s of samples) await ingestOne(s, join(o.roots, s.sample_id));
    return;
  }
  if (cmd !== "run") throw new Error("usage: run-locomo-bench.mjs ingest|run [options]");
  const obs = [];
  for (const s of samples) await runOne(s, join(o.roots, s.sample_id), o, obs);
  const scored = obs.filter((x) => !x.skipped);
  const report = {
    kind: "locomo_retrieval_report", data: o.data, env_overrides: o.env,
    unit: "one memory per dialogue turn; evidence = the dataset's turn ids; brief up to 15 items, tail up to 15 heads",
    categories_1_4: summarize(scored.filter((x) => x.category !== 5)),
    by_category: Object.fromEntries(Object.entries(CATEGORY).map(([c, name]) => [name, summarize(scored.filter((x) => x.category === Number(c)))])),
    skipped_no_evidence: obs.filter((x) => x.skipped).length,
    per_question: obs,
  };
  if (o.out) writeFileSync(o.out, JSON.stringify(report));
  const line = (name, s) => `${name.padEnd(14)} n=${String(s.n).padStart(4)}  any@5 ${(s["any@5"] * 100).toFixed(1).padStart(5)}  any@10 ${(s["any@10"] * 100).toFixed(1).padStart(5)}  any@15 ${(s["any@15"] * 100).toFixed(1).padStart(5)}  all@15 ${(s["all@15"] * 100).toFixed(1).padStart(5)}  evidence@15 ${(s["evidence_recall@15"] * 100).toFixed(1).padStart(5)}  reach(any) ${(s.any_reach * 100).toFixed(1).padStart(5)}  reach(all) ${(s.all_reach * 100).toFixed(1).padStart(5)}`;
  process.stdout.write(`${line("categories 1-4", report.categories_1_4)}   degraded ${report.categories_1_4.degraded}; chars median ${report.categories_1_4.chars_median}; p50 ${report.categories_1_4.latency_p50_ms} ms, p95 ${report.categories_1_4.latency_p95_ms} ms\n`);
  for (const [k, s] of Object.entries(report.by_category)) if (s.n) process.stdout.write(`${line(k, s)}\n`);
  process.stdout.write(`skipped (no evidence ids): ${report.skipped_no_evidence}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { process.stderr.write(`run-locomo-bench: ${e && e.stack ? e.stack : e}\n`); process.exit(1); });
}
