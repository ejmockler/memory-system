// brief-relations.test.mjs — B1 suite for mcp/lib/recall/brief-relations.js.
// Synthetic rows only (invented names, example.com, 555-01xx).

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  NON_LINKING_PARTY_MARKERS,
  attributionSelfPartyKeys,
  buildBriefRelations,
  isLinkingParty,
  isSelfEntity,
  normPartyKey,
} from "../../lib/recall/brief-relations.js";

const DF = new Map([
  ["project:alpha", 5],
  ["project:beta", 50],
  ["file:src/widget.js", 3],
  ["person:avery_example", 10],
  ["topic:hubby", 1000],
  ["topic:superhub", 5000],
  ["topic:rare", 1],
  ["person:user", 10],
  ["topic:0123abcd_0123_4567_89ab_0123456789ab", 10],
]);
const OPTS = { df: DF, dfN: 10000 };

const ent = (canonical_id, surface = canonical_id.split(":").pop()) => ({
  kind: canonical_id.split(":")[0],
  canonical_id,
  surface,
  evidence: "synthetic",
  confidence: 0.9,
});
const item = (id, row) => ({ id, row });
const entRow = (...ids) => ({ features: { entities: ids.map((i) => ent(i)) } });

function assertPartition(out, ids) {
  const seen = [];
  for (const g of out.groups) seen.push(...g.members);
  seen.push(...out.ungrouped);
  assert.deepEqual([...seen].sort(), [...ids].sort());
  assert.equal(new Set(seen).size, seen.length);
}

test("empty input", () => {
  const EMPTY = { groups: [], ungrouped: [], related: {}, entities_without_df: 0 };
  assert.deepEqual(buildBriefRelations([], OPTS), EMPTY);
  assert.deepEqual(buildBriefRelations([]), EMPTY);
});

test("entity link alone (eligible df)", () => {
  const out = buildBriefRelations(
    [item("a", entRow("project:telegram:alpha")), item("b", entRow("project:telegram:alpha"))],
    OPTS,
  );
  assert.equal(out.groups.length, 1);
  assert.deepEqual(out.groups[0].members, ["a", "b"]);
  assert.deepEqual(out.groups[0].links, { entity: 1, thread: 0, conversation: 0, party: 0, derived: 0 });
  assert.equal(out.groups[0].labels[0].kind, "entity");
  assert.equal(out.groups[0].labels[0].key, "project:alpha");
  assert.equal(out.groups[0].labels[0].surface, "alpha");
  assert.ok(Math.abs(out.groups[0].labels[0].idf - Math.log(10001 / 6)) < 1e-12);
  assert.deepEqual(out.related, { a: [{ id: "b", via: ["entity"] }], b: [{ id: "a", via: ["entity"] }] });
});

test("same entity through two connectors links via entityMatchKey", () => {
  const out = buildBriefRelations(
    [item("a", entRow("project:telegram:alpha")), item("b", entRow("project:git-log:alpha"))],
    OPTS,
  );
  assert.equal(out.groups.length, 1);
  assert.ok(out.groups[0].links.entity >= 1);
});

test("thread link: chat_guid links, author_email/actor_login do not", () => {
  const tk = (k) => ({ features: { thread_keys: k } });
  const linked = buildBriefRelations(
    [item("a", tk({ chat_guid: "chat-guid-0001" })), item("b", tk({ chat_guid: "chat-guid-0001" }))],
    OPTS,
  );
  assert.equal(linked.groups.length, 1);
  assert.equal(linked.groups[0].links.thread, 1);
  assert.equal(linked.groups[0].labels[0].key, "chat_guid=chat-guid-0001");
  assert.equal(linked.groups[0].labels[0].idf, null);

  const notLinked = buildBriefRelations(
    [
      item("a", tk({ author_email: "dev@example.com", actor_login: "dev-example" })),
      item("b", tk({ author_email: "dev@example.com", actor_login: "dev-example" })),
    ],
    OPTS,
  );
  assert.equal(notLinked.groups.length, 0);
  assert.deepEqual(notLinked.ungrouped, ["a", "b"]);
  assert.deepEqual(notLinked.related, {});
});

test("thread link: repo/repo_path off by default, on behind threadRepoKeys", () => {
  const tk = { features: { thread_keys: { repo: "example/widget", repo_path: "/tmp/widget" } } };
  const items = [item("a", tk), item("b", tk)];
  assert.equal(buildBriefRelations(items, OPTS).groups.length, 0);
  const on = buildBriefRelations(items, { ...OPTS, threadRepoKeys: true });
  assert.equal(on.groups.length, 1);
  assert.equal(on.groups[0].links.thread, 2);
});

test("thread link: chat_identifier and conversation_id fields", () => {
  const out = buildBriefRelations(
    [
      item("a", { features: { thread_keys: { chat_identifier: "+1555010001", conversation_id: "conv-x" } } }),
      item("b", { features: { thread_keys: { chat_identifier: "+1555010001" } } }),
      item("c", { features: { thread_keys: { conversation_id: "conv-x" } } }),
    ],
    OPTS,
  );
  assert.equal(out.groups.length, 1);
  assert.equal(out.groups[0].links.thread, 2);
});

test("conversation link alone", () => {
  const out = buildBriefRelations(
    [
      item("a", { provenance: { conversation_id: "conv-0001" } }),
      item("b", { provenance: { conversation_id: "conv-0001" } }),
      item("c", { provenance: { conversation_id: "" } }),
      item("d", { provenance: { conversation_id: "" } }),
    ],
    OPTS,
  );
  assert.equal(out.groups.length, 1);
  assert.deepEqual(out.groups[0].members, ["a", "b"]);
  assert.equal(out.groups[0].links.conversation, 1);
  assert.deepEqual(out.ungrouped, ["c", "d"]);
});

test("party link alone (normalised); self party never links", () => {
  const out = buildBriefRelations(
    [item("a", { parties: ["  Avery@Example.com "] }), item("b", { parties: ["avery@example.com"] })],
    OPTS,
  );
  assert.equal(out.groups.length, 1);
  assert.equal(out.groups[0].links.party, 1);
  assert.equal(out.groups[0].labels[0].key, "avery@example.com");

  const self = buildBriefRelations(
    [item("a", { parties: ["user"] }), item("b", { parties: ["User"] })],
    OPTS,
  );
  assert.equal(self.groups.length, 0);
  assert.deepEqual(self.ungrouped, ["a", "b"]);

  // Sender id is a self marker when attribution marks the row as the operator's.
  const outgoing = (flag) => ({
    source: "telegram",
    parties: ["op-0001", "peer-0002"],
    features: { attribution: { sender_id: "op-0001", ...flag } },
  });
  const viaSelf = buildBriefRelations(
    [item("a", outgoing({ is_outgoing: true })), item("b", { parties: ["op-0001"], features: { attribution: { sender_id: "op-0001", is_self: true } } })],
    OPTS,
  );
  assert.equal(viaSelf.groups.length, 0);
  const viaPeer = buildBriefRelations(
    [item("a", outgoing({ is_outgoing: true })), item("b", outgoing({ is_self: true }))],
    OPTS,
  );
  assert.equal(viaPeer.groups.length, 1);
  assert.equal(viaPeer.groups[0].links.party, 1);
  assert.equal(viaPeer.groups[0].labels[0].key, "peer-0002");
});

// ---------------------------------------------------------------------------
// M1: one party rule (isLinkingParty) — role markers, injected selfKeys, hub cap.
// ---------------------------------------------------------------------------

const partyLinks = (out) => out.groups.reduce((s, g) => s + g.links.party, 0);
const SELF_KEYS = new Set(["operator.one@example.com", "Op Example"].map(normPartyKey));
const GENUINE = "peer.three@example.com";

test("M1 isLinkingParty: markers, selfKeys, hub cap, null", () => {
  assert.deepEqual([...NON_LINKING_PARTY_MARKERS].sort(), ["assistant", "self", "user"]);
  assert.ok(Object.isFrozen(NON_LINKING_PARTY_MARKERS));
  assert.throws(() => NON_LINKING_PARTY_MARKERS.add("x"), TypeError);
  for (const k of ["user", " Assistant ", "SELF", null, "", "   ", 7]) assert.equal(isLinkingParty(k), false);
  assert.equal(isLinkingParty("Operator.One@Example.com", { selfKeys: SELF_KEYS }), false);
  assert.equal(isLinkingParty(GENUINE, { selfKeys: SELF_KEYS }), true);
  assert.equal(isLinkingParty(GENUINE, null), true);
  const partyDf = new Map([[GENUINE, 5], ["hub.party@example.com", 40]]);
  assert.equal(isLinkingParty("hub.party@example.com", { partyDf, partyHubDf: 40 }), false);
  assert.equal(isLinkingParty("hub.party@example.com", { partyDf: (k) => partyDf.get(k), partyHubDf: 41 }), true);
  assert.equal(isLinkingParty(GENUINE, { partyDf, partyHubDf: 40 }), true);
  assert.equal(isLinkingParty("unknown@example.com", { partyDf, partyHubDf: 40 }), true);
  assert.deepEqual([...attributionSelfPartyKeys({ attribution: { is_outgoing: true, sender_id: 555, sender_name: " Op Example " } }, "telegram")].sort(), ["555", "op example"]);
  assert.equal(attributionSelfPartyKeys({ attribution: { sender_name: "Op Example" } }).size, 0);
  assert.equal(attributionSelfPartyKeys(null).size, 0);
});

test("M1 chat-cc ['user','assistant'] pairs never party-link", () => {
  const cc = { parties: ["user", "assistant"] };
  const out = buildBriefRelations([item("a", cc), item("b", cc), item("c", cc)], OPTS);
  assert.equal(out.groups.length, 0);
  assert.deepEqual(out.related, {});
});

test("M1 slack ['self', X] pairs sharing only self never party-link", () => {
  const out = buildBriefRelations(
    [item("a", { parties: ["self"] }), item("b", { parties: ["self"] }), item("c", { parties: ["U0000EXAMPLEA"] }), item("d", { parties: ["U0000EXAMPLEB"] })],
    OPTS,
  );
  assert.equal(out.groups.length, 0);
});

test("M1 mail pairs sharing an operator address passed in selfKeys never party-link; a genuine third party still links", () => {
  const mail = (...p) => ({ parties: p });
  const rows = [
    item("a", mail("operator.one@example.com", "peer.one@example.com")),
    item("b", mail("Operator.One@Example.com", "peer.two@example.com")),
  ];
  // Without selfKeys the operator address is just another party (the FB1 defect).
  assert.equal(partyLinks(buildBriefRelations(rows, OPTS)), 1);
  const off = buildBriefRelations(rows, { ...OPTS, selfKeys: SELF_KEYS });
  assert.equal(off.groups.length, 0);

  const withThird = buildBriefRelations(
    [...rows, item("c", mail("operator.one@example.com", GENUINE)), item("d", mail(GENUINE, "operator.one@example.com"))],
    { ...OPTS, selfKeys: SELF_KEYS },
  );
  assert.equal(withThird.groups.length, 1);
  assert.deepEqual(withThird.groups[0].members, ["c", "d"]);
  assert.equal(withThird.groups[0].links.party, 1);
  assert.equal(withThird.groups[0].labels[0].key, GENUINE);
});

test("M1 telegram outgoing pairs sharing a sender display name never party-link", () => {
  // telegram.js: parties = [sender_name, peer_name]; outgoing rows carry the
  // operator's display name as sender.
  const tg = (peer, attr) => ({ source: "telegram", parties: ["Op Example", peer], features: { attribution: { sender_name: "Op Example", peer_name: peer, ...attr } } });
  // Via injected selfKeys (no attribution flag on the rows).
  const viaKeys = buildBriefRelations([item("a", tg("Peer Alpha", {})), item("b", tg("Peer Beta", {}))], { ...OPTS, selfKeys: SELF_KEYS });
  assert.equal(viaKeys.groups.length, 0);
  // Via the row's own attribution (is_outgoing marks the sender as the operator).
  const viaAttr = buildBriefRelations([item("a", tg("Peer Alpha", { is_outgoing: true })), item("b", tg("Peer Beta", { is_outgoing: true }))], OPTS);
  assert.equal(viaAttr.groups.length, 0);
  // Same chat peer on both rows is a genuine shared party.
  const shared = buildBriefRelations([item("a", tg("Peer Alpha", {})), item("b", tg("Peer Alpha", {}))], { ...OPTS, selfKeys: SELF_KEYS });
  assert.equal(shared.groups.length, 1);
  assert.equal(shared.groups[0].labels[0].key, "peer alpha");
});

test("M1 party hub cap: df >= partyHubDf never links", () => {
  const rows = [item("a", { parties: ["hub.party@example.com", GENUINE] }), item("b", { parties: ["hub.party@example.com", GENUINE] })];
  const partyDf = new Map([["hub.party@example.com", 500], [GENUINE, 3]]);
  const out = buildBriefRelations(rows, { ...OPTS, partyDf, partyHubDf: 500 });
  assert.equal(out.groups.length, 1);
  assert.equal(out.groups[0].links.party, 1);
  assert.equal(out.groups[0].labels[0].key, GENUINE);
  const onlyHub = buildBriefRelations(
    [item("a", { parties: ["hub.party@example.com"] }), item("b", { parties: ["hub.party@example.com"] })],
    { ...OPTS, partyDf, partyHubDf: 500 },
  );
  assert.equal(onlyHub.groups.length, 0);
});

test("derived link in either direction", () => {
  const fwd = buildBriefRelations(
    [item("a", { derived_from: ["b"] }), item("b", {}), item("c", { derived_from: ["missing"] })],
    OPTS,
  );
  assert.equal(fwd.groups.length, 1);
  assert.deepEqual(fwd.groups[0].members, ["a", "b"]);
  assert.equal(fwd.groups[0].links.derived, 1);
  assert.deepEqual(fwd.ungrouped, ["c"]);
  const back = buildBriefRelations([item("a", {}), item("b", { derived_from: ["a"] })], OPTS);
  assert.equal(back.groups.length, 1);
  assert.deepEqual(back.related.a, [{ id: "b", via: ["derived"] }]);
  const both = buildBriefRelations(
    [item("a", { derived_from: ["b"] }), item("b", { derived_from: ["a"] })],
    OPTS,
  );
  assert.equal(both.groups[0].links.derived, 1);
});

test("hub suppression: df == hubDf and df > hubDf never link", () => {
  for (const key of ["topic:x:hubby", "topic:x:superhub"]) {
    const out = buildBriefRelations([item("a", entRow(key)), item("b", entRow(key))], OPTS);
    assert.equal(out.groups.length, 0, key);
    assert.deepEqual(out.related, {});
  }
  // A lowered hubDf turns an otherwise-eligible key into a hub.
  const low = buildBriefRelations(
    [item("a", entRow("project:x:beta")), item("b", entRow("project:x:beta"))],
    { ...OPTS, hubDf: 50 },
  );
  assert.equal(low.groups.length, 0);
});

test("singleton keys: df < 2, or shared by one item only, never link", () => {
  const rare = buildBriefRelations(
    [item("a", entRow("topic:x:rare")), item("b", entRow("topic:x:rare"))],
    OPTS,
  );
  assert.equal(rare.groups.length, 0);
  const one = buildBriefRelations(
    [item("a", entRow("project:x:alpha")), item("b", entRow("project:x:beta"))],
    OPTS,
  );
  assert.equal(one.groups.length, 0);
  assert.deepEqual(one.related, {});
});

test("missing df entry never links; plain-object df is accepted", () => {
  const miss = buildBriefRelations(
    [item("a", entRow("project:x:unknown")), item("b", entRow("project:x:unknown"))],
    OPTS,
  );
  assert.equal(miss.groups.length, 0);
  const noDf = buildBriefRelations(
    [item("a", entRow("project:x:alpha")), item("b", entRow("project:x:alpha"))],
    { dfN: 10 },
  );
  assert.equal(noDf.groups.length, 0);
  const obj = buildBriefRelations(
    [item("a", entRow("project:x:alpha")), item("b", entRow("project:x:alpha"))],
    { df: { "project:alpha": 5 }, dfN: 10 },
  );
  assert.equal(obj.groups.length, 1);
});

test("noise keys (role labels, UUID topics) never link", () => {
  for (const key of ["person:x:user", "topic:x:0123abcd_0123_4567_89ab_0123456789ab"]) {
    const out = buildBriefRelations([item("a", entRow(key)), item("b", entRow(key))], OPTS);
    assert.equal(out.groups.length, 0, key);
  }
});

test("transitive chains merge into one group", () => {
  const out = buildBriefRelations(
    [
      item("a", entRow("project:x:alpha")),
      item("b", { ...entRow("project:x:alpha"), parties: ["peer-0003"] }),
      item("c", { parties: ["peer-0003"], provenance: { conversation_id: "conv-9" } }),
      item("d", { provenance: { conversation_id: "conv-9" } }),
    ],
    OPTS,
  );
  assert.equal(out.groups.length, 1);
  assert.deepEqual(out.groups[0].members, ["a", "b", "c", "d"]);
  assert.deepEqual(out.groups[0].links, { entity: 1, thread: 0, conversation: 1, party: 1, derived: 0 });
  assert.deepEqual(out.related.a, [{ id: "b", via: ["entity"] }]);
  assert.deepEqual(out.related.b, [
    { id: "a", via: ["entity"] },
    { id: "c", via: ["party"] },
  ]);
});

test("group order, member order and label order", () => {
  const out = buildBriefRelations(
    [
      item("x1", { provenance: { conversation_id: "conv-2" } }),
      item("y1", entRow("project:x:alpha", "project:x:beta", "file:x:src/widget.js")),
      item("solo", {}),
      item("x2", { provenance: { conversation_id: "conv-2" } }),
      item("y2", {
        ...entRow("project:y:beta", "file:y:src/widget.js", "project:y:alpha"),
        parties: ["peer-0004"],
        provenance: { conversation_id: "conv-3" },
      }),
      item("y3", { parties: ["peer-0004"], provenance: { conversation_id: "conv-3" } }),
    ],
    OPTS,
  );
  assert.deepEqual(out.groups.map((g) => g.members), [["x1", "x2"], ["y1", "y2", "y3"]]);
  assert.deepEqual(out.ungrouped, ["solo"]);
  const labels = out.groups[1].labels;
  // file df=3 > project:alpha df=5 > project:beta df=50 by idf, then conversation, party.
  assert.deepEqual(
    labels.map((l) => [l.kind, l.key]),
    [
      ["entity", "file:src/widget.js"],
      ["entity", "project:alpha"],
      ["entity", "project:beta"],
      ["conversation", "conv-3"],
    ],
  );
  const all = buildBriefRelations(
    [item("y2", { ...entRow("project:y:beta"), parties: ["peer-0004"], provenance: { conversation_id: "conv-3" } }),
     item("y3", { ...entRow("project:z:beta"), parties: ["peer-0004"], provenance: { conversation_id: "conv-3" } })],
    { ...OPTS, maxLabels: 10 },
  );
  assert.deepEqual(all.groups[0].labels.map((l) => l.kind), ["entity", "conversation", "party"]);
  assert.deepEqual(all.groups[0].links, { entity: 1, thread: 0, conversation: 1, party: 1, derived: 0 });
  assert.deepEqual(all.related.y2, [{ id: "y3", via: ["conversation", "entity", "party"] }]);
});

test("label tie-break by key string; surface from first member carrying it", () => {
  const out = buildBriefRelations(
    [
      item("a", { features: { entities: [ent("tool:x:b-tool", "B Tool"), ent("tool:x:a-tool", "A Tool")] } }),
      item("b", { features: { entities: [ent("tool:y:a-tool", "a tool alt"), ent("tool:y:b-tool", "b tool alt")] } }),
    ],
    { df: { "tool:a-tool": 7, "tool:b-tool": 7 }, dfN: 100 },
  );
  assert.deepEqual(out.groups[0].labels.map((l) => [l.key, l.surface]), [
    ["tool:a-tool", "A Tool"],
    ["tool:b-tool", "B Tool"],
  ]);
});

test("caps: maxGroups, maxLabels, maxRelatedPerItem; partition holds", () => {
  const items = [];
  for (let g = 0; g < 5; g++) {
    for (let m = 0; m < 3; m++) {
      items.push(item(`g${g}m${m}`, {
        ...entRow("project:x:alpha", "project:x:beta", "file:x:src/widget.js"),
        provenance: { conversation_id: `conv-${g}` },
        parties: [`peer-01${g}`],
      }));
    }
  }
  // Groups 1..4 must not share entities with group 0 for separate components.
  const sep = items.map((it, i) =>
    i < 3 ? it : item(it.id, { provenance: it.row.provenance, parties: it.row.parties }),
  );
  const ids = sep.map((i) => i.id);
  const out = buildBriefRelations(sep, { ...OPTS, maxGroups: 2, maxLabels: 2, maxRelatedPerItem: 1 });
  assert.ok(out.groups.length <= 2);
  assert.equal(out.groups.length, 2);
  for (const g of out.groups) assert.ok(g.labels.length <= 2);
  for (const list of Object.values(out.related)) assert.ok(list.length <= 1);
  assertPartition(out, ids);
  // dropped components' ids land in ungrouped, in brief order
  assert.deepEqual(out.ungrouped, ids.slice(6));

  const zero = buildBriefRelations(sep, { ...OPTS, maxGroups: 0, maxLabels: 0, maxRelatedPerItem: 0 });
  assert.deepEqual(zero.groups, []);
  assert.deepEqual(zero.ungrouped, ids);
  assert.deepEqual(zero.related, {});

  const many = buildBriefRelations(items, { ...OPTS, maxRelatedPerItem: 3 });
  for (const list of Object.values(many.related)) assert.ok(list.length <= 3);
  assertPartition(many, items.map((i) => i.id));
});

test("items without features, null rows, missing/duplicate ids do not throw", () => {
  const out = buildBriefRelations(
    [
      item("a", null),
      item("b", {}),
      item("c", { features: null, parties: null, provenance: null, derived_from: null }),
      item("d", { features: { entities: [null, { canonical_id: 5 }], thread_keys: [] } }),
      { row: entRow("project:x:alpha") },
      item("", entRow("project:x:alpha")),
      null,
      item("e", entRow("project:x:alpha")),
      item("e", entRow("project:x:alpha")),
    ],
    OPTS,
  );
  assert.deepEqual(out, { groups: [], ungrouped: ["a", "b", "c", "d", "e"], related: {}, entities_without_df: 0 });
});

test("deterministic and input-pure", () => {
  const items = [
    item("a", { ...entRow("project:x:alpha"), parties: ["peer-0005"], derived_from: ["c"] }),
    item("b", { ...entRow("project:y:alpha"), features: { ...entRow("project:y:alpha").features, thread_keys: { chat_guid: "g-1" } } }),
    item("c", { features: { thread_keys: { chat_guid: "g-1" } }, parties: ["Peer-0005"] }),
    item("d", null),
  ];
  const before = structuredClone(items);
  const dfBefore = new Map(DF);
  const o1 = buildBriefRelations(items, OPTS);
  const o2 = buildBriefRelations(items, OPTS);
  assert.deepEqual(o1, o2);
  assert.deepEqual(items, before);
  assert.deepEqual(DF, dfBefore);
  assert.equal(o1.groups.length, 1);
  assert.deepEqual(o1.groups[0].members, ["a", "b", "c"]);
  assert.deepEqual(o1.groups[0].links, { entity: 1, thread: 1, conversation: 0, party: 1, derived: 1 });
  assertPartition(o1, ["a", "b", "c", "d"]);
});

// ---------------------------------------------------------------------------
// M1 repair R1: is_outgoing names the operator only where sender_id is the
// sender (telegram); iMessage sender_id is the PEER handle on every row.
// ---------------------------------------------------------------------------

const imRow = (peer, outgoing) => ({
  source: "imessage",
  parties: outgoing ? ["user", peer] : [peer, "user"],
  features: { attribution: { sender_id: peer, is_outgoing: outgoing, is_self: false } },
});

test("M1 R1 attributionSelfPartyKeys: iMessage outgoing -> none; telegram outgoing -> sender keys; is_self any source", () => {
  const im = imRow("+15550001", true).features;
  assert.equal(attributionSelfPartyKeys(im, "imessage").size, 0);
  assert.equal(attributionSelfPartyKeys(im).size, 0);
  assert.equal(attributionSelfPartyKeys({ attribution: { sender_id: "x", is_outgoing: true } }, "whatsapp").size, 0);
  assert.equal(attributionSelfPartyKeys({ attribution: { sender_id: "x", is_outgoing: true } }, "mail").size, 0);
  assert.deepEqual([...attributionSelfPartyKeys({ attribution: { sender_id: "tg-0001", sender_name: "Op Example", is_outgoing: true } }, "telegram")].sort(), ["op example", "tg-0001"]);
  assert.deepEqual([...attributionSelfPartyKeys({ attribution: { sender_id: "S-1", is_self: true } }, "imessage")], ["s-1"]);
  assert.deepEqual([...attributionSelfPartyKeys({ attribution: { sender_id: "S-1", is_self: true } })], ["s-1"]);
});

test("M1 R1 two outbound iMessage rows to one peer party-link on the peer", () => {
  const out = buildBriefRelations([item("a", imRow("+15550001", true)), item("b", imRow("+15550001", true))], OPTS);
  assert.equal(out.groups.length, 1);
  assert.equal(out.groups[0].links.party, 1);
  assert.equal(out.groups[0].labels[0].key, "+15550001");
  // provenance.source is the fallback field.
  const viaProv = (outgoing) => {
    const r = imRow("+15550001", outgoing);
    delete r.source;
    return { ...r, provenance: { source: "imessage" } };
  };
  const out2 = buildBriefRelations([item("a", viaProv(true)), item("b", viaProv(true))], OPTS);
  assert.equal(partyLinks(out2), 1);
});

test("M1 R1 an outbound and an inbound iMessage row with the same peer link", () => {
  const out = buildBriefRelations([item("a", imRow("+15550001", true)), item("b", imRow("+15550001", false))], OPTS);
  assert.equal(out.groups.length, 1);
  assert.equal(out.groups[0].links.party, 1);
  assert.equal(out.groups[0].labels[0].key, "+15550001");
  // Different peers do not link ("user" is a role marker).
  const apart = buildBriefRelations([item("a", imRow("+15550001", true)), item("b", imRow("+15550002", false))], OPTS);
  assert.equal(apart.groups.length, 0);
});

test("M1 R1 telegram is_outgoing still suppresses the sender", () => {
  const tg = (peer) => ({ source: "telegram", parties: ["Op Example", peer], features: { attribution: { sender_name: "Op Example", is_outgoing: true } } });
  const out = buildBriefRelations([item("a", tg("Peer Alpha")), item("b", tg("Peer Beta"))], OPTS);
  assert.equal(out.groups.length, 0);
});

test("M1 R1b selfKeys as an Array or an un-normalised Set still suppresses", () => {
  const rows = [
    item("a", { parties: ["op@example.com", "peer.one@example.com"] }),
    item("b", { parties: ["OP@example.com", "peer.two@example.com"] }),
  ];
  assert.equal(partyLinks(buildBriefRelations(rows, OPTS)), 1);
  for (const selfKeys of [[" OP@Example.com "], new Set([" OP@Example.com "]), new Set([" OP@Example.com ", null, 7])]) {
    assert.equal(isLinkingParty("op@example.com", { selfKeys }), false);
    assert.equal(isLinkingParty("peer.one@example.com", { selfKeys }), true);
    const out = buildBriefRelations(rows, { ...OPTS, selfKeys });
    assert.equal(out.groups.length, 0);
  }
  // A string is not treated as an iterable of characters.
  assert.equal(isLinkingParty("o", { selfKeys: "op" }), true);
  // Input untouched.
  const s = new Set([" OP@Example.com "]);
  isLinkingParty("x", { selfKeys: s });
  assert.deepEqual([...s], [" OP@Example.com "]);
});

// ---------------------------------------------------------------------------
// B2R: operator identifiers on the ENTITY path; toSelfKeySet freshness; Map
// keys; entities_without_df.
// ---------------------------------------------------------------------------

const OP_ADDR = "op.self@example.com";
const OP_PHONE = "+15550142";
const B2R_DF = new Map([
  ["email:" + OP_ADDR, 7], // df in [2, 1000): would link without the self rule
  ["phone:" + OP_PHONE, 12],
  ["project:quillmere", 4],
]);
const B2R_OPTS = { df: B2R_DF, dfN: 10000 };
const b2rRow = (...ents) => ({ features: { entities: ents } });
const selfEnts = () => [
  ent("email:mail:" + OP_ADDR, "Op.Self@Example.com"),
  ent("phone:sms:" + OP_PHONE, OP_PHONE),
];

test("B2R operator-like email and 555-01xx phone entities never link or label", () => {
  const rows = [item("a", b2rRow(...selfEnts())), item("b", b2rRow(...selfEnts()))];
  // Premise: without selfKeys these entities DO link (df 7 / 12).
  const open = buildBriefRelations(rows, B2R_OPTS);
  assert.equal(open.groups.length, 1);
  assert.equal(open.groups[0].links.entity, 2);
  for (const selfKeys of [[OP_ADDR, OP_PHONE], new Set([` ${OP_ADDR.toUpperCase()} `, OP_PHONE])]) {
    const out = buildBriefRelations(rows, { ...B2R_OPTS, selfKeys });
    assert.equal(out.groups.length, 0, "no entity link via an operator identifier");
    assert.deepEqual(out.related, {});
    assert.ok(!JSON.stringify(out).includes(OP_ADDR) && !JSON.stringify(out).includes(OP_PHONE), "no label");
  }
  // A genuine shared entity alongside still links, and only it labels.
  const mixed = buildBriefRelations(
    [item("a", b2rRow(...selfEnts(), ent("project:x:quillmere"))), item("b", b2rRow(...selfEnts(), ent("project:x:quillmere")))],
    { ...B2R_OPTS, selfKeys: [OP_ADDR, OP_PHONE] },
  );
  assert.equal(mixed.groups.length, 1);
  assert.equal(mixed.groups[0].links.entity, 1);
  assert.deepEqual(mixed.groups[0].labels.map((l) => l.key), ["project:quillmere"]);
});

test("B2R isSelfEntity: match key, slug and surface; the item.entities predicate", () => {
  const sk = new Set([OP_ADDR, OP_PHONE]);
  assert.equal(isSelfEntity("email:" + OP_ADDR, "anything", sk), true, "slug");
  assert.equal(isSelfEntity("phone:" + OP_PHONE, null, sk), true, "slug");
  assert.equal(isSelfEntity("person:op_self", " OP.SELF@EXAMPLE.COM ", sk), true, "surface");
  assert.equal(isSelfEntity(OP_ADDR, null, [OP_ADDR]), true, "bare key");
  assert.equal(isSelfEntity("project:quillmere", "Quillmere", sk), false);
  assert.equal(isSelfEntity("email:" + OP_ADDR, null, null), false, "no selfKeys -> false");
  assert.equal(isSelfEntity("email:" + OP_ADDR, null, []), false);
});

test("B2R toSelfKeySet: a Set mutated between calls suppresses the new key", () => {
  const rows = [
    item("a", { parties: ["late.op@example.com", "peer.one@example.com"] }),
    item("b", { parties: ["late.op@example.com", "peer.two@example.com"] }),
  ];
  const selfKeys = new Set(["someone.else@example.com"]);
  assert.equal(buildBriefRelations(rows, { ...OPTS, selfKeys }).groups.length, 1, "linked before");
  selfKeys.add("Late.Op@Example.com");
  assert.equal(buildBriefRelations(rows, { ...OPTS, selfKeys }).groups.length, 0, "suppressed after mutation");
  assert.equal(isLinkingParty("late.op@example.com", { selfKeys }), false);
  // Entity path sees the mutation too.
  const erows = [item("a", b2rRow(...selfEnts())), item("b", b2rRow(...selfEnts()))];
  const ek = new Set([OP_ADDR]);
  assert.equal(buildBriefRelations(erows, { ...B2R_OPTS, selfKeys: ek }).groups[0].links.entity, 1);
  ek.add(OP_PHONE);
  assert.equal(buildBriefRelations(erows, { ...B2R_OPTS, selfKeys: ek }).groups.length, 0);
});

test("B2R toSelfKeySet: a Map's keys suppress (party and entity paths)", () => {
  const rows = [
    item("a", { parties: ["op@example.com", "peer.one@example.com"] }),
    item("b", { parties: ["OP@example.com", "peer.two@example.com"] }),
  ];
  const selfKeys = new Map([[" OP@Example.com ", "ignored value"]]);
  assert.equal(isLinkingParty("op@example.com", { selfKeys }), false);
  assert.equal(isLinkingParty("ignored value", { selfKeys }), true, "Map values are not keys");
  assert.equal(buildBriefRelations(rows, { ...OPTS, selfKeys }).groups.length, 0);
  const erows = [item("a", b2rRow(...selfEnts())), item("b", b2rRow(...selfEnts()))];
  const emap = new Map([[OP_ADDR, 1], [OP_PHONE, 2]]);
  assert.equal(buildBriefRelations(erows, { ...B2R_OPTS, selfKeys: emap }).groups.length, 0);
});

test("B2R entities_without_df counts distinct non-noise keys with no df entry, per item", () => {
  const out = buildBriefRelations(
    [
      item("a", entRow("project:x:unknown", "project:y:unknown", "project:x:alpha", "person:x:user")),
      item("b", entRow("project:x:unknown2")),
    ],
    OPTS,
  );
  // a: project:unknown once (two canonical ids, one match key); alpha has df;
  // person:user is noise. b: project:unknown2.
  assert.equal(out.entities_without_df, 2);
  const none = buildBriefRelations([item("a", entRow("project:x:alpha"))], { dfN: 10 });
  assert.equal(none.entities_without_df, 1, "no df at all: every non-noise entity counts");
});
