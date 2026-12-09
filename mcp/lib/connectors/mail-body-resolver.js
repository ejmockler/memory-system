import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import { setImmediate as yieldToIO } from 'node:timers/promises';

const MAX_DIRECTORIES = 65536;

export function createMailBodyResolver(mailRoot, { readDirectory = readdir } = {}) {
  let cache = new Map();
  let matches = new Map();
  const stemOf = id => id.startsWith('rowid:') ? id.slice(6) : id;

  // Resolve from the current batch's snapshot. Names come from the directory
  // listing, so arbitrary document IDs never become filesystem paths.
  function resolve(id) {
    if (typeof id !== 'string') return null;
    const stem = stemOf(id);
    return matches.get(stem + '.emlx') ?? matches.get(stem + '.partial.emlx') ?? null;
  }

  const sameDirectory = (st, entry) => entry && st.isDirectory() &&
    st.dev === entry.dev && st.ino === entry.ino &&
    st.mtimeMs === entry.mtime && st.ctimeMs === entry.ctime;

  const dirFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const sameIdentity = (st, expected) => expected && st.dev === expected.dev && st.ino === expected.ino;
  // macOS exposes vnodes by device and inode. Linux provides the same rooted
  // lookup through procfs descriptors. Hold the descriptor across its lookup.
  const anchored = (fd, st) => process.platform === 'darwin'
    ? `/.vol/${st.dev}/${st.ino}` : `/proc/self/fd/${fd}`;

  function openDirectory(dir, known, expected) {
    const steps = relative(mailRoot, dir);
    if (steps.split(sep).includes('..')) throw Error('Mail body outside root');
    let name = mailRoot;
    let fd = openSync(mailRoot, dirFlags);
    try {
      let st = fstatSync(fd);
      if (!sameIdentity(st, name === dir ? expected : known.get(name))) throw Error('Mail root replaced');
      for (const part of steps ? steps.split(sep) : []) {
        name = join(name, part);
        const child = openSync(join(anchored(fd, st), part), dirFlags);
        closeSync(fd);
        fd = child;
        st = fstatSync(fd);
        if (!sameIdentity(st, name === dir ? expected : known.get(name))) throw Error('Mail directory replaced');
      }
      return fd;
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  }

  async function readChanged(dir, st, known) {
    for (let attempt = 0; attempt < 2 && st.isDirectory(); attempt++) {
      const fd = openDirectory(dir, known, st);
      let listing;
      try { listing = await readDirectory(anchored(fd, st), {withFileTypes:true}, dir); }
      finally { closeSync(fd); }
      const children = [];
      const names = [];
      for (const item of listing) {
        if (item.isDirectory() && item.name !== 'Backups' && item.name !== 'MailData')
          children.push(join(dir, item.name));
        else if (item.isFile() && item.name.endsWith('.emlx')) names.push(item.name);
      }
      const entry = {dev:st.dev, ino:st.ino, mtime:st.mtimeMs, ctime:st.ctimeMs, children, names};
      st = lstatSync(dir);
      if (sameDirectory(st, entry)) return entry;
    }
    return null;
  }

  resolve.read = path => {
    const dir = dirname(path);
    const parent = cache.get(dir);
    const dirfd = openDirectory(dir, cache, parent);
    try {
      const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
      const fd = openSync(join(anchored(dirfd, parent), basename(path)), flags);
      try {
        const identity = fstatSync(fd);
        if (!identity.isFile() || !sameIdentity(lstatSync(path), identity)) throw Error('Mail body replaced');
        return readFileSync(fd);
      } finally { closeSync(fd); }
    } finally { closeSync(dirfd); }
  };

  resolve.prepare = async ids => {
    const wanted = new Set();
    for (const id of ids) {
      if (typeof id !== 'string' || !stemOf(id)) continue;
      wanted.add(stemOf(id) + '.emlx');
      wanted.add(stemOf(id) + '.partial.emlx');
    }
    const next = new Map();
    const found = new Map();
    const queue = [mailRoot];
    let sliceStart = performance.now();
    for (let i = 0; i < queue.length && i < MAX_DIRECTORIES; i++) {
      if (performance.now() - sliceStart >= 8) {
        await yieldToIO();
        sliceStart = performance.now();
      }
      const dir = queue[i];
      let entry = cache.get(dir);
      try {
        const st = lstatSync(dir);
        if (!st.isDirectory()) continue;
        if (!sameDirectory(st, entry)) entry = await readChanged(dir, st, next);
        if (!entry) continue;
      } catch {
        continue; // Retry inaccessible or concurrently removed directories on subsequent work.
      }
      next.set(dir, entry);
      for (const child of entry.children) {
        if (queue.length >= MAX_DIRECTORIES) break;
        queue.push(child);
      }
      for (const name of entry.names) {
        if (wanted.has(name)) found.set(name, join(dir, name));
      }
    }
    cache = next;
    matches = found;
  };
  return resolve;
}
