import {Worker} from "node:worker_threads";
import {once} from "node:events";
import {QuerydCore} from "./queryd-core.js";
import {loadIndices} from "../lib/recall/index-cache.js";

const guard = new Worker(new URL("./queryd-owner-guard.js", import.meta.url), {execArgv: []});
await once(guard, "message");
const mv = process.argv[2];
const engine = new QuerydCore({modelVersions: [mv]});

function describe() {
  const entry = engine.models.get(mv);
  return {
    generation: entry.generation,
    manifestFp: entry.manifestFp,
    refusalMemberFp: entry.refusalMemberFp,
    generationRefused: entry.generationRefused,
    degraded: entry.degraded,
    degradedReason: entry.degradedReason,
    docs: entry.bm25.size(),
    vectors: entry.hnsw.size(),
  };
}

process.once("disconnect", () => process.exit(0));
process.on("message", async ({id, op, frame}) => {
  try {
    let value;
    switch (op) {
      case "load":
        await engine._loadModel(mv);
        engine._enterServingState();
        value = describe();
        break;
      case "warm":
        value = loadIndices(mv, {warmOnly: true}) === null ? null : describe();
        break;
      case "query":
        value = engine._execute(frame, engine.models.get(mv));
        break;
      default:
        throw new Error("unknown_owner_operation");
    }
    if (process.connected) process.send({id, value, rss: process.memoryUsage.rss()});
  } catch {
    if (process.connected) process.send({id, error: "resident_operation_failed"});
  }
});
