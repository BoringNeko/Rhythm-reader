'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { normalizeSource, valid, writeAtomic } = require('./config');
const { normalizeTitleKey } = require('../../plugins/phigros/catalog');
const { normalizeCaptureConfig } = require('../../plugins/phigros/reader');

const catalogFile = 'phigros-catalog.json';
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function requireValid(condition, message) {
  if (!condition) throw Object.assign(new Error(message), { status: 400 });
}

function locate(sourceDir, dataDir) {
  requireValid(typeof sourceDir === 'string' && sourceDir.trim() && !sourceDir.includes('\0') &&
    !/^[\\/]{2}/.test(sourceDir.trim()), '请选择本机旧版项目目录或其 data 目录');
  const root = path.resolve(sourceDir.trim());
  const dir = [path.join(root, 'data'), root].find(candidate =>
    ['state.json', catalogFile].some(name => fs.existsSync(path.join(candidate, name))));
  requireValid(dir, '未找到旧版 state.json 或 phigros-catalog.json，请检查目录');
  requireValid(path.relative(fs.realpathSync(dir), fs.realpathSync(dataDir)) !== '', '请选择与当前数据目录不同的旧版目录');
  return dir;
}

function parseJson(raw, name) {
  try { return JSON.parse(raw.replace(/^\uFEFF/, '')); }
  catch { throw Object.assign(new Error(name + ' 格式无效，请检查 JSON 文件'), { status: 400 }); }
}

function readSource(dir, name) {
  const file = path.join(dir, name);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  requireValid(stat.isFile(), name + ' 必须是普通文件');
  const value = parseJson(fs.readFileSync(file, 'utf8'), name);
  requireValid(isObject(value), name + ' 格式无效');
  return value;
}

function captureFields(phigros) {
  const { captureType, windowHwnd = 0, windowTitle = '', obsSourceName = '', targetFps, obsUrl, obsPassword } = phigros;
  const fields = {};
  if (captureType === 'obs') {
    fields.source = normalizeSource({ type: 'obs', name: obsSourceName });
  } else if (captureType === 'wgc' || captureType === 'window') {
    const hwnd = typeof windowHwnd === 'string' && /^\d+$/.test(windowHwnd) ? Number(windowHwnd) : windowHwnd;
    const title = typeof windowTitle === 'string' ? normalizeCaptureConfig({ captureType, windowTitle }).windowTitle : windowTitle;
    fields.source = normalizeSource({ type: 'wgc', hwnd, title });
    if (typeof obsSourceName === 'string' && obsSourceName.trim()) fields.fallbackObsSource = obsSourceName;
  }
  if (!fields.source) delete fields.source;
  if (valid('targetFps', targetFps)) fields.targetFps = targetFps;
  if (valid('obsUrl', obsUrl)) fields.obsUrl = obsUrl;
  if (typeof obsPassword === 'string' && obsPassword.length) fields.obsPassword = obsPassword;
  return fields;
}

function validateCatalog(value) {
  requireValid(isObject(value) && Array.isArray(value.songs) &&
    (value.catalogVersion === undefined || [1, 2].includes(value.catalogVersion)) &&
    (value.lastSyncAt === undefined || (Number.isSafeInteger(value.lastSyncAt) && value.lastSyncAt >= 0)), '曲库格式无效');
  for (const song of value.songs) {
    requireValid(isObject(song) && typeof song.title === 'string' && normalizeTitleKey(song.title) &&
      (song.id === undefined || typeof song.id === 'string'), '曲库中存在无效曲目');
    for (const key of ['notes', 'constants', 'levels']) {
      if (song[key] === undefined) continue;
      requireValid(isObject(song[key]) && Object.entries(song[key]).every(([diff, number]) =>
        ['EZ', 'HD', 'IN', 'AT', 'SP'].includes(diff) && Number.isFinite(number) && number >= 0), '曲库谱面数据无效');
    }
  }
}

// Keep portable chart data and visual fingerprints, never paths into the old cover cache.
function importSong(song, version) {
  const copy = { title: song.title };
  for (const key of ['id', 'composer']) if (typeof song[key] === 'string') copy[key] = song[key];
  if (Array.isArray(song.aliases)) copy.aliases = song.aliases.filter(item => typeof item === 'string');
  if (typeof song.isSp === 'boolean') copy.isSp = song.isSp;
  if (version !== 1) {
    for (const key of ['notes', 'constants', 'levels']) if (song[key]) copy[key] = song[key];
    if (typeof song.bpm === 'string' || Number.isFinite(song.bpm)) copy.bpm = song.bpm;
    if (Number.isFinite(song.durationSec)) copy.durationSec = song.durationSec;
  }
  for (const key of ['vhash', 'vhashCrop']) {
    const hash = song[key];
    if (typeof hash?.dhash === 'string' && /^[0-9a-f]{16}$/i.test(hash.dhash) && Array.isArray(hash.rgb) &&
        hash.rgb.length === 48 && hash.rgb.every(v => Number.isFinite(v) && v >= 0 && v <= 255)) {
      copy[key] = { dhash: hash.dhash, rgb: hash.rgb };
      if (Number.isFinite(hash.contrast)) copy[key].contrast = hash.contrast;
    }
  }
  return copy;
}

function mergeCatalog(dataDir, incoming) {
  const file = path.join(dataDir, catalogFile);
  const previous = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  const current = previous === null ? { songs: [] } : parseJson(previous, catalogFile);
  validateCatalog(current);
  const songs = current.songs;
  const titles = new Set(songs.map(song => normalizeTitleKey(song.title)));
  const ids = new Set(songs.map(song => song.id).filter(Boolean));
  const before = songs.length;
  for (const song of incoming.songs) {
    const title = normalizeTitleKey(song.title);
    if (titles.has(title) || ids.has(song.id)) continue;
    songs.push(importSong(song, incoming.catalogVersion));
    titles.add(title);
    if (song.id) ids.add(song.id);
  }
  const count = songs.length - before;
  if (!count) return { count };
  const lastSyncAt = Math.max(current.lastSyncAt || 0, incoming.lastSyncAt || 0);
  writeAtomic(file, JSON.stringify({ catalogVersion: 2, lastSyncAt, count: songs.length, songs }, null, 2));
  return { count, rollback() {
    if (previous === null) fs.unlinkSync(file);
    else writeAtomic(file, previous);
  } };
}

async function importLegacyData({ sourceDir, config, dataDir = config.dataDir }) {
  const dir = locate(sourceDir, dataDir);
  const state = readSource(dir, 'state.json');
  const catalog = readSource(dir, catalogFile);
  if (catalog) validateCatalog(catalog);
  if (state?.phigros !== undefined) requireValid(isObject(state.phigros), '旧版采集配置格式无效');
  const fields = captureFields(state?.phigros || {});
  const modified = new Set(config.value.userModifiedFields);
  const preservedFields = [];
  for (const key of Object.keys(fields)) {
    if (modified.has(key) || (key === 'source' && config.value.rememberSource === false)) {
      preservedFields.push(key);
      delete fields[key];
    } else if (isDeepStrictEqual(config.value[key], fields[key])) delete fields[key];
  }

  // Merge the latest disk snapshot after DPAPI finishes. Both renames and any
  // rollback run synchronously, before another request can change the catalog.
  let importedCatalogCount = 0;
  const importedFields = await config.importFields(fields, () => {
    if (!catalog) return;
    const merged = mergeCatalog(dataDir, catalog);
    importedCatalogCount = merged.count;
    return merged.rollback;
  });
  return { ok: true, importedConfig: importedFields.length > 0, importedFields, preservedFields,
    importedObsPassword: importedFields.includes('obsPassword'), importedCatalogCount };
}

module.exports = { importLegacyData };
