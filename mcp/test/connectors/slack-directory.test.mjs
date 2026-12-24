// Slack display names: directory merge/lookup, and the three readers that use
// it (recall attribution, thread-index names, catchup envelope). Hermetic:
// CONNECTORS_BASE_DIR points at a temp dir; no desktop cache is read.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = mkdtempSync(join(tmpdir(), "slack-dir-test-"));
process.env.CONNECTORS_BASE_DIR = base;
process.env.STORAGE_BASE_DIR = join(base, "storage");

const dirMod = await import("../../lib/connectors/slack-directory.js");
const { mergeDirectory, sanitizeDirectory, resolveSlack, slackChatLabel, slackThreadNames,
  parseSlackMsgId, loadSlackDirectory, refreshSlackDirectory, slackDirectoryPath } = dirMod;

let passed = 0;
const t = (name, fn) => Promise.resolve().then(fn).then(() => { passed++; console.log(`ok - ${name}`); });

const fresh = { teams: { T1: { self: "U0SELF", name: "Acme", users: { U0SELF: "Me", U0ANN: "Ann Lee" },
  channels: { C0GEN: { kind: "public_channel", name: "general" }, D0ANN: { kind: "im", user: "U0ANN" } } } } };

await t("sanitize drops malformed ids, names and kinds", () => {
  const d = sanitizeDirectory({ teams: { T1: { self: "nope", name: 7, users: { U0A: "A", bad: "x", U0B: "" },
    channels: { C0A: { kind: "weird", name: "n", user: "x" }, "c!": {} }, authors: { C0A: ["U0A", "U0A", "zz"] } }, "t-1": {} } });
  assert.deepEqual(d.teams, { T1: { self: null, name: null, users: { U0A: "A" }, channels: { C0A: { name: "n" } }, authors: { C0A: ["U0A"] } } });
});

await t("merge keeps names the cache no longer holds", () => {
  const later = { teams: { T1: { self: "U0SELF", users: { U0BOB: "Bob" }, channels: { C0GEN: { kind: "public_channel" } } } } };
  const m = mergeDirectory(fresh, later).teams.T1;
  assert.equal(m.users.U0ANN, "Ann Lee");
  assert.equal(m.users.U0BOB, "Bob");
  assert.equal(m.channels.C0GEN.name, "general");
  assert.equal(m.name, "Acme");
});

await t("resolve: incoming DM, own message, channel, unknown", () => {
  const d = sanitizeDirectory(fresh);
  const dm = resolveSlack(d, { team: "T1", channel: "D0ANN", user: "U0ANN" });
  assert.deepEqual([dm.sender_name, dm.kind, dm.dm_with, dm.is_self], ["Ann Lee", "im", "Ann Lee", false]);
  assert.equal(slackChatLabel(dm), "DM with Ann Lee (Acme)");
  assert.equal(resolveSlack(d, { team: "T1", channel: "D0ANN", user: "self" }).is_self, true);
  assert.equal(resolveSlack(d, { team: "T1", channel: "C0GEN", user: "U0SELF" }).is_self, true);
  assert.equal(slackChatLabel(resolveSlack(d, { team: "T1", channel: "C0GEN", user: "U0ANN" })), "#general (Acme)");
  const un = resolveSlack(d, { team: "T9", channel: "D0X", user: "U0X" });
  assert.deepEqual([un.sender_name, un.kind, slackChatLabel(un)], [null, "im", null]);
});

await t("parseSlackMsgId", () => {
  assert.deepEqual(parseSlackMsgId("slack:T1:C0GEN:1.000001"), { team: "T1", channel: "C0GEN" });
  assert.equal(parseSlackMsgId("whatsapp:x"), null);
});

await t("refresh merges cache, file and ledger authors; file is 0600; load sees it", async () => {
  mkdirSync(join(base, "storage", "sources"), { recursive: true });
  const ledger = join(base, "storage", "sources", "slack.jsonl");
  writeFileSync(ledger, [
    { raw_content: { workspace_id: "T1", channel_id: "C0GEN", user: "U0ANN" } },
    { raw_content: { workspace_id: "T1", channel_id: "C0GEN", user: "U0SELF" } },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  const r = await refreshSlackDirectory({ ledgerPath: ledger, readCache: async () => fresh });
  assert.deepEqual(r, { teams: 1, users: 2, channels: 2 });
  assert.equal(statSync(slackDirectoryPath()).mode & 0o777, 0o600);
  const d = loadSlackDirectory();
  assert.deepEqual(d.teams.T1.authors.C0GEN, ["U0ANN", "U0SELF"]);
  const names = slackThreadNames(d).map(([n, k]) => `${n}|${k}`).sort();
  assert.deepEqual(names, ["Ann Lee|slack:T1:C0GEN", "Ann Lee|slack:T1:D0ANN", "general|slack:T1:C0GEN"]);
});

await t("recall attribution names a Slack DM sender and the chat", async () => {
  const { __resolveProvenanceAttribution } = await import("../../lib/tools/recall.js");
  const fact = (chan, party) => ({ source: "slack", parties: [party],
    source_refs: [{ source: "slack", source_msg_id: `slack:T1:${chan}:1797936465.022409` }] });
  assert.deepEqual(__resolveProvenanceAttribution(fact("D0ANN", "U0ANN")),
    { parties: ["Ann Lee", "user"], direction: "incoming", authored_by: "Ann Lee", chat_type: "dm", reply_to: null, fwd_from: null });
  assert.deepEqual(__resolveProvenanceAttribution(fact("D0ANN", "self")),
    { parties: ["user", "Ann Lee"], direction: "outgoing", authored_by: "user", chat_type: "dm", reply_to: null, fwd_from: null });
  assert.deepEqual(__resolveProvenanceAttribution(fact("C0GEN", "U0ANN")),
    { parties: ["Ann Lee", "#general (Acme)"], direction: "incoming", authored_by: "Ann Lee", chat_type: "group", reply_to: null, fwd_from: null });
  // Unknown user and channel: the ids stay, nothing is invented.
  assert.deepEqual(__resolveProvenanceAttribution(fact("C0ZZZ", "U0ZZZ")),
    { parties: ["U0ZZZ", "Slack Acme"], direction: "incoming", authored_by: "U0ZZZ", chat_type: null, reply_to: null, fwd_from: null });
});

await t("thread index gains Slack names only for threads it holds", async () => {
  const { makeEmptyThreadIndex, applySlackNames, threadsNamedIn } = await import("../../lib/recall/thread-index.js");
  const index = makeEmptyThreadIndex();
  index.threads.set("slack:T1:D0ANN", { ts: [1], id: ["m1"], h: [1], dirty: false });
  applySlackNames(index);
  assert.deepEqual(threadsNamedIn(index, "what did Ann Lee ask me on Slack?"), [{ name: "Ann Lee", keys: ["slack:T1:D0ANN"] }]);
  assert.deepEqual(threadsNamedIn(index, "anything in general?"), []);
});

await t("catchup envelope carries the sender name", async () => {
  const { _toEnvelope } = await import("../../lib/messaging/adapters/slack.js");
  const row = (user, parties) => ({ ts: "2026-12-22T10:47:45.022Z", source_msg_id: "slack:T1:D0ANN:1797936465.022409", parties,
    raw_content: { workspace_id: "T1", channel_id: "D0ANN", channel_kind: "im", user, ts: "1797936465.022409", text: "hi" } });
  assert.equal(_toEnvelope(row("U0ANN", ["U0ANN"])).sender.name, "Ann Lee");
  assert.equal(_toEnvelope(row("U0SELF", ["self"])).sender.name, "user");
  assert.equal(_toEnvelope(row("U0ZZZ", ["U0ZZZ"])).sender.name, null);
});

rmSync(base, { recursive: true, force: true });
console.log(`\n${passed} passed`);
