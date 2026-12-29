'use strict';
const path = require('node:path');
const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { PhigrosReader } = require('./reader');
const { PhigrosCatalog } = require('./catalog');
const { createChartStore } = require('./chart-store');
const { ChartTimelineSync } = require('./chart-timeline');

// Shared by live capture and read-only replay. Cache misses are also scoped
// to the current song lock so a missing file never causes per-frame I/O.
function attachChartTimeline(reader, chartStore, enabled = true) {
  const sync = new ChartTimelineSync();
  let lookup;
  function position(frame) {
    const { song, songId, title, difficulty, totalNotes, runStartedAt, gameVersion } = frame;
    if (lookup?.song !== song || lookup.difficulty !== difficulty || lookup.totalNotes !== totalNotes ||
        lookup.gameVersion !== gameVersion || (lookup.runStartedAt !== runStartedAt && !sync.timeline)) {
      lookup = { song, difficulty, totalNotes, runStartedAt, gameVersion };
      sync.resetRun({ runStartedAt });
      const chart = chartStore.matchTimeline({ songId, title, difficulty, totalNotes, gameVersion });
      if (chart) sync.loadChart({ ...chart, song });
    }
    sync.observe(frame);
    return sync.getPosition(frame);
  }
  reader.setChartTimelineEnabled = value => {
    if (reader.chartTimelineEnabled === value) return;
    reader.chartTimelineEnabled = value;
    lookup = null;
    sync.resetRun();
    reader._clearChartPending();
    reader.breakTracker.notes.clearChart();
    if (!value && !reader.settlementLocked) reader.chartPosition = null;
    reader.chartSync = value ? sync : null;
    reader.getChartPosition = value ? position : undefined;
  };
  reader.setChartTimelineEnabled(enabled);
}

function judgement(reader, update, id) {
  const value = update[id] ?? null;
  let source = 'estimated';
  if (value === null) source = 'unknown';
  else if (reader.settlementLocked) source = 'confirmed';
  else if (update.judgesSource === 'direct') source = 'direct';
  else if (update.judgesSource === 'score_delta' && ['perfect', 'good'].includes(id)) source = 'calculated';
  return { id, value, source };
}

function createPlugin({ dataDir, manifest }) {
  const runtimeDir = path.join(dataDir, 'runtime');
  const catalog = new PhigrosCatalog({ dataDir, runtimeDir });
  const chartStore = createChartStore({ dataDir, catalog });
  const { getStatus, startDownload, cancelDownload, importLocal } = chartStore;
  const charts = { getStatus, startDownload, cancelDownload, importLocal };
  const listings = new Set();
  async function sources(type, obs = {}) {
    const reader = new PhigrosReader({ runtimeDir });
    listings.add(reader);
    try {
      const items = type === 'wgc' ? await reader.listWindows() :
        await reader.listObsSources(obs.obsUrl, obs.obsPassword);
      return items.map(item => ({ type, ...item }));
    } finally {
      listings.delete(reader);
      reader.stop();
    }
  }

  function coverUrl(song, cached) {
    if (!song?.id || !cached) return null;
    return '/api/v1/catalog/cover/' + encodeURIComponent(song.id);
  }

  async function cover(id) {
    const file = catalog.coverPath(catalog.byId.get(id));
    if (!file) return null;
    try { return await fs.readFile(file); }
    catch { return null; }
  }

  async function sync() {
    let error = null;
    try { await catalog.syncOnlineCatalog(); }
    catch (cause) {
      error = cause.code === 'CATALOG_WRITE' ? '曲库保存失败，请检查数据目录的可写权限' :
        '无法获取有效的在线曲库，请检查网络后重试';
    }
    return { ok: !error, count: catalog.entries.length, syncedAt: catalog.lastSyncAt || null, error };
  }

  function search(q, difficulty) {
    const query = q.trim().toLowerCase();
    const diff = difficulty.toUpperCase();
    return catalog.entries.filter(song =>
      (!diff || Object.hasOwn(song.levels, diff) || Object.hasOwn(song.notes, diff)) &&
      [song.title, ...song.aliases].some(title => String(title).toLowerCase().includes(query))
    ).map(song => {
      const { id, title, composer, bpm, durationSec, notes, levels, constants } = song;
      return { id, title, composer, bpm, durationSec, notes, levels, constants, coverUrl: coverUrl(song, catalog.coverPath(song)) };
    });
  }

  function session({ publish, connection, idle, timing, fixedTotalNotes, chartTimelineEnabled, preview, resetPreview, visionMode }) {
    let runId;
    let locked = false;
    const reader = new PhigrosReader({ runtimeDir, catalog, fixedTotalNotes, visionMode, onStateUpdate(update) {
      if (!reader.running || locked) return;
      runId ??= randomUUID();
      locked = reader.settlementLocked;
      publish({
        runId, phase: update.phase, status: update.playStatus,
        elapsedMs: reader.runStartedAt ? Math.max(0, reader.frameTime - reader.runStartedAt) : null,
        song: {
          title: update.title || null, difficulty: reader.lockedDiff || null,
          level: reader.lockedLevelNum || null, notes: reader.lockedTotalNotes || null,
          bpm: reader.lockedEntry?.bpm || null,
          durationSec: reader.lockedEntry?.durationSec || null,
          // The reader checked the cached file when it locked or enriched the song.
          coverUrl: coverUrl(reader.lockedEntry, update.coverUrl)
        },
        score: update.score, combo: update.combo, accuracy: update.acc,
        maxCombo: update.phase === 'result' ? update.combo : reader.maxCombo,
        progress: update.progressRatio,
        judgements: manifest.judgements.map(({ id }) => judgement(reader, update, id)),
        extra: { settlementLocked: locked, judgesConfidence: update.judgesConfidence ?? 0 }
      });
    } });
    attachChartTimeline(reader, chartStore, chartTimelineEnabled !== false);
    reader.onRun = () => {
      runId = randomUUID();
      locked = false;
    };
    reader.onIdle = idle;
    reader.onTiming = timing;
    reader.onPreview = preview;
    reader.onPreviewReset = resetPreview;
    reader.onConnection = connection;
    return reader;
  }
  return { manifest, sources, search, cover, sync, charts, session, summary: () => catalog.getSummary(),
    clearCovers: () => catalog.clearCoverCache(),
    reloadCatalog: () => catalog._loadLocal(),
    close() {
      chartStore.close();
      for (const reader of listings) reader.stop();
    }
  };
}
module.exports = { createPlugin, attachChartTimeline };
