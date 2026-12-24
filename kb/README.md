# Knowledge base — map

Last full pass: 2026-12-02 (every document checked against the code).
Updated 2026-12-09 for the work of 12-04 to 12-07 (`recall.md`,
`evaluation.md`, `open-problems.md`); everything is now committed. The
repo-root `STATUS.md` says what is live today; this page says which document
to trust for what.

**Current** means it describes the running system. **Current in part** means
the live parts are correct and the rest is marked inside the document.
**Superseded** and **Historical** documents stay because code comments and
tests cite them; each carries a banner at the top. Do not read them as a
description of the system.

## Conventions


- `<checkout>` is the directory the repository was cloned into.
- `<data root>` is where the server keeps its data (`MEMORY_ROOT`; it defaults to
  the checkout, see `mcp/lib/config.js`). Some older text writes it as
  `<MEMORY_ROOT>` or, inside hash-pinned blocks, `~/memory-system`.
- "The user" is the one person whose memory the install holds. Code and config
  call that person the *operator* (for example the operator-identity config).
- Blocks between `<!-- BEGIN-CANONICAL: … -->` and `<!-- END-CANONICAL: … -->`
  are hash-pinned and read by tests (`mcp/policy/canonical-allowlist.json`);
  they are kept verbatim even where their wording is dated.
- Ids such as `R32`, `round-20` or `Phase 2b` in the history files name internal
  development rounds and phases. They carry no meaning outside these notes.

## Start here

| Document | What it is | Status |
|---|---|---|
| `thesis.md` | The seven principles, plus the four working principles for recall | Current |
| `architecture.md` | Components, ledgers, the inventory of derived indexes and caches | Current |
| `recall.md` | How `memory_recall` works now: pipeline, score, follow-ups, switches, where it stands | Current |
| `evaluation.md` | How recall is measured, the isolated-root recipe, hazards | Current |
| `mcp-surface.md` | The tool contract, field by field; the 15 registered tools and 10 specified-but-unbuilt ones | Current |
| `operations.md` | Semantics of recall and the forgetting operations; connector activation runbook | Current |
| `glossary.md` | Terms | Current |
| `open-problems.md` | What is not solved, with a status line per problem | Current |
| `recall-program.md` | Handoff of 2026-12-19: measurements, gaps, workstreams, feedback loops, open decisions, first failure logged from real use | Current |

## Ingestion and connectors

| Document | What it is | Status |
|---|---|---|
| `ingestion.md` | The ingestion design and the table of live sources | Current in part (unbuilt mechanisms are marked) |
| `event-driven-ingestion.md` | How connectors are triggered | Current |
| `connectors-phase2c.md` | Telegram | Current |
| `connectors-phase3.md` | Mail, WhatsApp (including voice notes) | Current |
| `slack-desktop-cache.md` | Slack capture from the desktop cache | Current (spot-checked) |
| `connector-names.md` | How ids become names: Slack, iMessage, WhatsApp, GitHub PR titles | Current (2026-12-24) |
| `source-fidelity-spec.md` | Per-source decoding rules | Current in part (its § 4 runbook deletes source ledgers: do not run) |
| `agent-integration.md` | How agent runtimes connect; recall is agent-called, no hook injects a brief | Current in part (auto-memory bridge and transcript backfill are unbuilt) |
| `connectors-survey.md` | The June survey of candidate sources | Historical |
| `api-key-pool.md` | Hosted API key rotation | Superseded for ingestion (embedding is local; the hosted reranker was removed on 2026-12-09, so only one manual script can still call the hosted model) |

## Scoring and gates

| Document | What it is | Status |
|---|---|---|
| `phase3-v0-contracts.md` | The score contract and recall-event shapes | Current in part (canonical blocks are frozen at their June shapes; a "Now" note follows each) |
| `transitive-orphan-design.md` | How forgetting propagates through derivations | Current |
| `salience-design.md` | Salience: live at write time, switched off in recall ranking | Current in part |
| `consolidation.md` | Design for dreamed (consolidated) memories: rules, shape, process, gates | Design, not built |
| `recall-rethink.md` | The running record of the recall changes: measurements, rejected ideas, log | Current (a record, not a reference) |
| `research-retrieval-frontiers.md` | The June research report that recommended hosted embeddings plus a reranker | Superseded |

## Process

| Document | What it is | Status |
|---|---|---|
| `build-plan.md` | The phase plan, with what shipped per phase | Current |
| `test-discipline.md` | Test rules, suite registration, guard tests | Current |
| `deprecation-discipline.md` | How things are retired; canonical blocks | Current |
| `legacy-archive.md` | Record of what was removed | Current |
| `inheritance.md` | Patterns inherited from an earlier project | Current |
| `workflow-script-template.md` | Template for the June multi-agent build scripts | Historical |

## Rules for keeping this true

- A change to recall behaviour updates `recall.md` in the same piece of work;
  the measurement that justified it goes in `recall-rethink.md`.
- A new tool or field updates `mcp-surface.md`; a new index or cache updates
  `architecture.md` § Index.
- Canonical blocks are checked byte-for-byte by
  `mcp/test/canonical-block-integrity.test.mjs`. Changing one needs the
  allowlist and sentinel updated with it.
- When a design is switched off but its code remains, banner the document; do
  not delete it while code or tests cite it.
