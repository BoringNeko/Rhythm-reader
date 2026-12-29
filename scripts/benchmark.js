'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { parseArgs, promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');

const execFileAsync = promisify(execFile);
const systemRoot = process.env.SystemRoot || 'C:\\Windows';
const powershell = path.join(systemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');

const DEFAULTS = {
  url: 'http://127.0.0.1:3722',
  durationSec: 300,
  windowSec: 5,
  intervalMs: 1000,
  minFps: 30,
  minPassRatio: 0.95,
  maxP95Ms: 100,
  label: '',
  out: null
};

const HELP_TEXT = [
  'Rhythm Reader 实机吞吐与稳定性基准采样工具',
  '',
  '用法:',
  '  node scripts/benchmark.js [选项]',
  '',
  '选项:',
  '  --url <地址>             识别服务地址（默认 http://127.0.0.1:3722）',
  '  --duration <秒>          采样总时长（默认 300 秒；2 小时稳定测试用 7200）',
  '  --window <秒>            不重叠统计区间长度（默认 5 秒）',
  '  --interval <毫秒>        采样间隔（默认 1000 毫秒）',
  '  --min-fps <数值>         单区间识别 FPS 达标线（默认 30）',
  '  --min-pass-ratio <0~1>   达标区间占比下限（默认 0.95，对应 57/60）',
  '  --max-p95-ms <数值>      处理延迟 P95 上限毫秒数（默认 100）',
  '  --label <标签>           场景标签（如 preview-on / preview-off / minimized / obs-fallback）',
  '  --out <路径>             将完整 JSON 报告写入指定文件',
  '  --help                   显示此帮助信息'
].join('\n');

function positiveNumber(raw, name, fallback) {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`参数 --${name} 必须为正数，收到：${raw}`);
  }
  return value;
}

function parseCliArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      help: { type: 'boolean', short: 'h', default: false },
      url: { type: 'string' },
      duration: { type: 'string' },
      window: { type: 'string' },
      interval: { type: 'string' },
      'min-fps': { type: 'string' },
      'min-pass-ratio': { type: 'string' },
      'max-p95-ms': { type: 'string' },
      label: { type: 'string' },
      out: { type: 'string' }
    }
  });
  const minPassRatio = positiveNumber(values['min-pass-ratio'], 'min-pass-ratio', DEFAULTS.minPassRatio);
  if (minPassRatio > 1) throw new Error(`参数 --min-pass-ratio 必须在 (0, 1] 之间，收到：${values['min-pass-ratio']}`);
  const durationSec = positiveNumber(values.duration, 'duration', DEFAULTS.durationSec);
  const windowSec = positiveNumber(values.window, 'window', DEFAULTS.windowSec);
  const intervalMs = positiveNumber(values.interval, 'interval', DEFAULTS.intervalMs);
  return {
    help: Boolean(values.help),
    url: (values.url || DEFAULTS.url).replace(/\/+$/, ''),
    durationSec,
    windowSec,
    intervalMs,
    minFps: positiveNumber(values['min-fps'], 'min-fps', DEFAULTS.minFps),
    minPassRatio,
    maxP95Ms: positiveNumber(values['max-p95-ms'], 'max-p95-ms', DEFAULTS.maxP95Ms),
    label: values.label ?? DEFAULTS.label,
    out: values.out ? path.resolve(values.out) : null
  };
}

function round(value, digits = 2) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function percentile(values, ratio) {
  const clean = values.filter(value => typeof value === 'number' && Number.isFinite(value));
  if (!clean.length) return null;
  clean.sort((a, b) => a - b);
  const index = Math.min(clean.length - 1, Math.max(0, Math.ceil(clean.length * ratio) - 1));
  return clean[index];
}

function stats(values) {
  const clean = values.filter(value => typeof value === 'number' && Number.isFinite(value));
  if (!clean.length) return { count: 0, avg: null, min: null, max: null, p50: null, p95: null, p99: null };
  const sum = clean.reduce((acc, value) => acc + value, 0);
  return {
    count: clean.length,
    avg: round(sum / clean.length),
    min: round(Math.min(...clean)),
    max: round(Math.max(...clean)),
    p50: round(percentile(clean, 0.5)),
    p95: round(percentile(clean, 0.95)),
    p99: round(percentile(clean, 0.99))
  };
}

function trend(values) {
  const clean = values.filter(value => typeof value === 'number' && Number.isFinite(value));
  if (!clean.length) return { start: null, end: null, peak: null, delta: null };
  const start = clean[0];
  const end = clean[clean.length - 1];
  return {
    start: round(start),
    end: round(end),
    peak: round(Math.max(...clean)),
    delta: round(end - start)
  };
}

async function fetchJson(baseUrl, endpoint, fetchImpl = fetch) {
  const res = await fetchImpl(`${baseUrl}/api/v1/${endpoint}`, {
    signal: AbortSignal.timeout(3000),
    headers: { Connection: 'close' }
  });
  if (!res.ok) throw new Error(`GET /api/v1/${endpoint} 返回 HTTP ${res.status}`);
  return res.json();
}

async function sampleProcessResources(servicePid) {
  if (process.platform !== 'win32' || !Number.isSafeInteger(servicePid) || servicePid <= 0) return null;
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$pidVal = ${servicePid}`,
    '$procs = @(Get-CimInstance Win32_Process -Filter ("ProcessId = " + $pidVal + " OR ParentProcessId = " + $pidVal))',
    'if ($procs.Count -eq 0) { Write-Output "null"; exit 0 }',
    '$ws = 0L; $handles = 0L',
    'foreach ($p in $procs) { $ws += [int64]$p.WorkingSetSize; $handles += [int64]$p.HandleCount }',
    '@{ processCount = $procs.Count; workingSetMb = [math]::Round($ws / 1MB, 2); handles = $handles } | ConvertTo-Json -Compress'
  ].join('\n');
  try {
    const { stdout } = await execFileAsync(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true, timeout: 4000, encoding: 'utf8'
    });
    const text = stdout.trim();
    if (!text || text === 'null') return null;
    const parsed = JSON.parse(text);
    return {
      processCount: Number(parsed.processCount) || 0,
      workingSetMb: Number(parsed.workingSetMb),
      handles: Number(parsed.handles)
    };
  } catch {
    return null;
  }
}

function summarizeSamples(samples, options = {}) {
  const windowSec = options.windowSec ?? DEFAULTS.windowSec;
  const minFps = options.minFps ?? DEFAULTS.minFps;
  const minPassRatio = options.minPassRatio ?? DEFAULTS.minPassRatio;
  const maxP95Ms = options.maxP95Ms ?? DEFAULTS.maxP95Ms;
  const windowMs = windowSec * 1000;

  if (!samples.length) {
    return {
      sampleCount: 0,
      activeSamples: 0,
      elapsedSec: 0,
      windows: { total: 0, passed: 0, failed: 0, passRatio: 0, minFps, minPassRatio, pass: false, buckets: [] },
      captureFps: stats([]),
      recognitionFps: stats([]),
      previewFps: stats([]),
      processingMs: stats([]),
      serviceLatencyP95Ms: stats([]),
      latencyPass: false,
      droppedFramesDelta: 0,
      reconnectsDelta: 0,
      errorSamples: 0,
      lastError: null,
      resources: { workingSetMb: trend([]), handles: trend([]) },
      frame: { width: 0, height: 0, activeSource: null, fallbackSeen: false, previewEnabled: null },
      verdict: 'incomplete',
      reason: '未采集到任何样本'
    };
  }

  const firstTs = samples[0].timestamp;
  const lastTs = samples[samples.length - 1].timestamp;
  const bucketMap = new Map();
  const activeSamples = [];

  for (const sample of samples) {
    const m = sample.metrics || {};
    const offset = Math.max(0, sample.timestamp - firstTs);
    const index = Math.floor(offset / windowMs);
    if (!bucketMap.has(index)) bucketMap.set(index, []);
    bucketMap.get(index).push(sample);
    if (sample.running && (m.connected || (m.recognitionFps ?? 0) > 0 || (m.captureFps ?? 0) > 0)) {
      activeSamples.push(sample);
    }
  }

  const buckets = Array.from(bucketMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([index, items]) => {
      const fpsValues = items.map(item => Number(item.metrics?.recognitionFps ?? 0));
      const avgFps = fpsValues.reduce((acc, value) => acc + value, 0) / fpsValues.length;
      return {
        index,
        sampleCount: items.length,
        avgRecognitionFps: round(avgFps),
        passed: avgFps >= minFps
      };
    });

  const passedWindows = buckets.filter(bucket => bucket.passed).length;
  const totalWindows = buckets.length;
  const passRatio = totalWindows ? passedWindows / totalWindows : 0;
  const fpsPass = totalWindows > 0 && passRatio >= minPassRatio;

  const processingSamples = activeSamples
    .map(sample => sample.metrics?.processingMs)
    .filter(value => typeof value === 'number' && Number.isFinite(value) && value >= 0);
  const serviceP95Samples = activeSamples
    .map(sample => sample.metrics?.latencyP95Ms)
    .filter(value => typeof value === 'number' && Number.isFinite(value) && value >= 0);

  const processingSummary = stats(processingSamples);
  const serviceP95Summary = stats(serviceP95Samples);
  const effectiveP95 = processingSummary.p95 ?? serviceP95Summary.max;
  const latencyPass = effectiveP95 !== null && effectiveP95 <= maxP95Ms;

  const drops = samples.map(sample => Number(sample.metrics?.droppedFrames ?? 0));
  const reconnects = samples.map(sample => Number(sample.metrics?.reconnects ?? 0));
  const droppedFramesDelta = Math.max(0, drops[drops.length - 1] - drops[0]);
  const reconnectsDelta = Math.max(0, reconnects[reconnects.length - 1] - reconnects[0]);

  const errors = samples.map(sample => sample.metrics?.lastError).filter(Boolean);
  const lastWithFrame = [...samples].reverse().find(sample => (sample.metrics?.frameWidth ?? 0) > 0) || samples[samples.length - 1];
  const lastMetrics = lastWithFrame.metrics || {};

  let verdict = 'pass';
  let reason = '识别帧率与处理延迟均达到验收标准';
  if (activeSamples.length === 0) {
    verdict = 'incomplete';
    reason = '采集期间无有效识别帧，请先启动识别并确认游戏或投屏画面输出';
  } else if (!fpsPass || !latencyPass) {
    verdict = 'fail';
    const failures = [];
    if (!fpsPass) failures.push(`区间达标率 ${passedWindows}/${totalWindows} 低于 ${(minPassRatio * 100).toFixed(1)}%`);
    if (!latencyPass) failures.push(`处理延迟 P95 ${effectiveP95 ?? '—'} ms 超过 ${maxP95Ms} ms`);
    reason = failures.join('；');
  }

  return {
    sampleCount: samples.length,
    activeSamples: activeSamples.length,
    elapsedSec: round((lastTs - firstTs) / 1000),
    windows: {
      total: totalWindows,
      passed: passedWindows,
      failed: totalWindows - passedWindows,
      passRatio: round(passRatio, 4),
      minFps,
      minPassRatio,
      pass: fpsPass,
      buckets
    },
    captureFps: stats(samples.map(sample => Number(sample.metrics?.captureFps ?? 0))),
    recognitionFps: stats(samples.map(sample => Number(sample.metrics?.recognitionFps ?? 0))),
    previewFps: stats(samples.map(sample => Number(sample.metrics?.previewFps ?? 0))),
    processingMs: processingSummary,
    serviceLatencyP95Ms: serviceP95Summary,
    effectiveP95Ms: effectiveP95,
    latencyPass,
    droppedFramesDelta,
    reconnectsDelta,
    errorSamples: errors.length,
    lastError: errors.length ? errors[errors.length - 1] : null,
    resources: {
      workingSetMb: trend(samples.map(sample => sample.resources?.workingSetMb)),
      handles: trend(samples.map(sample => sample.resources?.handles))
    },
    frame: {
      width: lastMetrics.frameWidth || 0,
      height: lastMetrics.frameHeight || 0,
      activeSource: lastMetrics.activeSource || null,
      fallbackSeen: samples.some(sample => Boolean(sample.metrics?.fallback)),
      previewEnabled: lastMetrics.previewEnabled ?? null
    },
    verdict,
    reason
  };
}

function collectEnvironment(status) {
  const cpus = os.cpus();
  return {
    hostname: os.hostname(),
    platform: `${process.platform} ${process.arch} ${os.release()}`,
    cpu: cpus[0]?.model?.trim() || 'unknown',
    cpuCores: cpus.length,
    totalMemoryGb: round(os.totalmem() / (1024 ** 3), 2),
    nodeVersion: process.version,
    serviceVersion: status?.version ?? null,
    servicePid: status?.pid ?? null,
    activeGame: status?.activeGame ?? null
  };
}

function formatSummary(report) {
  const s = report.summary;
  const w = s.windows;
  const ratioPct = w.total ? `${((w.passed / w.total) * 100).toFixed(1)}%` : '0.0%';
  const lines = [
    `=== Rhythm Reader 实机基准报告 (${s.verdict.toUpperCase()}) ===`,
    `标签: ${report.config.label || '未指定'} | 地址: ${report.config.url}`,
    `环境: ${report.environment.platform} | CPU: ${report.environment.cpu} (${report.environment.cpuCores} 核) | 内存: ${report.environment.totalMemoryGb} GB`,
    `服务: v${report.environment.serviceVersion ?? '未知'} (PID ${report.environment.servicePid ?? '—'}) | 来源: ${s.frame.activeSource ?? '未启动'} | 画面: ${s.frame.width}x${s.frame.height} | 预览: ${s.frame.previewEnabled === null ? '未知' : (s.frame.previewEnabled ? '开启' : '关闭')}`,
    `采样: ${s.sampleCount} 次（有效 ${s.activeSamples} 次），耗时 ${s.elapsedSec} s`,
    `区间帧率 (>=${w.minFps} FPS / 每 ${report.config.windowSec}s): ${w.passed}/${w.total} (${ratioPct}) [${w.pass ? '通过' : '未通过'}]`,
    `帧率均值: 采集 ${s.captureFps.avg ?? '—'} FPS | 识别 ${s.recognitionFps.avg ?? '—'} FPS (最低 ${s.recognitionFps.min ?? '—'}) | 预览 ${s.previewFps.avg ?? '—'} FPS`,
    `处理延迟: P50 ${s.processingMs.p50 ?? '—'} ms | P95 ${s.effectiveP95Ms ?? '—'} ms (上限 ${report.config.maxP95Ms} ms) | P99 ${s.processingMs.p99 ?? '—'} ms | 最大 ${s.processingMs.max ?? '—'} ms [${s.latencyPass ? '通过' : '未通过'}]`,
    `稳定性: 跳帧增量 ${s.droppedFramesDelta} | 重连增量 ${s.reconnectsDelta} | 备用切出 ${s.frame.fallbackSeen ? '是' : '否'} | 错误样本 ${s.errorSamples}`,
    `资源占用: 内存 ${s.resources.workingSetMb.start ?? '—'} -> ${s.resources.workingSetMb.end ?? '—'} MB (峰值 ${s.resources.workingSetMb.peak ?? '—'} MB) | 句柄 ${s.resources.handles.start ?? '—'} -> ${s.resources.handles.end ?? '—'} (峰值 ${s.resources.handles.peak ?? '—'})`,
    `结论: ${s.verdict.toUpperCase()} — ${s.reason}`
  ];
  return lines.join('\n');
}

async function runBenchmark(options = {}, deps = {}) {
  const config = { ...DEFAULTS, ...options };
  const fetchImpl = deps.fetch || fetch;
  const nowImpl = deps.now || Date.now;
  const sleepImpl = deps.sleep || (ms => delay(ms));
  const processSampler = deps.sampleProcessResources || sampleProcessResources;
  const signal = deps.signal || null;

  const initialStatus = await fetchJson(config.url, 'status', fetchImpl);
  if (initialStatus?.service !== 'rhythm-reader') {
    throw new Error(`目标地址 ${config.url} 不是 Rhythm Reader 识别服务`);
  }

  const startedAt = nowImpl();
  const deadline = startedAt + config.durationSec * 1000;
  const samples = [];

  while (!signal?.aborted) {
    const tickStart = nowImpl();
    const [status, metrics] = await Promise.all([
      fetchJson(config.url, 'status', fetchImpl),
      fetchJson(config.url, 'metrics', fetchImpl)
    ]);
    const resources = await processSampler(status.pid);
    samples.push({
      timestamp: tickStart,
      running: Boolean(status.running),
      metrics,
      resources
    });
    const nextTick = tickStart + config.intervalMs;
    if (nextTick >= deadline || signal?.aborted) break;
    const waitMs = Math.min(nextTick - nowImpl(), deadline - nowImpl());
    if (waitMs > 0) await sleepImpl(waitMs);
  }

  const report = {
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date(nowImpl()).toISOString(),
    config,
    environment: collectEnvironment(initialStatus),
    summary: summarizeSamples(samples, config),
    samples
  };

  if (config.out) {
    fs.mkdirSync(path.dirname(config.out), { recursive: true });
    fs.writeFileSync(config.out, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  return report;
}

if (require.main === module) {
  (async () => {
    const config = parseCliArgs(process.argv.slice(2));
    if (config.help) {
      console.log(HELP_TEXT);
      return;
    }
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
      const report = await runBenchmark(config, { signal: controller.signal });
      console.log(formatSummary(report));
      if (config.out) console.log('报告已写入: ' + config.out);
      if (report.summary.verdict !== 'pass') process.exitCode = 1;
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
  })().catch(error => {
    console.error('基准采集失败: ' + error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  DEFAULTS,
  HELP_TEXT,
  parseCliArgs,
  percentile,
  summarizeSamples,
  formatSummary,
  runBenchmark
};
