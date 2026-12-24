# Test Discipline

Conventions that every test under `mcp/test/` MUST follow. Violations have
historically produced flaky CI signal (R25.x) or false hermeticity failures
(R29.1 CRIT-3).

## 1. Hermeticity

Tests MUST NOT mutate any production path under `<MEMORY_ROOT>/`.
Specifically: `ledgers/memory.jsonl`, `indices/**`, `policy/**`,
`storage/**`, `ledgers/source-status.jsonl`.

Pattern:

1. `mkdtempSync(join(tmpdir(), "memory-system-<test-tag>-"))` at the very
   top of the test file.
2. Set `MEMORY_ROOT`, `POLICY_BASE_DIR`, `STORAGE_BASE_DIR`,
   `LEDGERS_BASE_DIR` to subpaths of the temp root.
3. **All of the above MUST happen BEFORE the first dynamic import** of any
   memory-system module. The configured modules read these env vars at
   import time.
4. Snapshot production path `(mtime, size)` before the test body; assert
   byte-identical after. The snapshot-and-assert step is the safety net
   that catches accidental mutations and concurrent-daemon false-positives.

## 2. Daemon-quiesce gate (R29.2, e10, e18)

Tests that snapshot production paths MUST gate on the watermark daemon being
idle. The daemon advances `storage/watermark-state/<source>.json` on every
per-source cursor move and appends to `ledgers/memory.jsonl` as it cascades.
If it ticks between snapshot-before and snapshot-after, the hermeticity
assertion fires even though THIS test never touched production — the daemon
did.

**Do not copy a state-file list into your test.** There is exactly one gate
and it lives in `mcp/test/_hermetic-daemon-skip.mjs`. Import it and call it
at the very top of the file, before any `test()` registration:

```js
import { skipIfDaemonActive } from "./_hermetic-daemon-skip.mjs";
skipIfDaemonActive("my-suite-tag");
```

That is the whole convention. Everything below is what the helper does for
you, and why hand-rolling it has repeatedly gone wrong.

**Why a copied list is a defect, not a shortcut.** Every private copy of this
gate that has existed in this repo drifted: they watched 1-2 files while ten
cascade sources shipped, and the first entry each one carried
(`policy/distillation-state.json`) stopped existing when R32 retired the
distiller — so the "gate" spent most of its stat calls on a phantom. e16-R2
burned a red byte-identity run on `mail`, a source no copy watched. A list
that is written down twice will disagree with itself; a list that is derived
once cannot.

**The set is DERIVED, and it is TIERED.** The helper builds both tiers from
`CAPS.WATERMARK_SOURCES` (the producer's own declaration — the same list
`daemons/watermark.js` iterates), dropping trailing-`*` wildcard entries:

- **WATCHED — every declared source.** Sampled at process exit by
  `armPostCheck`, which NAMES any file that advanced during the suite. This
  is the attribution that tells a real byte-identity regression apart from
  daemon interference. Watching never blocks, so nothing is left out.
- **GATING — the subset a suite actually waits on.** WATCHED minus
  `CAPS.WATERMARK_CAPTURED_ONLY_SOURCES` (cascade `continue`s before the
  cursor read, so those cursors structurally cannot advance) minus the
  endogenous agent-runtime hook sources `chat-claude-code` and `codex-cli`
  (the agent running the gate writes the ledgers those cursors tail — gating
  on them is the harness waiting out its own operator).

A new connector is covered by the `CAPS.WATERMARK_SOURCES` edit that creates
it. No second edit anywhere. If you believe a source belongs in a different
tier, argue it in the helper's header and pin it in
`mcp/test/run-all-tests-hermetic-arm.test.mjs`.

**Behaviour, by environment.** The helper does not judge one instantaneous
mtime — that measured when the suite started, not what the daemon is doing:

- No gating file fresh (< 30s): returns instantly. The common case pays
  nothing.
- Gating file fresh, `REQUIRE_HERMETIC` unset (local dev): prints a skip and
  exits 0.
- Gating file fresh, `REQUIRE_HERMETIC=1` (every gate run — `run-all-tests.mjs`
  injects it): waits for a real quiet window (35s default, 120s budget). Quiet
  window found -> the suite runs. Budget exhausted -> **exit 1**, with the
  hottest source, write counts and busy fraction printed.

The exit-1 branch is load-bearing: under `REQUIRE_HERMETIC=1` a skip would be
a vacuous pass ("0 passed, 0 failed", nothing asserted, gate green). No code
path may reintroduce one.

Apply this gate to any test that reads, writes, or snapshots:

- `ledgers/memory.jsonl`
- `indices/**` (BM25 + HNSW under the active embed-model version)
- `storage/watermark-state/*.json`

Helper coverage: `mcp/test/test-ops-daemon-quiesce.test.mjs` exercises the
fresh / stale / missing / mixed / boundary cases against synthetic state
files, and `mcp/test/run-all-tests-hermetic-arm.test.mjs` pins the derivation,
the tiering, and every branch of the helper in child processes (no production
paths touched by either).

## 3. KEY_LEAKAGE_ZERO

Tests MUST NOT echo real API key bytes — in source, in fixtures, in
stderr, in test output. Use synthetic strings (e.g. `AIzaFAKE_<...>`) or
the boot-time validator's minimum-shape value
(`AIzaJUNK_test_not_used_xxxxxxxxxxxxxxxxx`).

When inspecting key state, print at most a 12-char prefix plus an ellipsis,
the shape `redactKey(key)` in `mcp/lib/gemini-client.js` produces (that
function is module-private, not an export). Never log the full string.

`mcp/test/no-key-leakage-in-artifacts.test.mjs` scans the top-level `*.md`
files (including `STATUS.md` and `README.md`), review files and plan
artifacts for key-shaped strings.

## 4. No emoji in test output

Convention only. No gate checks it: `scripts/spec-sweep.mjs` has no emoji
scan.

## 5. Plain JS, ES modules, no new deps

Tests are `.mjs` ES modules. No TypeScript. No new dependencies in
`package.json` without operator sign-off.

## 6. Register every suite

The full suite is `node scripts/run-all-tests.mjs`, run from `mcp/`
(`npm test` is the same command). The `SUITES` array in
`mcp/scripts/run-all-tests.mjs` is the sole authority for what runs. It is
not read from `package.json`.

- A new `test/**/*.test.mjs` file MUST be added to `SUITES` in the same
  change.
- The runner compares `SUITES` with the files on disk before running
  anything. An unregistered file, or a registered path that no longer
  exists, makes it exit 2. `mcp/test/run-all-tests-suite-parity.test.mjs`
  pins this.
- `ANNOTATED_SKIP` is for a suite that is deliberately not run, with a
  written reason. It is not a place to park a failing suite.
- The runner runs every suite even after a failure, then `spec-sweep` as a
  trailing check, and exits non-zero if any failed.

Known state on 2026-12-02: 384 of 387 pass. The three failures are
environmental: `integration-phase3-v0` and `integration-phase3-v1-rerank`
need a valid hosted API key, and `event-ingestion-retirement` needs a
launchd roster entry. (`integration-phase3-v1-rerank` was deleted with the
reranker on 2026-12-09; the current state is in `STATUS.md`.)

## 7. Guard tests to expect when adding scripts or library code

Two static guards scan the source tree. New code can fail them without
touching any existing test.

- **`mcp/test/no-ledger-readfilesync.test.mjs` — no whole-file ledger
  reads.** `readFileSync(<ledger>, "utf8")` builds one string from the whole
  file. The memory ledger is several times larger than V8's maximum string
  length, so the read throws on every call, and a bare `catch` then makes an
  unreadable ledger look empty. The guard scans `mcp/lib`, `daemons`,
  `mcp/daemon`, `mcp/scripts` and the repo-root `scripts/`. It matches on
  the file the call actually opens, not on the argument's name. A hit under
  `mcp/lib`, `daemons` or `mcp/daemon` can never be allowlisted. A hit in a
  script needs an allowlist entry with a written reason. Stream instead:
  `streamLedgerLines()` in `mcp/lib/synthesis/_ledger-stream.js`.
- **`mcp/test/rebuild-target-retarget.test.mjs` — closed census of
  `indices/` path builders.** The test holds a per-file count of every place
  that constructs a path under `indices/`
  (`INDICES_CONSTRUCTOR_CENSUS`). A new file that builds such a path, or a
  changed count in a listed file, fails the test. To add a site, classify
  it in `docs/ops/2026-08-17-legacypurge/FINDINGS.md` § 3 first, then
  update the map. Do not update the map alone. The same file asserts that an argument-less BM25 rebuild
  targets the active embedding model's tree and does not recreate
  `indices/gemini-embedding-001`.
