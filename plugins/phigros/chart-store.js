'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash, hash } = require('node:crypto');
const { setImmediate: yieldToIO } = require('node:timers/promises');
const { writeAtomic } = require('../../service/src/config');
const { parsePhigrosChart } = require('./chart-parser');

const repo = '7aGiven/Phigros_Resource';
const branch = 'chart';
const difficulties = ['EZ', 'HD', 'IN', 'AT', 'SP'];

function invalid(message) {
  throw Object.assign(new Error(message), { status: 400 });
}

function identity(directory, difficulty, variant) {
  const parts = /^([^/\\#\x00-\x1f]+?)(?:\.(\d+))?$/.exec(directory);
  if (!parts || !difficulties.includes(difficulty)) return null;
  const songId = parts[1];
  if (!songId.trim() || songId === '.' || songId === '..') return null;
  variant = String(variant ?? parts[2] ?? '0');
  if (!/^\d+$/.test(variant)) return null;
  return { songId, variant, difficulty, key: [songId, variant, difficulty].join('#') };
}

function manifestItem(item) {
  if (!item.path && !item.songId) return null;
  const location = item.path ?? (item.songId + '.' + (item.variant ?? '0') + '/' + item.difficulty + '.json');
  const parts = /^([^/]+)\/([A-Z]+)\.json$/.exec(location);
  const id = parts && identity(parts[1], parts[2]);
  if (!id) return null;
  const size = Number.isSafeInteger(item.size) && item.size >= 0 ? item.size : 0;
  return { ...id, path: location, size, md5: item.md5?.toLowerCase(), sha256: item.sha256?.toLowerCase(),
    blobSha: item.blobSha ?? item.sha };
}

function normalizeManifest(raw) {
  if (!raw?.commit || typeof raw.commit !== 'string' || !Array.isArray(raw.items)) throw new Error('谱面清单缺少版本或文件列表');
  const items = raw.items.map(manifestItem).filter(Boolean);
  if (!items.length || new Set(items.map(item => item.key)).size !== items.length) throw new Error('谱面清单为空或含重复条目');
  return { repo, branch, commit: raw.commit, gameVersion: raw.gameVersion ?? null, fetchedAt: raw.fetchedAt ?? Date.now(), items };
}

async function loadRemoteManifest({ fetchImpl, signal }) {
  const api = 'https://api.github.com/repos/' + repo;
  async function json(url, timeout = 15000) {
    const response = await fetchImpl(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]) });
    if (!response.ok) throw new Error('谱面清单请求失败 HTTP ' + response.status);
    return response.json();
  }
  const head = await json(api + '/commits/' + branch);
  if (!head.sha) throw new Error('无法获取谱面版本');
  const [tree, info] = await Promise.all([
    json(api + '/git/trees/' + head.sha + '?recursive=1'),
    json('https://raw.githubusercontent.com/Dehou23333-awa/PhiResources/HEAD/Chart_info.json', 5000).catch(() => null)
  ]);
  if (tree.truncated || !Array.isArray(tree.tree)) throw new Error('远端谱面清单不完整');
  const gameVersion = head.commit?.message?.match(/\b\d+\.\d+\.\d+\b/)?.[0] ?? info?.PhiVersion ?? null;
  const items = [];
  for (const file of tree.tree) {
    if (file.type !== 'blob') continue;
    const item = manifestItem(file);
    if (!item) continue;
    // PhiResources only lists the base variant of multi-chart songs.
    if (item.variant === '0' && info?.PhiVersion === gameVersion) {
      const md5 = info.Songs?.[item.songId]?.[item.difficulty]?.md5;
      if (/^[a-f0-9]{32}$/i.test(md5)) item.md5 = md5;
    }
    items.push(item);
  }
  return { commit: head.sha, gameVersion, items };
}

function chartUrls(item, commit, mirrors) {
  const relative = item.path.split('/').map(encodeURIComponent).join('/');
  if (mirrors) return mirrors.map(base => typeof base === 'function' ? base(relative, commit) : base.replace(/\/$/, '') + '/' + relative);
  const cdn = '.jsdelivr.net/gh/' + repo + '@' + commit + '/' + relative;
  const raw = 'https://raw.githubusercontent.com/' + repo + '/' + commit + '/' + relative;
  return ['https://cdn' + cdn, 'https://fastly' + cdn, 'https://gcore' + cdn, 'https://ghfast.top/' + raw, raw];
}

async function chartBytes(response) {
  if (response?.ok === false) throw new Error('谱面请求失败 HTTP ' + response.status);
  if (response?.arrayBuffer) return Buffer.from(await response.arrayBuffer());
  if (response?.text) return Buffer.from(await response.text());
  if (Buffer.isBuffer(response)) return response;
  if (response instanceof Uint8Array || typeof response === 'string') return Buffer.from(response);
  return Buffer.from(JSON.stringify(response));
}

function decode(bytes, item, commit, gameVersion) {
  const sha256 = hash('sha256', bytes);
  const md5 = hash('md5', bytes);
  if (item.md5 && item.md5 !== md5) throw new Error('谱面 MD5 校验失败');
  if (item.sha256 && item.sha256 !== sha256) throw new Error('谱面 SHA256 校验失败');
  if (item.blobSha) {
    const blob = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
    if (item.blobSha !== blob) throw new Error('Git 谱面校验失败');
  }
  const { key, songId, variant, difficulty, blobSha } = item;
  return parsePhigrosChart(bytes, { key, songId, variant, difficulty, commit, gameVersion, md5, sha256, blobSha });
}

function emptyTask() {
  return { state: 'idle', difficulties: [], total: 0, completed: 0, downloaded: 0, skipped: 0, failed: 0,
    bytesDownloaded: 0, estimatedBytes: 0, currentItem: null, error: null, failedItems: [] };
}

function readJSON(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return null; }
}

function sameSource(entry, item, source) {
  return entry?.commit === source.commit && (!source.gameVersion || entry.gameVersion === source.gameVersion) &&
    (!item.md5 || entry.md5 === item.md5) && (!item.sha256 || entry.sha256 === item.sha256) &&
    (!item.blobSha || entry.blobSha === item.blobSha);
}

function createChartStore({ dataDir, catalog, fetchImpl = (...args) => fetch(...args), manifestLoader = loadRemoteManifest,
  chartFetcher, mirrors, concurrency = 3 }) {
  const root = path.join(dataDir, 'charts');
  const timelines = path.join(root, 'timelines');
  const manifestFile = path.join(root, 'manifest.json');
  const indexFile = path.join(root, 'index.json');
  const index = new Map();
  const verified = new Map();
  for (const [key, entry] of Object.entries(readJSON(indexFile) ?? {})) {
    if (entry?.key === key && /^[a-f0-9]{64}\.json$/.test(entry.file) &&
        identity(entry.songId, entry.difficulty, entry.variant)?.key === key) index.set(key, entry);
  }
  let manifest = null, manifestError = null, refreshing = null;
  const saved = readJSON(manifestFile);
  if (saved) {
    try { manifest = normalizeManifest(saved); }
    catch { manifestError = '本地谱面清单损坏，请刷新'; }
  }
  let task = emptyTask();
  let controller;

  function refreshManifest(signal = new AbortController().signal) {
    if (refreshing && !refreshing.signal.aborted) return refreshing.promise;
    // An immediately restarted job must not join an aborted request or let
    // its late finally handler discard the replacement request.
    const promise = Promise.resolve().then(async () => {
      signal.throwIfAborted();
      const raw = await manifestLoader({ fetchImpl, signal, repo, branch });
      signal.throwIfAborted();
      const next = normalizeManifest(raw);
      fs.mkdirSync(root, { recursive: true });
      writeAtomic(manifestFile, JSON.stringify(next));
      manifest = next;
      manifestError = null;
      return next;
    }).catch(error => {
      if (!signal.aborted) {
        manifestError = error.path ? '无法写入谱面清单，请检查数据目录权限' : '无法刷新谱面清单，请检查网络。' + error.message;
      }
      throw error;
    }).finally(() => {
      if (refreshing?.promise === promise) refreshing = null;
    });
    refreshing = { signal, promise };
    return promise;
  }

  function readTimeline(entry) {
    if (!entry) return null;
    try {
      const file = path.join(timelines, entry.file);
      const stat = fs.statSync(file);
      if (stat.size !== entry.bytes) return null;
      const bytes = fs.readFileSync(file);
      if (hash('sha256', bytes) + '.json' !== entry.file) return null;
      const chart = JSON.parse(bytes);
      const n = chart.totalNotes;
      const complete = values => Array.isArray(values) && values.length === n;
      if (![1, 2].includes(chart.schemaVersion) || !Number.isSafeInteger(n) || n <= 0 ||
          ![chart.hitTimesMs, chart.closeTimesMs, chart.startTimesMs, chart.types].every(complete)) return null;
      for (let i = 0; i < n; i++) {
        const end = chart.hitTimesMs[i];
        if (!Number.isSafeInteger(end) || end < chart.hitTimesMs[i - 1] || chart.closeTimesMs[i] !== end + 180 ||
            !Number.isSafeInteger(chart.startTimesMs[i]) || chart.startTimesMs[i] > end) return null;
      }
      const openings = chart.startTimesMs.map(ms => ms - 180).sort((a, b) => a - b);
      if (chart.schemaVersion === 1) {
        chart.openTimesMs = openings;
        chart.noteIds = null;
      } else if (![chart.openTimesMs, chart.noteOpenMs, chart.noteIds, chart.positionXs].every(complete) ||
          new Set(chart.noteIds).size !== n || chart.noteIds.some(id => !/^\d+:[AB]:\d+$/.test(id)) ||
          chart.noteOpenMs.some((ms, i) => ms !== chart.startTimesMs[i] - 180) ||
          chart.openTimesMs.some((ms, i) => ms !== openings[i])) return null;
      for (const field of ['key', 'songId', 'difficulty', 'variant', 'totalNotes', 'gameVersion', 'commit', 'sha256', 'md5', 'blobSha']) {
        if (entry[field] !== chart[field]) return null;
      }
      verified.set(entry.key, stat.mtimeMs);
      return chart;
    } catch { return null; }
  }

  function isCached(entry) {
    if (!entry) return false;
    try {
      const stat = fs.statSync(path.join(timelines, entry.file));
      return stat.size === entry.bytes && (verified.get(entry.key) === stat.mtimeMs || !!readTimeline(entry));
    } catch { return false; }
  }

  function saveTimeline(chart) {
    const bytes = Buffer.from(JSON.stringify(chart));
    // Versioned filenames leave the previous index usable until its atomic rename.
    const file = hash('sha256', bytes) + '.json';
    const { key, songId, difficulty, variant, totalNotes, gameVersion, commit, sha256, md5, blobSha } = chart;
    const entry = { key, songId, difficulty, variant, totalNotes, gameVersion, commit, sha256, md5, blobSha, file, bytes: bytes.length };
    const previous = index.get(key);
    fs.mkdirSync(timelines, { recursive: true });
    writeAtomic(path.join(timelines, file), bytes);
    try {
      const next = Object.fromEntries(index);
      next[key] = entry;
      writeAtomic(indexFile, JSON.stringify(next));
    } catch (error) {
      if (previous?.file !== file) fs.rmSync(path.join(timelines, file), { force: true });
      throw error;
    }
    index.set(key, entry);
    verified.delete(key);
    if (previous && previous.file !== file) {
      try { fs.rmSync(path.join(timelines, previous.file), { force: true }); } catch { /* Already replaced. */ }
    }
  }

  function getStatus({ refresh = false } = {}) {
    if (refresh && task.state !== 'running') return refreshManifest().catch(() => {}).then(() => getStatus());
    const cache = { count: 0, bytes: 0 };
    const cached = new Set();
    for (const entry of index.values()) {
      if (!isCached(entry)) continue;
      cached.add(entry.key);
      cache.count++;
      cache.bytes += entry.bytes;
    }
    const rows = difficulties.map(difficulty => ({ difficulty, total: 0, downloaded: 0, pending: 0, estimatedBytes: 0 }));
    for (const item of manifest?.items ?? []) {
      const row = rows[difficulties.indexOf(item.difficulty)];
      row.total++;
      if (cached.has(item.key) && sameSource(index.get(item.key), item, manifest)) row.downloaded++;
      else {
        row.pending++;
        row.estimatedBytes += item.size;
      }
    }
    const source = { repo, branch, commit: manifest?.commit ?? null, gameVersion: manifest?.gameVersion ?? null,
      manifestReady: !!manifest, manifestFetchedAt: manifest?.fetchedAt ?? null, manifestError };
    return { game: 'phigros', source, difficulties: rows, cache, task: structuredClone(task) };
  }

  async function fetchChart(item, source, signal) {
    const urls = chartUrls(item, source.commit, mirrors);
    let failure;
    for (const url of chartFetcher ? [null] : urls) {
      signal.throwIfAborted();
      try {
        const response = chartFetcher
          ? await chartFetcher(item, { signal, commit: source.commit, gameVersion: source.gameVersion, urls })
          : await fetchImpl(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) });
        const bytes = await chartBytes(response);
        signal.throwIfAborted();
        return { chart: decode(bytes, item, source.commit, source.gameVersion), size: bytes.length };
      } catch (error) { failure = error; }
    }
    throw failure || new Error('没有可用的谱面镜像');
  }

  async function download(job, signal) {
    const source = manifest || await refreshManifest(signal);
    signal.throwIfAborted();
    const items = source.items.filter(item => job.difficulties.includes(item.difficulty));
    job.total = items.length;
    let cursor = 0;
    async function worker() {
      while (!signal.aborted && cursor < items.length) {
        const item = items[cursor++];
        job.currentItem = item.path;
        const entry = index.get(item.key);
        if (sameSource(entry, item, source) && readTimeline(entry)?.schemaVersion === 2) {
          job.skipped++;
        } else {
          try {
            const { chart, size } = await fetchChart(item, source, signal);
            if (signal.aborted) return;
            saveTimeline(chart);
            job.downloaded++;
            job.bytesDownloaded += size;
          } catch (error) {
            if (signal.aborted) return;
            job.failed++;
            job.failedItems.push({ key: item.key, error: error.path ? '无法写入谱面缓存，请检查数据目录权限' : error.message });
          }
        }
        job.completed++;
        await yieldToIO();
      }
    }
    for (const item of items) {
      const entry = index.get(item.key);
      if (!sameSource(entry, item, source) || !isCached(entry)) job.estimatedBytes += item.size;
    }
    const workers = Number.isSafeInteger(concurrency) ? Math.max(1, Math.min(concurrency, items.length)) : 3;
    await Promise.all(Array.from({ length: workers }, worker));
    if (signal.aborted) return;
    job.currentItem = null;
    job.state = 'completed';
  }

  function startDownload({ difficulties: selected } = {}) {
    if (!Array.isArray(selected) || !selected.length || selected.some(d => !difficulties.includes(d))) {
      invalid('请选择至少一个有效难度（EZ、HD、IN、AT、SP）');
    }
    if (task.state === 'running') return getStatus();
    const job = { ...emptyTask(), state: 'running', difficulties: difficulties.filter(d => selected.includes(d)) };
    task = job;
    controller = new AbortController();
    const { signal } = controller;
    download(job, signal).catch(error => {
      if (signal.aborted) return;
      job.state = 'failed';
      job.currentItem = null;
      job.error = manifestError ?? error.message;
    });
    return getStatus();
  }

  function abortDownload() {
    if (task.state === 'running') {
      task.state = 'cancelled';
      task.currentItem = null;
      controller.abort();
    }
  }

  function cancelDownload() {
    abortDownload();
    return getStatus();
  }

  async function importLocal(sourcePath, options = {}) {
    if (typeof sourcePath !== 'string' || !sourcePath.trim()) invalid('请指定谱面文件或目录');
    const { songId, difficulty, variant, gameVersion = null } = options;
    if (difficulty !== undefined && !difficulties.includes(difficulty)) invalid('谱面难度无效');
    if (songId !== undefined && (typeof songId !== 'string' || !identity(songId, 'IN'))) invalid('曲目 ID 无效');
    if (variant !== undefined && (typeof variant !== 'string' && !Number.isSafeInteger(variant) || !/^\d+$/.test(String(variant)))) {
      invalid('谱面变体无效');
    }
    const result = { ok: true, imported: 0, skipped: 0, failed: 0, error: null };
    let recognized = 0;
    async function scan(file, directory) {
      try {
        if (directory) {
          const entries = await fs.promises.readdir(file, { withFileTypes: true });
          for (const child of entries) {
            if (child.isDirectory() || (child.isFile() && /\.json$/i.test(child.name))) {
              await scan(path.join(file, child.name), child.isDirectory());
            }
          }
          return;
        }
        const name = path.parse(file);
        const fileDifficulty = name.name.toUpperCase();
        const selected = file === location ? difficulty ?? fileDifficulty : fileDifficulty;
        const item = identity(songId ?? path.basename(name.dir), selected, variant);
        if (!item || (difficulty && selected !== difficulty) || name.ext.toLowerCase() !== '.json') {
          result.skipped++;
          return;
        }
        recognized++;
        const bytes = await fs.promises.readFile(file);
        const chart = decode(bytes, item, null, gameVersion);
        const entry = index.get(item.key);
        if (entry?.sha256 === chart.sha256 && (!gameVersion || entry.gameVersion === gameVersion) &&
            readTimeline(entry)?.schemaVersion === 2) {
          result.skipped++;
          return;
        }
        saveTimeline(chart);
        result.imported++;
      } catch (error) {
        result.failed++;
        result.error ??= error.code ? '无法读取谱面或写入缓存，请检查路径和权限' : error.message;
      }
    }
    const location = path.resolve(sourcePath);
    const stat = await fs.promises.stat(location).catch(() => null);
    if (stat?.isDirectory() || stat?.isFile()) await scan(location, stat.isDirectory());
    else {
      result.failed++;
      result.error = '无法读取指定的谱面文件或目录';
    }
    if (!result.failed && !recognized) result.error = '未找到可识别的谱面，请选择难度命名的 JSON 或指定难度';
    result.ok = !result.error;
    return result;
  }

  function matchTimeline({ songId, title, difficulty, totalNotes, gameVersion }) {
    if (!songId && title) {
      const match = catalog?.matchSong?.(title, { diff: difficulty, notes: totalNotes });
      if (match?.matched) songId = match.entry.id;
      songId ||= catalog?.entries?.find(entry => entry.title === title)?.id || title;
    }
    if (!songId || !difficulty) return null;
    let candidate;
    for (const entry of index.values()) {
      if (entry.songId !== songId || entry.difficulty !== difficulty) continue;
      if (gameVersion && gameVersion !== entry.gameVersion) continue;
      if (totalNotes > 0 && totalNotes !== entry.totalNotes) continue;
      if (entry.commit && manifest) {
        const item = manifest.items.find(i => i.key === entry.key);
        if (!item || !sameSource(entry, item, manifest)) continue;
      }
      if (candidate) return null;
      candidate = entry;
    }
    return readTimeline(candidate);
  }

  return { getStatus, refreshManifest, startDownload, cancelDownload, importLocal, matchTimeline, close: abortDownload };
}

module.exports = { createChartStore };
