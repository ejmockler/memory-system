#!/usr/bin/env node
// Controller-only cutover. Importing this module has no filesystem/launchd effects.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
export const LABELS = Object.freeze(['codex-cli-connector','git-log-connector','granola-connector','imessage-connector','mail-connector','reembed-drain','screentime-connector','slack-connector','telegram-connector','telegram','watermark','whatsapp-connector'].map(s => `com.user.memory-system.${s}`));
export const QUERYD_LABEL = 'com.user.memory-system.queryd';
const supportedLabels = [...LABELS, QUERYD_LABEL];
function querydModels(value) {
  const names = typeof value === 'string' ? value.split(',').map(name => name.trim()) : [];
  if (!names.length || names.some(name => !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name))) throw Error('explicit queryd model selection required');
  return [...new Set(names)].join(',');
}
const canonical = value => JSON.stringify(value, function (_key, item) {
  return item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item;
});
const sha = x => crypto.createHash('sha256').update(x).digest('hex');
const encode = x => JSON.stringify(x);
const scheduling = ['StartInterval','StartCalendarInterval','WatchPaths','QueueDirectories','StartOnMount','Sockets','MachServices'];
const escape = s => String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&apos;');
export function render(template, parameters) {
  return template.replace(/@@([A-Z_]+)@@/g, (_, k) => { if (!parameters[k]) throw Error(`missing parameter ${k}`); return escape(parameters[k]); });
}
export function mergeConfiguration(template, previous) {
  if (previous && previous.Label !== template.Label) throw Error('existing label mismatch');
  // Preserve local environment, limits, logs, niceness and operator overrides.
  // Only executable ownership and discovery scheduling are intentionally replaced.
  const merged = { ...template, ...previous, Label: template.Label, ProgramArguments: template.ProgramArguments, WorkingDirectory: template.WorkingDirectory, KeepAlive: true, RunAtLoad: true };
  delete merged.Program;
  for (const k of scheduling) delete merged[k];
  merged.EnvironmentVariables = { ...template.EnvironmentVariables, ...previous?.EnvironmentVariables };
  if (template.Label === QUERYD_LABEL) {
    // Queryd is an explicit separate service, not a capture-label default.
    merged.ProcessType = 'Interactive';
    if (previous && Object.hasOwn(previous, 'RunAtLoad')) merged.RunAtLoad = previous.RunAtLoad;
    else if (!Object.hasOwn(template, 'RunAtLoad')) delete merged.RunAtLoad;
    const model = querydModels(template.EnvironmentVariables.QUERYD_MODEL_VERSIONS);
    const oldModel = previous?.EnvironmentVariables?.QUERYD_MODEL_VERSIONS;
    if (oldModel !== undefined && querydModels(oldModel) !== model) throw Error('selected queryd models differ from installed models');
    merged.EnvironmentVariables.QUERYD_MODEL_VERSIONS = oldModel ?? model;
    merged.EnvironmentVariables.MEMORY_ROOT = template.WorkingDirectory;
    if (previous) {
      const argv = previous.ProgramArguments;
      if (!Array.isArray(argv) || ![2, 3].includes(argv.length) || !path.isAbsolute(argv.at(-1))) throw Error('unsupported installed queryd arguments');
      if (argv.length === 3) {
        if (!/^--max-old-space-size=[1-9][0-9]*$/.test(argv[1])) throw Error('unsupported installed queryd flags');
        merged.ProgramArguments = [template.ProgramArguments[0], argv[1], template.ProgramArguments.at(-1)];
      }
    }
  }
  return merged;
}
export async function prepare(options, io) {
  const { labels, parameters, approvedLabels } = options;
  if (!labels?.length || new Set(labels).size !== labels.length || labels.some(l => !supportedLabels.includes(l) || !approvedLabels?.includes(l))) throw Error('select unique supported, controller-approved migrated labels');
  for (const k of ['REPO','NODE','HOME']) if (!path.isAbsolute(parameters[k] || '')) throw Error(`absolute ${k} required`);
  const rows = [];
  for (const label of [...labels].sort()) {
    const template = await io.template(label);
    const before = await io.read(label);
    const prior = before === null ? null : await io.decode(before);
    const config = mergeConfiguration(await io.decode(render(template, parameters)), prior);
    if (label === 'com.user.memory-system.git-log-connector' && (!Number.isInteger(config.SoftResourceLimits?.NumberOfFiles) || config.SoftResourceLimits.NumberOfFiles < 4096 || !Number.isInteger(config.HardResourceLimits?.NumberOfFiles) || config.HardResourceLimits.NumberOfFiles < config.SoftResourceLimits.NumberOfFiles)) throw Error('Git native observer requires explicit FD limits >=4096');
    const xml = label === QUERYD_LABEL && prior && canonical(config) === canonical(prior) ? before : await io.xml(config);
    await io.lint(xml);
    const executablePins = await io.checkExecutables(config.ProgramArguments, config);
    const loaded = await io.loaded(label);
    if (loaded && (!prior || encode(loaded.argv) !== encode(prior.ProgramArguments))) throw Error(`loaded/disk argv mismatch: ${label}`);
    const beforeHash = before === null ? null : sha(before);
    const row = { label, executablePins: executablePins || [], beforeMode: io.mode ? await io.mode(label) : null, beforeHash, afterHash: sha(xml), templateHash: sha(template), loadedBefore: !!loaded, runningBefore: !!loaded?.pid, argv: config.ProgramArguments, changed: beforeHash !== sha(xml), removedTriggers: scheduling.filter(k => prior && k in prior), preservedEnvironmentKeys: Object.keys(prior?.EnvironmentVariables || {}).sort(), preservedSettings: Object.keys(prior || {}).filter(k => !['Label','Program','ProgramArguments','WorkingDirectory','KeepAlive','RunAtLoad','EnvironmentVariables',...scheduling].includes(k)).sort() };
    rows.push({ row, before, xml });
  }
  // No environment values or launchctl output in public plans/receipts.
  const publicPlan = { schema: 1, parameters, rows: rows.map(x => x.row), excluded: ['github (deferred remote setup)','embed watchdog (supervision)'] };
  return { publicPlan, planHash: sha(encode(publicPlan)), rows };
}
// Persist only controller-owned enums/numeric exit status, never command output,
// argv, environment, or arbitrary exception messages.
function failureInfo(error, phase) {
  return {phase, code: /^CUTOVER_[A-Z_]+$/.test(error?.code ?? '') ? error.code : 'CUTOVER_OPERATION_FAILED',
    ...(Number.isInteger(error?.status) ? {commandStatus:error.status} : {})};
}
function fault(code, message) { return Object.assign(Error(message), {code}); }
export function parseLaunchdInventory(out) {
  const block=out.match(/\n\s*arguments = \{\n([\s\S]*?)\n\s*\}/);
  // A registered job without published arguments is present, never absent.
  // Only transition waits tolerate this; preparation and acceptance stay exact.
  return {argv:block ? block[1].split('\n').map(s=>s.trim()).filter(Boolean) : null,
    pid:Number(out.match(/\n\s*pid = (\d+)/)?.[1]||0),
    runs:Number(out.match(/\n\s*runs = (\d+)/)?.[1]||0)};
}
export async function rollback(transaction, io) {
  if (transaction.schema !== 1 || !/^[a-f0-9-]{36}$/.test(transaction.id) || !Array.isArray(transaction.items) || transaction.items.some(x => !supportedLabels.includes(x.label) || !/^[a-f0-9]{64}$/.test(x.afterHash) || (x.beforeHash !== null && !/^[a-f0-9]{64}$/.test(x.beforeHash)))) throw Error('invalid transaction');
  const results = [];
  for (const item of [...transaction.items].reverse()) {
    if (!item.touched) continue;
    let phase = 'rollback_prevalidate';
    try {
      const current = await io.read(item.label);
      if ((current === null ? null : sha(current)) !== item.afterHash && (current === null ? null : sha(current)) !== item.beforeHash) throw Error('installed file drift');
      const original = await io.backupRead(transaction.id, item.label);
      if ((original === null ? null : sha(original)) !== item.beforeHash) throw Error('backup integrity');
      // Resolve and validate every restoration input before disturbing service.
      const originalConfig = original === null ? null : await io.decode(original);
      if (item.loadedBefore && (!originalConfig || originalConfig.Label !== item.label || !Array.isArray(originalConfig.ProgramArguments))) throw Error('backup configuration');
      if (original !== null) await io.lint(original);
      phase = 'rollback_unload'; await io.unload(item.label);
      phase = 'rollback_restore'; await io.write(item.label, original, item.beforeMode);
      phase = 'rollback_load';
      if (item.loadedBefore) await io.load(item.label, {requireRunning: !!item.runningBefore});
      phase = 'rollback_verify';
      const restored = await io.read(item.label);
      if ((restored === null ? null : sha(restored)) !== item.beforeHash) throw Error('rollback file verification');
      const job = await io.loaded(item.label);
      if (item.loadedBefore ? (!job || encode(job.argv) !== encode((await io.decode(original)).ProgramArguments)) : !!job) throw Error('rollback loaded-state verification');
      if (item.runningBefore && !job?.pid) throw Error('rollback running-state verification');
      results.push({ label: item.label, restored: true });
    } catch (error) { results.push({ label: item.label, restored: false, ...failureInfo(error, phase), error: 'rollback failed; retain private transaction for operator recovery' }); }
  }
  transaction.rollback = results;
  await io.journal(transaction);
  return results.every(r => r.restored);
}
export async function apply(plan, expectedHash, io, { observations = 3, intervalMs = 2000 } = {}) {
  if (expectedHash !== plan.planHash) throw Error('dry-run plan hash mismatch');
  if (observations < 3 || observations > 10 || intervalMs < 1000 || intervalMs > 10000) throw Error('invalid survival window');
  const release = await io.lock();
  let transaction; let phase = 'apply_prevalidate';
  try {
    // Recheck all selected files before the first mutation; retain exact bytes privately.
    for (const { row, xml } of plan.rows) {
      const current = await io.read(row.label);
      if ((current === null ? null : sha(current)) !== row.beforeHash) throw Error('pre-apply file drift');
      if (io.mode && await io.mode(row.label) !== row.beforeMode) throw Error('pre-apply mode drift');
      if (encode((await io.checkExecutables(row.argv, await io.decode(xml))) || []) !== encode(row.executablePins)) throw Error('entrypoint drift');
      const loaded = await io.loaded(row.label);
      if (!!loaded !== row.loadedBefore) throw Error('pre-apply loaded-state drift');
      if (!!loaded?.pid !== row.runningBefore) throw Error('pre-apply running-state drift');
      const old = plan.rows.find(x => x.row.label === row.label);
      if (loaded && encode(loaded.argv) !== encode((await io.decode(old.before)).ProgramArguments)) throw Error('pre-apply loaded argv drift');
    }
    transaction = { schema: 1, id: await io.begin(), planHash: plan.planHash, items: [] };
    for (const { row, before } of plan.rows) {
      await io.backup(transaction.id, row.label, before);
      transaction.items.push({ ...row, touched: false, outcome: 'prepared' });
    }
    await io.journal(transaction);
    for (let i = 0; i < plan.rows.length; i++) {
      const { row, xml } = plan.rows[i]; const item = transaction.items[i];
      if (!row.changed && row.runningBefore) { item.outcome = 'retained'; continue; }
      item.touched = true; await io.journal(transaction); // crash recovery knows intent before mutation
      phase = 'apply_unload'; await io.unload(row.label);
      phase = 'apply_write'; await io.write(row.label, xml);
      phase = 'apply_load'; await io.load(row.label);
      item.outcome = 'loaded'; await io.journal(transaction);
    }
    phase = 'apply_observe';
    const initial = new Map();
    for (let n = 0; n < observations; n++) {
      if (n) await io.wait(intervalMs);
      for (const item of transaction.items) {
        const state = await io.loaded(item.label);
        if (!state?.pid || encode(state.argv) !== encode(item.argv)) throw Error('loaded argv/process mismatch');
        const prior = initial.get(item.label);
        if (prior && (prior.pid !== state.pid || prior.runs !== state.runs)) throw Error('runner restarted during acceptance window');
        initial.set(item.label, { ...state, argv: [...state.argv] });
      }
    }
    transaction.outcome = 'installed_observed';
    transaction.observation = { observations, intervalMs, durationMs: (observations - 1) * intervalMs };
    for (const item of transaction.items) item.outcome = 'observed_running';
    await io.journal(transaction);
    return transaction;
  } catch (error) {
    if (transaction) { transaction.outcome = 'failed'; transaction.failure = failureInfo(error, phase); await io.journal(transaction); await rollback(transaction, io); }
    throw Object.assign(Error('cutover failed; private transaction records rollback outcomes'), { transaction, cause: error, ...failureInfo(error, phase) });
  } finally { await release(); }
}
// Injected transport keeps launchd timing tests hermetic. A completed bootout
// command is not proof that either the domain or its old process has gone.
export function createLaunchdLifecycle({loaded, bootout, bootstrap, pidAlive, wait, now=()=>performance.now(),
  unloadTimeoutMs=90000, startupTimeoutMs=30000, stepMs=250}) {
  const removed=new Set(), outgoing=new Map();
  async function until(check, timeout, message, code) {
    const deadline=now()+timeout;
    while(true) {if(await check())return;if(now()>=deadline)throw fault(code, message);await wait(Math.min(stepMs,deadline-now()));}
  }
  return {
    async unload(label) {
      removed.delete(label);
      const previous=await loaded(label);
      if(previous?.pid) {
        const retained=outgoing.get(label)??new Set();retained.add(previous.pid);outgoing.set(label,retained);
      }
      if(previous)await bootout(label);
      const pids=outgoing.get(label);
      if(!previous&&!pids)return;
      await until(async()=>{if(await loaded(label))return false;for(const pid of pids??[])if(await pidAlive(pid))return false;return true;},unloadTimeoutMs,'old owner did not disappear','CUTOVER_UNLOAD_TIMEOUT');
      outgoing.delete(label);removed.add(label);
    },
    async load(label, {requireRunning=true}={}) {
      if(outgoing.has(label))throw fault('CUTOVER_OUTGOING_OWNER', 'outgoing owner not settled');
      const afterRemoval=removed.delete(label);
      if(await loaded(label))throw fault('CUTOVER_UNEXPECTED_OWNER', 'unexpected loaded owner before bootstrap');
      for(let attempt=0;;attempt++) {
        try {await bootstrap(label);break;}
        catch(error) {
          // launchctl may report EIO while the recently removed domain is
          // settling. Never repeat if it actually registered the job.
          if(await loaded(label))break;
          if(!afterRemoval || error.status!==5 || attempt>=2)throw error;
          await wait(stepMs);
        }
      }
      await until(async()=>{const job=await loaded(label);return !!job && Array.isArray(job.argv ?? []) && job.argv !== null && (requireRunning ? !!job.pid && await pidAlive(job.pid) : true);},startupTimeoutMs,'new owner did not start','CUTOVER_STARTUP_TIMEOUT');
    }
  };
}
// Signal zero reports EPERM for a present process during some launchd transitions.
export function processExists(pid, signal = process.kill) {
  try { signal(pid, 0); return true; }
  catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}
export function slackDecoderPins(repo, home, config) {
  const decoder = path.join(repo, 'mcp/lib/connectors/slack-cache/read_cache.py');
  const env = config.EnvironmentVariables || {};
  const python = env.SLACK_CACHE_PYTHON || path.join(repo, '.venv-slack/bin/python');
  // Use the service's interpreter resolution and import path without decoding the profile.
  // Keep private service variables and interpreter diagnostics out of the plan.
  const probeEnv = { HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
  for (const [name, value] of Object.entries(env)) {
    if (name === 'HOME' || name === 'PATH' || name.startsWith('PYTHON')) probeEnv[name] = value;
  }
  const probe = [
    'import json, os, sys',
    'sys.path[0] = os.path.dirname(sys.argv[1])',
    'from ccl_chromium_reader import ccl_chromium_indexeddb as reader',
    'print(json.dumps([sys.executable, reader.__file__]))',
  ].join('\n');
  let runtime;
  try {
    runtime = JSON.parse(execFileSync(python, ['-B', '-c', probe, decoder], {
      cwd: config.WorkingDirectory, env: probeEnv, timeout: 10000,
      encoding: 'utf8', maxBuffer: 65536, stdio: ['ignore', 'pipe', 'pipe'],
    }));
    if (!Array.isArray(runtime) || runtime.length !== 2 || runtime.some(p => typeof p !== 'string' || !path.isAbsolute(p))) throw Error();
  } catch {
    throw Error('Slack cache decoder interpreter or reader unavailable');
  }
  const pins = [];
  for (const [role, filename] of [['slackDecoder', decoder], ['slackPython', runtime[0]], ['slackIndexedDBReader', runtime[1]], ['slackStream', path.join(repo, 'mcp/lib/connectors/slack-cache-stream.js')]]) {
    pins.push({role, sha256: sha(fs.readFileSync(filename))});
  }
  return pins;
}
function nativeIO(options) {
  const home = options.parameters.HOME, dir = path.join(home, 'Library/LaunchAgents');
  const domain = `gui/${process.getuid()}`;
  const root = path.join(home, '.local/state/memory-event-cutover');
  let active;
  const guardedStdio = base => process.env.MEMORY_CUTOVER_LOCK_FD ? [...base, Number(process.env.MEMORY_CUTOVER_LOCK_FD)] : base;
  const command = (exe, args, input) => { try { return execFileSync(exe, args, { input, encoding: 'utf8', stdio: guardedStdio(['pipe','pipe','pipe']), timeout: 15000, maxBuffer: 4*1024*1024 }); } catch(error) { throw Object.assign(Error(`controller command failed: ${path.basename(exe)}`),{code:'CUTOVER_COMMAND_FAILED',status:error.status}); } };
  const safeDir = p => { const s=fs.lstatSync(p); if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== process.getuid()) throw Error('unsafe directory'); };
  const readFile = p => { try { const fd=fs.openSync(p, fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW); try { const s=fs.fstatSync(fd); if(!s.isFile() || s.nlink!==1 || s.uid!==process.getuid()) throw Error('unsafe file'); return fs.readFileSync(fd); } finally { fs.closeSync(fd); } } catch(e) { if(e.code==='ENOENT')return null; throw e; } };
  const atomic = (p, bytes, mode=0o600) => { const temp=`${p}.${crypto.randomUUID()}.tmp`; const fd=fs.openSync(temp,'wx',mode); try {fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);} finally{fs.closeSync(fd);} fs.renameSync(temp,p);const d=fs.openSync(path.dirname(p),'r');try{fs.fsyncSync(d);}finally{fs.closeSync(d);} };
  safeDir(home); safeDir(dir);
  const io = {
    template: l => fs.readFileSync(path.join(options.templateDir,`${l}.plist`),'utf8'),
    read: l => readFile(path.join(dir,`${l}.plist`)),
    decode: b => JSON.parse(command('/usr/bin/plutil',['-convert','json','-o','-','-'],b)),
    xml: d => command('/usr/bin/plutil',['-convert','xml1','-o','-','-'],JSON.stringify(d)),
    lint: b => command('/usr/bin/plutil',['-lint','-'],b),
    checkExecutables: (argv, config) => {
      const pins=argv.filter(a=>path.isAbsolute(a)).map(p=>{fs.accessSync(p,p===argv[0]?fs.constants.X_OK:fs.constants.R_OK);return {path:p,sha256:sha(fs.readFileSync(p))};});
      const repo = options.parameters.REPO;
      if (argv.includes(path.join(repo, 'mcp/lib/connectors/slack-cache.js'))) {
        pins.push(...slackDecoderPins(repo, home, config));
      }
      if (argv.includes(path.join(repo, 'daemons/telegram-tail-run.sh'))) {
        const python = path.join(repo, 'local-embedder/.venv/bin/python3');
        fs.accessSync(python, fs.constants.X_OK);
        const modules = ['telegram_tail.py', 'telegram_history.py', 'telegram_history_controller.py'];
        for (const filename of [python, ...modules.map(name => path.join(repo, 'mcp/lib/connectors/telegram', name))]) {
          pins.push({path: filename, sha256: sha(fs.readFileSync(filename))});
        }
      }
      if(argv.some(p=>p===path.join(options.parameters.REPO,'mcp/lib/connectors/git-log-local.js'))) {
        const checker=path.join(options.parameters.REPO,'scripts/git-native-build.py');
        pins.push({path:checker,sha256:sha(fs.readFileSync(checker))});
        pins.push(...JSON.parse(command('/usr/bin/python3',[checker,'check'])));
      }
      return pins;
    },
    mode: l => {try{return fs.lstatSync(path.join(dir,`${l}.plist`)).mode & 0o777;}catch(e){if(e.code==='ENOENT')return null;throw e;}},
    loaded: l => {
      let out;try {out=execFileSync('/bin/launchctl',['print',`${domain}/${l}`],{encoding:'utf8',stdio:guardedStdio(['ignore','pipe','pipe']),timeout:15000,maxBuffer:4*1024*1024});}catch(e){if(e.status===113)return null;throw Object.assign(fault('CUTOVER_INVENTORY_FAILED','launchctl inventory failed'),{status:e.status});}
      return parseLaunchdInventory(out);
    },
    lock: () => {
      const fd=Number(process.env.MEMORY_CUTOVER_LOCK_FD);
      if(!Number.isInteger(fd)||fd<3)throw Error('kernel lock wrapper required');
      const held=fs.fstatSync(fd), current=fs.lstatSync(path.join(root,'controller.flock'));
      if(!held.isFile()||held.nlink!==1||held.uid!==process.getuid()||held.dev!==current.dev||held.ino!==current.ino)throw Error('kernel lock identity mismatch');
      // The exec-inherited descriptor remains held until this process exits.
      // Never unlink its permanent inode, including explicit rollback.
      return ()=>{};
    },
    begin: () => {active=crypto.randomUUID();fs.mkdirSync(path.join(root,active),{mode:0o700});return active;},
    backup: (id,l,b) => {if(b!==null)atomic(path.join(root,id,`${l}.before`),b);},
    backupRead: (id,l) => readFile(path.join(root,id,`${l}.before`)),
    journal: t => atomic(path.join(root,t.id,'transaction.json'),JSON.stringify(t,null,2)+'\n'),
    write: (l,b,mode=0o600) => {const p=path.join(dir,`${l}.plist`);if(b===null){if(readFile(p)!==null)fs.unlinkSync(p);}else atomic(p,b,mode ?? 0o600);},
    wait: ms => new Promise(r=>setTimeout(r,ms)),
    readTransaction: id => {if(!/^[a-f0-9-]{36}$/.test(id))throw Error('invalid transaction');return JSON.parse(readFile(path.join(root,id,'transaction.json')));},
  };
  Object.assign(io,createLaunchdLifecycle({loaded:io.loaded,wait:io.wait,
    bootout:l=>command('/bin/launchctl',['bootout',`${domain}/${l}`]),
    bootstrap:l=>command('/bin/launchctl',['bootstrap',domain,path.join(dir,`${l}.plist`)]),
    pidAlive:processExists
  }));
  return io;
}
async function main() {
  const args = process.argv.slice(2), opts={};
  for(let i=0;i<args.length;i++){const k=args[i];if(['--apply','--help'].includes(k))opts[k]=true;else if(['--repo','--node','--home','--labels','--approved-labels','--plan-sha256','--rollback','--queryd-model'].includes(k)&&args[i+1]&&!args[i+1].startsWith('--'))opts[k]=args[++i];else throw Error('unknown or missing CLI argument');}
  if(opts['--help']){console.log('Default: dry-run. Required --repo PATH --node PATH --home PATH --labels full,label --approved-labels full,label. Apply also requires --apply --plan-sha256 HASH. Rollback: --rollback UUID --apply plus paths. Queryd opt-in requires --labels com.user.memory-system.queryd and --queryd-model MODEL; existing model must match. Controller must approve each selected implementation as event-driven.');return;}
  const options={parameters:{REPO:opts['--repo'],NODE:opts['--node'],HOME:opts['--home']},labels:opts['--labels']?.split(','),approvedLabels:opts['--approved-labels']?.split(','),templateDir:path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../daemons')};
  for(const value of Object.values(options.parameters))if(!value||!path.isAbsolute(value))throw Error('absolute repo/node/home required');
  if(opts['--apply'] && !process.env.MEMORY_CUTOVER_LOCK_FD) {
    const guard=fileURLToPath(new URL('./cutover-lock-guard.py',import.meta.url));
    const child=spawn('/usr/bin/python3',[guard,path.join(options.parameters.HOME,'.local/state/memory-event-cutover'),process.execPath,fileURLToPath(import.meta.url),...args],{stdio:'inherit'});
    const forward=signal=>{if(child.exitCode===null&&child.signalCode===null)child.kill(signal);};
    const term=()=>forward('SIGTERM'), interrupt=()=>forward('SIGINT');
    process.on('SIGTERM',term);process.on('SIGINT',interrupt);
    try { await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',(code,signal)=>{process.exitCode=code??(signal?1:0);resolve();});}); }
    finally{process.off('SIGTERM',term);process.off('SIGINT',interrupt);}return;
  }
  if (options.labels?.includes(QUERYD_LABEL)) {
    options.parameters.QUERYD_MODEL = querydModels(opts['--queryd-model']);
  }
  const io=nativeIO(options);
  if(opts['--rollback']) {const t=io.readTransaction(opts['--rollback']);if(!opts['--apply']){console.log(JSON.stringify({rollback:t.id,labels:t.items.filter(x=>x.touched).map(x=>x.label)},null,2));return;}const release=io.lock();try{if(!await rollback(t,io))throw Error('rollback incomplete');console.log(JSON.stringify({rollback:t.id,restored:true}));}finally{release();}return;}
  const plan=await prepare(options,io);
  if(!opts['--apply']){console.log(JSON.stringify({dryRun:true,planHash:plan.planHash,...plan.publicPlan},null,2));return;}
  const result=await apply(plan,opts['--plan-sha256'],io);console.log(JSON.stringify(result,null,2));
}
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(error=>{console.error(JSON.stringify(failureInfo(error, error.phase ?? 'controller')));console.error('Cutover refused or failed. Inspect the private transaction journal; no secrets are printed.');process.exitCode=1;});
