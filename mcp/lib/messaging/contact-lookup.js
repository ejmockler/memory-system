// Opt-in local inventory lookup, independent of catch-up ranking and history coverage.
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ToolError, ERROR_CODES } from '../error-codes.js';

export const CONTACT_LOOKUP_DESCRIPTION = 'For messages from a named person, contact_lookup:{name} checks the local Telegram dialog inventory even when the messaging platform is unknown. A resolved dialog supplies an optional retrieval_scope for memory_recall. Other platforms and uncaptured history remain outside this lookup.';

export const CONTACT_LOOKUP_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['name'],
  properties: {
    platform: { type: 'string', enum: ['telegram'], description: 'Optional. Telegram is the supported local exact-name inventory.' },
    name: { type: 'string', minLength: 1, maxLength: 128 },
  },
};
const CLI = fileURLToPath(new URL('../connectors/telegram/telegram_tail.py', import.meta.url));
const DIALOG = /^(user|group|supergroup|channel):[1-9][0-9]{0,15}$/;
const BASE = Object.freeze({
  platform: 'telegram', scope: 'locally_inventoried_dialogs',
  account_absence_proven: false, history_completeness_proven: false,
  account_requests: 0,
});

function validateContactLookup(args) {
  const value = args?.contact_lookup;
  if (!args || Object.keys(args).length !== 1 || !value || typeof value !== 'object' ||
      Array.isArray(value) || !Object.hasOwn(value, 'name') || Object.keys(value).some(key => key !== 'name' && key !== 'platform') ||
      (Object.hasOwn(value, 'platform') && value.platform !== 'telegram') || typeof value.name !== 'string' ||
      value.name.length > 128 || !value.name.trim().replace(/^@+/, '') ||
      /[\u0000-\u001f\u007f]/u.test(value.name)) {
    throw new ToolError(ERROR_CODES.INVALID_ARGUMENTS,
      'contact_lookup requires a bounded name and an optional supported platform, and cannot be combined with catch-up filters');
  }
  return value;
}

function projectContactLookup(raw) {
  const result = (status, extra = {}) => ({ ...BASE, status, ...extra });
  if (['store_missing', 'store_uninitialized', 'store_unavailable'].includes(raw?.status)) {
    return result(raw.status);
  }
  if (!raw || !Array.isArray(raw.matches) || typeof raw.ambiguous !== 'boolean' ||
      raw.ambiguous !== (raw.matches.length > 1) || raw.matches.some(row =>
        !row || !DIALOG.test(row.dialog) || !Array.isArray(row.aliases) ||
        !row.aliases.every(alias => typeof alias === 'string'))) return result('store_unavailable');
  if (raw.matches.length > 1) return result('ambiguous');
  if (!raw.matches.length) return result('no_local_match');
  return result('resolved', {
    retrieval_scope: { sources: ['telegram'], telegram_dialog: raw.matches[0].dialog },
  });
}

function runLookupCommand(name) {
  return new Promise((resolve, reject) => {
    // One maintained CLI owns SQLite access and the OS write/network denial.
    // No fallback when its sandbox is unavailable (including nested sandboxes).
    execFile('/usr/bin/python3', ['-B', CLI, `--resolve-name=${name}`],
      { encoding: 'utf8', timeout: 18000, maxBuffer: 65536, windowsHide: true },
      (error, stdout) => {
        if (error && error.code !== 4) return reject(error);
        try { resolve(JSON.parse(stdout)); } catch (e) { reject(e); }
      });
  });
}

// Injection is confined to constructing a separate helper; the public tool uses
// the immutable production instance below. It cannot select a command via args.
export function createContactLookup(runCommand = runLookupCommand) {
  let active = false;
  return async function lookup(args) {
    const { name, platform } = validateContactLookup(args);
    // One unique local Telegram alias does not establish a cross-platform identity.
    const describe = result => platform === undefined ? { ...result, other_platforms_searched: false } : result;
    if (active) return describe({ ...BASE, status: 'busy' });
    active = true;
    try { return describe(projectContactLookup(await runCommand(name))); }
    catch { return describe({ ...BASE, status: 'store_unavailable' }); }
    finally { active = false; }
  };
}
