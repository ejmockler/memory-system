import { watchLedgerFile } from './ledger-file-events.js';

export function watchTelegramStaging({ stagingFile, ...options }) {
  return watchLedgerFile({ ...options, path: stagingFile, sourceName: 'telegram_staging' });
}
