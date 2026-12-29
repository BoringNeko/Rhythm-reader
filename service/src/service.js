'use strict';
const { EventEmitter } = require('node:events');
const { isDeepStrictEqual } = require('node:util');
const { loadPlugins } = require('./plugin-manager');
const { snapshot } = require('./snapshot');
const { createLogger } = require('./logger');
const { importLegacyData } = require('./migration');
const { version } = require('../../package.json');

function check(condition, message) {
  if (!condition) throw Object.assign(new Error(message), { status: 400 });
}

function selection(input, previous) {
  const source = input.source ?? (input.captureType || input.type ? input : previous);
  check(source && typeof source === 'object', '请选择采集来源');
  const type = source.type ?? source.captureType;
  check(['wgc', 'obs'].includes(type), '来源类型应为 wgc 或 obs');
  const hwnd = Number(source.hwnd ?? source.windowHwnd ?? 0);
  const title = source.title ?? source.windowTitle ?? '';
  const name = source.obsSourceName ?? input.obsSourceName ?? source.name ?? '';
  check(typeof title === 'string' && typeof name === 'string' && Number.isSafeInteger(hwnd) && hwnd >= 0, '来源格式错误');
  if (type === 'obs') {
    check(name.trim(), '请选择 OBS 输入');
    return { type, name };
  }
  check(hwnd || title.trim(), '请选择窗口');
  return { type, hwnd, title, obsSourceName: name };
}

class Service extends EventEmitter {
  constructor(config, options) {
    super();
    this.config = config;
    this.logger = createLogger(config.dataDir);
    this.plugins = loadPlugins(config.dataDir, options);
    this.plugin = this.plugins.values().next().value;
    this.state = snapshot(this.plugin.manifest, 0);
    this.queue = Promise.resolve();
    this.times = [];
    this.source = null;
    this.connectedClients = 0;
    this.previewClients = 0;
    this.previewEnabled = false;
    this.previewFps = config.settings().previewFps;
    this.resetPreview();
    this.logger.log('info', '识别服务启动');
    if (config.recoveredFromBackup) this.logger.log('warn', '配置损坏，已从备份恢复');
  }

  game(id = this.plugin.manifest.id) {
    check(this.plugins.has(id), '游戏不可用');
    return this.plugins.get(id);
  }

  charts(game) {
    const charts = this.game(game).charts;
    check(charts, '该游戏不支持谱面下载');
    return charts;
  }

  chartsStatus(game, opts) {
    return this.charts(game).getStatus(opts);
  }

  chartsDownload(game, opts) {
    return this.charts(game).startDownload(opts);
  }

  chartsCancel(game) {
    return this.charts(game).cancelDownload();
  }

  chartsImport(game, opts) {
    return this.charts(game).importLocal(opts.sourcePath, opts);
  }

  resetPreview() {
    this.pendingPreview?.resolve(null);
    this.previewFrame = null;
    this.previewTimes = [];
  }

  get activePreviewFps() {
    if (this.previewEnabled && this.previewClients) return this.previewFps;
    return this.pendingPreview ? 15 : 0;
  }

  requestPreview() {
    if (!this.reader || this.previewFrame) return this.previewFrame;
    if (this.pendingPreview) return this.pendingPreview.promise;
    const pending = Promise.withResolvers();
    const timer = setTimeout(() => pending.resolve(null), 1000);
    pending.promise = pending.promise.finally(() => {
      clearTimeout(timer);
      this.pendingPreview = null;
      this.updatePreview();
    });
    this.pendingPreview = pending;
    this.updatePreview();
    return pending.promise;
  }

  updatePreview() {
    const fps = this.activePreviewFps;
    if (!fps) this.resetPreview();
    this.reader?.setPreviewFps?.(fps);
  }

  configurePreview({ enabled, fps = this.previewFps }) {
    check(typeof enabled === 'boolean' && [15, 30].includes(fps), '预览开关应为布尔值，帧率应为 15 或 30');
    this.previewEnabled = enabled;
    this.previewFps = fps;
    this.updatePreview();
    return { enabled, fps };
  }

  preview(jpeg) {
    if (!this.activePreviewFps || !Buffer.isBuffer(jpeg) || jpeg.length < 4 || jpeg.readUInt16BE() !== 0xffd8) return;
    this.pendingPreview?.resolve(jpeg);
    if (!this.previewEnabled || !this.previewClients) return;
    this.previewFrame = jpeg;
    this.emit('preview', jpeg);
  }

  previewSent() {
    const now = performance.now();
    this.previewTimes.push(now);
    while (this.previewTimes[0] <= now - 1000) this.previewTimes.shift();
  }

  metrics() {
    const status = this.reader?.getStatus() ?? this.lastStatus ?? {};
    const sorted = this.times.slice().sort((a, b) => a - b);
    const cutoff = performance.now() - 1000;
    return {
      targetFps: status.config?.targetFps ?? null, captureFps: status.captureFps ?? 0,
      recognitionFps: status.actualFps ?? 0, previewEnabled: this.previewEnabled,
      previewFps: this.previewTimes.filter(time => time > cutoff).length,
      connectedClients: this.connectedClients, previewClients: this.previewClients,
      frameWidth: status.width || 0, frameHeight: status.height || 0, lastFrameAt: status.lastFrameAt ?? null,
      lastError: status.lastError || status.windowError || status.detailError || null,
      captureMs: status.capMs ?? 0, processingMs: status.lastMs ?? 0,
      latencyP95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1] ?? null,
      droppedFrames: status.droppedFrames ?? 0, reconnects: status.reconnects ?? 0,
      connected: !!status.connected, activeSource: status.capMethod || null, fallback: !!status.fallback
    };
  }

  status() {
    return { service: 'rhythm-reader', version, protocolVersion: 1, pid: process.pid,
      running: !!this.reader, activeGame: this.plugin.manifest.id, source: this.source, metrics: this.metrics() };
  }

  publish(fields) {
    const status = this.reader?.status;
    const extra = { ...fields.extra, connected: !!status?.connected, activeSource: status?.capMethod || null,
      fallback: status?.capMethod === 'obs' && this.source?.type === 'wgc',
      windowError: status?.windowError || null, lastError: status?.lastError || null,
      duplicateWindows: status?.duplicateWindows || null,
      reconnecting: !!this.reconnecting || (this.reader?.config.autoReconnect !== false && !!(status?.windowError || status?.lastError)) };
    this.state = snapshot(this.plugin.manifest, this.state.seq + 1, { ...fields, extra });
    this.emit('state', this.state);
  }

  control(action, input = {}) {
    const result = this.queue.then(async () => {
      if (this.closed) throw new Error('服务正在退出');
      if (action === 'import-legacy') {
        const result = await importLegacyData({ sourceDir: input.sourceDir, config: this.config });
        if (result.importedCatalogCount) this.game('phigros').reloadCatalog();
        this.logger.log('info', '旧版数据导入完成');
        return result;
      }
      if (action === 'config') {
        const settings = await this.config.patch(input);
        if (input.previewFps !== undefined) {
          this.previewFps = settings.previewFps;
          this.updatePreview();
        }
        if (input.targetFps !== undefined) this.reader?.setTargetFps(settings.targetFps);
        if (input.pluginSettings?.phigros?.chartTimelineEnabled !== undefined) {
          this.reader?.setChartTimelineEnabled?.(settings.pluginSettings.phigros.chartTimelineEnabled);
        }
        this.logger.log('info', '配置已保存');
        return settings;
      }
      if (action === 'start') await this.start(input);
      else if (action === 'stop') this.stop();
      else if (action === 'reconnect' && this.reader && !this.reconnecting) {
        this.logger.log('info', '重新连接采集来源');
        this.reconnecting = true;
        this.reader.reconnect();
        this.publish(this.state);
      }
      return this.state;
    });
    this.queue = result.catch(() => {});
    return result;
  }

  async start(input) {
    if (input.ifRunning === true && (!this.reader || this.plugin.manifest.id !== input.game)) return;
    const plugin = this.game(input.game);
    const settings = this.config.settings();
    check(!input.mode || plugin.manifest.modes.includes(input.mode), '不支持此模式');
    const previous = this.plugin === plugin ? this.source : null;
    const source = selection(input, previous ?? plugin.defaultSource ?? settings.source);
    check(plugin.manifest.inputs.includes(source.type), '游戏不支持此采集来源');
    const limit = source.type === 'obs' ? 30 : 60;
    const same = this.reader && this.plugin === plugin && isDeepStrictEqual(source, this.source);
    const saved = !settings.source || isDeepStrictEqual(source, settings.source) ? settings.targetFps : null;
    const targetFps = input.targetFps ?? input.fps ?? (same ? this.reader.config.targetFps : saved ?? limit);
    check(Number.isInteger(targetFps) && targetFps >= 2 && targetFps <= 60, '帧率范围为 2 到 60');
    const fixedTotalNotes = input.fixedTotalNotes ?? (same ? this.reader.fixedTotalNotes : settings.pluginSettings.phigros.fixedTotalNotes);
    check(Number.isSafeInteger(fixedTotalNotes) && fixedTotalNotes >= 0, '物量无效');
    const chartTimelineEnabled = input.chartTimelineEnabled ?? settings.pluginSettings.phigros.chartTimelineEnabled;
    check(typeof chartTimelineEnabled === 'boolean', '谱面时间轴开关应为布尔值');
    const fps = Math.min(targetFps, limit);
    if (same && fixedTotalNotes === this.reader.fixedTotalNotes) {
      this.reader.setChartTimelineEnabled?.(chartTimelineEnabled);
      if (fps !== this.reader.config.targetFps) {
        if (!plugin.defaultSource) this.config.save({ targetFps: fps });
        this.reader.setTargetFps(fps);
      }
      return;
    }
    const fallbackName = settings.autoFallback ? source.obsSourceName || settings.fallbackObsSource : '';
    const obsSourceName = source.type === 'obs' ? source.name : fallbackName;
    const obs = obsSourceName && plugin.manifest.inputs.includes('obs') ? await this.config.obsOptions() : {};
    if (this.closed) throw new Error('服务正在退出');
    if (!plugin.defaultSource) this.config.save({ source, targetFps: fps });
    this.stop();
    this.plugin = plugin;
    this.source = source;
    this.times = [];
    const reader = plugin.session({ fixedTotalNotes, chartTimelineEnabled,
      preview: jpeg => {
        if (this.reader === reader) this.preview(jpeg);
      },
      resetPreview: () => {
        if (this.reader === reader) this.resetPreview();
      },
      publish: fields => {
        if (this.reader === reader) this.publish(fields);
      },
      idle: phase => {
        if (this.reader === reader && this.state.phase !== phase) this.publish({ ...this.state, phase });
      },
      connection: () => {
        if (this.reader !== reader) return;
        this.reconnecting = false;
        if (reader.status.connected) this.logger.log('info', '已收到采集画面');
        else this.logger.log('warn', '采集连接中断');
        this.publish(this.state);
      },
      timing: ms => {
        if (this.reader !== reader || !Number.isFinite(ms)) return;
        this.times.push(ms);
        if (this.times.length > 300) this.times.shift();
      }
    });
    this.reader = reader;
    try {
      // A plugin can publish a complete run synchronously inside start().
      this.publish({ phase: 'waiting' });
      await reader.start({ captureType: source.type, windowHwnd: source.hwnd, windowTitle: source.title,
        obsSourceName, ...obs, autoReconnect: settings.autoReconnect, targetFps: fps, previewFps: this.activePreviewFps });
      this.logger.log('info', source.type === 'obs' ? '启动 OBS 识别' : '启动窗口识别');
    } catch (error) {
      this.stop();
      throw error;
    }
  }

  stop() {
    if (!this.reader) return;
    const reader = this.reader;
    this.reader = null;
    reader.stop();
    this.lastStatus = reader.getStatus();
    this.resetPreview();
    this.logger.log('info', '识别已停止');
    this.reconnecting = false;
    this.publish({ ...this.state, phase: 'stopped' });
  }

  close() {
    this.closed = true;
    this.stop();
    for (const plugin of this.plugins.values()) plugin.close();
    this.logger.log('info', '识别服务停止');
  }
}
module.exports = { Service, check };
