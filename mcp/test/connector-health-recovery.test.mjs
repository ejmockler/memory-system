import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'connector-health-recovery-'));
process.env.MEMORY_ROOT = root;
process.env.CONNECTORS_BASE_DIR = join(root, 'connectors');
process.env.POLICY_BASE_DIR = join(root, 'policy');
process.env.STORAGE_BASE_DIR = join(root, 'storage');
process.env.LEDGERS_BASE_DIR = join(root, 'ledgers');
const { ConnectorBase, listInstalledConnectors } = await import('../lib/connectors/index.js');
const { CAPS } = await import('../lib/validation.js');
const dir = join(root, 'connectors', 'fixture');
mkdirSync(dir, { recursive: true });
const cursorPath = join(dir, 'state.json');
const connector = new ConnectorBase({ source: 'fixture', cursorPath, sourcePolicyForRow: () => ({}) });
const now = Date.now();
const iso = delta => new Date(now + delta).toISOString();
const base = { error_count: CAPS.CONNECTOR_ERROR_THRESHOLD + 8, last_error_kind: 'read_failed', last_error_ts: iso(-2000), last_appended_ts: iso(-3000), last_cursor_advance_ts: iso(-1000) };
const cases = [
  ['historical error followed by successful ingestion', { last_appended_ts: iso(-1000) }, 'ok'],
  ['newer error remains degraded despite cursor advance', {}, 'degraded'],
  ['equal timestamps are not recovery', { last_appended_ts: base.last_error_ts }, 'degraded'],
  ['polling alone is not recovery', { last_polled_ts: iso(0) }, 'degraded'],
  ['legacy missing error timestamp', { last_error_ts: undefined, last_appended_ts: iso(-1000) }, 'degraded'],
  ['invalid error timestamp', { last_error_ts: 'invalid', last_appended_ts: iso(-1000) }, 'degraded'],
  ['missing success timestamp', { last_appended_ts: undefined }, 'degraded'],
  ['explicit cleared lifecycle without new data', { last_error_kind: null }, 'ok'],
  ['explicit fatal status wins over recovery', { status: 'failed', last_error_kind: null }, 'failed'],
  ['recovered but stale progress', { last_error_kind: null, last_cursor_advance_ts: iso(-(CAPS.CONNECTOR_HEALTH_STALE_SECONDS + 10) * 1000) }, 'stale'],
  ['below threshold unchanged', { error_count: CAPS.CONNECTOR_ERROR_THRESHOLD - 1 }, 'ok'],
];
try {
  for (const [name, changes, expected] of cases) {
    await test(name, () => {
      const state = { ...base, ...changes };
      const bytes = JSON.stringify(state);
      writeFileSync(cursorPath, bytes);
      const health = connector.reportHealth();
      const listing = listInstalledConnectors();
      assert.equal(health.status, expected);
      assert.equal(listing[0].status, expected);
      assert.equal(health.error_rate, Math.min(1, state.error_count / CAPS.CONNECTOR_ERROR_THRESHOLD));
      assert.equal(readFileSync(cursorPath, 'utf8'), bytes, 'projection must not reset history or mutate state');
    });
  }
  await test('Slack current error kind cannot be masked by carried old timestamp', () => {
    const slackDir = join(root, 'connectors', 'slack');
    mkdirSync(slackDir);
    const path = join(slackDir, 'state.json');
    const slack = new ConnectorBase({ source: 'slack', cursorPath: path, sourcePolicyForRow: () => ({}) });
    for (const [kind, expected] of [['slack_cache_row_failed', 'degraded'], [null, 'ok']]) {
      const bytes = JSON.stringify({ ...base, last_error_kind: kind, last_appended_ts: iso(-1000) });
      writeFileSync(path, bytes);
      assert.equal(slack.reportHealth().status, expected);
      assert.equal(listInstalledConnectors().find(x => x.source === 'slack').status, expected);
      assert.equal(readFileSync(path, 'utf8'), bytes);
    }
  });
} finally { rmSync(root, { recursive: true, force: true }); }
