'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { parseCliArgs, percentile, summarizeSamples, formatSummary, runBenchmark } = require('./benchmark');

const execFileAsync = promisify(execFile);

function makeSamples({ windows = 60, failWindows = 0, processingMs = 24, running = true, connected = true }) {
  const samples = [];
  const start = 1798000000000;
  for (let w = 0; w < windows; w++) {
    const fps = w < failWindows ? 24 : 58;
    for (let s = 0; s < 5; s++) {
      const i = w * 5 + s;
      samples.push({
        timestamp: start + i * 1000,
        running,
        metrics: {
          captureFps: 60,
          recognitionFps: fps,
          previewEnabled: true,
          previewFps: 15,
          frameWidth: 1920,
          frameHeight: 1080,
          processingMs: typeof processingMs === 'function' ? processingMs(i) : processingMs,
          latencyP95Ms: 32,
          droppedFrames: 2 + Math.floor(i / 60),
          reconnects: w === 10 && s === 0 ? 1 : (w > 10 ? 1 : 0),
          connected,
          activeSource: 'wgc',
          fallback: false,
          lastError: null
        },
        resources: {
          processCount: 2,
          workingSetMb: 120 + i * 0.1,
          handles: 420 + (i % 5)
        }
      });
    }
  }
  return samples;
}

test('benchmark: 60 个 5 秒区间中 57 个达标通过，56 个达标不通过', () => {
  const passReport = summarizeSamples(makeSamples({ windows: 60, failWindows: 3 }));
  assert.equal(passReport.windows.total, 60);
  assert.equal(passReport.windows.passed, 57);
  assert.equal(passReport.windows.pass, true);
  assert.equal(passReport.latencyPass, true);
  assert.equal(passReport.verdict, 'pass');
  assert.equal(passReport.droppedFramesDelta, 4);
  assert.equal(passReport.reconnectsDelta, 1);
  assert.equal(passReport.resources.workingSetMb.start, 120);
  assert.ok(passReport.resources.workingSetMb.peak > 140);

  const failReport = summarizeSamples(makeSamples({ windows: 60, failWindows: 4 }));
  assert.equal(failReport.windows.total, 60);
  assert.equal(failReport.windows.passed, 56);
  assert.equal(failReport.windows.pass, false);
  assert.equal(failReport.verdict, 'fail');
});

test('benchmark: P95 延迟超限判定失败，无有效帧判定 incomplete', () => {
  assert.equal(percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 0.95), 100);
  const slow = summarizeSamples(makeSamples({
    windows: 4,
    processingMs: i => (i === 19 ? 145 : (i === 18 ? 115 : 42))
  }));
  assert.equal(slow.processingMs.p95, 115);
  assert.equal(slow.latencyPass, false);
  assert.equal(slow.verdict, 'fail');

  const idle = summarizeSamples(makeSamples({ windows: 2, running: false, connected: false }));
  assert.equal(idle.activeSamples, 0);
  assert.equal(idle.verdict, 'incomplete');
});

test('benchmark: CLI 参数校验与 --help 输出正常', async () => {
  const parsed = parseCliArgs(['--duration', '120', '--window', '5', '--min-fps', '30', '--label', 'preview-off']);
  assert.equal(parsed.durationSec, 120);
  assert.equal(parsed.label, 'preview-off');
  assert.throws(() => parseCliArgs(['--min-pass-ratio', '1.5']), /min-pass-ratio/);
  assert.throws(() => parseCliArgs(['--duration', '0']), /duration/);

  const { stdout } = await execFileAsync(process.execPath, [path.join(__dirname, 'benchmark.js'), '--help'], {
    windowsHide: true, encoding: 'utf8'
  });
  assert.match(stdout, /Rhythm Reader/);
  assert.match(stdout, /--duration/);
});

test('benchmark: 端到端连接模拟服务采样并写入 JSON 报告', async t => {
  let tick = 0;
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/v1/status') {
      res.end(JSON.stringify({ service: 'rhythm-reader', version: '1.0.1-dev', protocolVersion: 1, pid: process.pid, running: true, activeGame: 'phigros' }));
      return;
    }
    if (req.url === '/api/v1/metrics') {
      tick += 1;
      res.end(JSON.stringify({
        captureFps: 60,
        recognitionFps: 55,
        previewEnabled: false,
        previewFps: 0,
        frameWidth: 1920,
        frameHeight: 1080,
        processingMs: 18 + (tick % 5),
        latencyP95Ms: 22,
        droppedFrames: tick,
        reconnects: 0,
        connected: true,
        activeSource: 'wgc',
        fallback: false,
        lastError: null
      }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const { port } = server.address();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-bench-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'report.json');

  let clock = 1798000000000;
  const report = await runBenchmark(
    { url: `http://127.0.0.1:${port}`, durationSec: 10, windowSec: 5, intervalMs: 1000, label: 'preview-off', out },
    {
      now: () => clock,
      sleep: async ms => { clock += ms; },
      sampleProcessResources: async () => ({ processCount: 2, workingSetMb: 98.5, handles: 310 })
    }
  );
  assert.equal(report.summary.verdict, 'pass');
  assert.equal(report.summary.windows.total, 2);
  assert.equal(report.summary.windows.passed, 2);
  assert.equal(report.config.label, 'preview-off');
  assert.equal(fs.existsSync(out), true);
  const saved = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(saved.summary.verdict, 'pass');
  const text = formatSummary(saved);
  assert.match(text, /PASS/);
  assert.match(text, /preview-off/);
});
