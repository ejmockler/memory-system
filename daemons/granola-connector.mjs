import { watch } from "node:fs";
import {
  capture,
  snapshot,
  cachedTranscripts,
  profile,
} from "../mcp/lib/granola/capture.js";
import { cloudSnapshot } from "../mcp/lib/granola/cloud.js";
import { openStore } from "../mcp/lib/granola/store.js";
import { createCloudSync } from "../mcp/lib/granola/sync.js";
import { ConnectorBase } from "../mcp/lib/connectors/index.js";

process.umask(0o077);
const state = new ConnectorBase({
  source: "granola",
  sourcePolicyForRow: () => ({
    deletion_semantics: "source_bound",
    consent_basis: "operator_authorized",
  }),
});

async function reconcile() {
  try {
    // Documents come from Granola's servers (the local database stopped
    // opening with the saved key at app 7.907). GRANOLA_SOURCE=local restores
    // the database snapshot.
    const result = capture(
      process.env.GRANOLA_SOURCE === "local"
        ? snapshot()
        : await cloudSnapshot({ transcripts: cachedTranscripts() }),
    );
    const previous = await state.readCursor();
    const now = new Date().toISOString();
    await state.writeCursor({
      cursor: { documents: result.meetings },
      last_cursor_advance_ts:
        result.changed || !previous ? now : previous.last_cursor_advance_ts,
      last_appended_ts: result.changed
        ? now
        : (previous?.last_appended_ts ?? null),
      last_reconciled_at: now,
      error_count: 0,
    });
    return result;
  } catch (error) {
    const known = /^(cloud_authorization_needed|http_\d{3}|invalid_\w+)$/.test(error.message);
    await state.tagError(known ? error.message : "snapshot_failed");
    // A server or sign-in problem is retried on the next wake; do not crash-loop.
    if (process.env.GRANOLA_SOURCE !== "local") return null;
    throw error;
  }
}

if (process.argv.includes("--once")) {
  console.log(await reconcile());
} else {
  let dirty = false,
    running = false,
    timer = null,
    nextAllowed = 0;
  function wake() {
    dirty = true;
    lastWrite = performance.now();
    if (running || timer) return;
    // No polling: the only trigger is the app writing its own database. Wait
    // for those writes to go quiet (a meeting in progress writes constantly),
    // and never ask the server more than once per 5 minutes.
    timer = setTimeout(settle, Math.max(1000, nextAllowed - performance.now()));
  }
  let lastWrite = 0;
  function settle() {
    const quiet = performance.now() - lastWrite;
    if (process.env.GRANOLA_SOURCE !== "local" && quiet < 60_000)
      timer = setTimeout(settle, 60_000 - quiet);
    else run();
  }
  async function run() {
    timer = null;
    dirty = false;
    running = true;
    const start = performance.now();
    try {
      const result = await reconcile();
      if (result?.changed || !nextAllowed) wakeCloud();
      // At most one server reconcile per 5 minutes (the cache file changes often).
      nextAllowed =
        performance.now() +
        Math.max(19 * (performance.now() - start), process.env.GRANOLA_SOURCE === "local" ? 0 : 300_000);
    } finally {
      running = false;
      if (dirty) wake();
    }
  }
  watch(profile, (_event, name) => {
    if (
      !name ||
      ["granola.db", "granola.db-wal"].includes(name) ||
      (name === "cache-v6.json.enc" && process.env.GRANOLA_SOURCE === "local")
    )
      wake();
    // The app rewrites stored-accounts.json.enc when it refreshes the access
    // token or signs in. That is our credential signal: release any job parked
    // for lack of authorization and retry the cloud sync.
    if (name === "stored-accounts.json.enc") {
      const db = openStore();
      try {
        db.prepare("UPDATE transcript_jobs SET due=0 WHERE due<0").run();
      } finally {
        db.close();
      }
      wakeCloud();
    }
  });
  const wakeCloud = createCloudSync(async (status) => {
    if (
      ![
        "complete",
        "idle",
        "scheduled",
        "cloud_transcript_empty",
        "fetch_in_progress",
      ].includes(status)
    )
      await state.tagError(status);
  });
  await run();
}
