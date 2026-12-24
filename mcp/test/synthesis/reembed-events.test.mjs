import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, realpathSync, mkdirSync, rmSync, writeFileSync, appendFileSync, readFileSync, renameSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as wait} from "node:timers/promises";
import {runDrain, startReembedWatcher} from "../../../daemons/reembed-drain.mjs";
import {VECTOR_DIMS, appendVectorRows} from "../../lib/recall/vector-store.js";

async function until(predicate) {
  const deadline = Date.now() + 10000;
  while (!predicate()) {
    if (Date.now() > deadline) throw Error("timed out waiting for queue state");
    await wait(10);
  }
}
test("legacy explicit repair API: partial queue waits without probing; known server failure retries, pages continue, replacement replays", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "reembed-event-")));
  const policy = join(root,"policy"); mkdirSync(policy);
  const sweepPath = join(policy,"queue.jsonl"), cursorPath=join(policy,"cursor"), sidecarPath=join(root,"vectors");
  const row = id => JSON.stringify({fact_id:id});
  writeFileSync(sweepPath,row("a")); writeFileSync(sidecarPath,"");
  let probes=0; const repaired=[];
  const runner = await startReembedWatcher({memoryRoot:root, watcher:{minIntervalMs:10, retryMs:20, debounceMs:1},
    // This fixture exercises the retained injected legacy repair API.
    // Normal resident publication has separate native/recovery regressions.
    options:{residentPublication:false,sweepPath,cursorPath,sidecarPath,lockPath:join(policy,"lock"),logPath:join(root,"log"),batch:1,
      healthCheck:async()=>++probes>1,repair:async ids=>{
        repaired.push(...ids);appendVectorRows(sidecarPath,ids.map(id=>({id,v:new Float32Array(VECTOR_DIMS).fill(1)})));
        return {ok:true,exitCode:0};
      }}});
  t.after(async()=>{await runner.stop();rmSync(root,{recursive:true,force:true})});
  await until(()=>runner.status().lastReconcile?.success&&!runner.status().active&&!runner.status().scheduled);
  assert.equal(probes,0);assert.equal(runner.status().scheduled,false);
  appendFileSync(sweepPath,"\n"+row("b")+"\n");
  await until(()=>repaired.length===2&&!runner.status().active&&!runner.status().scheduled);
  assert.deepEqual(repaired,["a","b"]);assert.equal(probes,3);
  const first=JSON.parse(readFileSync(cursorPath));
  const replacement = join(policy,"next");writeFileSync(replacement,row("c")+"\n"+row("d")+"\n");renameSync(replacement,sweepPath);
  await until(()=>repaired.length===4&&!runner.status().active&&!runner.status().scheduled);
  const next=JSON.parse(readFileSync(cursorPath));assert.equal(first.offset,next.offset);assert.notEqual(first.identity,next.identity);
  assert.deepEqual(repaired,["a","b","c","d"]);
  const idle=probes;await wait(100);assert.equal(probes,idle);assert.equal(runner.status().scheduled,false);
});

test("resident failures leave a content-free reason and keep the cursor retryable", async t => {
  const root = mkdtempSync(join(tmpdir(), "resident-failure-log-"));
  const priorRoot = process.env.MEMORY_ROOT;
  process.env.MEMORY_ROOT = root;
  t.after(() => {
    if (priorRoot === undefined) delete process.env.MEMORY_ROOT;
    else process.env.MEMORY_ROOT = priorRoot;
    rmSync(root, {recursive:true, force:true});
  });
  for (const dir of ["ledgers", "policy", "storage/sources"]) mkdirSync(join(root, dir), {recursive:true});
  const id = "mem_failure_control";
  writeFileSync(join(root, "ledgers/memory.jsonl"), JSON.stringify({
    id, kind:"fact", content:"test text", source_refs:[{source:"codex-cli", consent_basis:"first_party"}]
  }) + "\n");
  writeFileSync(join(root, "policy/re-embed-sweep.jsonl"), JSON.stringify({fact_id:id}) + "\n");
  const logPath = join(root, "worker.log"), cursorPath = join(root, "policy/cursor");
  let fault = new Error("resident vector invalid");
  const options = {residentPublication:true, memoryRoot:root, cursorPath, logPath,
    lockPath:join(root, "policy/lock"), residentTestDependencies:{embed:async () => { throw fault; }}};
  for (const reason of ["invalid_vector", "unclassified"]) {
    await assert.rejects(async () => {
      for (let i = 0; i < 10; i++) await runDrain(options);
    }, error => error === fault);
    const record = JSON.parse(readFileSync(logPath, "utf8").trimEnd().split("\n").at(-1));
    assert.deepEqual(record, {ts:record.ts, event:"resident-reembed-failed", reason});
    assert.throws(() => readFileSync(cursorPath), {code:"ENOENT"});
    fault = new Error("private payload must never enter the log");
  }
});
