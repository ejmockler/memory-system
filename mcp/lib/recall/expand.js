// Brief expansion (EXPERIMENTAL, default off). Measured on LoCoMo end to end
// (kb/recall-rethink.md § Raw-data alternatives to dreaming): spending the
// unused half of the brief on (a) each hit's thread neighbours, (b) one link
// hop and (c) the caller's extra queries raised answer accuracy from 64.8% to
// 72.1% with raw messages only.
//
//   MEMORY_RECALL_EXPAND   comma list of: windows, hop, sources, scope
//                          (sources: the raw messages a derived hit was made
//                          from; scope: a second search held to the threads of
//                          a person the query names and/or the period it names)
//   args.queries           up to QUERIES_MAX extra search queries (always
//                          accepted; the caller opts in by passing them)
//
//   args.around            ids of earlier hits; the call returns only the
//                          messages around them in their threads (on demand,
//                          always accepted)
//
// Every added item comes out of the ordinary recall handler (same gates, same
// scoring); this module only decides the order in which the spare budget is
// spent. Pure: no I/O.

export const EXPAND_ENV = "MEMORY_RECALL_EXPAND";

export const EXPAND_CAPS = Object.freeze({
  QUERIES_MAX: 3,
  MAX_ITEMS: 40,       // items in an expanded brief (the plain brief stays at RECALL_MAX_ITEMS)
  WINDOW_SPAN: 1,      // thread neighbours each side of a hit
  WINDOW_IDS_MAX: 40,  // neighbour ids offered to the restricted sub-recall
  SOURCES_PER_HIT: 2,  // raw source messages shown per derived hit
  AROUND_MAX: 5,       // hits a caller may ask the surroundings of in one call
  AROUND_SPAN: 2,      // thread neighbours each side of such a hit
  AROUND_SPAN_MAX: 20, // widest span a caller may ask for (around_span)
  SCOPE_POOL: 400,     // candidates retrieved before a scoped sub-recall filters them
  SCOPE_SCAN_MAX: 5000, // largest scope searched by exact cosine over its stored vectors
});

export function resolveExpand(env) {
  const raw = env && typeof env[EXPAND_ENV] === "string" ? env[EXPAND_ENV] : "";
  const parts = new Set(raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
  return { windows: parts.has("windows"), hop: parts.has("hop"), sources: parts.has("sources"), scope: parts.has("scope") };
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const DAY_MS = 86400000;
// The period a query names, as {fromMs, toMs, label}, or null. Absolute dates
// ("3 June 2023", "June 3, 2023", "2023-06-03", "July 2023") and a few
// relative ones against `nowIso` ("today", "yesterday", "last week", "last month"). A
// day is padded by one day each side (time zones, "the day after"). A bare
// month name without a year is not a date ("may").
export function queryDateWindow(query, nowIso) {
  if (typeof query !== "string" || query.length === 0) return null;
  const lo = query.toLowerCase(); const mon = MONTHS.join("|");
  const day = (y, m, d, label) => { const t = Date.UTC(y, m, d); return Number.isFinite(t) ? { fromMs: t - DAY_MS, toMs: t + 2 * DAY_MS, label } : null; };
  const month = (y, m) => ({ fromMs: Date.UTC(y, m, 1), toMs: Date.UTC(y, m + 1, 1), label: `${y}-${String(m + 1).padStart(2, "0")}` });
  let m = lo.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (m) return day(+m[1], +m[2] - 1, +m[3], m[0]);
  m = lo.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?(?: of)? (${mon}),? (\\d{4})\\b`));
  if (m) return day(+m[3], MONTHS.indexOf(m[2]), +m[1], m[0]);
  m = lo.match(new RegExp(`\\b(${mon}) (\\d{1,2})(?:st|nd|rd|th)?,? (\\d{4})\\b`));
  if (m) return day(+m[3], MONTHS.indexOf(m[1]), +m[2], m[0]);
  m = lo.match(new RegExp(`\\b(${mon}),? (?:of )?(\\d{4})\\b`));
  if (m) return month(+m[2], MONTHS.indexOf(m[1]));
  const now = Date.parse(typeof nowIso === "string" ? nowIso : "");
  if (!Number.isFinite(now)) return null;
  const d0 = Math.floor(now / DAY_MS) * DAY_MS; const n = new Date(now);
  if (/\b(?:today|tonight|this morning|this afternoon|this evening)\b/.test(lo)) return { fromMs: d0 - DAY_MS, toMs: now + DAY_MS, label: "today" };
  if (/\byesterday\b/.test(lo)) return { fromMs: d0 - 2 * DAY_MS, toMs: d0 + DAY_MS, label: "yesterday" };
  if (/\blast week\b/.test(lo)) return { fromMs: d0 - 14 * DAY_MS, toMs: d0, label: "last week" };
  if (/\bthis week\b/.test(lo)) return { fromMs: d0 - 7 * DAY_MS, toMs: now + DAY_MS, label: "this week" };
  if (/\blast month\b/.test(lo)) return { ...month(n.getUTCFullYear(), n.getUTCMonth() - 1), label: "last month" };
  return null;
}

// primary: the first brief's items, kept as they are and in order.
// queues:  [{ name, items }] spent round-robin, one item per queue per turn.
// An item is skipped when its id or its exact content is already in the brief
// or when it would push the brief past maxChars; the walk ends at maxItems or
// when every queue is empty.
export function mergeExpansion({ primary, queues, maxItems, maxChars }) {
  const out = Array.isArray(primary) ? primary.slice() : [];
  const len = (m) => (m && typeof m.content === "string" ? m.content.length : 0);
  const seenIds = new Set(out.map((m) => m && m.id));
  const seenText = new Set(out.map((m) => (m && typeof m.content === "string" ? m.content : null)));
  let chars = out.reduce((a, m) => a + len(m), 0);
  const counts = {};
  const qs = (Array.isArray(queues) ? queues : [])
    .filter((q) => q && Array.isArray(q.items) && q.items.length > 0)
    .map((q) => ({ name: q.name, items: q.items.slice() }));
  while (out.length < maxItems && qs.some((q) => q.items.length > 0)) {
    for (const q of qs) {
      if (out.length >= maxItems) break;
      while (q.items.length > 0) {
        const m = q.items.shift();
        if (m == null || typeof m.id !== "string" || seenIds.has(m.id)) continue;
        if (typeof m.content === "string" && seenText.has(m.content)) continue;
        if (chars + len(m) > maxChars) continue;
        out.push(m); seenIds.add(m.id); seenText.add(m.content); chars += len(m);
        counts[q.name] = (counts[q.name] || 0) + 1;
        break;
      }
    }
  }
  return { memories: out, counts };
}

// Round-robin interleave of several ranked lists (one per extra query).
export function interleave(lists) {
  const ls = (Array.isArray(lists) ? lists : []).map((l) => (Array.isArray(l) ? l.slice() : []));
  const out = [];
  while (ls.some((l) => l.length > 0)) for (const l of ls) if (l.length > 0) out.push(l.shift());
  return out;
}

// Up to perHit parents of each derived hit, taken round-robin across hits so
// every hit gets one before any gets two. Returns [[parentId, hitId]].
export function pickSources(hits, perHit, max) {
  const lists = (Array.isArray(hits) ? hits : [])
    .filter((m) => m && typeof m.id === "string" && Array.isArray(m.derivation_chain))
    .map((m) => m.derivation_chain.filter((x) => typeof x === "string").slice(0, perHit).map((p) => [p, m.id]));
  const seen = new Set(); const out = [];
  for (const pair of interleave(lists)) {
    if (out.length >= max) break;
    if (seen.has(pair[0])) continue;
    seen.add(pair[0]); out.push(pair);
  }
  return out;
}
