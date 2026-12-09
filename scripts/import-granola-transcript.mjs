// Import a complete, user-exported transcript for one locally known meeting.
import fs from "node:fs";
import {
  openStore,
  transaction,
  addPassage,
} from "../mcp/lib/granola/store.js";

process.umask(0o077);
const [id, file] = process.argv.slice(2);
if (!id || !file)
  throw Error("Usage: import-granola-transcript.mjs MEETING_ID EXPORT.json");
const data = JSON.parse(fs.readFileSync(file, "utf8"));
const segments = Array.isArray(data) ? data : data.transcript;
if (data.document_id && data.document_id !== id)
  throw Error("Export belongs to another meeting");
if (
  !Array.isArray(segments) ||
  !segments.length ||
  segments.some(
    (s) =>
      typeof s?.text !== "string" || (s.document_id && s.document_id !== id),
  )
)
  throw Error("Invalid transcript export");
const db = openStore();
try {
  transaction(db, () => {
    if (
      !db
        .prepare(
          "SELECT 1 FROM meetings WHERE id=? AND deleted=0 AND transcript_deleted=0",
        )
        .get(id)
    )
      throw Error("Meeting unavailable");
    db.prepare(
      "DELETE FROM passages WHERE meeting=? AND kind='transcript'",
    ).run(id);
    segments.forEach((s, i) => {
      const stamp = s.start_timestamp || s.start_time || "";
      addPassage(
        db,
        id,
        "transcript",
        Date.parse(stamp) || i,
        stamp,
        s.detected_speaker_name ||
          s.speaker?.diarization_label ||
          s.source ||
          s.speaker?.source ||
          "unknown",
        s.text,
      );
    });
    db.prepare("UPDATE meetings SET complete=1 WHERE id=?").run(id);
  });
  console.log(JSON.stringify({ imported: segments.length }));
} finally {
  db.close();
}
