// WhatsApp display names: directory build/merge/lookup, and the readers that
// use it (recall attribution, thread-index names, promote-time attribution).
// Hermetic: CONNECTORS_BASE_DIR points at a temp dir; no ChatStorage is read.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = mkdtempSync(join(tmpdir(), "whatsapp-dir-test-"));
process.env.CONNECTORS_BASE_DIR = base;
process.env.STORAGE_BASE_DIR = join(base, "storage");

const { sanitizeWhatsAppDirectory, mergeWhatsAppDirectory, whatsappChatName, whatsappSenderName, namesFromLedger,
  loadWhatsAppDirectory, refreshWhatsAppDirectory, whatsappDirectoryPath } = await import("../../lib/connectors/whatsapp-directory.js");

let passed = 0;
const t = (name, fn) => Promise.resolve().then(fn).then(() => { passed++; console.log(`ok - ${name}`); });

const G = "120363000000000001@g.us", ANN = "111@lid", BOB = "15550001111@s.whatsapp.net", CY = "222@lid";
const dirData = { chats: { [G]: "Ski Trip", [BOB]: "Bob Roe" }, senders: { [ANN]: "Ann Lee" } };

await t("sanitize keeps jid keys and real names only", () => {
  const d = sanitizeWhatsAppDirectory({ chats: { [G]: " Ski\n Trip ", "not a jid": "X", [BOB]: "+1 (555) 000-1111" },
    senders: { [ANN]: "Ann Lee", [CY]: "" } });
  assert.deepEqual(d, { chats: { [G]: "Ski Trip" }, senders: { [ANN]: "Ann Lee" } });
});

await t("merge: fresh names win, known names are kept", () => {
  const m = mergeWhatsAppDirectory(dirData, { chats: { [G]: "Ski Trip 2027" }, senders: { [CY]: "Cy Poe" } });
  assert.deepEqual(m, { chats: { [G]: "Ski Trip 2027", [BOB]: "Bob Roe" }, senders: { [ANN]: "Ann Lee", [CY]: "Cy Poe" } });
});

await t("lookups: chat, sender, 1:1 partner, group jid is never a sender", () => {
  assert.equal(whatsappChatName(dirData, G), "Ski Trip");
  assert.equal(whatsappSenderName(dirData, ANN), "Ann Lee");
  assert.equal(whatsappSenderName(dirData, BOB), "Bob Roe");
  assert.equal(whatsappSenderName(dirData, G), null);
  assert.equal(whatsappChatName(dirData, CY), null);
});

await t("refresh reads the source ledger, writes 0600, and skips an unchanged rewrite", async () => {
  mkdirSync(join(base, "storage", "sources"), { recursive: true });
  const ledgerPath = join(base, "storage", "sources", "whatsapp.jsonl");
  writeFileSync(ledgerPath, [
    { raw_content: { session_jid: G, session_label: "Ski Trip", sender_jid: ANN, sender_name: "Ann Lee", is_from_me: 0 } },
    { raw_content: { session_jid: G, session_label: null, sender_jid: "user", sender_name: "user", is_from_me: 1 } },
    { raw_content: { session_jid: BOB, session_label: "Bob Roe", sender_jid: BOB, sender_name: null, is_from_me: 0 } },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  assert.deepEqual(namesFromLedger(ledgerPath), { chats: { [G]: "Ski Trip", [BOB]: "Bob Roe" }, senders: { [ANN]: "Ann Lee" } });
  assert.equal(loadWhatsAppDirectory().stamp, "absent");
  assert.deepEqual(await refreshWhatsAppDirectory({ ledgerPath }), { chats: 2, senders: 1, changed: true });
  const st = statSync(whatsappDirectoryPath());
  assert.equal(st.mode & 0o777, 0o600);
  assert.equal(whatsappChatName(loadWhatsAppDirectory(), G), "Ski Trip");
  assert.equal((await refreshWhatsAppDirectory({ ledgerPath })).changed, false);
});

await t("recall attribution: group, 1:1, outgoing, unknown, legacy group-as-sender", async () => {
  const { __resolveProvenanceAttribution } = await import("../../lib/tools/recall.js");
  const fact = (parties, attribution) => ({ kind: "fact", source: "whatsapp", parties, features: { attribution } });
  const inc = { is_outgoing: false, is_self: false };
  // group message whose row carries the sender name but only jids in parties
  let a = __resolveProvenanceAttribution(fact([ANN, "user"], { ...inc, sender_id: ANN, sender_name: "Ann L", peer_id: G, peer_type: "group" }));
  assert.deepEqual([a.parties, a.authored_by, a.chat_type, a.direction], [["Ann L", "Ski Trip"], "Ann L", "group", "incoming"]);
  // group message with no stamped name: the directory names the sender
  a = __resolveProvenanceAttribution(fact([ANN, "user"], { ...inc, sender_id: ANN, peer_id: G, peer_type: "group" }));
  assert.deepEqual([a.parties, a.authored_by], [["Ann Lee", "Ski Trip"], "Ann Lee"]);
  // 1:1 incoming keeps "user" as the other party
  a = __resolveProvenanceAttribution(fact([BOB, "user"], { ...inc, sender_id: BOB, peer_id: BOB, peer_type: "dm" }));
  assert.deepEqual([a.parties, a.authored_by, a.chat_type], [["Bob Roe", "user"], "Bob Roe", "dm"]);
  // outgoing to a group and to a person
  a = __resolveProvenanceAttribution(fact(["user", G], { is_outgoing: true, is_self: false, sender_id: "user", sender_name: "user", peer_id: G, peer_type: "group" }));
  assert.deepEqual([a.parties, a.authored_by, a.direction], [["user", "Ski Trip"], "user", "outgoing"]);
  a = __resolveProvenanceAttribution(fact(["user", BOB], { is_outgoing: true, is_self: false, sender_id: "user", peer_id: BOB, peer_type: "dm" }));
  assert.deepEqual(a.parties, ["user", "Bob Roe"]);
  // unknown sender and unknown group: jids stay
  const G2 = "120363000000000002@g.us";
  a = __resolveProvenanceAttribution(fact([CY, "user"], { ...inc, sender_id: CY, peer_id: G2, peer_type: "group" }));
  assert.deepEqual([a.parties, a.authored_by], [[CY, "user"], CY]);
  // older rows recorded the group jid as the sender and typed the chat "dm"
  a = __resolveProvenanceAttribution(fact([G, "user"], { ...inc, sender_id: G, peer_type: "dm" }));
  assert.deepEqual([a.parties, a.chat_type], [["Ski Trip", "user"], "group"]);
});

await t("thread index learns the chat name for WhatsApp threads it holds", async () => {
  const { makeEmptyThreadIndex, applyThreadRow, applyWhatsAppNames, threadsNamedIn } = await import("../../lib/recall/thread-index.js");
  const index = makeEmptyThreadIndex();
  applyThreadRow(index, { kind: "fact", id: "mem_1", source: "whatsapp", ts: "2026-12-01T00:00:00Z",
    provenance: { conversation_id: `daemon:thread:chat:${G}:day:2026-12-01` }, features: { attribution: { sender_id: ANN, peer_id: G } } });
  assert.deepEqual(threadsNamedIn(index, "what was said in Ski Trip"), []);
  applyWhatsAppNames(index, { ...dirData, stamp: "t1" });
  assert.deepEqual(threadsNamedIn(index, "what was said in Ski Trip"), [{ name: "Ski Trip", keys: [`c:chat:${G}`] }]);
});

await t("promote-time attribution carries the chat label as peer_name", async () => {
  const { extractAttributionFromSourceRow } = await import("../../lib/ingest/salience.js");
  const a = extractAttributionFromSourceRow({ source: "whatsapp", raw_content: { sender_jid: ANN, sender_name: "Ann Lee",
    is_from_me: 0, session_jid: G, session_label: "Ski Trip", session_partner_name: "Ski Trip" } });
  assert.deepEqual([a.peer_name, a.peer_type, a.sender_name], ["Ski Trip", "group", "Ann Lee"]);
  const b = extractAttributionFromSourceRow({ source: "whatsapp", raw_content: { sender_jid: BOB, is_from_me: 0, session_jid: BOB, session_label: null } });
  assert.equal("peer_name" in b, false);
});

rmSync(base, { recursive: true, force: true });
console.log(`${passed} passed`);
