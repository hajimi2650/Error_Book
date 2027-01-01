import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, localTimeKey } from './util.mjs';

export function createLogger(rootLogsDir, { silent = false } = {}) {
  ensureDir(rootLogsDir);
  const file = path.join(rootLogsDir, 'app.log');

  function rotateIfNeeded() {
    try {
      const stat = fs.statSync(file);
      if (stat.size > 2 * 1024 * 1024) {
        const old = path.join(rootLogsDir, 'app.log.1');
        fs.rmSync(old, { force: true });
        fs.renameSync(file, old);
      }
    } catch { /* no file yet */ }
  }

  function write(level, message) {
    const safeMessage = String(message).replace(/[\r\n]+/g, ' | ').slice(0, 3000);
    const line = `[${new Date().toISOString()}] [${level}] ${safeMessage}\n`;
    try {
      rotateIfNeeded();
      fs.appendFileSync(file, line, 'utf8');
    } catch { /* logging must never break the app */ }
    if (!silent) {
      const out = level === 'ERROR' ? process.stderr : process.stdout;
      out.write(`[${level}] ${safeMessage}\n`);
    }
  }

  return {
    file,
    info(message) { write('INFO', message); },
    warn(message) { write('WARN', message); },
    error(message) { write('ERROR', message); },
    log(message) { write('INFO', message); },
  };
}

export function logException(logger, err, context = '') {
  if (!logger) return;
  try {
    const head = `${context}${context ? ': ' : ''}${err?.code || err?.name || 'Error'} ${err?.message || ''}`;
    logger.error(`${head}${err?.stack ? ` | ${err.stack.split('\n').slice(0, 4).join(' <- ')}` : ''}`);
  } catch { /* ignore */ }
}

export function timestampForLog(date = new Date()) { return localTimeKey(date); }
