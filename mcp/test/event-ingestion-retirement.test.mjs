import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {LABELS, render} from '../../scripts/install-event-ingestion.mjs';

const read = relative => readFileSync(new URL('../../' + relative, import.meta.url), 'utf8');
const residents = {
  'codex-cli-connector': 'mcp/lib/connectors/codex-cli.js',
  'git-log-connector': 'mcp/lib/connectors/git-log-local.js',
  'granola-connector': 'daemons/granola-connector.mjs',
  'imessage-connector': 'mcp/lib/connectors/imessage.js',
  'mail-connector': 'mcp/lib/connectors/mail.js',
  'reembed-drain': 'daemons/reembed-drain.mjs',
  'screentime-connector': 'daemons/screentime-connector.js',
  'slack-connector': 'mcp/lib/connectors/slack-cache.js',
  'telegram': 'daemons/telegram-tail-run.sh',
  'telegram-connector': 'mcp/lib/connectors/telegram.js',
  'watermark': 'daemons/watermark.js',
  'whatsapp-connector': 'mcp/lib/connectors/whatsapp.js',
};
test('portable local install selects one resident entry per service', () => {
  const prefix = 'com.user.memory-system.';
  assert.deepEqual([...LABELS].sort(), Object.keys(residents).map(name => prefix + name).sort());
  for (const [name, entry] of Object.entries(residents)) {
    const template = render(read('daemons/' + prefix + name + '.plist'), {REPO:'/repo', NODE:'/node', HOME:'/home'});
    assert.ok(template.includes('<string>/repo/' + entry + '</string>'), name);
    assert.match(template, /<key>KeepAlive<\/key>\s*<true\s*\/>/);
    assert.doesNotMatch(template, /<key>(?:StartInterval|StartCalendarInterval|WatchPaths|QueueDirectories|StartOnMount)<\/key>|<string>--once<\/string>/);
  }
});
test('local connector implementations contain no recurring JavaScript timer', () => {
  const paths = new Set([...Object.values(residents).filter(p => p.startsWith('mcp/')),
    'mcp/lib/connectors/screentime.js','daemons/local-ledger-wake.js','daemons/reembed-drain.mjs',
    ...['codex-events','git-events','slack-cache-events','sqlite-events','telegram-events','whatsapp-events','ledger-file-events'].map(name=>'mcp/lib/connectors/'+name+'.js')]);
  for (const path of paths) {
    const code = read(path).split('\n').filter(line=>!/^\s*(?:\/\/|\*|\/\*)/.test(line)).join('\n');
    assert.doesNotMatch(code,/\bsetInterval\s*\(/,path);
  }
});
