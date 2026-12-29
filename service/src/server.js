'use strict';
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { openConfig } = require('./config');
const { checkEnvironment } = require('./diagnostics');
const { Service, check } = require('./service');
const { attachEvents } = require('./ws');

function allowedOrigin(origin) {
  if (origin === undefined || ['http://tauri.localhost', 'https://tauri.localhost', 'tauri://localhost'].includes(origin)) return true;
  const local = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::(\d{1,5}))?$/.exec(origin);
  return !!local && (!local[1] || Number(local[1]) <= 65535);
}

async function body(req, limit = 65536) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    check(bytes <= limit, '请求超过 ' + limit / 1024 + ' KiB');
    chunks.push(chunk);
  }
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString() || '{}'); }
  catch { check(false, 'JSON 格式错误'); }
  check(value && typeof value === 'object' && !Array.isArray(value), '需要 JSON 对象');
  return value;
}

const uiTypes = new Map(Object.entries({
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webp': 'image/webp',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg'
}));

async function serveUi(req, res) {
  const missing = () => { throw Object.assign(new Error('页面或资源不存在'), { status: 404 }); };
  if (req.method !== 'GET' && req.method !== 'HEAD') return missing();
  let decoded;
  try { decoded = decodeURIComponent(req.url.split('?')[0]); } catch { return missing(); }
  if (!decoded.startsWith('/') || /^\/api\/v1(?:\/|$)/.test(decoded) || /[\\:\x00-\x1f]/.test(decoded)) return missing();
  const relative = decoded === '/' ? 'index.html' : decoded.slice(1);
  const type = uiTypes.get(path.extname(relative).toLowerCase());
  if (!type || relative.split('/').some(part => !part || part.startsWith('.') || /[. ]$/.test(part))) return missing();
  const roots = [process.env.RHYTHM_READER_UI_DIR, path.resolve(__dirname, '../../ui'), path.resolve(__dirname, '../../desktop/dist')];
  for (const root of roots) {
    if (!root) continue;
    try {
      const dir = await fs.realpath(root);
      const file = await fs.realpath(path.join(dir, relative));
      const child = path.relative(dir, file);
      if (child.startsWith('..') || path.isAbsolute(child)) return missing();
      const stat = await fs.stat(file);
      if (!stat.isFile()) return missing();
      const bytes = req.method === 'HEAD' ? undefined : await fs.readFile(file);
      res.setHeader('Content-Type', type);
      res.setHeader('Content-Length', bytes?.length ?? stat.size);
      res.end(bytes);
      return;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return missing();
    }
  }
  return missing();
}

async function environment(service, requested) {
  const { config } = service;
  const settings = config.settings();
  const source = service.reader ? service.source : settings.source;
  const checkObs = requested || source?.type === 'obs' ||
    (settings.autoFallback && Boolean(source?.obsSourceName || settings.fallbackObsSource));
  const result = await checkEnvironment({ dataDir: config.dataDir, mode: config.mode, obsOptions: config.obsOptions, checkObs });
  return { ...result, recoveredFromBackup: config.recoveredFromBackup };
}

async function route(service, req) {
  const { pathname, searchParams } = new URL(req.url, 'http://localhost');
  const get = key => searchParams.get(key) || undefined;
  const action = pathname.slice('/api/v1/'.length);
  if (pathname.startsWith('/api/v1/')) {
    if (req.method === 'OPTIONS') return null;
    if (req.method === 'GET') {
      if (action.startsWith('catalog/cover/')) {
        let id;
        try { id = decodeURIComponent(action.slice('catalog/cover/'.length)); } catch {}
        if (id && !/[\\/\x00-\x1f]/.test(id) && id !== '..' && id !== '.') {
          const image = await service.game(get('game')).cover(id);
          if (image) return image;
        }
        throw Object.assign(new Error('曲绘未缓存'), { status: 404 });
      }
      switch (action) {
        case 'config': return service.config.settings();
        case 'environment': return environment(service, get('checkObs') === '1');
        case 'logs': return service.logger.read();
        case 'preview/frame': return service.previewEnabled ? service.previewFrame : null;
        case 'status': return service.status();
        case 'state': return service.state;
        case 'metrics': return service.metrics();
        case 'games': return Array.from(service.plugins.values(), p => p.manifest);
        case 'charts/status': return service.chartsStatus(get('game'), { refresh: get('refresh') === '1' });
        case 'catalog': {
          const plugin = service.game(get('game'));
          if (get('summary') === '1' && plugin.summary) return plugin.summary();
          return plugin.search(get('q') || '', get('difficulty') || '');
        }
        case 'sources': {
          const type = get('type') || 'wgc';
          check(['wgc', 'obs'].includes(type), '来源类型应为 wgc 或 obs');
          const plugin = service.game(get('game'));
          try { return await plugin.sources(type, type === 'obs' ? await service.config.obsOptions() : undefined); }
          catch { throw Object.assign(new Error('无法列出 ' + type + ' 来源，请检查连接及运行环境'), { status: 503 }); }
        }
      }
    }
    if (req.method === 'PATCH' && action === 'config') return service.control('config', await body(req));
    if (req.method === 'POST') {
      if (['charts/download', 'charts/cancel', 'charts/import'].includes(action)) {
        const input = await body(req);
        const game = get('game') ?? input.game;
        if (action === 'charts/download') return service.chartsDownload(game, input);
        if (action === 'charts/cancel') return service.chartsCancel(game);
        return service.chartsImport(game, input);
      }
      if (action === 'preview') {
        const input = await body(req);
        return input.once === true ? service.requestPreview() : service.configurePreview(input);
      }
      if (action === 'catalog/sync') {
        const input = await body(req);
        const result = await service.game(get('game') ?? input.game).sync();
        if (result.ok) service.logger.log('info', '曲库同步完成');
        else service.logger.log('warn', result.error);
        return result;
      }
      if (action === 'catalog/clear-covers') {
        const input = await body(req);
        const plugin = service.game(get('game') ?? input.game);
        const cleared = plugin.clearCovers
          ? await plugin.clearCovers()
          : { clearedCount: 0, freedBytes: 0, remainingCount: 0, remainingBytes: 0 };
        service.logger.log('info', '已清理曲绘缓存 ' + cleared.clearedCount + ' 项');
        return { ok: true, ...cleared };
      }
      if (['start', 'stop', 'reconnect', 'import-legacy'].includes(action)) return service.control(action, await body(req));
    }
  }
  throw Object.assign(new Error('接口不存在'), { status: 404 });
}

function createServer({ dataDir, mode, includeTestPlugins = false } = {}) {
  const service = new Service(openConfig(dataDir, mode), { includeTestPlugins });
  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    const allowed = allowedOrigin(origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Origin', (allowed && origin) || 'http://tauri.localhost');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (!allowed) throw Object.assign(new Error('请求来源不允许'), { status: 403 });
      if (!req.url.startsWith('/api/v1/')) return await serveUi(req, res);
      const result = await route(service, req);
      if (result === null) {
        res.statusCode = 204;
        return res.end();
      }
      if (Buffer.isBuffer(result)) {
        let type;
        if (result[0] === 0xff && result[1] === 0xd8) type = 'image/jpeg';
        else if (result.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') type = 'image/png';
        else if (result.toString('ascii', 0, 4) === 'RIFF' && result.toString('ascii', 8, 12) === 'WEBP') type = 'image/webp';
        else throw Object.assign(new Error('曲绘文件格式无效'), { status: 404 });
        res.setHeader('Content-Type', type);
        return res.end(result);
      }
      res.end(JSON.stringify(result));
    } catch (error) {
      res.statusCode = error.status || 500;
      if (res.statusCode >= 500) service.logger.log('error', '接口请求失败，请检查数据目录及运行环境');
      res.end(JSON.stringify({ error: error.status ? error.message : '服务内部错误，请检查数据目录及运行环境' }));
    }
  });
  const closeEvents = attachEvents(server, service, allowedOrigin);
  function close() {
    service.close();
    closeEvents();
    return new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }
  return { service, server, close };
}
module.exports = { createServer, allowedOrigin, body };
