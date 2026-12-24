import { accessToken, fillTranscript } from "./cloud.js";
import { openStore } from "./store.js";

const settleDelay = 15 * 60_000;

// Keep a per-meeting cooldown across revisions, restarts and bursty edits.
function nextJob(db) {
  return db
    .prepare(
      `SELECT j.meeting,j.revision,j.followup,
    max(j.due,coalesce(a.attempted + ?,0)) AS due
    FROM transcript_jobs j LEFT JOIN transcript_attempts a USING(meeting)
    WHERE j.due>=0 ORDER BY 4,j.meeting LIMIT 1`,
    )
    .get(settleDelay);
}

// Each source revision gets one initial fetch and one delayed refinement.
// A parked job only wakes on a credential change or a new source revision.
export async function syncNext(
  db,
  { token = accessToken(), fetchMeeting = fillTranscript, now = Date.now } = {},
) {
  const next = nextJob(db);
  if (!next) return { status: "idle" };
  if (!token) return { status: "cloud_authorization_needed" };
  if (next.due > now()) return { status: "scheduled", at: next.due };
  const status = await fetchMeeting(db, next.meeting, { token, refresh: true });
  db.prepare("INSERT OR REPLACE INTO transcript_attempts VALUES(?,?,?)").run(
    next.meeting,
    now(),
    status,
  );
  const success = status === "complete" || status === "cloud_transcript_empty";
  if (success && next.followup) {
    db.prepare(
      "DELETE FROM transcript_jobs WHERE meeting=? AND revision=?",
    ).run(next.meeting, next.revision);
  } else {
    const due = success
      ? now() + settleDelay
      : status === "fetch_in_progress"
        ? now() + 65_000
        : -1;
    db.prepare(
      "UPDATE transcript_jobs SET due=?,followup=? WHERE meeting=? AND revision=?",
    ).run(due, success ? 1 : next.followup, next.meeting, next.revision);
  }
  const at = nextJob(db)?.due;
  return { status, at };
}

export function createCloudSync(report) {
  let timer,
    busy = false,
    dirty = false;
  async function run() {
    if (busy) {
      dirty = true;
      return;
    }
    busy = true;
    const db = openStore();
    try {
      const result = await syncNext(db);
      await report(result.status);
      if (result.at != null)
        timer = setTimeout(
          wake,
          Math.min(2 ** 31 - 1, Math.max(1000, result.at - Date.now())),
        );
    } finally {
      db.close();
      busy = false;
      if (dirty) {
        dirty = false;
        wake();
      }
    }
  }
  function wake() {
    clearTimeout(timer);
    if (busy) {
      dirty = true;
      return;
    }
    timer = setTimeout(
      () => run().catch(() => report("cloud_sync_failed")),
      150,
    );
  }
  return wake;
}
