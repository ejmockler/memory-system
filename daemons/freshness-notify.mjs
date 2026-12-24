#!/usr/bin/env node
// One freshness check; posts a macOS notification for sources that have been
// behind long enough. Run on a timer by com.user.memory-system.freshness-notify.
// `--dry-run` prints what is behind and changes nothing.
import { computeSourceCaptureStaleness } from "../mcp/lib/synthesis/connector-staleness.js";
import { behindWithCause, runFreshnessNotify } from "../mcp/lib/recall/freshness-notify.js";

const stamp = new Date().toISOString();
try {
  if (process.argv.includes("--dry-run")) {
    console.log(JSON.stringify({ at: stamp, dry_run: true, behind: behindWithCause(computeSourceCaptureStaleness({ now: new Date() })) }));
  } else {
    const r = runFreshnessNotify();
    console.log(JSON.stringify({ at: stamp, behind: r.behind.map((e) => `${e.source}:${e.cause || e.state}`), notified: r.notified, posted: r.posted }));
  }
} catch (err) {
  console.error(`${stamp} freshness-notify failed: ${err && err.message}`);
  process.exitCode = 1;
}
