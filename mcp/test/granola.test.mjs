import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";

test("durable local briefs, cloud repair, replay and deletion", async (t) => {
  const root = fs.mkdtempSync(join(os.tmpdir(), "granola-test-"));
  process.env.MEMORY_ROOT = root;
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { capture } = await import("../lib/granola/capture.js");
  const { openStore } = await import("../lib/granola/store.js");
  const { fillTranscript, fillMeeting } = await import(
    "../lib/granola/cloud.js"
  );
  const { retrieve } = await import("../lib/tools/granola.js");
  const id = "11111111-2222-4333-8444-555555555555";
  const doc = {
    id,
    title: "Pricing",
    date: "2026-11-01",
    notes: "Retain startup pricing.",
    event: {},
    people: {},
  };
  const data = { docs: [doc], emails: [], panels: [], transcripts: {} };
  assert.equal(capture(data).changed, 1);
  assert.equal(capture(data).changed, 0);
  assert.equal(
    (await retrieve({ form: "meetings", offline: true })).items[0].id,
    id,
  );
  const db = openStore();
  t.after(() => db.close());
  const { syncNext } = await import("../lib/granola/sync.js");
  let calls = 0,
    clock = Date.now() + 100;
  const driver = {
    token: "fixture",
    fetchMeeting: async () => {
      calls++;
      return "complete";
    },
    now: () => clock,
  };
  assert.equal(
    (await syncNext(db, { ...driver, token: null })).status,
    "cloud_authorization_needed",
  );
  const first = await syncNext(db, driver);
  assert.equal(first.status, "complete");
  assert.equal((await syncNext(db, driver)).status, "scheduled");
  clock = first.at;
  assert.equal((await syncNext(db, driver)).status, "complete");
  assert.equal((await syncNext(db, driver)).status, "idle");
  assert.equal(calls, 2);
  // The internal transcript endpoint takes the desktop UUID directly and
  // returns the whole finalized transcript in one flat array.
  let calls2 = 0;
  const read = async (path, token, body) => {
    assert.equal(path, "get-document-transcript");
    assert.equal(token, "fixture");
    assert.equal(body.document_id, id);
    calls2++;
    // A concurrent caller observes the active lease and backs off.
    assert.equal(
      await fillTranscript(db, id, { token: "fixture", read }),
      "fetch_in_progress",
    );
    return [
      {
        id: "s1",
        document_id: id,
        text: "Keep the price.",
        start_timestamp: "2026-11-01T00:00:00Z",
        source: "microphone",
      },
      {
        id: "s2",
        document_id: id,
        text: "Revisit in June.",
        start_timestamp: "2026-11-01T00:01:00Z",
        detected_speaker_name: "Dana",
      },
    ];
  };
  assert.equal(
    await fillTranscript(db, id, { token: "fixture", read }),
    "complete",
  );
  assert.equal(calls2, 1);
  assert.equal(await fillTranscript(db, id, { token: null, read }), "complete");
  const quote = await retrieve({
    meeting_id: id,
    form: "quote",
    query: "June",
    offline: true,
    max_chars: 320,
  });
  assert.equal(quote.items[0].text, "Revisit in June.");
  assert(JSON.stringify(quote).length <= 320);
  const expanded = await retrieve({
    form: "context",
    passage_ref: quote.items[0].ref,
  });
  assert.equal(expanded.items.length, 2);
  assert.equal(expanded.items[0].ref, quote.items[0].ref);
  doc.removed = "2026-11-02";
  capture(data);
  assert.equal(
    (await retrieve({ meeting_id: id, form: "quote" })).status,
    "transcript_deleted",
  );
  doc.deleted = "2026-11-02";
  capture(data);
  assert.equal((await retrieve({ meeting_id: id })).status, "meeting_deleted");
  assert.equal(
    (await retrieve({ form: "context", passage_ref: quote.items[0].ref })).items
      .length,
    0,
  );
  // A meeting absent from the local snapshot is repaired by its UUID via
  // get-documents-batch.
  const other = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  assert.equal(
    (
      await fillMeeting(db, other, {
        token: "fixture",
        read: async (path, token, body) => {
          assert.equal(path, "get-documents-batch");
          assert.deepEqual(body.document_ids, [other]);
          return {
            docs: [
              {
                id: other,
                title: "Offline record",
                created_at: "2026-11-03",
                notes_markdown: "Restored.",
                people: {},
                google_calendar_event: {},
              },
            ],
          };
        },
      })
    ).id,
    other,
  );
  assert.equal(
    (await retrieve({ meeting_id: other, query: "Restored", offline: true }))
      .items[0].text,
    "Restored.",
  );
});
