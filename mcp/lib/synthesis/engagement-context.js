import {join, resolve, parse} from 'node:path';
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import {computeTurnWindowId, computeConversationIdHash} from './damping-log.js';

export function scopedContextPath(policyDir, conversationId) {
  return join(policyDir, 'recall-contexts', computeConversationIdHash(conversationId) + '.json');
}
export function surfacingIdentity(conversationId, recallId, turnIndex, windowSize) {
  const base = Math.floor(turnIndex / windowSize);
  return {conversation_id_hash: computeConversationIdHash(conversationId), recall_id: recallId,
    base_turn_index: base, window_size: windowSize,
    turn_window_id: computeTurnWindowId({conversation_id: conversationId, base_turn_index: base, window_size: windowSize})};
}
export function validSurfacingIdentity(identity, conversationId, recallId) {
  if (!identity || typeof conversationId !== 'string' || !conversationId || typeof recallId !== 'string' || !recallId) return false;
  if (!Number.isSafeInteger(identity.base_turn_index) || identity.base_turn_index < 0 ||
      !Number.isSafeInteger(identity.window_size) || identity.window_size <= 0) return false;
  return identity.recall_id === recallId && identity.conversation_id_hash === computeConversationIdHash(conversationId) &&
    identity.turn_window_id === computeTurnWindowId({conversation_id: conversationId,
      base_turn_index: identity.base_turn_index, window_size: identity.window_size});
}
export function selectRecallContext(context, conversationId) {
  if (!context || !validSurfacingIdentity(context.surfacing_identity, conversationId, context.prior_recall_id) ||
      context.prior_recall_brief?.recall_id !== context.prior_recall_id) return null;
  return context;
}

// Refuse redirects and writable-by-others parents. This is a same-user local
// store, not a sandbox against concurrent hostile same-UID directory renames.
function checkedDirectory(path, privateMode = false) {
  let absolute = resolve(path);
  // Only these exact root-owned Darwin aliases are admitted. Arbitrary
  // policy/ancestor links remain redirects and fail below.
  const systemAlias = ['/var', '/tmp'].find(prefix => absolute === prefix || absolute.startsWith(prefix + '/'));
  if (process.platform === 'darwin' && systemAlias) {
    const alias = fs.lstatSync(systemAlias);
    if (!alias.isSymbolicLink() || alias.uid !== 0 || fs.readlinkSync(systemAlias) !== 'private' + systemAlias) {
      throw new Error('unsafe_context_directory');
    }
    absolute = '/private' + absolute;
  }
  let cursor = parse(absolute).root;
  for (const part of absolute.slice(cursor.length).split('/').filter(Boolean)) {
    cursor = join(cursor, part);
    const st = fs.lstatSync(cursor);
    if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o022)) {
      // System sticky temporary ancestors are permitted; the owned leaf is not.
      if (!(cursor !== absolute && st.isDirectory() && !st.isSymbolicLink() && (st.mode & 0o1000)))
        throw new Error('unsafe_context_directory');
    }
  }
  const st = fs.lstatSync(absolute);
  if (st.uid !== process.getuid() || (privateMode && (st.mode & 0o077))) throw new Error('unsafe_context_directory');
  return st;
}
function sameDirectory(path, before, privateMode) {
  const after = checkedDirectory(path, privateMode);
  if (before.dev !== after.dev || before.ino !== after.ino) throw new Error('context_directory_replaced');
}
export function writeScopedRecallContext(policyDir, conversationId, payload) {
  const parent = checkedDirectory(policyDir);
  const dir = join(policyDir, 'recall-contexts');
  try { fs.mkdirSync(dir, {mode: 0o700}); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const directory = checkedDirectory(dir, true);
  sameDirectory(policyDir, parent, false);
  const target = scopedContextPath(policyDir, conversationId);
  const temporary = join(dir, '.tmp-' + randomUUID());
  let fd;
  try {
    fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    fs.writeFileSync(fd, JSON.stringify(payload));
    fs.fsyncSync(fd);
    sameDirectory(dir, directory, true);
    sameDirectory(policyDir, parent, false);
    fs.renameSync(temporary, target);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
export function readRecallContext(policyDir, conversationId) {
  checkedDirectory(policyDir);
  const nested = join(policyDir, 'recall-contexts');
  let hasNested = true;
  try { checkedDirectory(nested, true); } catch (error) { if (error.code === 'ENOENT') hasNested = false; else throw error; }
  const paths = [
    ...(hasNested ? [scopedContextPath(policyDir, conversationId)] : []),
    join(policyDir, 'recall-context.' + computeConversationIdHash(conversationId) + '.json'),
    join(policyDir, 'recall-context.json'),
  ];
  const candidates = [];
  for (const path of paths) {
    let fd;
    try {
      fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const st = fs.fstatSync(fd, {bigint: true});
      if (!st.isFile() || st.uid !== BigInt(process.getuid()) || st.nlink !== 1n || (st.mode & 0o022n) || st.size > 4n * 1024n * 1024n) continue;
      const context = selectRecallContext(JSON.parse(fs.readFileSync(fd, 'utf8')), conversationId);
      const after = fs.fstatSync(fd, {bigint: true});
      if (st.size !== after.size || st.mtimeNs !== after.mtimeNs || st.ctimeNs !== after.ctimeNs) continue;
      if (context) candidates.push({context, modified: st.mtimeNs});
    } catch (error) {
      if (!['ENOENT', 'ELOOP'].includes(error.code) && !(error instanceof SyntaxError)) throw error;
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => a.modified > b.modified ? -1 : a.modified < b.modified ? 1 : 0);
  const newest = candidates.filter(candidate => candidate.modified === candidates[0].modified);
  // Equal timestamps cannot order distinct receipts: refuse ambiguity rather
  // than credit engagement to a guessed older recall/window.
  const identity = JSON.stringify(newest[0].context.surfacing_identity);
  if (newest.some(candidate => JSON.stringify(candidate.context.surfacing_identity) !== identity)) return null;
  return newest[0].context;
}
