'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { parseArgs } = require('node:util');
const { PhigrosReader } = require('./reader');
const { PhigrosCatalog } = require('./catalog');
const { createChartStore } = require('./chart-store');
const { attachChartTimeline } = require('./index');

const usage = `用法  node plugins/phigros/replay.js 录屏.mp4 [--notes 1142] [--fps 30] [--trace 采集.jsonl] [--expect P,G,B,M]
      node plugins/phigros/replay.js 采集.jsonl [--notes 1142] [--expect P,G,B,M]
输入为单曲游戏画面或已保存的采集记录。--notes 指定物量，--expect 仅用于核对结果。
--chart-timeline 启用本地时间轴，--no-chart-timeline 关闭（默认）。--data-dir 指定只读曲库及谱面缓存目录。`;
const startTime = 10000; // Match wall-clock based initial OCR polling intervals.

function localCatalog(dataDir, runtimeDir) {
  const catalog = new PhigrosCatalog({ dataDir, runtimeDir, loadOnly: true });
  // Expose only lookups. Replays must never learn covers or write chart data.
  return {
    matchSong: catalog.matchSong.bind(catalog),
    matchByVisualHash: catalog.matchByVisualHash.bind(catalog),
    matchByFingerprint: catalog.matchByFingerprint.bind(catalog),
    getCoverUrl: catalog.getCoverUrl.bind(catalog)
  };
}

async function* videoFrames(reader, file, fps) {
  const video = await reader.worker.call({ cmd: 'open_video', path: file }, 30000);
  if (!video.ok || !(video.durationMs > 0)) throw new Error(video.error || '无法读取视频时长');
  for (let i = 0; i * 1000 / fps < video.durationMs; i++) {
    const timeMs = Math.floor(i * 1000 / fps);
    const opts = reader.analysisOptions(startTime + timeMs);
    const ocr = await reader.worker.call({ cmd: 'analyze_video', timeMs, opts }, 30000);
    if (!ocr.ok) throw new Error(`${timeMs} ms 取帧失败  ${ocr.error}`);
    yield { timeMs, ocr };
  }
}

async function* traceFrames(file) {
  const lines = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
  let lastMs = -1;
  for await (const line of lines) {
    if (!line.trim()) continue;
    const { timeMs, ocr } = JSON.parse(line);
    if (!Number.isFinite(timeMs) || timeMs < 0 || timeMs < lastMs || !ocr || typeof ocr !== 'object') {
      throw new Error('采集记录需要按时间排列的 timeMs 和 ocr 字段');
    }
    lastMs = timeMs;
    yield { timeMs, ocr };
  }
}

function snapshot(update, timeMs) {
  return {
    timeMs, score: update.score, combo: update.combo,
    pgbm: [update.perfect, update.good, update.bad, update.miss], source: update.judgesSource
  };
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, allowNegative: true, options: {
    'chart-timeline': { type: 'boolean', default: false }, 'data-dir': { type: 'string' },
    fps: { type: 'string', default: '30' }, notes: { type: 'string' },
    expect: { type: 'string' }, trace: { type: 'string' }, help: { type: 'boolean' }
  } });
  if (values.help) return console.log(usage);
  if (positionals.length !== 1) throw new Error(usage);
  const file = path.resolve(positionals[0]);
  if (!fs.statSync(file).isFile()) throw new Error('请输入视频或采集记录文件');
  const fps = Number(values.fps);
  const notes = Number(values.notes ?? 0);
  if (!Number.isInteger(fps) || fps < 1 || fps > 60) throw new Error('--fps 应为 1 至 60 的整数');
  if (values.notes !== undefined && (!Number.isInteger(notes) || notes < 50 || notes > 4500)) {
    throw new Error('--notes 应为 50 至 4500 的整数');
  }
  if (values.expect !== undefined && !/^\d+(,\d+){3}$/.test(values.expect)) {
    throw new Error('--expect 需要以逗号分隔的 P,G,B,M 四项整数');
  }
  const expected = values.expect?.split(',').map(Number);
  const inputTrace = path.extname(file).toLowerCase() === '.jsonl';
  const dataDir = path.resolve(values['data-dir'] ?? path.resolve(__dirname, '../../data'));
  const runtimeDir = path.join(dataDir, 'runtime');
  const enabled = values['chart-timeline'];
  const catalog = !notes || enabled ? localCatalog(dataDir, runtimeDir) : null;
  let frames = 0, timeMs = 0, live = null, result = null;
  const reader = new PhigrosReader({
    runtimeDir, fixedTotalNotes: notes, catalog,
    onStateUpdate(update) {
      if (update.phase === 'playing') {
        live = snapshot(update, timeMs);
        result = null;
      } else if (reader.settlementLocked) {
        result = snapshot(update, timeMs);
      }
    }
  });
  if (enabled) attachChartTimeline(reader, createChartStore({ dataDir, catalog }));
  const trace = values.trace ? fs.openSync(values.trace, 'wx') : null;
  try {
    const stream = inputTrace ? traceFrames(file) : videoFrames(reader, file, fps);
    for await (const frame of stream) {
      timeMs = frame.timeMs;
      reader._processAnalysis(frame.ocr, startTime + timeMs);
      frames++;
      if (trace !== null) {
        const sync = reader.chartSync;
        const record = { ...frame, notes: reader.lockedTotalNotes, phase: reader.phase, live, result,
          runStartedAt: reader.runStartedAt, playStatus: reader.status.lastRaw?.playStatus,
          chart: sync ? { key: sync.timeline?.key ?? null, synced: sync.synced, chartTimeMs: sync.chartTimeMs,
            losses: reader.chartPosition?.losses ?? 0 } : null };
        fs.writeSync(trace, JSON.stringify(record) + '\n');
      }
    }
    if (!frames) throw new Error('输入没有可分析的帧');
    const liveDelta = live?.source && result ? live.pgbm.slice(0, 2).map((n, i) => n - result.pgbm[i]) : null;
    const report = { frames, notes: reader.lockedTotalNotes, live, result, liveDelta };
    if (expected) {
      report.expected = expected;
      report.match = Boolean(result && expected.every((n, i) => n === result.pgbm[i]));
      if (!report.match) process.exitCode = 1;
    }
    console.log(JSON.stringify(report, null, 2));
    if (!live && !result) process.exitCode = 1;
  } finally {
    reader.stop();
    if (trace !== null) fs.closeSync(trace);
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
