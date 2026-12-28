'use strict';
const fs = require('node:fs');
const path = require('node:path');

const maxDays = 7;
const maxBytes = 50 * 1024 * 1024;

function day(date) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}

function createLogger(dataDir) {
  const logDir = path.join(dataDir, 'logs');
  const entries = [];
  let currentDay;
  let bytes = 0;

  function prune(now, incoming) {
    fs.mkdirSync(logDir, { recursive: true });
    const oldest = new Date(now);
    oldest.setDate(oldest.getDate() - maxDays + 1);
    const cutoff = 'service-' + day(oldest) + '.log';
    const files = fs.readdirSync(logDir, { withFileTypes: true })
      .filter(file => file.isFile() && /^service-\d{4}-\d{2}-\d{2}\.log$/.test(file.name))
      .map(file => file.name).sort();
    bytes = 0;
    let overLimit = false;
    for (const name of files.reverse()) {
      const file = path.join(logDir, name);
      const size = fs.statSync(file).size;
      overLimit ||= bytes + size + incoming > maxBytes;
      if (name < cutoff || overLimit) fs.unlinkSync(file);
      else bytes += size;
    }
    currentDay = day(now);
  }

  // Callers supply fixed event descriptions only, never request bodies,
  // upstream error messages, source names or connection options.
  function log(level, message) {
    const now = new Date();
    const entry = { timestamp: now.getTime(), level, message };
    entries.push(entry);
    if (entries.length > 200) entries.shift();
    try {
      const line = Buffer.from(JSON.stringify(entry) + '\n');
      if (currentDay !== day(now) || bytes + line.length > maxBytes) prune(now, line.length);
      fs.appendFileSync(path.join(logDir, 'service-' + currentDay + '.log'), line);
      bytes += line.length;
    } catch {
      // Keep diagnostics available in memory on a full or read-only disk.
      currentDay = null;
    }
  }
  return { log, read: () => ({ logDir, maxDays, maxBytes, entries: entries.slice() }) };
}

module.exports = { createLogger, maxDays, maxBytes };
