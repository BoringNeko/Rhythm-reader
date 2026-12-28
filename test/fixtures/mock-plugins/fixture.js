'use strict';
const { randomUUID } = require('node:crypto');

const examples = {
  'mock-3': { status: 'PM', values: [420, 0, null] },
  'mock-5': { status: 'FC', values: [411, 9, 0, null, 0], estimate: 'great' },
  'mock-6': { status: 'PFC', values: [420, 0, 0, 0, 0, 0] }
};

function createPlugin({ manifest }) {
  const sample = examples[manifest.id];
  const defaultSource = { type: 'wgc', hwnd: 1000 + sample.values.length, title: manifest.name };
  function session({ publish, connection, fixedTotalNotes }) {
    const status = { connected: false, reconnects: 0 };
    return {
      status, fixedTotalNotes, config: {},
      start(config) {
        this.config = config;
        status.connected = true;
        status.capMethod = 'wgc';
        publish({
          runId: randomUUID(), phase: 'playing', status: sample.status,
          song: { title: 'Midnight Signals', difficulty: 'EX', level: 12, notes: 1000, bpm: '160', durationSec: 120 },
          elapsedMs: 50400, progress: 0.42, score: 420000, combo: 420, maxCombo: 420,
          judgements: manifest.judgements.map(({ id }, index) => {
            const value = sample.values[index];
            let source = id === sample.estimate ? 'estimated' : 'direct';
            if (value === null) source = 'unknown';
            return { id, value, source };
          })
        });
      },
      getStatus() { return { ...status, config: this.config }; },
      setTargetFps(fps) { this.config.targetFps = fps; },
      reconnect() {
        if (!status.connected) return;
        status.reconnects++;
        connection();
      },
      stop() { status.connected = false; }
    };
  }
  return {
    manifest, defaultSource, session,
    sources(type) { return type === 'wgc' ? [{ ...defaultSource, width: 1920, height: 1080 }] : []; },
    search() { return []; },
    cover() { return null; },
    sync() { return { ok: true, count: 0, syncedAt: null, error: null }; },
    close() {}
  };
}
module.exports = { createPlugin };
