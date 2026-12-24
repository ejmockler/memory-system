#!/usr/bin/env node
// rebuild-thread-index.mjs — build (or refresh) storage/thread-index.cache.json
// for the memory root in MEMORY_ROOT (default: this repo's root).
//
//   node scripts/rebuild-thread-index.mjs            fold appended rows, or full-build if no cache
//   node scripts/rebuild-thread-index.mjs --full     force a full rebuild (re-runs the source backfill)
//
// Streams the ledger and the source ledgers; never loads either whole.
import { join } from "node:path";
import { STORAGE_DIR, memoryLedgerPath } from "../lib/config.js";
import {
  THREAD_INDEX_CACHE_FILE, awaitThreadIndexPersists, compactThreadIndex, flushThreadIndex, loadThreadIndex, threadIndexStatus,
} from "../lib/recall/thread-index.js";

const full = process.argv.includes("--full");
const cachePath = join(STORAGE_DIR, THREAD_INDEX_CACHE_FILE);
const t0 = Date.now();
const index = loadThreadIndex({
  ledgerPath: memoryLedgerPath(), cachePath, sourcesDir: join(STORAGE_DIR, "sources"),
  allowFullRebuild: true, forceFullRebuild: full,
});
const st = threadIndexStatus();
if (index == null) {
  process.stderr.write(`rebuild-thread-index: failed (${st && st.reason})\n`);
  process.exit(1);
}
await awaitThreadIndexPersists();
if (st.via !== "full-rebuild") await flushThreadIndex(memoryLedgerPath(), cachePath);
compactThreadIndex(index);
const bySource = {};
for (const [key, t] of index.threads) {
  const s = key.startsWith("c:") ? key.split(":")[1] : key.split(":")[0];
  const b = (bySource[s] ||= { threads: 0, messages: 0 }); b.threads += 1; b.messages += t.id.length;
}
process.stdout.write(`${JSON.stringify({ via: st.via, seconds: Math.round((Date.now() - t0) / 1000), threads: index.threads.size, messages: index.entries, backfilled_messages: index.extraKeyByHash.size, by_key_family: bySource, cache: cachePath })}\n`);
