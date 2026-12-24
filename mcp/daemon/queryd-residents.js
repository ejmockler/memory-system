import {fork} from "node:child_process";
import {statSync} from "node:fs";
import {join} from "node:path";
import {QuerydCore} from "./queryd-core.js";
import {ERROR_CODES, MAX_DEADLINE_MS, errorResponse} from "./queryd-protocol.js";
import {MEMORY_ROOT} from "../lib/config.js";
import {readActiveManifest} from "../lib/recall/index-manifest.js";

const LOAD_LIMIT_MS = 5 * 60 * 1000;

function identity(mv) {
  try {
    const st = statSync(join(MEMORY_ROOT, "indices", mv, "index-manifest.json"));
    return st.mtimeMs + ":" + st.size;
  } catch (error) {
    if (error.code === "ENOENT") return "missing";
    throw error;
  }
}

class Owner {
  constructor(mv, limit, onExit) {
    this.proc = fork(new URL("./queryd-resident.js", import.meta.url), [mv], {
      serialization: "advanced",
      stdio: ["ignore", "ignore", "inherit", "ipc", "pipe"],
    });
    this.limit = limit;
    this.seq = 0;
    this.pending = new Map();
    this.retired = false;
    this.dead = false;
    this.metrics = {rss_bytes: null, observed_at_ms: null};
    this.sampling = false;
    this.proc.stdio[4].setEncoding("ascii");
    let rssLine = "";
    this.proc.stdio[4].on("data", chunk => {
      rssLine += chunk;
      const split = rssLine.lastIndexOf("\n");
      if (split < 0) return;
      const rss = Number(rssLine.slice(0, split).split("\n").at(-1));
      rssLine = rssLine.slice(split + 1);
      if (Number.isSafeInteger(rss) && rss > 0) this.metrics = {rss_bytes: rss, observed_at_ms: Date.now()};
      this.sampling = false;
    });
    this.proc.stdio[4].on("error", () => {});
    this.proc.on("message", ({id, error, value, rss}) => {
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      clearTimeout(p.timer);
      if (rss !== undefined) this.metrics = {rss_bytes: rss, observed_at_ms: Date.now()};
      if (error) p.reject(new Error(error));
      else p.resolve(value);
      this._finish();
    });
    this.closed = new Promise(resolve => {
      const settle = () => {
        if (this.dead) return;
        this.dead = true;
        clearTimeout(this.retireTimer);
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(new Error("resident_exit"));
        }
        this.pending.clear();
        resolve();
        onExit(this);
      };
      this.proc.once("exit", settle);
      this.proc.once("close", settle);
    });
    this.proc.once("error", () => this.cancel());
  }

  sample() {
    if (!this.dead && !this.retired && !this.sampling) {
      this.sampling = true;
      this.proc.stdio[4].write("?");
    }
    return {pid: this.proc.pid, ...this.metrics};
  }

  call(op, frame = null, deadline = null) {
    if (this.dead || this.retired || !this.proc.connected) {
      return Promise.reject(new Error("resident_closed"));
    }
    if (op === "query" && this.pending.size >= this.limit) {
      return Promise.resolve(errorResponse(frame.id, "ready", null, ERROR_CODES.BUSY, "resident busy"));
    }
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const ms = deadline === null ? LOAD_LIMIT_MS : Math.max(0, deadline - Date.now());
      const timer = setTimeout(() => {
        if (op === "query") {
          // Retain this slot until the child replies or exits. Client deadlines
          // cannot turn a stalled worker into an unbounded IPC queue.
          resolve(errorResponse(frame.id, "ready", null, ERROR_CODES.TIMEOUT, "resident deadline exceeded"));
        } else {
          this.cancel();
        }
      }, ms);
      timer.unref();
      this.pending.set(id, {resolve, reject, timer});
      this.proc.send({op, id, frame}, error => {
        if (!error) return;
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
        this.cancel();
      });
    });
  }

  retire() {
    if (!this.retired && !this.dead) {
      this.retired = true;
      this.retireTimer = setTimeout(() => this.cancel(), MAX_DEADLINE_MS);
      this.retireTimer.unref();
      this._finish();
    }
    return this.closed;
  }

  _finish() {
    if (this.retired && !this.pending.size && this.proc.connected) this.proc.disconnect();
  }

  cancel() {
    this.retired = true;
    if (!this.dead) {
      this.proc.stdio[4]?.destroy();
      this.proc.kill("SIGKILL");
    }
    return this.closed;
  }
}

// Retention changes file names. The verified generation, WAL cutoff and
// member digests are its stable identity across a supported publication.
function generationBinding(entry) {
  if (!entry || !entry.wal_cursor || !entry.members) return null;
  return JSON.stringify([entry.generation, entry.wal_cursor.applied_seq, entry.wal_cursor.applied_offset,
    ...["bm25", "hnsw", "hnsw_meta"].map(name => {
      const member = entry.members[name];
      return member ? [member.size, member.sha256] : null;
    })]);
}

function registry(owner, meta) {
  return {...meta, owner, bm25: {size: () => meta.docs}, hnsw: {size: () => meta.vectors}};
}

function unavailable(reason) {
  return {owner: null, generation: null, generationRefused: null, degraded: true,
    degradedReason: {code: reason}, bm25: {size: () => 0}, hnsw: {size: () => 0}};
}

export class ResidentQueryd extends QuerydCore {
  constructor(opts) {
    super(opts);
    this.candidate = null;
    this.retiring = null;
  }

  _ownerExit(mv, owner) {
    if (this._stopping || this.models.get(mv)?.owner !== owner) return;
    this.models.set(mv, unavailable("resident_exit"));
    this._enterServingState();
    this._publicationDirty = true;
    this._schedulePublication();
  }

  async _loadModel(mv) {
    if (this._slowLoadHook) await this._slowLoadHook(mv);
    if (this._stopping) return;
    const previous = this.models.get(mv);
    const old = previous?.owner;
    if (!previous) this.models.set(mv, unavailable("resident_loading"));
    const loader = new Owner(mv, this.maxInFlight + 1, owner => this._ownerExit(mv, owner));
    this.candidate = loader;
    try {
      let meta = await loader.call("load");
      if (this._stopping) return;
      if (meta.manifestFp === identity(mv) && meta.generationRefused?.served !== "empty") {
        meta = await loader.call("warm");
      }
      if (this._stopping) return;
      if (!meta || meta.manifestFp !== identity(mv)) {
        this._publicationDirty = true;
        return;
      }
      const entry = registry(loader, meta);
      if (!entry.degraded && !entry.generationRefused) {
        const {manifest} = readActiveManifest(join(MEMORY_ROOT, "indices", mv));
        if (manifest?.generation === entry.generation && identity(mv) === meta.manifestFp)
          entry.verifiedBinding = generationBinding(manifest);
      }
      this.models.set(mv, entry);
      this.candidate = null;
      if (old) {
        this.retiring = old;
        try { await old.retire(); } finally { this.retiring = null; }
      }
    } catch (error) {
      if (!this._stopping) {
        const current = this.models.get(mv);
        if (current) {
          current.replacementError = {code: "resident_load_failed", observed_at_ms: Date.now()};
          if (!current.owner) current.degradedReason = {code: "resident_load_failed"};
        }
      }
      throw error;
    } finally {
      if (this.candidate === loader) {
        this.candidate = null;
        await loader.cancel();
      }
    }
  }

  async _onWatchTick() {
    let failed = false;
    for (const mv of this.modelVersions) {
      if (this._stopping) return;
      try { await this._refreshModel(mv); }
      catch { failed = true; }
    }
    if (!this._stopping) this._enterServingState();
    if (failed) throw new Error("publication_refresh_failed");
  }

  async _refreshModel(mv) {
    const prev = this.models.get(mv);
    if (!prev?.owner || prev.owner.dead) {
      await this._loadModel(mv);
      return;
    }
    if (prev.needsVerification) {
      await this._loadModel(mv);
      return;
    }
    const changed = prev.manifestFp !== identity(mv);
    const repaired = prev.generationRefused && this._refusalMemberFingerprint(mv) !== prev.refusalMemberFp;
    if (!changed && !repaired) {
      const warm = await prev.owner.call("warm");
      if (this._stopping) return;
      if (warm) {
        if (prev === this.models.get(mv)) this.models.set(mv, {...registry(prev.owner, warm), verifiedBinding: prev.verifiedBinding});
        return;
      }
    }
    // A changed valid publication can overlap its verified predecessor.
    // Missing/malformed manifests and unleased same-manifest member damage
    // require fresh verification before another answer is admitted.
    const manifest = changed && readActiveManifest(join(MEMORY_ROOT, "indices", mv));
    const gate = changed ? !manifest.manifest || manifest.error : !prev.generationRefused;
    if (gate) {
      this._reloadingModels.add(mv);
      this.models.set(mv, {...unavailable("resident_requires_verification"), owner: prev.owner, needsVerification: true, predecessor: !changed && prev.verifiedBinding ? prev : null});
    }
    try { await this._loadModel(mv); }
    finally { if (gate) this._reloadingModels.delete(mv); }

  }

  _modelReloading(mv) {
    const current = this.models.get(mv);
    const pending = current?.verificationGate ?? current;
    const prior = pending?.predecessor;
    if (!prior) return super._modelReloading(mv);

    // Only a verifier racing a member-first publication takes this path.
    // Keep the gate through admission AND dispatch until cold verification
    // replaces the entry. A later rollback or unlink must close it again.
    let stamp = null;
    const manifestPath = join(MEMORY_ROOT, "indices", mv, "index-manifest.json");
    try {
      const stat = () => {
        const s = statSync(manifestPath, {bigint: true});
        return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
      };
      stamp = stat();
      if (stamp !== pending.checkedStamp) {
        pending.permitsPrior = false;
        const {manifest} = readActiveManifest(join(MEMORY_ROOT, "indices", mv));
        pending.permitsPrior = manifest?.generation > prior.generation &&
          generationBinding(manifest.previous) === prior.verifiedBinding && stamp === stat();
        pending.checkedStamp = stamp;
      }
    } catch {
      pending.permitsPrior = false;
      pending.checkedStamp = null;
    }
    const permits = stamp != null && pending.permitsPrior && !prior.owner.dead && !prior.owner.retired;
    if (permits && current === pending) {
      this.models.set(mv, {...prior, verificationGate: pending});
      this._enterServingState();
    } else if (!permits && current !== pending) {
      this.models.set(mv, pending);
      this._enterServingState();
    }
    return !permits;
  }

  _execute(frame, entry, deadlineAt) {
    if (!entry?.owner) return super._execute(frame, entry);
    const admittedState = this.state;
    return entry.owner.call("query", frame, deadlineAt).then(reply => {
      reply.state = admittedState;
      return reply;
    });
  }

  _statusResponse(id) {
    const status = super._statusResponse(id);
    for (const model of status.models) {
      const error = this.models.get(model.model_version)?.replacementError;
      if (error) model.replacement_error = error;
    }
    const rows = [...this.models.entries()].filter(([, e]) => e.owner)
      .map(([model, e]) => ({model, role: "serving", ...e.owner.sample()}));
    for (const [role, owner] of [["loading", this.candidate], ["retiring", this.retiring]]) {
      if (owner) rows.push({role, ...owner.sample()});
    }
    status.parent_rss_bytes = status.rss_bytes;
    status.resident_owners = rows;
    status.resident_rss_complete = rows.every(row => row.rss_bytes !== null);
    status.rss_bytes += rows.reduce((sum, row) => sum + (row.rss_bytes ?? 0), 0);
    return status;
  }

  async _stop() {
    const stopping = super._stop();
    if (this.candidate) await this.candidate.cancel();
    try { await stopping; }
    finally { await Promise.all([...this.models.values()].filter(e => e.owner).map(e => e.owner.retire())); }
  }
}
