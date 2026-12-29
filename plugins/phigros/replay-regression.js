'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { parseArgs, isDeepStrictEqual } = require('node:util');
const { createHash } = require('node:crypto');
const { PhigrosReader } = require('./reader');
const { PhigrosCatalog } = require('./catalog');
const { createChartStore } = require('./chart-store');
const { attachChartTimeline } = require('./index');

const modes = ['60', '30-even', '30-odd', '10'];
const visionModes = ['auto', 'legacy', 'opencv', 'opencv-digits', 'opencv-effects'];
const fields = ['perfect', 'good', 'bad', 'miss'];
const epoch = 10000;
const usage = `用法：node plugins/phigros/replay-regression.js [选项]
  --input <file>       单个 JSONL 采集记录或游戏画面 MP4
  --manifest <file>    样本清单（默认 regression-samples.json）
  --sample <id>        只运行指定样本，可重复使用
  --fps <列表>         60,30-even,30-odd,10（默认全部）
  --chart-timeline     开启只读本地谱面时间轴（默认关闭）
  --no-chart-timeline  关闭时间轴
  --compare-timeline   同一输入分别关闭、开启时间轴并比较
  --vision <mode>      auto,legacy,opencv,opencv-digits,opencv-effects
  --compare-vision     同帧比较 legacy 与 opencv，可与时间轴对照组合
  --vision-modes <列表> 指定对照识别器（默认 legacy,opencv）
  --allow-inline-crop  允许 MP4 按清单 crop 在内存中只读裁剪
  --baseline <file>    与已有 JSON 报告比较
  --data-dir <dir>     只读曲库和谱面缓存目录
  --out <file>         保存完整 JSON 报告（禁止写入 data-dir）
  --help               显示用法
清单支持 baseDir、samples，每项包含 id、file、startMs、endMs、notes、
samplingRates、expected、expectedRuns、expectedRestartsMs、annotations。
时间段为 [startMs,endMs)，抽帧以输入的原始 60 FPS 帧序号为基准。
非空 crop 默认拒绝；MP4 可显式使用 --allow-inline-crop 只读内存裁剪。
未知真值标为“待核对”；10 FPS 仅检查容错。报告不代表 WGC 实机性能。
退出码：0 完成且对比通过；1 检测到回归；2 输入或执行错误。`;

function selected(index, mode) {
  if (!modes.includes(mode)) throw new Error('采样模式应为 ' + modes.join(','));
  return mode === '60' || (mode === '30-even' ? index % 2 === 0 :
    mode === '30-odd' ? index % 2 === 1 : index % 6 === 0);
}

function projectOcrByVision(ocr, visionMode = 'auto') {
  if (!visionModes.includes(visionMode)) throw new Error('识别器模式应为 ' + visionModes.join(','));
  return Object.fromEntries(Object.entries(ocr).filter(([key]) => {
    if (!/^opencv/i.test(key) || visionMode === 'auto' || visionMode === 'opencv') return true;
    if (visionMode === 'legacy') return false;
    // Availability and timing fields describe the extractor, not candidates.
    const digits = /^opencv(?:Score|Combo)/i.test(key);
    const effects = /^opencv(?:Red|Bad|Fade|Line|Gold|Cyan|White)/i.test(key);
    return visionMode === 'opencv-digits' ? !effects : !digits;
  }));
}

function bounds(sample) {
  const startMs = sample.startMs ?? 0;
  const endMs = sample.endMs ?? Infinity;
  if (!Number.isFinite(startMs) || startMs < 0 || !(endMs > startMs) ||
      (endMs !== Infinity && !Number.isFinite(endMs))) throw new Error('样本时间段无效');
  return { startMs, endMs };
}

async function* traceFrames(file) {
  const input = fs.createReadStream(file, 'utf8');
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  let lastMs = -1, lastSourceIndex = -1, index = 0;
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const frame = JSON.parse(line.replace(/^\uFEFF/, ''));
      if (!Number.isFinite(frame.timeMs) || frame.timeMs < 0 || frame.timeMs <= lastMs ||
          !frame.ocr || typeof frame.ocr !== 'object' || Array.isArray(frame.ocr)) {
        throw new Error('采集记录需要严格递增的非负 timeMs 和 ocr 对象');
      }
      lastMs = frame.timeMs;
      if (frame.sourceFrameIndex != null && (!Number.isSafeInteger(frame.sourceFrameIndex) || frame.sourceFrameIndex <= lastSourceIndex)) {
        throw new Error('sourceFrameIndex 需要严格递增的非负原始 60 FPS 帧序号');
      }
      lastSourceIndex = frame.sourceFrameIndex ?? index;
      yield { timeMs: frame.timeMs, ocr: frame.ocr, index: frame.sourceFrameIndex ?? index, sampleFps: frame.sampleFps };
      index++;
    }
  } finally { lines.close(); input.destroy(); }
}

async function fingerprint(file) {
  const digest = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}

async function* sampleTrace(file, sample, mode) {
  const { startMs, endMs } = bounds(sample);
  let bucket = -1;
  for await (const frame of traceFrames(file)) {
    if (frame.timeMs < startMs) continue;
    if (frame.timeMs >= endMs) break;
    if (!selected(frame.index, mode)) continue;
    // Cap dense traces at 60 Hz without inventing frames in sparse traces.
    const next = Math.floor(frame.timeMs * 60 / 1000 + 1e-6);
    if (next === bucket) continue;
    bucket = next;
    yield frame;
  }
}

async function* videoFrames(reader, sample, mode, { allowInlineCrop = false } = {}) {
  if (sample.crop != null && !allowInlineCrop) throw new Error('样本尚未裁剪，请先提供游戏客户区副本');
  const video = await reader.worker.call({ cmd: 'open_video', path: sample.file }, 30000);
  if (!video.ok || !(video.durationMs > 0)) throw new Error(video.error || '无法读取视频时长');
  const { startMs, endMs } = bounds(sample);
  for (let index = Math.ceil(startMs * 60 / 1000); index * 1000 / 60 < Math.min(endMs, video.durationMs); index++) {
    if (!selected(index, mode)) continue;
    const timeMs = Math.floor(index * 1000 / 60);
    const opts = reader.analysisOptions(epoch + timeMs);
    const ocr = await reader.worker.call({ cmd: 'analyze_video', timeMs, opts,
      ...(sample.crop != null ? { crop: sample.crop } : {}) }, 30000);
    if (!ocr.ok) throw new Error(`${timeMs} ms 取帧失败：${ocr.error}`);
    yield { index, timeMs, ocr };
  }
}

function localCatalog(dataDir) {
  const catalog = new PhigrosCatalog({ dataDir, runtimeDir: path.join(dataDir, 'runtime'), loadOnly: true });
  return Object.freeze(Object.fromEntries(['matchSong', 'matchByVisualHash', 'matchByFingerprint', 'getCoverUrl']
    .map(name => [name, catalog[name].bind(catalog)])));
}

function counts(value) {
  const result = Array.isArray(value) ? value : value?.pgbm;
  if (value == null) return null;
  if (!Array.isArray(result) || result.length !== 4 || result.some(n => n !== null && (!Number.isSafeInteger(n) || n < 0))) {
    throw new Error('真值需要四项非负整数或 null：[P,G,B,M]');
  }
  return [...result];
}

function deviation(live, truth) {
  const target = counts(truth);
  const unknownFields = [];
  const pgbm = fields.map((name, i) => {
    if (!Number.isFinite(live?.pgbm?.[i]) || !Number.isFinite(target?.[i])) {
      unknownFields.push(name);
      return null;
    }
    return live.pgbm[i] - target[i];
  });
  return { pgbm, unknownFields };
}

function liveValue(frame) {
  return { timeMs: frame.timeMs, score: frame.score, combo: frame.combo, pgbm: [...frame.pgbm],
    source: frame.judgesSource, playStatus: frame.playStatus, judgementSources: judgementSources(frame) };
}

function judgementSources(frame) {
  const sources = Object.fromEntries(fields.map((key, i) => {
    const explicit = frame.judgeSources?.[key] ?? frame.judgementSources?.[key];
    const source = frame.pgbm[i] == null ? 'unknown' : explicit ?? (frame.settlementLocked ? 'confirmed' :
      frame.judgesSource === 'score_delta' ? (i < 2 ? 'calculated' : 'estimated') :
        ['direct', 'calculated', 'confirmed', 'estimated'].includes(frame.judgesSource) ? frame.judgesSource :
          frame.judgesSource === 'live_estimate' ? 'estimated' : 'unknown');
    return [key, source];
  }));
  return { ...sources, ...Object.fromEntries(['chartSynced', 'chartLosses', 'chartLowerBound', 'chartUpperBound']
    .map(key => [key, frame[key] ?? (key === 'chartSynced' ? false : null)])) };
}

function runMetrics(run, frames, sample, endBoundaryMs = run.endMs) {
  let active = false;
  const segments = [];
  const playing = frames.filter(f => f.phase === 'playing' && !f.settlementLocked);
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i];
    if (frame.phase !== 'playing' || frame.settlementLocked) continue;
    if (frame.liveValid !== false && (frame.score > 0 || frame.pgbm.slice(0, 2).some(n => n > 0))) active = true;
    if (!active || frame.pgbm.slice(0, 2).every(Number.isFinite)) continue;
    const endMs = frames[i + 1]?.timeMs ?? endBoundaryMs;
    if (endMs <= frame.timeMs) continue;
    const last = segments.at(-1);
    if (last && last[1] === frame.timeMs) { last[1] = endMs; last[2] = endMs - last[0]; }
    else segments.push([frame.timeMs, endMs, endMs - frame.timeMs]);
  }
  run.pgBlankSegments = segments;
  run.pgBlankMs = segments.reduce((sum, segment) => sum + segment[2], 0);
  run.bmStats = {};
  for (const [name, index] of [['bad', 2], ['miss', 3]]) {
    const known = playing.filter(f => Number.isFinite(f.pgbm[index]));
    const peak = known.reduce((best, f) => best == null || f.pgbm[index] > best.pgbm[index] ? f : best, null);
    const final = run.lastLive?.pgbm[index] ?? null;
    Object.assign(run.bmStats, { [name + 'Peak']: peak?.pgbm[index] ?? null,
      [name + 'Final']: final, [name + 'Rollback']: peak && final != null ? Math.max(0, peak.pgbm[index] - final) : null,
      [name + 'PeakAtMs']: peak?.timeMs ?? null });
  }
  run.judgementSources = run.lastLive?.judgementSources ?? null;
  run.statusDrops = [];
  let protectedFrame = null, drop = null;
  const finishDrop = (recovered, toMs = recovered?.timeMs ?? endBoundaryMs) => {
    run.statusDrops.push({ timeMs: drop.frame.timeMs, fromStatus: drop.before.playStatus,
      toStatus: drop.frame.playStatus, recoveredStatus: recovered?.playStatus ?? null,
      durationMs: toMs - drop.frame.timeMs, recoveryMs: recovered ? toMs - drop.frame.timeMs : null,
      truthStatus: '待核对', minimalReproWindow: [drop.before.timeMs, toMs] });
    drop = null;
  };
  for (const frame of frames) {
    if (frame.settlementLocked || frame.phase === 'result') { if (drop) finishDrop(null, frame.timeMs); break; }
    if (['AP', 'FC'].includes(frame.playStatus)) {
      if (drop && (frame.playStatus === drop.before.playStatus || frame.playStatus === 'AP' || drop.frame.playStatus !== 'FC')) finishDrop(frame);
      if (!drop && protectedFrame?.playStatus === 'AP' && frame.playStatus === 'FC' && !(frame.pgbm[1] > 0)) {
        drop = { before: protectedFrame, frame };
      }
      protectedFrame = frame;
    } else if (protectedFrame && !drop) drop = { before: protectedFrame, frame };
  }
  if (drop) finishDrop(null);
  run.statusDropCount = run.statusDrops.length;
  run.statusDropTotalMs = run.statusDrops.reduce((sum, event) => sum + event.durationMs, 0);
  run.checkpointEvaluations = (sample.checkpoints ?? []).filter(cp => cp.runIndex == null || cp.runIndex === run.runIndex).map(cp => {
    const from = cp.startMs ?? cp.timeMs, to = cp.endMs ?? cp.timeMs;
    if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) throw new Error('checkpoints 需要有效的 timeMs 或 startMs/endMs');
    const inWindow = frames.filter(f => f.timeMs >= from && (from === to ? f.timeMs === to : f.timeMs < to));
    const actual = inWindow.at(-1);
    return { ...cp, observedDescription: cp.observed ?? null, timeMs: cp.timeMs ?? actual?.timeMs ?? from,
      observed: Boolean(actual), frameCount: inWindow.length, actualTimeMs: actual?.timeMs ?? null,
      actualScore: actual?.score ?? null, actualCombo: actual?.combo ?? null, actualPgbm: actual ? [...actual.pgbm] : null,
      actualStatus: actual?.playStatus ?? null, judgementSources: actual ? judgementSources(actual) : null,
      pgBlankInWindowMs: segments.reduce((sum, [a, b]) => sum + Math.max(0, Math.min(b, to) - Math.max(a, from)), 0),
      badPeak: inWindow.reduce((peak, f) => f.pgbm[2] == null ? peak : Math.max(peak ?? 0, f.pgbm[2]), null),
      missPeak: inWindow.reduce((peak, f) => f.pgbm[3] == null ? peak : Math.max(peak ?? 0, f.pgbm[3]), null),
      truthStatus: cp.truthStatus ?? '待核对' };
  });
}

// These are the shortest observed evidence intervals. Stateful reproductions
// must warm the reader from replayStartMs, also included in the report.
function issue(type, run, from, to, extra = {}) {
  return { type, runIndex: run.runIndex, timeMs: to, minimalReproWindow: [from, to],
    replayStartMs: run.startMs, ...extra };
}

function summarizeFrames(frames, sample = {}) {
  const runs = [], restarts = [];
  const runFrames = new Map();
  const anomalies = { goodSpikes: [], statusDrops: [], duplicateJudgements: [], runCountIssues: [] };
  let run, previous, protectedFrame, drop;
  const confirmed = frame => /^(score_delta|direct|confirmed|calculated)$/.test(frame.judgesSource);
  for (const frame of frames) {
    if (!frame.runIndex) continue;
    if (!run || frame.runIndex !== run.runIndex) {
      const prior = run;
      if (prior && drop) prior.pendingDrop = drop;
      run = { runIndex: frame.runIndex, runStartedAt: frame.runStartedAt, startMs: frame.timeMs, endMs: frame.timeMs,
        song: { ...frame.song }, lastLive: null, settlement: null, expected: null, truthStatus: '待核对', restarts: [] };
      runs.push(run);
      runFrames.set(run.runIndex, []);
      if (prior && !prior.settlement && (!prior.song.title || !run.song.title || prior.song.title === run.song.title) &&
          (!prior.song.difficulty || !run.song.difficulty || prior.song.difficulty === run.song.difficulty)) {
        const old = prior.lastLive;
        const event = { timeMs: frame.timeMs, fromRunIndex: prior.runIndex, toRunIndex: run.runIndex,
          oldJudgementsCleared: frame.pgbm.every(n => n === null || n === 0),
          oldMiss: old?.pgbm[3] ?? null, apRestored: frame.playStatus === 'AP',
          chartPreserved: ['title', 'difficulty', 'notes'].every(key => prior.song[key] === run.song[key]) &&
            Boolean(run.song.title && run.song.difficulty && run.song.notes),
          minimalReproWindow: [previous.timeMs, frame.timeMs], replayStartMs: prior.startMs };
        run.restarts.push(event); restarts.push(event);
      }
      protectedFrame = drop = null;
      if (prior && frame.runIndex !== prior.runIndex + 1) anomalies.runCountIssues.push(
        issue('run-index-gap', run, previous.timeMs, frame.timeMs));
      previous = null;
    }
    runFrames.get(run.runIndex).push(frame);
    run.endMs = frame.timeMs;
    for (const key of ['title', 'difficulty', 'notes']) if (frame.song?.[key]) run.song[key] = frame.song[key];
    if (frame.phase === 'playing' && frame.liveValid !== false && !frame.settlementLocked && frame.pgbm.some(Number.isFinite)) {
      run.lastLive = liveValue(frame);
    }
    if (frame.settlementLocked) run.settlement = liveValue(frame);
    if (frame.phase === 'playing') {
      if (previous?.phase === 'playing' && confirmed(previous) && confirmed(frame)) {
        const increase = frame.pgbm[1] - previous.pgbm[1];
        const comboIncrease = frame.combo == null || previous.combo == null ? null : frame.combo - previous.combo;
        if (frame.pgbm[1] != null && previous.pgbm[1] != null && increase >= (sample.goodSpikeThreshold ?? 6)) {
          const event = issue('good-spike', run, previous.timeMs, frame.timeMs, { deltaGood: increase,
            comboIncrease, previousGood: previous.pgbm[1], newGood: frame.pgbm[1], matchedCombo: comboIncrease >= increase });
          anomalies.goodSpikes.push(event);
        }
      }
      for (const event of anomalies.goodSpikes) {
        if (event.runIndex === run.runIndex && event.timeMs < frame.timeMs && confirmed(frame) &&
            frame.pgbm[1] != null && frame.pgbm[1] < event.newGood && event.rollbackMs == null) {
          event.rollbackMs = frame.timeMs;
          event.minimalReproWindow[1] = frame.timeMs;
        }
      }
      if (frame.pgbm.every(Number.isFinite) && run.song.notes && frame.pgbm.reduce((a, b) => a + b, 0) > run.song.notes) {
        if (!anomalies.duplicateJudgements.some(i => i.runIndex === run.runIndex)) {
          anomalies.duplicateJudgements.push(issue('judgements-exceed-chart', run, previous?.timeMs ?? frame.timeMs, frame.timeMs));
        }
      }
      if (previous?.phase === 'playing' && frame.judgementEvidence && previous.judgementEvidence &&
          isDeepStrictEqual(frame.judgementEvidence, previous.judgementEvidence) &&
          Object.values(frame.judgementEvidence).some(marks => marks.length > 0) &&
          frame.score === previous.score && frame.combo === previous.combo &&
          [...frame.pgbm.slice(2), ...previous.pgbm.slice(2)].every(Number.isFinite) &&
          previous.pgbm[2] + previous.pgbm[3] >= Object.values(frame.judgementEvidence).reduce((sum, marks) => sum + marks.length, 0) &&
          frame.pgbm[2] + frame.pgbm[3] > previous.pgbm[2] + previous.pgbm[3]) {
        anomalies.duplicateJudgements.push(issue('repeated-effect-counted-again', run, previous.timeMs, frame.timeMs));
      }
      if (['AP', 'FC'].includes(frame.playStatus)) {
        if (drop) {
          // AP -> PLAYING -> FC may contain a real Good; FC still rules out a break.
          anomalies.statusDrops.push(issue('status-drop', run, drop.before.timeMs, frame.timeMs, {
            timeMs: drop.frame.timeMs, fromStatus: drop.before.playStatus, recoveredStatus: frame.playStatus,
            recoveryMs: frame.timeMs - drop.frame.timeMs }));
          drop = null;
        }
        protectedFrame = frame;
      } else if (frame.playStatus === 'PLAYING' && protectedFrame && !drop) {
        drop = { before: protectedFrame, frame };
      }
    }
    previous = frame;
  }
  if (run && drop) run.pendingDrop = drop;
  anomalies.goodSpikes = anomalies.goodSpikes.filter(event => !event.matchedCombo || event.rollbackMs != null);
  for (const current of runs) {
    const endBoundaryMs = frames.find(frame => frame.timeMs > current.endMs)?.timeMs ??
      (Number.isFinite(sample.endMs) && sample.endMs >= current.endMs ? sample.endMs : current.endMs);
    runMetrics(current, runFrames.get(current.runIndex), sample, endBoundaryMs);
    const counted = runFrames.get(current.runIndex).filter(frame => frame.incSong);
    for (const frame of counted.slice(1)) {
      anomalies.runCountIssues.push(issue('duplicate-run-count', current, counted[0].timeMs, frame.timeMs));
    }
    const expected = sample.expectedRuns?.find(item => item.runIndex === current.runIndex) ??
      (runs.length === 1 ? sample.expected : null);
    current.expected = expected == null ? null : { pgbm: counts(expected) };
    current.truthStatus = current.expected?.pgbm.every(Number.isFinite) ? '已核对' : '待核对';
    current.truthSource = current.expected ? 'independent' : current.settlement ? 'settlement' : 'unknown';
    current.liveVsTruthDelta = deviation(current.lastLive, current.expected ?? current.settlement);
    const noBreak = current.expected?.pgbm && current.expected.pgbm[2] === 0 && current.expected.pgbm[3] === 0;
    if (noBreak && current.pendingDrop) {
      const pending = current.pendingDrop;
      anomalies.statusDrops.push(issue('status-drop-vs-truth', current, pending.before.timeMs, current.endMs,
        { timeMs: pending.frame.timeMs, fromStatus: pending.before.playStatus, recoveryMs: null }));
    }
    delete current.pendingDrop;
  }
  for (const event of restarts) {
    event.apRestored = runFrames.get(event.toRunIndex).some(frame =>
      frame.timeMs <= event.timeMs + (sample.restartRecoveryMs ?? 250) && frame.playStatus === 'AP');
  }
  if (sample.expectedRestartsMs != null) {
    if (!Array.isArray(sample.expectedRestartsMs) || sample.expectedRestartsMs.some(t => !Number.isFinite(t))) {
      throw new Error('expectedRestartsMs 应为时间点数组或 null');
    }
    const used = new Set();
    for (const timeMs of sample.expectedRestartsMs) {
      const index = restarts.findIndex((event, i) => !used.has(i) && Math.abs(event.timeMs - timeMs) <= (sample.restartToleranceMs ?? 250));
      if (index >= 0) used.add(index);
      else {
        const prior = frames.findLast(frame => frame.timeMs <= timeMs && frame.runIndex);
        const next = frames.find(frame => frame.timeMs >= timeMs && frame.runIndex);
        anomalies.runCountIssues.push({ type: 'missing-restart', timeMs, runIndex: prior?.runIndex ?? next?.runIndex ?? null,
          minimalReproWindow: [prior?.timeMs ?? timeMs, next?.timeMs ?? timeMs] });
      }
    }
    restarts.forEach((event, i) => {
      if (!used.has(i)) anomalies.runCountIssues.push({ ...event, type: 'unexpected-restart', runIndex: event.toRunIndex });
    });
  }
  for (const event of restarts) if (!event.oldJudgementsCleared || !event.apRestored || !event.chartPreserved) {
    anomalies.runCountIssues.push({ ...event, type: 'restart-state', runIndex: event.toRunIndex });
  }
  const summary = { pgBlankMs: runs.reduce((sum, current) => sum + current.pgBlankMs, 0),
    pgBlankSegments: runs.flatMap(current => current.pgBlankSegments.map(segment => ({ runIndex: current.runIndex, segment }))),
    statusDropCount: runs.reduce((sum, current) => sum + current.statusDropCount, 0),
    statusDropTotalMs: runs.reduce((sum, current) => sum + current.statusDropTotalMs, 0),
    statusDrops: runs.flatMap(current => current.statusDrops.map(event => ({ runIndex: current.runIndex, ...event }))),
    bmStats: runs.map(current => ({ runIndex: current.runIndex, ...current.bmStats })),
    judgementSources: runs.map(current => ({ runIndex: current.runIndex, ...current.judgementSources })),
    checkpointEvaluations: runs.flatMap(current => current.checkpointEvaluations.map(cp => ({ runIndex: current.runIndex, ...cp }))) };
  return { runs, restarts, anomalies, summary, minimalReproWindow: Object.entries(anomalies).flatMap(([kind, list]) =>
    list.map(event => ({ kind, runIndex: event.runIndex, timeMs: event.timeMs, window: event.minimalReproWindow,
      replayStartMs: event.replayStartMs ?? sample.startMs ?? 0 }))) };
}

async function replaySample(sample, { mode = '60', dataDir = path.resolve(__dirname, '../../data'),
  chartTimeline = false, visionMode = 'auto', allowInlineCrop = false,
  readerFactory = options => new PhigrosReader(options) } = {}) {
  selected(0, mode); bounds(sample);
  projectOcrByVision({}, visionMode);
  const ext = path.extname(sample.file).toLowerCase();
  if (!['.jsonl', '.mp4'].includes(ext)) throw new Error('输入必须为 JSONL 或 MP4');
  if (sample.crop != null && !(allowInlineCrop && ext === '.mp4')) {
    throw new Error('样本 ' + sample.id + ' 尚未裁剪，请提供游戏客户区副本并将 crop 置为 null');
  }
  if (sample.notes != null && (!Number.isInteger(sample.notes) || sample.notes < 50 || sample.notes > 4500)) {
    throw new Error('样本 notes 应为 50 至 4500 的整数或 null');
  }
  const frames = [];
  let latest = null, emitted = false, runIndex = 0, priorRun = null, resultOnlyStart = null;
  const catalog = localCatalog(dataDir);
  const inputSha256 = sample.inputSha256 ?? await fingerprint(sample.file);
  const reader = readerFactory({ runtimeDir: path.join(dataDir, 'runtime'), catalog, fixedTotalNotes: sample.notes ?? 0, visionMode,
    onStateUpdate: update => { latest = update; emitted = true; },
    onRhythmTick: update => { latest = update; emitted = true; } });
  try {
    // Only expose the lookup capability: replay cannot call import or download.
    if (chartTimeline) {
      const store = createChartStore({ dataDir, catalog });
      attachChartTimeline(reader, Object.freeze({ matchTimeline: store.matchTimeline }));
    }
    let chartBounds = null;
    if (chartTimeline && typeof reader.getChartPosition === 'function') {
      const lookup = reader.getChartPosition.bind(reader);
      reader.getChartPosition = options => {
        const position = lookup(options);
        chartBounds = position == null ? null : { ...position, observedAt: options.now };
        return position;
      };
    }
    const stream = ext === '.jsonl' ? sampleTrace(sample.file, sample, mode) : videoFrames(reader, sample, mode, { allowInlineCrop });
    for await (const { timeMs, ocr: rawOcr } of stream) {
      const ocr = projectOcrByVision(rawOcr, visionMode);
      emitted = false;
      reader._processAnalysis(ocr, epoch + timeMs);
      const started = reader.runStartedAt;
      if (!started && reader.phase === 'result') resultOnlyStart ??= epoch + timeMs;
      else if (reader.phase !== 'result') resultOnlyStart = null;
      const identity = started || resultOnlyStart;
      if (identity && identity !== priorRun) { runIndex++; priorRun = identity; }
      const update = latest ?? {};
      frames.push({ timeMs, runIndex: identity ? runIndex : 0, runStartedAt: started || null,
        phase: reader.phase, playStatus: update.playStatus ?? null, score: update.score ?? null, combo: update.combo ?? null,
        liveValid: emitted && update.phase === 'playing', incSong: emitted && Boolean(update.incSong),
        pgbm: fields.map(key => update[key] ?? null), judgesSource: update.judgesSource ?? 'unknown',
        judgeSources: update.judgeSources ?? update.judgementSources ?? Object.fromEntries((update.judgements ?? []).map(j => [j.id, j.source])),
        chartSynced: reader.chartSync?.synced ?? false, chartLosses: reader.chartPosition?.losses ?? null,
        chartLowerBound: reader.chartBounds?.lower ?? reader.chartPosition?.lowerBound ??
          (chartBounds?.observedAt === epoch + timeMs ? chartBounds.lowerBound : null) ?? null,
        chartUpperBound: reader.chartBounds?.upper ?? reader.chartPosition?.upperBound ??
          (chartBounds?.observedAt === epoch + timeMs ? chartBounds.upperBound : null) ?? null,
        judgementEvidence: Object.fromEntries(['badMarks', 'fadeMarks'].map(key => [key,
          Array.isArray(ocr[key]) ? ocr[key].filter(point => Array.isArray(point) && point.every(Number.isFinite)) : []])),
        settlementLocked: Boolean(reader.settlementLocked),
        song: { title: reader.lockedTitle || null, difficulty: reader.lockedDiff || null, notes: reader.lockedTotalNotes || null } });
    }
    if (!frames.length) throw new Error('输入时间段没有可分析的帧');
    return { sampleId: sample.id ?? path.basename(sample.file), mode, chartTimeline, visionMode,
      input: { file: sample.file, sha256: inputSha256, startMs: sample.startMs ?? 0, endMs: sample.endMs ?? null, crop: sample.crop ?? null },
      annotations: sample.annotations ?? [], frameCount: frames.length, frames, ...summarizeFrames(frames, sample) };
  } finally { reader.stop(); }
}

function reportKey(result) {
  const key = [result.sampleId, result.mode, result.chartTimeline];
  if (result.visionMode && result.visionMode !== 'auto') key.push(result.visionMode);
  return key.join('|');
}
function compareReports(baselineReport, candidateReport) {
  if (!Array.isArray(baselineReport.results) || !baselineReport.results.length || !Array.isArray(candidateReport.results)) {
    throw new Error('基线和候选报告需要非空 results 基线数组');
  }
  for (const report of [baselineReport, candidateReport]) {
    if (new Set(report.results.map(reportKey)).size !== report.results.length) throw new Error('报告包含重复样本/采样率/时间轴组合');
  }
  const regressions = [], unresolvedAnnotations = [], comparisons = [];
  const index = new Map((candidateReport.results ?? []).map(result => [reportKey(result), result]));
  for (const before of baselineReport.results ?? []) {
    const key = reportKey(before);
    const after = index.get(key);
    const add = (type, detail) => regressions.push({ key, type, ...detail });
    if (!after) { add('missing-sample', {}); continue; }
    index.delete(key);
    if (before.input && !isDeepStrictEqual(before.input, after.input)) add('input-changed', {});
    const runChanges = [];
    if (before.runs.length !== after.runs.length) add('run-count', { before: before.runs.length, after: after.runs.length });
    if (!isDeepStrictEqual(before.restarts.map(r => [r.timeMs, r.fromRunIndex, r.toRunIndex]),
      after.restarts.map(r => [r.timeMs, r.fromRunIndex, r.toRunIndex]))) add('restart-consistency', {});
    for (const old of before.runs) {
      const current = after.runs.find(run => run.runIndex === old.runIndex);
      if (!current) continue;
      if (!isDeepStrictEqual(old.expected, current.expected)) add('truth-changed', { runIndex: old.runIndex });
      if (old.runStartedAt !== current.runStartedAt) add('run-start-changed', { runIndex: old.runIndex });
      const delta = { runIndex: old.runIndex, before: old.liveVsTruthDelta, after: current.liveVsTruthDelta };
      runChanges.push(delta);
      if (!isDeepStrictEqual(old.song, current.song)) add('song-identity', { runIndex: old.runIndex });
      for (let i = 0; i < 4; i++) {
        const a = old.liveVsTruthDelta.pgbm[i], b = current.liveVsTruthDelta.pgbm[i];
        if (Number.isFinite(a) && (!Number.isFinite(b) || Math.abs(b) > Math.abs(a))) {
          add('truth-delta', { runIndex: old.runIndex, field: fields[i], before: a, after: b });
        }
      }
      if (old.settlement && !isDeepStrictEqual(old.settlement.pgbm, current.settlement?.pgbm)) {
        add('settlement-changed', { runIndex: old.runIndex, before: old.settlement, after: current.settlement });
      }
      for (const metric of ['pgBlankMs']) {
        if (Number.isFinite(old[metric]) && current[metric] > old[metric]) {
          add('worse-' + metric, { runIndex: old.runIndex, before: old[metric], after: current[metric] });
        }
      }
      for (const metric of ['badRollback', 'missRollback']) {
        if (Number.isFinite(old.bmStats?.[metric]) && current.bmStats?.[metric] > old.bmStats[metric]) {
          add('worse-' + metric, { runIndex: old.runIndex, before: old.bmStats[metric], after: current.bmStats[metric] });
        }
      }
    }
    for (const kind of Object.keys(before.anomalies)) {
      const available = [...before.anomalies[kind]];
      for (const event of after.anomalies[kind]) {
        const i = available.findIndex(old => old.runIndex === event.runIndex && old.type === event.type && old.timeMs === event.timeMs);
        if (i < 0) { add('new-' + kind, { event }); continue; }
        const old = available.splice(i, 1)[0];
        if ((event.deltaGood ?? 0) > (old.deltaGood ?? 0) ||
            (old.recoveryMs != null && (event.recoveryMs == null || event.recoveryMs > old.recoveryMs))) {
          add('worse-' + kind, { before: old, after: event });
        }
      }
    }
    for (const annotation of before.annotations ?? []) {
      if (!Object.hasOwn(after.anomalies, annotation.kind)) throw new Error('未知标注异常类型：' + annotation.kind);
      const window = annotation.window ?? [-Infinity, Infinity];
      if (after.anomalies[annotation.kind].some(event => event.timeMs >= window[0] && event.timeMs <= window[1] &&
          (annotation.runIndex == null || annotation.runIndex === event.runIndex))) {
        unresolvedAnnotations.push({ key, annotation });
      }
    }
    comparisons.push({ key, runChanges, beforeCounts: Object.fromEntries(Object.entries(before.anomalies).map(([k, v]) => [k, v.length])),
      afterCounts: Object.fromEntries(Object.entries(after.anomalies).map(([k, v]) => [k, v.length])) });
  }
  for (const result of index.values()) {
    for (const [kind, list] of Object.entries(result.anomalies)) for (const event of list) {
      regressions.push({ key: reportKey(result), type: 'new-' + kind, event });
    }
  }
  return { passed: regressions.length === 0 && unresolvedAnnotations.length === 0, regressions, unresolvedAnnotations, comparisons };
}

async function runRegression(samples, options = {}) {
  if (!samples.length || new Set(samples.map(s => s.id)).size !== samples.length) throw new Error('样本清单为空或 ID 重复');
  const report = { schemaVersion: 1, timing: 'input-sampling-only',
    reproWindowMeaning: '最短观测证据区间；状态复现须从 replayStartMs 预热', results: [] };
  const requestedVision = options.visionModes ?? (options.compareVision ? ['legacy', 'opencv'] : [options.visionMode ?? 'auto']);
  if (!Array.isArray(requestedVision) || !requestedVision.length || new Set(requestedVision).size !== requestedVision.length ||
      requestedVision.some(mode => !visionModes.includes(mode))) throw new Error('visionModes 需要不重复的 ' + visionModes.join(','));
  if (options.compareVision && requestedVision.length < 2) throw new Error('识别器对照至少需要两个模式');
  for (const sample of samples) {
    const inputSha256 = await fingerprint(sample.file);
    for (const mode of options.fps ?? sample.samplingRates ?? modes) {
      for (const visionMode of requestedVision) {
        for (const chartTimeline of options.compareTimeline ? [false, true] : [options.chartTimeline ?? false]) {
          report.results.push(await replaySample({ ...sample, inputSha256 }, { ...options, mode, chartTimeline, visionMode }));
        }
      }
    }
  }
  if (options.compareTimeline) {
    const before = report.results.filter(r => !r.chartTimeline);
    const after = report.results.filter(r => r.chartTimeline).map(r => ({ ...r, chartTimeline: false }));
    report.timelineComparison = compareReports({ results: before }, { results: after });
  }
  if (options.compareVision) {
    const before = report.results.filter(r => r.visionMode === requestedVision[0]);
    report.visionComparisons = requestedVision.slice(1).map(visionMode => ({ fromVision: requestedVision[0], toVision: visionMode,
      ...compareReports({ results: before }, { results: report.results.filter(r => r.visionMode === visionMode)
        .map(r => ({ ...r, visionMode: requestedVision[0] })) }) }));
    report.visionComparison = report.visionComparisons[0];
  }
  report.summary = report.results.map(r => ({ sampleId: r.sampleId, mode: r.mode, chartTimeline: r.chartTimeline,
    visionMode: r.visionMode, ...r.summary }));
  return report;
}

function inside(file, directory) {
  const relative = path.relative(directory, file);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

function loadSamples(file) {
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  const baseDir = path.resolve(path.dirname(file), manifest.baseDir ?? '.');
  if (!Array.isArray(manifest.samples)) throw new Error('清单需要 samples 数组');
  return manifest.samples.map(sample => ({ ...sample, file: path.resolve(baseDir, sample.file) }));
}

async function main(args = process.argv.slice(2)) {
  const { values } = parseArgs({ args, allowNegative: true, options: {
    help: { type: 'boolean' }, input: { type: 'string' }, manifest: { type: 'string' },
    sample: { type: 'string', multiple: true }, fps: { type: 'string' }, baseline: { type: 'string' },
    'chart-timeline': { type: 'boolean' }, 'compare-timeline': { type: 'boolean' },
    vision: { type: 'string' }, 'compare-vision': { type: 'boolean' }, 'vision-modes': { type: 'string' },
    'allow-inline-crop': { type: 'boolean' },
    'data-dir': { type: 'string' }, out: { type: 'string' }
  } });
  if (values.help) { console.log(usage); return 0; }
  if (values.input && values.manifest) throw new Error('--input 与 --manifest 只能选择一种');
  const samples = values.input ? [{ id: path.basename(values.input), file: path.resolve(values.input) }] :
    loadSamples(path.resolve(values.manifest ?? path.join(__dirname, 'regression-samples.json')));
  const requested = values.sample;
  if (requested?.some(id => !samples.some(s => s.id === id))) throw new Error('清单中不存在指定样本');
  const chosen = requested ? samples.filter(s => requested.includes(s.id)) : samples;
  const fps = values.fps?.split(',');
  if (fps && (!fps.length || fps.some(mode => !modes.includes(mode)) || new Set(fps).size !== fps.length)) {
    throw new Error('--fps 需要不重复的 ' + modes.join(','));
  }
  const dataDir = path.resolve(values['data-dir'] ?? path.join(__dirname, '../../data'));
  const out = values.out && path.resolve(values.out);
  // Resolve an existing output parent's junctions as well as lexical paths.
  if (out) {
    const parent = fs.realpathSync(path.dirname(out));
    const realOut = fs.existsSync(out) ? fs.realpathSync(out) : path.join(parent, path.basename(out));
    const realData = fs.existsSync(dataDir) ? fs.realpathSync(dataDir) : dataDir;
    const projectData = path.resolve(__dirname, '../../data');
    if ([out, realOut].some(file => inside(file, dataDir) || inside(file, realData) || inside(file, projectData)) ||
        chosen.some(s => fs.realpathSync(s.file) === realOut) ||
        [values.manifest, values.baseline].filter(Boolean).some(file => fs.realpathSync(file) === realOut)) {
      throw new Error('--out 不得覆盖输入、基线或只读 data-dir');
    }
  }
  const report = await runRegression(chosen, { fps, dataDir, chartTimeline: values['chart-timeline'],
    compareTimeline: values['compare-timeline'], visionMode: values.vision, compareVision: values['compare-vision'],
    visionModes: values['vision-modes']?.split(','), allowInlineCrop: values['allow-inline-crop'] });
  if (values.baseline) report.baselineComparison = compareReports(JSON.parse(fs.readFileSync(values.baseline, 'utf8')), report);
  const json = JSON.stringify(report, null, 2) + '\n';
  if (out) fs.writeFileSync(out, json);
  else process.stdout.write(json);
  return [report.baselineComparison, report.timelineComparison, ...(report.visionComparisons ?? [])].some(c => c && !c.passed) ? 1 : 0;
}

module.exports = { modes, visionModes, selected, projectOcrByVision, traceFrames, sampleTrace, videoFrames, summarizeFrames, deviation,
  replaySample, runRegression, compareReports, reportKey, loadSamples, main };
if (require.main === module) main().then(code => { process.exitCode = code; }).catch(error => {
  console.error(error.message); process.exitCode = 2;
});
