// iMessage display names: directory build/merge/lookup, and the readers that
// use it (recall attribution, thread-index names, promote-time attribution).
// Hermetic: CONNECTORS_BASE_DIR points at a temp dir; no Contacts or chat.db
// is read (contact maps and chat threads are passed in).
import assert from "node:assert/strict";
import { mkdtempSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = mkdtempSync(join(tmpdir(), "imessage-dir-test-"));
process.env.CONNECTORS_BASE_DIR = base;
process.env.STORAGE_BASE_DIR = join(base, "storage");

const { handleKey, chatTail, sanitizeImessageDirectory, mergeImessageDirectory, projectImessageDirectory,
  resolveImessageHandle, imessageChatNames, loadImessageDirectory, refreshImessageDirectory,
  imessageDirectoryPath } = await import("../../lib/connectors/imessage-directory.js");

let passed = 0;
const t = (name, fn) => Promise.resolve().then(fn).then(() => { passed++; console.log(`ok - ${name}`); });

const maps = {
  phoneToName: new Map([["4155550123", "Ann Lee"], ["4155550199", "Bob Roe"]]),
  emailToName: new Map([["cy@example.com", "Cy Poe"]]),
};
const threads = [
  { guid: "iMessage;-;+14155550123", style: 45, display_name: null, handles: ["+14155550123"] },
  { guid: "iMessage;+;chat100", style: 43, display_name: "Trip 2026", handles: ["+14155550123", "cy@example.com", "+19995550000"] },
  { guid: "iMessage;+;chat200", style: 43, display_name: "b11550", handles: ["+14155550199"] },
  { guid: "iMessage;+;chat300", style: 43, display_name: null, handles: ["+19995550000"] },
];

await t("handleKey and chatTail normalize the forms the ledger holds", () => {
  assert.equal(handleKey("+1 (415) 555-0123"), "p:4155550123");
  assert.equal(handleKey("Cy@Example.com "), "e:cy@example.com");
  assert.equal(handleKey("12345"), null);
  assert.equal(handleKey(null), null);
  assert.equal(chatTail("iMessage;+;chat100"), "chat100");
  assert.equal(chatTail("any;-;+14155550123"), "+14155550123");
  assert.equal(chatTail("+14155550123"), "+14155550123");
});

await t("project: handles from Contacts, groups with subject and resolved members", () => {
  const d = projectImessageDirectory(maps, threads);
  assert.deepEqual(d.handles, { "p:4155550123": "Ann Lee", "p:4155550199": "Bob Roe", "e:cy@example.com": "Cy Poe" });
  assert.deepEqual(d.groups, {
    chat100: { members: ["Ann Lee", "Cy Poe"], name: "Trip 2026" },
    chat200: { members: ["Bob Roe"] }, // machine token is not a subject
  });
});

await t("sanitize drops malformed keys and names", () => {
  const d = sanitizeImessageDirectory({ handles: { "p:1": "A", "x:1": "B", "e:a@b": " " },
    groups: { chat1: { name: 7, members: ["A", "A", 3] }, "iMessage;+;chat2": { name: "N" }, chat3: { members: [] } } });
  assert.deepEqual(d, { handles: { "p:1": "A" }, groups: { chat1: { members: ["A"] } } });
});

await t("merge keeps names a later read no longer holds", () => {
  const first = projectImessageDirectory(maps, threads);
  const later = { handles: { "p:4155550123": "Ann Lee-Kim" }, groups: { chat100: { members: ["Dee Fox"] } } };
  const m = mergeImessageDirectory(first, later);
  assert.equal(m.handles["p:4155550123"], "Ann Lee-Kim");
  assert.equal(m.handles["p:4155550199"], "Bob Roe");
  assert.deepEqual(m.groups.chat100, { members: ["Dee Fox", "Ann Lee", "Cy Poe"], name: "Trip 2026" });
});

await t("lookups: handle, 1:1 chat, group chat, unknown", () => {
  const d = projectImessageDirectory(maps, threads);
  assert.equal(resolveImessageHandle(d, "+14155550123"), "Ann Lee");
  assert.equal(resolveImessageHandle(d, "cy@example.com"), "Cy Poe");
  assert.equal(resolveImessageHandle(d, "+19995550000"), null);
  assert.deepEqual(imessageChatNames(d, "iMessage;-;+14155550123"), ["Ann Lee"]);
  assert.deepEqual(imessageChatNames(d, "iMessage;+;chat100"), ["Trip 2026", "Ann Lee", "Cy Poe"]);
  assert.deepEqual(imessageChatNames(d, "15550001111@s.whatsapp.net"), []);
});

await t("refresh writes 0600, load sees it, an unchanged refresh does not rewrite", async () => {
  const opts = { contactMaps: maps, chatDbPath: join(base, "absent-chat.db") };
  assert.deepEqual(loadImessageDirectory().stamp, "absent");
  const r = await refreshImessageDirectory(opts);
  assert.deepEqual(r, { handles: 3, groups: 0, changed: true });
  const st = statSync(imessageDirectoryPath());
  assert.equal(st.mode & 0o777, 0o600);
  assert.equal(resolveImessageHandle(loadImessageDirectory(), "+14155550199"), "Bob Roe");
  assert.equal((await refreshImessageDirectory(opts)).changed, false);
  assert.equal(statSync(imessageDirectoryPath()).mtimeMs, st.mtimeMs);
});

await t("recall attribution names the sender and the party; unknown handle stays", async () => {
  const { __resolveProvenanceAttribution } = await import("../../lib/tools/recall.js");
  const fact = (handle, extra = {}) => ({ kind: "fact", source: "imessage", parties: [handle, "user"],
    features: { attribution: { sender_id: handle, is_outgoing: false, is_self: false, peer_type: "dm", ...extra } } });
  const a = __resolveProvenanceAttribution(fact("+14155550123"));
  assert.deepEqual([a.parties, a.direction, a.authored_by, a.chat_type], [["Ann Lee", "user"], "incoming", "Ann Lee", "dm"]);
  const u = __resolveProvenanceAttribution(fact("+19995550000"));
  assert.deepEqual([u.parties, u.authored_by], [["+19995550000", "user"], "+19995550000"]);
  const out = __resolveProvenanceAttribution(fact("+14155550123", { is_outgoing: true }));
  assert.deepEqual([out.parties, out.direction, out.authored_by], [["Ann Lee", "user"], "outgoing", "user"]);
  const stamped = __resolveProvenanceAttribution(fact("+14155550123", { sender_name: "Annie" }));
  assert.equal(stamped.authored_by, "Annie");
});

await t("thread index learns iMessage names for the threads it holds", async () => {
  const { makeEmptyThreadIndex, applyThreadRow, applyImessageNames, threadsNamedIn } = await import("../../lib/recall/thread-index.js");
  const index = makeEmptyThreadIndex();
  applyThreadRow(index, { kind: "fact", id: "mem_1", source: "imessage", ts: "2026-12-01T00:00:00Z",
    features: { thread_keys: { chat_guid: "iMessage;-;+14155550123" }, attribution: { sender_id: "+14155550123", is_outgoing: false } } });
  assert.deepEqual(threadsNamedIn(index, "what did Ann Lee say"), []);
  applyImessageNames(index, { ...projectImessageDirectory(maps, threads), stamp: "t1" });
  assert.deepEqual(threadsNamedIn(index, "what did Ann Lee say"), [{ name: "Ann Lee", keys: ["c:chat:iMessage;-;+14155550123"] }]);
  assert.deepEqual(threadsNamedIn(index, "Trip 2026 plans"), []); // group not in this index
});

await t("promote-time attribution carries the stamped contact name on inbound rows only", async () => {
  const { extractAttributionFromSourceRow } = await import("../../lib/ingest/salience.js");
  const row = (from) => ({ source: "imessage", raw_content: { handle_id: "+14155550123", is_from_me: from,
    chat_guid: "iMessage;-;+14155550123", recovered_handle_name: "Ann Lee" } });
  assert.equal(extractAttributionFromSourceRow(row(0)).sender_name, "Ann Lee");
  assert.equal("sender_name" in extractAttributionFromSourceRow(row(1)), false);
});

rmSync(base, { recursive: true, force: true });
console.log(`${passed} passed`);
