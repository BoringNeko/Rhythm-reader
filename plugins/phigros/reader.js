'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { ObsWsClient } = require('./obs-ws');
const { WindowWorker, resolvePrecompiledWorker } = require('./window-worker');

const { ScoreDecoder, scoreFor, fitComboNotes, fitScoreNotes } = require('./score-decoder');
const { BreakTracker } = require('./break-tracker');
const WORKER_SCRIPT = path.join(__dirname, 'ocr-worker.ps1');

// ==================== PHIGROS OCR PARSERS ====================
function normalizeDigits(raw) {
  return String(raw || '')
    .toUpperCase()
    .replace(/[ODQ]/g, '0')
    .replace(/[IL|!]/g, '1')
    .replace(/Z/g, '2')
    .replace(/S/g, '5')
    .replace(/B/g, '8')
    .replace(/[^0-9]/g, '');
}

// Only repair OCR digit confusions inside tokens that are predominantly real digits
function cleanNumericToken(tok) {
  const s = String(tok || '').trim().toUpperCase();
  if (!s || s.includes('.')) return '';
  const rawDigits = (s.match(/[0-9]/g) || []).length;
  if (rawDigits === 0 || (rawDigits / s.length) < 0.6) return '';
  return normalizeDigits(s);
}

// Strip synthetic "500" WinRT numeric anchor prefix (e.g. "5007" -> "7", "50019" -> "19", "5000" -> "0", "500 7" -> "7")
function stripAnchor500(tok) {
  const d = cleanNumericToken(tok);
  if (!d) return '';
  if (d.length >= 4 && d.startsWith('500')) return d.slice(3);
  return '';
}

// Parse HUD strip with exact BoundingRect-split scoreText & comboText (0% COMBO <-> SCORE cross-contamination!)
// Handles "500"-anchored COMBO tokens (e.g. "5007" -> 7, "50019" -> 19, "500742" -> 742) AND plain tokens!
function parseHudStrip(rawInput, comboInkArg = 999) {
  // New structured mode from Invoke-OcrHudStrip: { scoreText, comboText, hudText, comboInk, hasComboWord }
  if (rawInput && typeof rawInput === 'object') {
    const scoreText = String(rawInput.scoreText || '').toUpperCase();
    const comboText = String(rawInput.comboText || '').toUpperCase().replace(/C[O0]MB[O0]|AUT[O0]PLAY?/g, ' ');
    const comboInk = typeof rawInput.comboInk === 'number' ? rawInput.comboInk : comboInkArg;

    // Prefer the independent glyph classifier only when it produced complete,
    // high-confidence HUD numbers. WinRT OCR remains the fallback for clipped
    // digits, transitions, and unusual rendering conditions.
    const templateScore = cleanNumericToken(rawInput.templateScoreText || '');
    const templateCombo = cleanNumericToken(rawInput.templateComboText || '');
    const templateScoreConfidence = Number(rawInput.templateScoreConfidence) || 0;
    const templateComboConfidence = Number(rawInput.templateComboConfidence) || 0;
    const templateScoreGroups = Number(rawInput.templateScoreGroups) || 0;
    const templateComboGroups = Number(rawInput.templateComboGroups) || 0;
    const templateScoreValue = templateScore.length === 7 && templateScoreGroups === 7 && templateScoreConfidence >= 0.80
      && parseInt(templateScore, 10) <= 1000000
      ? parseInt(templateScore, 10) : null;
    const templateComboValue = comboInk >= 18 && templateCombo.length >= 1 && templateCombo.length <= 4 && templateComboGroups === templateCombo.length && templateComboConfidence >= 0.80
      && parseInt(templateCombo, 10) >= 3 && parseInt(templateCombo, 10) <= 5000
      ? parseInt(templateCombo, 10) : null;

    // 1. Parse 7-digit SCORE exclusively from scoreText (right half of HUD strip)
    let score = templateScoreValue;
    const sTokens = scoreText.split(/[\s,]+/).filter(Boolean);
    for (let i = score === null ? sTokens.length - 1 : -1; i >= 0; i--) {
      const d = cleanNumericToken(sTokens[i]);
      if (d.length === 7) {
        const v = parseInt(d, 10);
        if (v >= 0 && v <= 1000000) {
          score = v;
          break;
        }
      }
      if (i > 0) {
        const dPrev = cleanNumericToken(sTokens[i - 1]);
        if (dPrev && d && (dPrev.length + d.length) === 7) {
          const v = parseInt(dPrev + d, 10);
          if (v >= 0 && v <= 1000000) {
            score = v;
            break;
          }
        }
      }
    }
    if (score === null && sTokens.length >= 2) {
      const joined = sTokens.map(cleanNumericToken).filter(Boolean).join('');
      if (joined.length === 7) {
        const v = parseInt(joined, 10);
        if (v >= 0 && v <= 1000000) score = v;
      }
    }

    // 2. Parse COMBO exclusively from comboText (left half of HUD strip)
    let combo = templateComboValue !== null && templateComboValue >= 3 && templateComboValue <= 5000
      ? templateComboValue : null;
    if (score !== null && comboInk >= 18) {
      if (combo !== null) return { score, combo };
      const cTokens = comboText.split(/[\s,]+/).filter(Boolean);
      const joinedAll = cTokens.map(cleanNumericToken).filter(Boolean).join('');

      // Priority A: "500"-anchored token (e.g. "5007" -> 7, "500 19" -> 19, "500742" -> 742!)
      // NOTE: bare "500" alone means anchor was drawn with NO readable trailing digit -> combo=null (NOT 500!)
      if (joinedAll.startsWith('500') && joinedAll.length >= 4 && joinedAll.length <= 7) {
        const tail = joinedAll.slice(3);
        const cv = parseInt(tail, 10);
        if (cv >= 3 && cv <= 5000) combo = cv;
      } else if (joinedAll !== '500') {
        // Priority B: Plain un-anchored token (unit tests or if "500" prefix was dropped/misread)
        const validNums = [];
        for (const tok of cTokens) {
          const d = cleanNumericToken(tok);
          if (d === '500') continue;
          const stripped = (d.length >= 4 && d.startsWith('500')) ? d.slice(3) : d;
          if (stripped.length >= 1 && stripped.length <= 4) {
            const cv = parseInt(stripped, 10);
            if (cv >= 3 && cv <= 5000) validNums.push(cv);
          }
        }
        if (validNums.length === 1) {
          combo = validNums[0];
        } else if (validNums.length >= 2) {
          const joined = cTokens.map(cleanNumericToken).filter((x) => x && x !== '500').join('');
          if (joined.length >= 1 && joined.length <= 4) {
            const jv = parseInt(joined, 10);
            if (jv >= 3 && jv <= 5000) combo = jv;
          }
          if (combo === null) combo = validNums[0];
        }
      }
    }

    return { score, combo };
  }

  // Legacy single-string mode (backward-compatible)
  const upper = String(rawInput || '').toUpperCase().replace(/C[O0]MB[O0]/g, ' ');
  const tokens = upper.split(/[\s,]+/).filter(Boolean);

  let score = null;
  const usedIdx = new Set();

  for (let i = tokens.length - 1; i >= 0; i--) {
    const d = cleanNumericToken(tokens[i]);
    if (d.length === 7) {
      const v = parseInt(d, 10);
      if (v >= 0 && v <= 1000000) {
        score = v;
        usedIdx.add(i);
        break;
      }
    }
    if (i > 0) {
      const dPrev = cleanNumericToken(tokens[i - 1]);
      if (dPrev && d && (dPrev.length + d.length) === 7) {
        const v = parseInt(dPrev + d, 10);
        if (v >= 0 && v <= 1000000) {
          score = v;
          usedIdx.add(i - 1);
          usedIdx.add(i);
          break;
        }
      }
    }
  }

  let combo = null;
  if (score !== null && comboInkArg >= 14) {
    for (let i = 0; i < tokens.length; i++) {
      if (usedIdx.has(i)) continue;
      const d = cleanNumericToken(tokens[i]);
      if (d.length >= 1 && d.length <= 4) {
        const cv = parseInt(d, 10);
        if (cv >= 3 && cv <= 5000) {
          combo = cv;
          break;
        }
      }
    }
  }

  return { score, combo };
}

const visionModes = new Set(['auto', 'legacy', 'opencv-digits', 'opencv-effects', 'opencv']);

function extractHudCandidates(input, comboInk = 999, mode = 'auto') {
  const raw = typeof input === 'object' && input || { hudText: input };
  comboInk = raw.comboInk ?? comboInk;
  const split = raw.scoreText !== undefined || raw.comboText !== undefined;
  const win = parseHudStrip(split ? { scoreText: raw.scoreText, comboText: raw.comboText } : raw.hudText, comboInk);
  if (split && win.score == null && raw.comboText) {
    win.combo = parseHudStrip({ scoreText: '0000000', comboText: raw.comboText }, comboInk).combo;
  }
  const cv = mode !== 'legacy' && mode !== 'opencv-effects';
  const list = value => Array.isArray(value) ? value : [];
  const scoreOccluded = cv ? list(raw.opencvScoreOccluded) : [];
  const comboOccluded = cv ? list(raw.opencvComboOccluded) : [];
  const scoreCandidates = [], comboCandidates = [];
  if (win.score != null) scoreCandidates.push({ source: 'winrt', value: win.score, confidence: 0.8 });
  if (win.combo != null) comboCandidates.push({ source: 'winrt', value: win.combo, confidence: 0.8 });
  function collect(source, kind, text, confidence, alternative = false) {
    const digits = String(text ?? '').trim();
    const score = kind === 'Score';
    const value = Number(digits);
    if (score ? !/^\d{7}$/.test(digits) || value > 1000000 :
        comboInk < 18 || !/^\d{1,4}$/.test(digits) || value < 3 || value > 5000) return;
    const key = source + kind;
    const groups = raw[key + 'Groups'] ?? digits.length;
    if (groups !== digits.length) return;
    const digitConfidences = list(raw[key + 'DigitConfidences']);
    const occluded = source === 'opencv' ? (score ? scoreOccluded : comboOccluded) : [];
    (score ? scoreCandidates : comboCandidates).push({ source, value, groups, alternative,
      confidence: Math.max(0, Math.min(1, Number(confidence) || 0)), digitConfidences, occluded });
  }
  for (const kind of ['Score', 'Combo']) {
    collect('template', kind, raw['template' + kind + 'Text'], raw['template' + kind + 'Confidence']);
    if (cv) collect('opencv', kind, raw['opencv' + kind + 'Text'], raw['opencv' + kind + 'Confidence']);
  }
  if (cv) for (const alt of list(raw.opencvScoreAlt)) {
    collect('opencv', 'Score', alt?.text ?? alt, alt?.confidence ?? raw.opencvScoreConfidence, true);
  }
  return { scoreCandidates, comboCandidates, scoreOccluded, comboOccluded };
}

// Count independent classifiers, not alternate readings of the same glyph.
function rankDigits(candidates, occluded) {
  const values = new Map();
  for (const candidate of candidates) {
    const { value, source, confidence, digitConfidences, alternative } = candidate;
    const group = values.get(value) ?? { value, weight: 0, sources: new Set(), reliable: false };
    if (group.sources.has(source)) continue;
    group.sources.add(source);
    const weakest = digitConfidences?.length ? Math.min(...digitConfidences) : confidence;
    const weight = 0.8 * confidence + 0.2 * weakest;
    group.weight += weight - (alternative ? 0.3 : 0) - (source === 'winrt' && occluded.length ? 0.2 : 0);
    group.reliable ||= !alternative && confidence >= 0.8 || group.sources.size >= 2;
    values.set(value, group);
  }
  return [...values.values()];
}

function changedDigits(a, b) {
  let count = 0;
  while (a || b) {
    if (a % 10 !== b % 10) count++;
    a = Math.floor(a / 10);
    b = Math.floor(b / 10);
  }
  return count;
}

function parsePhigrosLevel(rawText) {
  const s = String(rawText || '')
    .replace(/\s+/g, ' ')
    .replace(/\b1N\b/gi, 'IN')
    .replace(/\bLN\b/gi, 'IN')
    .replace(/\bH0\b/gi, 'HD')
    .replace(/\bLv\.?\s*1S\b/gi, 'Lv.15')
    .trim();
  const m = s.match(/\b(EZ|HD|IN|AT|SP|Legacy)\s*(?:Lv\.?\s*)?(\d{1,2}|\?)/i);
  if (!m) return null;
  const diff = m[1].toUpperCase() === 'LEGACY' ? 'Legacy' : m[1].toUpperCase();
  const levelNum = /^\d+$/.test(m[2]) ? parseInt(m[2], 10) : 0;
  return { diff, level: m[2], levelNum, label: `${diff} Lv.${m[2]}` };
}

// Keep the four physical columns intact. Neither score nor ACC distinguishes
// Bad from Miss, so an unlabelled list of three numbers is ambiguous.
function parseSettlementSplit(topText, pgmText, expectedTotalNotes = 0, packedPgmText = '', packedGroupCount = 0, columns = []) {
  const top = String(topText || '').replace(/\b[01]\d{0,5}(?:[ ,]\d{1,6})+\b/g, token => {
    const digits = token.replace(/[ ,]/g, '');
    return digits.length === 7 ? digits : token;
  });
  const text = [top, pgmText].join('\n')
    .replace(/(?:p\s*)?e\s*r\s*f\s*[eo]\s*c\s*t/gi, 'Perfect')
    .replace(/g\s*[o0]\s*[o0]\s*d/gi, 'Good')
    .replace(/\bb\s*a\s*d\b/gi, 'Bad')
    .replace(/m\s*[i1l]\s*s\s*s/gi, 'Miss')
    .replace(/m\s*a\s*[xy]\s*c\s*[a-z0-9]{1,5}\s*b\s*[o0]/gi, 'MaxCombo');
  if (/\bEZ\b[\s\S]{0,25}\bHD\b[\s\S]{0,25}\bIN\b/i.test(text)) return null;
  const accMatch = text.match(/\b(\d{1,3}\.\d{2})\s*%/);
  const acc = accMatch && Number(accMatch[1]) <= 100 ? Number(accMatch[1]) : null;
  const scoreMatch = text.match(/\b([01]\d{6})\b/);
  const score = scoreMatch && Number(scoreMatch[1]) <= 1000000 ? Number(scoreMatch[1]) : null;
  const body = text.replace(/\b[01]\d{6}\b|\d{1,3}\.\d{2}\s*%/g, ' ');
  const mc = body.match(/\b(\d{1,4})[ \t]+MaxCombo\b/i) || body.match(/\bMaxCombo[ \t:]+(\d{1,4})\b/i);
  const maxCombo = mc ? Number(mc[1]) : null;
  const knownNotes = expectedTotalNotes >= 50;
  const labelled = /Perfect/i.test(text) && /Good|Bad|Miss/i.test(text);
  // Song select also shows the best score and accuracy. Those two alone
  // must not switch to results or count a song while browsing charts.
  const hasContext = labelled || (acc !== null && /MaxCombo|Accur|Early|Late/i.test(text));
  const pending = { score, acc, maxCombo, hasJudges: false, source: '', confidence: 0 };
  const choices = [];

  function consider(values, source, confidence) {
    if (values.length !== 4) return;
    const missing = values.filter(v => v == null).length;
    if (missing) {
      if (missing !== 1 || !knownNotes || acc === null || score === null) return;
      const remainder = expectedTotalNotes - values.reduce((sum, n) => sum + (n ?? 0), 0);
      values = values.map(n => n ?? remainder);
    }
    if (values.some(v => !Number.isInteger(v) || v < 0)) return;
    const [perfect, good, bad, miss] = values;
    const hits = perfect + good;
    const notes = hits + bad + miss;
    if (notes < 30 || notes > 4500 || (knownNotes && notes !== expectedTotalNotes)) return;
    if (!knownNotes && (acc === null || score === null)) return;
    if (!hasContext && !(score !== null && acc !== null) && !(knownNotes && (acc !== null || score !== null))) return;
    const accuracy = (perfect + good * 0.65) * 100 / notes;
    if (acc !== null && Math.abs(accuracy - acc) > 0.011) return;
    let peak = maxCombo;
    if (score !== null) {
      const implied = Math.round((score - scoreFor(perfect, good, 0, notes)) * notes / 100000);
      if (peak === null) peak = implied;
      if (Math.abs(scoreFor(perfect, good, peak, notes) - score) > 1) return;
    }
    if (peak !== null && (peak > hits || peak < Math.ceil(hits / (bad + miss + 1)))) return;
    choices.push({ score, acc, maxCombo: peak, perfect, good, bad, miss, hasJudges: true, source, confidence });
  }

  const digit = token => {
    const digits = cleanNumericToken(String(token ?? ''));
    return digits && digits.length <= 4 ? Number(digits) : null;
  };
  if (Array.isArray(columns) && columns.length === 4) {
    const values = columns.map(c => c && c.confidence >= 0.78 ? digit(c.text) : null);
    const confidences = columns.filter((_, i) => values[i] !== null).map(c => c.confidence);
    if (confidences.length >= 3) consider(values, 'settlement_columns', Math.min(...confidences));
  }
  if (packedPgmText && (!packedGroupCount || packedGroupCount === 4)) {
    const tokens = String(packedPgmText).trim().split(/[\s,]+/);
    const values = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token === '500') values.push(digit(tokens[++i]));
      else if (stripAnchor500(token)) values.push(digit(stripAnchor500(token)));
    }
    if (!values.includes(null)) consider(values, 'settlement_packed_ocr', 0.91);
  }

  const row = body.replace(/\b\d{1,4}[ \t]+MaxCombo\b|\bMaxCombo[ \t:]+\d{1,4}\b/gi, ' ');
  if (labelled) {
    const labels = ['Perfect', 'Good', 'Bad', 'Miss'];
    const before = labels.map(label => {
      const match = row.match(new RegExp('\\b([0-9oOIl|BSZDQ]{1,4})[ \\t]+' + label + '\\b', 'i'));
      return match ? digit(match[1]) : null;
    });
    const after = labels.map(label => {
      const match = row.match(new RegExp('\\b' + label + '[ \\t:]+([0-9oOIl|BSZDQ]{1,4})\\b', 'i'));
      return match ? digit(match[1]) : null;
    });
    for (const values of [before, after]) consider(values, 'settlement_label_ocr', 0.86);
  }
  if (acc !== null) {
    for (const line of row.split(/[\r\n]+/)) {
      if (/Early|Late/i.test(line)) continue;
      const values = (line.match(/\b[0-9oOIl|BSZDQ]{1,4}\b/g) || []).map(digit).filter(v => v !== null);
      // Interleaved labels can be in OCR reading order instead of column order.
      if (values.length === 4 && /^[\dOoIl|BSZDQ, \t]+$/.test(line)) {
        consider(values, 'settlement_checksum_ocr', 0.8);
      }
      if (hasContext && !choices.length && knownNotes && values.length <= 2 && values.length && values.reduce((a, b) => a + b) === expectedTotalNotes) {
        consider([values[0], values[1] ?? 0, 0, 0], 'settlement_checksum_ocr', 0.8);
      }
    }
  }
  if (!choices.length) return hasContext ? pending : null;
  const first = choices[0];
  const conflict = choices.some(c => c.perfect !== first.perfect || c.good !== first.good || c.bad !== first.bad || c.miss !== first.miss);
  return conflict ? pending : first;
}

// ==================== PERSISTENT OCR WORKER WRAPPER ====================
class PersistentOcrWorker {
  constructor() {
    this.proc = null;
    this.ready = false;
    this.languages = [];
    this.seq = 1;
    this.pending = new Map();
    this.buf = '';
    this.startPromise = null;
  }

  async ensureStarted() {
    if (this.proc && this.ready) return;
    if (this.startPromise) return this.startPromise;

    this.startPromise = new Promise((resolve, reject) => {
      const powershell = path.join(process.env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
      const proc = spawn(powershell, [
        '-NoProfile',
        '-ExecutionPolicy', 'Bypass',
        '-File', WORKER_SCRIPT, resolvePrecompiledWorker() || ''
      ], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      });
      this.proc = proc;
      this.buf = '';

      const timeout = setTimeout(() => {
        if (this.proc === proc) this.stop();
        reject(new Error('WinRT OCR 工作进程启动超时'));
      }, 15000);

      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (chunk) => {
        if (this.proc !== proc) return;
        this.buf += chunk;
        let nl;
        while ((nl = this.buf.indexOf('\n')) !== -1) {
          const line = this.buf.slice(0, nl).trim();
          this.buf = this.buf.slice(nl + 1);
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch (_) { continue; }
          if (msg.ready) {
            this.ready = true;
            this.languages = Array.isArray(msg.languages) ? msg.languages : [];
            clearTimeout(timeout);
            resolve();
            continue;
          }
          if (msg.id && this.pending.has(msg.id)) {
            const w = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            clearTimeout(w.timer);
            w.resolve(msg);
          }
        }
      });

      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', () => {});

      const exited = err => {
        clearTimeout(timeout);
        reject(err);
        if (this.proc === proc) this.stop();
      };
      proc.once('error', exited);
      proc.stdin.on('error', exited);
      proc.once('exit', () => exited(new Error('OCR 工作进程已退出')));
    });

    return this.startPromise;
  }

  async call(payload, timeoutMs = 5500) {
    await this.ensureStarted();
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('OCR 请求超时'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc.stdin.write(JSON.stringify({ ...payload, id }) + '\n', 'utf8');
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  stop() {
    this.ready = false;
    this.startPromise = null;
    for (const w of this.pending.values()) {
      clearTimeout(w.timer);
      w.reject(new Error('OCR 工作进程已停止'));
    }
    this.pending.clear();
    if (this.proc) {
      try { this.proc.stdin.write('{"cmd":"quit"}\n'); } catch (_) {}
      try { this.proc.kill(); } catch (_) {}
      this.proc = null;
    }
  }
}

function normalizeCaptureConfig(config) {
  const cfg = { ...config };
  if (cfg.captureType === 'window') {
    cfg.windowTitle = String(cfg.windowTitle || '').replace(/ \(\d+×\d+\)$/, '');
    if (Number(cfg.targetFps) === 30) cfg.targetFps = 60;
  }
  cfg.captureType = cfg.captureType === 'obs' ? 'obs' : 'wgc';
  const limit = cfg.captureType === 'obs' ? 30 : 60;
  cfg.targetFps = Math.max(2, Math.min(limit, Math.round(Number(cfg.targetFps) || limit)));
  return cfg;
}

class PhigrosReader {
  constructor({ runtimeDir, catalog, onStateUpdate, onRhythmTick, fixedTotalNotes = 0, getChartPosition,
    visionMode = process.env.PHIGROS_VISION_MODE }) {
    this.visionMode = visionModes.has(visionMode) ? visionMode : 'auto';
    this.useCvEffects = ['opencv', 'opencv-effects'].includes(this.visionMode);
    this.runtimeDir = runtimeDir;
    this.catalog = catalog;
    this.fixedTotalNotes = fixedTotalNotes;
    this.getChartPosition = getChartPosition;
    this.debugFramePath = path.join(runtimeDir, 'phigros-debug.png');
    this.onStateUpdate = onStateUpdate;
    this.onRhythmTick = onRhythmTick || onStateUpdate;
    this.worker = new PersistentOcrWorker();
    this.windowWorker = new WindowWorker();
    this.obs = new ObsWsClient();

    this.running = false;
    this.loopTimer = null;
    this.sourceId = 0;
    this.debugActiveUntil = 0;
    this.hashingCovers = false;
    this.config = {
      captureType: 'wgc',
      obsUrl: 'ws://127.0.0.1:4455',
      obsPassword: '',
      obsSourceName: '',
      windowHwnd: 0,
      windowTitle: '',
      previewFps: 0,
      targetFps: 60
    };

    this.fpsWindow = [];
    this.resetRunState();
    this.status = {
      running: false,
      phase: 'idle',
      connected: false,
      lastError: '',
      lastMs: 0,
      capMs: 0,
      capMethod: '',
      captureFps: 0,
      droppedFrames: 0,
      reconnects: 0,
      windowError: '',
      actualFps: 0,
      totalNotes: 0,
      ocrLanguages: [],
      titleMatchMethod: '',
      lastRaw: null
    };
  }

  requestDebugFrame(ttlMs = 6000) {
    this.debugActiveUntil = Date.now() + ttlMs;
  }

  resetRunState() {
    this.phase = 'idle';
    this.tickCount = 0;
    this.curScore = 0;
    this.pendingScore = null;
    this.curCombo = 0;
    this.maxCombo = 0;
    this.lastComboScore = 0;
    this.comboDrop = null;
    this.pendingCombo = null;
    this._resetJudges();
    this.catalogNotesLocked = Boolean(this.fixedTotalNotes);
    this.lowScoreStreak = 0;
    this.retryBar = null;
    this.noScoreStreak = 0;
    this.hudHiddenSince = null;
    this.playEntryStreak = 0;
    this.lastEntryScore = -1;
    this.lastValidScoreAt = 0;
    this.lastScoreChangeAt = 0;
    this.lastMatchingScoreAt = 0;
    this.lastMetaReadAt = 0;
    this.lastResultCheckAt = 0;
    this.lastSongSelectCheckAt = 0;
    this.lastDebugSaveAt = 0;
    this.lastLineScanAt = 0;
    this.runStartedAt = 0;
    this.runCounted = false;
    this.lastRunBar = null;
    this.hiddenMs = 0;

    // Smooth anchored progress timeline + anti-glitch bar filter state
    this.timelineAnchorAt = 0;
    this.progressRatio = 0.01;
    this.barStreak = [];
    this.barCalibratedOnce = false;
    this.lastStableBar = -1;
    this.lastStableBarAt = 0;

    // Multi-frame title voting + fingerprint lock state
    this.metaLocked = false;
    this.titleStrongLocked = false;
    this.titleVotes = new Map();
    this.titleVoteFrames = 0;
    this.rawTitleHistory = [];
    this.titleMatchMethod = '';
    this.pendingTitle = '';
    this.titleConfirmCount = 0;
    this.lockedEntry = null;
    this.lockedTitle = '';
    this.lockedDiff = '';
    this.lockedLevelNum = 0;
    this.lockedLevelLabel = '';
    this.lockedBpm = '';
    this.lockedDuration = 145;
    this.lockedTotalNotes = this.fixedTotalNotes;
    this.lockedCoverUrl = '';
    this.settlementCropSavedForRun = false;
    this.lastSongSelectKey = '';
  }

  async syncVisualHashes() {
    if (!this.running || this.hashingCovers || !this.catalog?.getCoversNeedingHash) return;
    const files = this.catalog.getCoversNeedingHash();
    if (!files.length) return;
    this.hashingCovers = true;
    try {
      const res = await this.worker.call({ cmd: 'hash_files', files: files.slice(0, 60) }, 12000);
      if (res && res.ok && Array.isArray(res.hashes)) {
        for (const h of res.hashes) {
          this.catalog.setVisualHash(h.key, { dhash: h.dhash, rgb: h.rgb }, !h.isOfficial);
        }
      }
    } catch (_) {} finally {
      this.hashingCovers = false;
    }
  }

  async listWindows() {
    const res = await this.worker.call({ cmd: 'list_windows' }, 8000);
    return res.ok ? (res.windows || []) : [];
  }

  async listObsSources(obsUrl, obsPassword) {
    const tmp = new ObsWsClient();
    try {
      await tmp.connect(obsUrl || 'ws://127.0.0.1:4455', obsPassword || '');
      return await tmp.listInputs();
    } finally {
      tmp.disconnect();
    }
  }

  async start(cfg) {
    const config = normalizeCaptureConfig({ ...this.config, ...cfg });
    if (![15, 30].includes(config.previewFps)) config.previewFps = 0;
    if (config.captureType === 'obs' && !config.obsSourceName) throw new Error('请先选择 OBS 里的平板投屏来源');
    if (config.captureType === 'wgc' && !config.windowHwnd && !config.windowTitle) throw new Error('请先选择要抓取的投屏窗口');
    this.stop();
    this.config = config;
    this.resetRunState();
    this.running = true;
    this.retryDelay = 1000;
    Object.assign(this.status, {
      running: true, lastError: '', windowError: '', detailError: '', lastRaw: null,
      duplicateWindows: null, lastFrameAt: null,
      ocrLanguages: [], reconnects: 0, droppedFrames: 0
    });
    this.syncVisualHashes().catch(() => {});
    if (config.captureType === 'obs') this._useObs();
    else this._connectWindow();
    return this.getStatus();
  }

  stop() {
    this.running = false;
    clearTimeout(this.retryTimer);
    this.windowWorker.stop();
    this._switchSource('');
    this.worker.stop();
    this.status.running = false;
    this.status.phase = 'idle';
  }

  reconnect() {
    if (!this.running) return;
    this._clearChartPending();
    this.chartSync?.onReconnect(this.frameTime);
    clearTimeout(this.retryTimer);
    this.windowWorker.stop();
    this.status.reconnects++;
    this.retryDelay = 1000;
    if (this.config.captureType === 'obs') this._useObs();
    else {
      if (this.status.capMethod !== 'obs') this._switchSource('');
      this._connectWindow();
    }
  }

  setTargetFps(targetFps) {
    this.config = normalizeCaptureConfig({ ...this.config, targetFps });
    if (this.running && this.config.captureType === 'wgc') {
      this.windowWorker.send(this._windowSettings());
    }
  }

  setPreviewFps(fps) {
    if (this.config.previewFps === fps) return;
    this.config.previewFps = [15, 30].includes(fps) ? fps : 0;
    this.nextPreviewAt = 0;
    if (this.running && this.config.captureType === 'wgc') this.windowWorker.send(this._windowSettings());
  }

  _switchSource(method) {
    this._clearChartPending();
    this.chartSync?.onSourceSwitch(this.frameTime);
    // A late OBS response must not advance the solver after WGC takes over.
    this.sourceId++;
    clearTimeout(this.loopTimer);
    this.obs.disconnect();
    this.fpsWindow = [];
    this.obsSequence = 0;
    this.nextPreviewAt = 0;
    // WGC can deliver its only frame over the pipe before OCR is ready.
    if (method !== 'wgc' || this.status.capMethod === 'obs') this.onPreviewReset?.();
    this.detailRequest = null;
    this.nextDetails = null;
    this.zeroRetry = null;
    this.lastMetaReadAt = this.lastResultCheckAt = this.lastSongSelectCheckAt = 0;
    Object.assign(this.status, {
      capMethod: method, connected: false, captureFps: 0, actualFps: 0, width: 0, height: 0,
      capMs: 0, lastMs: 0, lastError: '', detailError: ''
    });
  }

  _windowSettings() {
    this.scanningJudges = this.phase === 'playing';
    return { targetFps: this.config.targetFps, scanJudges: this.scanningJudges,
      previewFps: this.status.capMethod === 'obs' ? 0 : this.config.previewFps };
  }

  _connectWindow() {
    const { windowHwnd, windowTitle } = this.config;
    const options = { windowHwnd: Number(windowHwnd) || 0, windowTitle, ...this._windowSettings() };
    this.windowWorker.start(options, message => this._windowMessage(message), error => {
      if (!this.running) return;
      this.status.windowError = error.message;
      this.status.duplicateWindows = error.duplicateWindows || null;
      if (this.status.capMethod !== 'obs') {
        if (this.config.obsSourceName) this._useObs();
        else this._switchSource('');
      }
      this.onConnection?.();
      if (this.config.autoReconnect === false) return;
      this.retryTimer = setTimeout(() => {
        this.status.reconnects++;
        this._connectWindow();
      }, this.retryDelay);
      this.retryDelay = Math.min(5000, this.retryDelay * 2);
    }, jpeg => {
      if (this.running && this.config.previewFps && this.status.capMethod !== 'obs') this.onPreview?.(jpeg);
    });
  }

  _windowMessage(message) {
    if (!this.running) return;
    if (message.ready) {
      this.config.windowHwnd = message.hwnd;
      this.status.ocrLanguages = message.languages;
      this.windowWorker.send(this._windowSettings());
      return;
    }
    if (!message.ocr) {
      const request = this.detailRequest;
      if (!request || message.id !== request.id) return;
      this.detailRequest = null;
      this.status.detailError = message.detailError || '';
      if (request.run === this.runStartedAt && request.phase === this.phase) this.nextDetails = message.details;
      return;
    }
    if (this.status.capMethod !== 'wgc') {
      const fromObs = this.status.capMethod === 'obs';
      this._switchSource('wgc');
      if (fromObs && this.config.previewFps) this.windowWorker.send(this._windowSettings());
      this.retryDelay = 1000;
      this.status.windowError = '';
      this.status.duplicateWindows = null;
      this.priorDrops = this.status.droppedFrames;
      this.tickOffset = Date.now() - message.ticks / 10000;
    }
    this.status.droppedFrames = this.priorDrops + message.dropped;
    const now = Math.round(this.tickOffset + message.ticks / 10000);
    this._recordFrame(message);
    if (this.nextDetails) {
      Object.assign(message.ocr, this.nextDetails);
      this.nextDetails = null;
    }
    const analysisStart = performance.now();
    this._processAnalysis(message.ocr, now);
    this.onTiming?.(message.capMs + message.ms + (performance.now() - analysisStart));

    // At most one native-resolution request in flight. Never repeat a
    // settlement response on another HUD frame to confirm it twice.
    const opts = this.detailRequest ? {} : this.analysisOptions(now);
    if (opts.readMeta || opts.checkResult || opts.checkSongSelect) {
      opts.id = message.sequence;
      this.detailRequest = { id: opts.id, run: this.runStartedAt, phase: this.phase };
    }
    if (opts.id || opts.debugPath || this.scanningJudges !== (this.phase === 'playing')) {
      this.windowWorker.send({ ...opts, ...this._windowSettings() });
    }
  }

  _recordFrame({ sequence, capMs, ms, width, height }) {
    const t = performance.now();
    const connected = this.status.connected;
    const samples = this.fpsWindow;
    samples.push({ t, sequence });
    while (samples[0].t < t - 2000) samples.shift();
    const elapsed = t - samples[0].t;
    const fps = count => elapsed < 500 ? 0 : Math.round(count * 10000 / elapsed) / 10;
    Object.assign(this.status, {
      connected: true, lastError: '', width, height, lastFrameAt: Date.now(),
      capMs: Math.round(capMs * 10) / 10, lastMs: Math.round(ms * 10) / 10,
      captureFps: fps(sequence - samples[0].sequence), actualFps: fps(samples.length - 1)
    });
    if (!connected) this.onConnection?.();
  }

  getStatus() {
    const latest = this.fpsWindow.at(-1);
    const stale = !latest || performance.now() - latest.t > 1500;
    return {
      ...this.status,
      captureFps: stale ? 0 : this.status.captureFps,
      actualFps: stale ? 0 : this.status.actualFps,
      fallback: this.config.captureType === 'wgc' && this.status.capMethod === 'obs',
      settlementLocked: this.settlementLocked,
      activeNoteTracks: this.breakTracker.notes.tracks.filter(t => !t.result).length,
      inferredMiss: this.breakTracker.inferred,
      totalNotes: this.lockedTotalNotes || 0,
      coverUrl: this.lockedCoverUrl || '',
      ocrLanguages: this.status.capMethod === 'wgc' ? this.status.ocrLanguages : this.worker.languages,
      titleMatchMethod: this.titleMatchMethod || '',
      config: {
        captureType: this.config.captureType,
        obsUrl: this.config.obsUrl,
        obsSourceName: this.config.obsSourceName,
        windowHwnd: this.config.windowHwnd,
        windowTitle: this.config.windowTitle,
        targetFps: this.config.targetFps
      },
      hasDebugFrame: fs.existsSync(this.debugFramePath)
    };
  }

  analysisOptions(now) {
    this.tickCount++;
    // 1. Read bottom-left TITLE/LEVEL at native resolution until strongly locked (multi-frame voting!)
    const needMeta = (!this.titleStrongLocked && this.phase === 'playing' && (now - this.lastMetaReadAt >= 520)) ||
      (!this.metaLocked && this.phase === 'idle' && (now - this.lastMetaReadAt >= 750));

    // 2. NEVER stall gameplay with Settlement OCR! Only check Settlement when top-right SCORE disappeared!
    // Once Settlement judges are locked, slow down polling; while on Settlement with hasJudges=false, retry briskly (320ms)!
    const scoreGone = this.phase !== 'playing' || (this.noScoreStreak >= 2 && now - this.lastValidScoreAt >= 150);
    const resInterval = this.phase === 'playing'
      ? 420
      : (this.phase === 'result' && !this.settlementLocked ? 320 : 850);
    const needResult = scoreGone && (now - this.lastResultCheckAt >= resInterval);
    const wantResultCrop = needResult && Boolean(this.catalog?.saveCroppedCover) && (!this.settlementCropSavedForRun || !this.lockedCoverUrl);

    // 3. Check Song Select (idle only, ~1.2s interval) for visual hash pre-warm & offline right-jacket crop!
    const needSongSelect = (this.phase === 'idle') && (now - this.lastSongSelectCheckAt >= 1200);

    // 4. Sample the judgement line independently of score OCR.
    const scanLineColor = (this.phase === 'playing' || (this.phase === 'idle' && this.zeroRetry != null)) &&
      now - this.lastLineScanAt >= 30;

    // 5. Save a debug image only when the Dock ROI preview is open.
    const saveDebug = (now < this.debugActiveUntil) && (now - this.lastDebugSaveAt >= 700);

    if (needMeta) this.lastMetaReadAt = now;
    if (needResult) this.lastResultCheckAt = now;
    if (needSongSelect) this.lastSongSelectCheckAt = now;
    if (scanLineColor) this.lastLineScanAt = now;
    if (saveDebug) this.lastDebugSaveAt = now;

    return {
      width: needResult ? 1600 : (needMeta || needSongSelect ? 1024 : 768),
      readMeta: needMeta,
      checkResult: needResult,
      wantResultCrop,
      checkSongSelect: needSongSelect,
      wantSongSelectCrop: needSongSelect && Boolean(this.catalog?.saveCroppedCover),
      scanLineColor,
      scanJudges: this.phase === 'playing',
      forceHud: this.tickCount <= 2,
      debugPath: saveDebug ? this.debugFramePath : ''
    };
  }

  _useObs() {
    this._switchSource('obs');
    this.obsDelay = 1000;
    this.nextObsAt = performance.now();
    this._loopStep(this.sourceId);
  }

  async _loopStep(sourceId) {
    if (!this.running || sourceId !== this.sourceId) return;
    try {
      if (!this.obs.identified) await this.obs.connect(this.config.obsUrl, this.config.obsPassword);
      if (sourceId !== this.sourceId) return;
      const opts = this.analysisOptions(Date.now());
      const width = opts.width, height = Math.round(width * 10 / 16);
      const start = performance.now();
      const image = await this.obs.getSourceScreenshot(this.config.obsSourceName, width, height);
      if (sourceId !== this.sourceId) return;
      const capMs = performance.now() - start;
      if (!image) throw new Error('OBS 返回空画面（请确认平板源可见）');
      const fps = this.config.previewFps;
      const now = performance.now();
      if (fps && this.onPreview && now >= this.nextPreviewAt) {
        const interval = 1000 / fps;
        this.nextPreviewAt = Math.max(this.nextPreviewAt || now, now - interval / 2) + interval;
        // OBS v5 returns a JPEG data URL. Decode only frames due for preview.
        this.onPreview(Buffer.isBuffer(image) ? image : Buffer.from(image.slice(image.indexOf(',') + 1), 'base64'));
      }
      const sequence = ++this.obsSequence;
      const ocr = await this.worker.call({ cmd: 'analyze_base64', img: image, opts });
      if (sourceId !== this.sourceId) return;
      if (!ocr?.ok) throw new Error(ocr?.error || 'OCR 分析失败');
      this._recordFrame({ sequence, capMs, ms: ocr.ms || 0, width, height });
      this.obsDelay = 1000;
      this._processAnalysis(ocr, Date.now());
      this.onTiming?.(performance.now() - start);
    } catch (err) {
      if (sourceId !== this.sourceId) return;
      const password = this.config.obsPassword;
      this.status.lastError = password && err.message.includes(password) ? 'OBS 采集失败，请检查连接设置' : err.message;
      this.status.connected = false;
      this._clearChartPending();
      this.chartSync?.onReconnect(this.frameTime);
      this.fpsWindow = [];
      this.onPreviewReset?.();
      this.onConnection?.();
      if (this.config.autoReconnect === false) return;
      this.nextObsAt = performance.now() + this.obsDelay;
      this.loopTimer = setTimeout(() => {
        this.status.reconnects++;
        this._loopStep(sourceId);
      }, this.obsDelay);
      this.obsDelay = Math.min(5000, this.obsDelay * 2);
      return;
    }
    const interval = 1000 / Math.min(30, this.config.targetFps);
    const now = performance.now();
    this.nextObsAt = Math.max(now, this.nextObsAt + interval);
    this.loopTimer = setTimeout(() => this._loopStep(sourceId), this.nextObsAt - now);
  }

  // Seamlessly update song duration mid-song WITHOUT causing ANY forward/backward progress jump!
  _updateLockedDuration(newDur, now) {
    const validDur = Math.round(Number(newDur) || 0);
    if (validDur < 25 || validDur > 900 || validDur === this.lockedDuration) return false;
    this.lockedDuration = validDur;
    if (this.phase === 'playing' && this.timelineAnchorAt > 0) {
      // Keep current visual progressRatio 100% continuous by re-anchoring timeline!
      this.timelineAnchorAt = now - Math.round(this.progressRatio * validDur * 1000);
    }
    return true;
  }

  _applyLockedEntry(ent, method, now, strong = false) {
    if (!ent || !ent.title) return false;
    const titleChanged = ent.title !== this.lockedTitle;
    this.lockedEntry = ent;
    this.lockedTitle = ent.title;
    this.titleMatchMethod = method || this.titleMatchMethod;
    if (strong) {
      this.metaLocked = true;
      this.titleStrongLocked = true;
    }
    if (ent.bpm) this.lockedBpm = ent.bpm;
    if (ent.durationSec) this._updateLockedDuration(ent.durationSec, now);
    const coverUrl = this.catalog ? this.catalog.getCoverUrl(ent) : '';
    if (coverUrl) this.lockedCoverUrl = coverUrl;
    else if (titleChanged) this.lockedCoverUrl = '';

    if (!this.fixedTotalNotes && this.lockedDiff && ent.notes && ent.notes[this.lockedDiff]) {
      this.lockedTotalNotes = ent.notes[this.lockedDiff];
      this.catalogNotesLocked = true;
    }
    if (titleChanged) {
      this._triggerOnlineEnrich(ent);
    }
    return titleChanged;
  }

  _triggerOnlineEnrich(entry) {
    if (!entry || !this.catalog?.enrichSong) return;
    const run = this.runStartedAt;
    this.catalog.enrichSong(entry).then((enriched) => {
      if (!enriched || !this.running || run !== this.runStartedAt || this.settlementLocked) return;
      // Refresh visual hash index for newly downloaded official cover in background
      this.syncVisualHashes().catch(() => {});
      if (this.lockedTitle && enriched.title !== this.lockedTitle) return;
      const now = Date.now();
      let changed = false;
      if (enriched.durationSec && this._updateLockedDuration(enriched.durationSec, now)) {
        changed = true;
      }
      if (enriched.bpm && enriched.bpm !== this.lockedBpm) {
        this.lockedBpm = enriched.bpm;
        changed = true;
      }
      const coverUrl = this.catalog.getCoverUrl(enriched);
      if (coverUrl && coverUrl !== this.lockedCoverUrl) {
        this.lockedCoverUrl = coverUrl;
        changed = true;
      }
      if (!this.fixedTotalNotes && this.lockedDiff && enriched.notes && enriched.notes[this.lockedDiff]) {
        const n = enriched.notes[this.lockedDiff];
        if (n && (n !== this.lockedTotalNotes || !this.catalogNotesLocked)) {
          this.lockedTotalNotes = n;
          this.catalogNotesLocked = true;
          changed = true;
        }
      }
      if (changed && this.phase === 'playing') {
        this._recomputeLiveJudges(null, now);
        this._emitCurrentPlaying(false, true);
      }
    }).catch(() => {});
  }

  // Multi-frame voting on native high-res title OCR candidates (immune to 1-frame judgment-line occlusion!)
  _voteTitleCandidates(candidates, now) {
    if (!this.catalog || !Array.isArray(candidates) || !candidates.length) return false;
    const cleanCands = candidates.map((s) => String(s || '').trim()).filter(Boolean);
    if (!cleanCands.length) return false;

    this.rawTitleHistory.push(...cleanCands);
    if (this.rawTitleHistory.length > 12) this.rawTitleHistory = this.rawTitleHistory.slice(-12);
    this.titleVoteFrames++;

    const ctx = {
      diff: this.lockedDiff || '',
      level: this.lockedLevelNum || 0,
      notes: this.calibratedNotes || 0,
      noteTolerance: this.curCombo >= 20 ? 3 : 6
    };

    const m = this.catalog.matchSong(cleanCands, ctx);
    if (!m || !m.entry) return false;

    const ent = m.entry;
    const voteKey = ent._key || ent.title.toLowerCase();
    const cur = this.titleVotes.get(voteKey) || { entry: ent, weight: 0, count: 0, matched: m.matched, method: m.method };

    let w = 0.5;
    if (m.matched) {
      if (m.similarity >= 0.94) w = 2.4;
      else if (m.similarity >= 0.84) w = 1.6;
      else if (m.similarity >= 0.74) w = 1.1;
      else w = 0.85;
      cur.matched = true;
      cur.entry = ent;
      cur.method = m.method;
    } else {
      w = 0.45;
    }
    cur.weight += w;
    cur.count += 1;
    this.titleVotes.set(voteKey, cur);

    // Pick best voted entry
    let best = null;
    for (const v of this.titleVotes.values()) {
      if (!best || (v.matched !== best.matched ? v.matched : v.weight > best.weight)) {
        best = v;
      }
    }
    if (!best) return false;

    let changed = false;
    // Display immediately on high-confidence catalog hit or 2+ frames agreement
    if ((best.matched && best.weight >= 1.5) || (!best.matched && best.count >= 2 && !this.lockedTitle)) {
      const strong = best.matched && (best.weight >= 3.4 || (best.count >= 2 && best.weight >= 2.8)) && Boolean(this.lockedLevelLabel);
      if (this._applyLockedEntry(best.entry, best.method || 'ocr_vote', now, strong)) {
        changed = true;
      }
      if (best.matched && best.weight >= 1.5) this.metaLocked = true;
    }
    return changed;
  }

  // Joint Fingerprint Locator: (Difficulty + Level + Live Self-Calibrated N or Settlement Exact N) + Weak OCR hints!
  _tryFingerprintLock(now, exactSettlementN = 0) {
    if (!this.catalog || !this.catalog.matchByFingerprint || !this.lockedDiff) return false;
    const nVal = exactSettlementN > 0 ? exactSettlementN : this.calibratedNotes;
    if (!nVal || nVal < 50) return false;

    // Wait until live self-calibration has enough combo precision unless Settlement gave exact P+G+B+M
    if (!exactSettlementN && this.curCombo < 10 && this.nSamples.length < 3) return false;

    const tol = exactSettlementN > 0
      ? 0
      : Math.max(2, Math.min(8, Math.ceil(nVal / Math.max(10, this.curCombo * 1.4))));

    const fp = this.catalog.matchByFingerprint({
      diff: this.lockedDiff,
      level: this.lockedLevelNum || 0,
      notes: nVal,
      tolerance: tol,
      titleCandidates: this.rawTitleHistory
    });

    if (!fp || !fp.entry) return false;

    // Check whether current locked title is missing, raw/unmatched, or contradicts the calibrated N!
    const curNotes = this.lockedEntry && this.lockedEntry.notes && this.lockedEntry.notes[this.lockedDiff];
    const currentContradicts = !this.lockedEntry || !this.lockedEntry.id ||
      (curNotes && Math.abs(curNotes - nVal) > Math.max(6, tol * 2));

    if (currentContradicts || (!this.titleStrongLocked && fp.confidence >= 0.88)) {
      const strong = Boolean(exactSettlementN > 0 || fp.unique || fp.confidence >= 0.90);
      return this._applyLockedEntry(fp.entry, fp.method, now, strong);
    }
    return false;
  }

  _trySelfCalibrateN(score, combo, now) {
    if (this.catalogNotesLocked || this.hasBrokenCombo || combo < 5 || score < 2000) return false;
    const previous = this.nSamples.at(-1);
    if (previous && (previous.combo >= combo || previous.score >= score)) return false;
    this.nSamples.push({ combo, score });
    if (this.nSamples.length > 6) this.nSamples.shift();
    if (this.nSamples.length < 4) return false;

    const notes = fitComboNotes(this.nSamples);
    if (!notes || notes === this.lockedTotalNotes) return false;
    this.calibratedNotes = notes;
    this.lockedTotalNotes = notes;
    this._tryFingerprintLock(now, 0);
    return true;
  }

  _readHud(ocr, now, comboInk) {
    if (/^o{7}$/i.test(String(ocr.scoreText ?? '').trim())) {
      const opening = this.curScore === 0 && ocr.templateScoreGroups === 7 &&
        ocr.templateScoreText === '0000000' && ocr.templateScoreConfidence >= 0.70;
      return { score: opening ? 0 : null, combo: null };
    }
    const hud = extractHudCandidates(ocr, comboInk, this.visionMode);
    const scores = rankDigits(hud.scoreCandidates, hud.scoreOccluded);
    const combos = rankDigits(hud.comboCandidates, hud.comboOccluded);
    if (!combos.some(c => c.reliable)) combos.push({ value: null, weight: 0, reliable: true });
    const playing = this.phase === 'playing' || this.phase === 'idle' && this.runStartedAt > 0;
    const notes = playing ? this.lockedTotalNotes : this.fixedTotalNotes;
    const dt = Math.max(0, now - this.lastMatchingScoreAt);
    // A covered glyph can turn a chord into an exact but false Good pair.
    // Use the score grid only to fill an explicitly missing digit, and only
    // with independent combo readings, a gold line and an existing AP.
    const ap = playing && notes >= 50 && this.playStatus === 'AP' && ocr.lineColor === 'gold' && this.liveJudges;
    const streak = ap && combos.find(c => c.reliable && c.value > ap.perfect && c.value <= notes && c.sources.size >= 2);
    const apScore = streak && Math.round(scoreFor(streak.value, 0, streak.value, notes));
    const glyphs = String(ocr.scoreText ?? '').trim();
    if (streak && /^\d*\?\d*$/.test(glyphs) && glyphs.length === 7 && ocr.goldPx > (ocr.whitePx ?? 0) &&
        Number(glyphs.replace('?', String(this.curScore).padStart(7, '0')[glyphs.indexOf('?')])) === apScore) {
      return { score: apScore, combo: streak.value };
    }
    let best = -Infinity, result = { score: null, combo: null };
    for (const s of scores) {
      const score = s.value;
      for (const c of combos) {
        const combo = c.value;
        const match = this.scoreDecoder.assess(score, combo, notes, ocr.comboInk >= 18);
        if (c === streak && match?.goodGrowth > 0 && s.sources.size === 1 && scores.length > 1 &&
            changedDigits(score, apScore) === 1) continue;
        if (!s.reliable && (!score || !match?.exact || !match.feasible)) continue;
        if (!c.reliable && !match?.exact) continue;
        let rank = s.weight + c.weight;
        if (match) {
          rank += match.feasible ? 3 : -3;
          if (match.exact) {
            rank += 3;
            if (playing && match.peak < this.maxCombo) rank -= 1;
            if (ocr.lineColor !== 'cyan') rank -= Math.min(2, match.goodGrowth * 0.6);
          }
          if (playing && (score - this.curScore) * notes > (5 + Math.ceil(dt * 0.06)) * 1000000) rank -= 7;
        }
        if (rank > best) {
          best = rank;
          result = { score, combo, corroborated: s.sources.size >= 2 };
        }
      }
    }
    return result;
  }

  _filterScore(rawScore, now, combo, comboVisible, lineColor, corroborated = false) {
    if (this.settlementLocked) return false;
    if (rawScore === this.curScore) {
      this.lastMatchingScoreAt = now;
      this.pendingScore = null;
      return false;
    }

    const N = this.lockedTotalNotes || 0;
    const unitNote = N >= 50 ? (1000000 / N) : 1500;
    const increase = rawScore - this.curScore;
    // Check before replaying a recovery window: a damaged last digit can
    // round to exactly the same numerator as the last accepted score.
    if (N >= 50 && increase > 0 && increase < Math.floor(585000 / N) - 2) return false;
    if (increase > 0 && N >= 50 && !combo && !corroborated) {
      const idleMs = now - this.lastScoreChangeAt;
      const highDigits = idleMs >= 1500 && increase >= 10000 && changedDigits(rawScore, this.curScore) <= 2;
      const stalled = idleMs >= 1500 && this.lastMatchingScoreAt - this.lastScoreChangeAt >= 750;
      const coveredStreak = comboVisible && this.liveJudges && !this.hasBrokenCombo && idleMs >= 1000;
      if (highDigits || ((stalled || coveredStreak) && !this.scoreDecoder.canAdvance(rawScore, null, comboVisible, true))) return false;
    }

    // Conflicting readings must reach the replay window even if the normal
    // forward filter would discard them. Never replay an impossible jump.
    const dt = Math.max(0, now - this.lastMatchingScoreAt);
    const maxHits = 5 + Math.ceil(dt * 0.06);
    if (this.scoreDecoder.notes === N && Math.abs(rawScore - this.curScore) <= maxHits * unitNote + 2) {
      const recovery = this.scoreDecoder.tryRecovery({ score: rawScore, combo, lineColor, at: now });
      if (recovery === 'waiting') return false;
      if (recovery === 'recovered') {
        const restored = this.scoreDecoder.display;
        this.curScore = this.lastComboScore = rawScore;
        this.curCombo = combo ?? restored.tail;
        this.maxCombo = restored.peak;
        this.pendingCombo = this.comboDrop = this.pendingScore = null;
        this.lastScoreChangeAt = this.lastMatchingScoreAt = now;
        this.liveJudges = null;
        this.breakTracker.rollbackScore();
        this.hasBrokenCombo = Boolean(this.breakTracker.bad || this.breakTracker.miss || this.confirmedDrop);
        this._clearChartPending();
        return true;
      }
    }
    // A provisional score may itself be an OCR spike. A feasible reading
    // from the last exact count can replace it without a four-frame delay.
    const trusted = this.scoreDecoder.trustedAnchors.at(-1);
    const correcting = rawScore < this.curScore && this.scoreDecoder.ambiguousSince != null &&
      trusted?.score && rawScore >= trusted.score && this.scoreDecoder.notes === N;
    const gain = rawScore - (correcting ? trusted.score : this.curScore);
    if (gain < 0 && (rawScore <= 8000 || (this.liveJudges && -gain <= unitNote))) {
      this.pendingScore = null;
      return false;
    }

    // Use time since the last matching frame, not the length of a Hold.
    // Allow simultaneous notes plus up to 60 hits/s during a capture gap.
    const maxGain = unitNote * maxHits + 2;
    const plausible = gain >= 0 && rawScore >= 150 && (this.scoreDecoder.notes !== N ||
      this.scoreDecoder.canAdvance(rawScore, combo, comboVisible));
    // Moving lines can cover the leading zeros for much longer than one
    // frame. A burst after a long rest needs corroboration from the HUD.
    const resetFits = combo >= 3 && combo < this.curCombo && N >= 50 &&
      (gain + 2) * N >= combo * 585000 && (gain - 2) * N <= combo * 1000000 && plausible;
    const noGrowth = !resetFits && (!combo || combo <= this.curCombo);
    const idleJump = noGrowth && this.lastMatchingScoreAt - this.lastScoreChangeAt >= 750 && gain > 5 * unitNote;
    // With no chart size, moving lines over a stationary score can turn
    // one zero into a 3 or 9 for several consecutive frames.
    const idleUnknown = N < 50 && !combo && this.hasBrokenCombo && now - this.lastScoreChangeAt >= 2000;
    // A single damaged digit can land on the scoring grid after an OCR gap.
    // Require corroboration for a dense burst without matching combo growth.
    const burst = gain > unitNote * 9 && gain > unitNote * (3 + dt * 0.03) &&
      (!combo || combo - this.curCombo + 2 < gain / unitNote);
    const prev = this.pendingScore;
    const consistent = prev && now - prev.at <= 650 && rawScore >= prev.val;
    // A stream of rejected scores cannot buy time for its original jump,
    // even when an unrelated Combo reading starts increasing as well.
    const blocked = gain > maxGain || idleJump || (!resetFits && (burst || consistent && prev.blocked));
    if (!plausible || blocked || idleUnknown) {
      const since = consistent ? prev.since : now;
      // Ink alone may be a crossing line. Two independent, short scoring
      // steps with no peak growth can establish a real hidden reset.
      const hiddenReset = comboVisible && !combo && consistent && rawScore > prev.val && prev.grid &&
        this.scoreDecoder.assess(rawScore, null, N, false)?.exact &&
        (rawScore - prev.val) * N <= 3000000 && gain <= unitNote * 5;
      const confirmed = (plausible || hiddenReset) && !blocked && (!idleUnknown ||
        consistent && rawScore === prev.val && gain <= 5 * unitNote && now - since >= 100);
      if (!confirmed) {
        const grid = !combo && comboVisible && this.scoreDecoder.assess(rawScore, null, N, false)?.exact;
        this.pendingScore = { val: rawScore, at: now, since, blocked, grid };
        return false;
      }
    }
    this.curScore = rawScore;
    this.lastMatchingScoreAt = now;
    this.lastScoreChangeAt = now;
    this.pendingScore = null;
    return true;
  }

  _filterCombo(rawCombo, comboInk, hasComboWord, now, comboTemplateReliable = false) {
    // At 0 score, 0 notes have been hit -> combo MUST be 0 (kills white-line ghost combos at 0000000!)
    if (this.curScore < 200) {
      this.curCombo = 0;
      this.comboDrop = null;
      this.pendingCombo = null;
      return false;
    }

    const N = this.lockedTotalNotes || 0;
    if (rawCombo === null) return false;
    const limits = this.scoreDecoder.comboLimits(this.curScore, N);
    if (rawCombo > limits.peak) return false;
    if (rawCombo > this.curCombo && this.scoreDecoder.ambiguousSince != null &&
        !this.scoreDecoder.canAdvance(this.curScore, rawCombo)) return false;
    const scoreGain = Math.max(0, this.curScore - this.lastComboScore);
    // Even if every note was Good, a new streak needs this much score.
    // Allow one point of rounding at each end of the interval.
    const canRestart = N < 50 || (scoreGain + 2) * N >= rawCombo * 585000;
    const drop = this.comboDrop;
    const rising = drop && now - drop.at <= 500 && rawCombo >= drop.last && rawCombo - drop.last <= 15;

    // Forward or steady combo
    if (rawCombo >= this.curCombo) {
      this.comboDrop = null;
      const dC = rawCombo - this.curCombo;
      const elapsed = Math.max(0, now - (this.lastComboAt ?? this.runStartedAt));
      const byTime = 5 + Math.ceil(elapsed * 0.06);
      const byScore = N >= 50 ? Math.floor((scoreGain + 2) * N / 585000) : 25;
      if (dC > 5 && (!scoreGain || (this.scoreDecoder.ambiguousSince != null &&
          dC > Math.min(byTime, byScore + 2)))) return false;
      // A continuing streak gains at most one Perfect plus peak bonus per
      // hit. A clipped digit must not lower the decoder's future peak bound.
      const exceedsGain = N >= 50 && this.curCombo >= 3 && (scoreGain - 2) * N > dC * 1000000;
      if (exceedsGain && !canRestart) return false;
      // A short streak may already have caught up after an obscured reset.
      // Check both the total gain and the rise from the lower reading.
      const caughtUp = exceedsGain && rising && rawCombo > drop.first &&
        (this.curScore - drop.score + 2) * N >= (rawCombo - drop.first) * 585000 &&
        (this.curScore - drop.score - 2) * N <= (rawCombo - drop.first) * 1000000;
      if (!dC && !caughtUp) {
        this.pendingCombo = null;
        return false;
      }
      const maxDeltaC = N >= 50 ? (Math.ceil((scoreGain * N) / 585000) + 3) : 25;

      const exceedsTail = rawCombo > limits.tail;
      // A previously clipped digit can underestimate the current streak.
      // Require actual growth to correct it. Ordinary jumps can repeat.
      const maxJump = Math.max(this.curCombo === 0 ? 8 : 6, maxDeltaC);
      if (exceedsTail || dC > maxJump) {
        const prev = this.pendingCombo;
        const confirmed = prev && now - prev.at <= 600 && rawCombo >= prev.combo && rawCombo - prev.combo <= 20 &&
          (!exceedsTail || (rawCombo > prev.combo && this.curScore > prev.score));
        if (!confirmed) {
          this.pendingCombo = { combo: rawCombo, score: this.curScore, at: now };
          return false;
        }
      }
      this.curCombo = rawCombo;
      this.lastComboAt = now;
      this.maxCombo = Math.max(this.maxCombo, rawCombo);
      this.lastComboScore = this.curScore;
      this.pendingCombo = null;
      return Boolean(caughtUp);
    }

    // Lower combo (rawCombo < this.curCombo): debounce to reject 1-frame clipped digits (e.g. 245 -> 24 -> 246)!
    this.pendingCombo = null;
    if (this.curCombo < 3 || this.curScore <= 3000 || !canRestart) {
      this.comboDrop = null;
      return false;
    }

    this.comboDrop = rising
      ? { ...drop, last: rawCombo, at: now, count: drop.count + 1 }
      : { first: rawCombo, score: this.curScore, since: now, last: rawCombo, at: now, count: 1 };
    const { first, score, since, count } = this.comboDrop;
    const isClimbing = rawCombo > first && this.curScore > score;
    const severeDrop = this.curCombo >= 8 && first * 2 <= this.curCombo;
    // Require the low Combo to resume upward. A repeated 3/4 OCR value is
    // usually a clipped digit or stale frame, while a real break produces a
    // visible 3 -> 4 -> 5 sequence after the reset.
    const comboAreaVisible = comboInk >= 18 || comboTemplateReliable || hasComboWord;
    // Repeatedly cropping 220..225 to 20..25 also looks like a rising
    // streak. A matching suffix alone cannot shorten the decoder's tail.
    const tail = this.liveJudges?.tail ?? 0;
    const anchorScore = this.scoreDecoder.anchors.at(-1)?.score ?? this.curScore;
    const expected = tail + Math.round((this.curScore - anchorScore) * N / 900000);
    const clipped = tail >= 100 && expected % (rawCombo < 10 ? 10 : 100) === rawCombo &&
      now - this.breakTracker.lastBlank > 650;
    const points = (this.curScore - score) * N;
    const growth = rawCombo - first;
    // Below the previous record there is no peak bonus. Check whether
    // any integral mix of Perfect and Good can explain the observed rise.
    const goods = Math.round((growth * 900000 - points) / 315000);
    const compatibleGrowth = N < 50 || rawCombo >= this.maxCombo ||
      (goods >= 0 && goods <= growth && Math.abs(growth * 900000 - goods * 315000 - points) <= 2 * N);
    if (isClimbing && !compatibleGrowth) this.comboDrop = null;
    const confirmedDrop = comboAreaVisible && severeDrop && !clipped && compatibleGrowth &&
      count >= 3 && isClimbing && now - since >= 120;

    if (confirmedDrop) {
      this.curCombo = rawCombo;
      this.lastComboAt = now;
      this.lastComboScore = this.curScore;
      this.comboDrop = null;
      return true;
    }

    return false;
  }

  _clearChartPending() {
    this.pendingChartLoss = null;
    this.chartBounds = null;
    this.chartFrame = null;
    this.pendingChartDeficits = new Map();
  }

  _resetJudges() {
    this.lastComboAt = null;
    this.confirmedDrop = false;
    this.scoreDecoder = new ScoreDecoder();
    this.breakTracker = new BreakTracker();
    this.chartPosition = null;
    this.chartStreak = null;
    this._clearChartPending();
    this.liveJudges = null;
    this.hasBrokenCombo = false;
    this.playStatus = 'PLAYING';
    this.calibratedNotes = 0;
    this.nSamples = [];
    this.settlementLocked = false;
    this.finalCounts = null;
    this.settlementCandidateKey = '';
    this.settlementCandidateStreak = 0;
    this.lineCandidate = null;
    this.zeroRetry = null;
  }

  _fuseLine(ocr) {
    const cv = ocr.opencvLineColor;
    if (!this.useCvEffects || !['gold', 'cyan', 'white'].includes(cv)) return ocr;
    const base = ocr.lineColor;
    const cvPx = color => ocr['opencv' + color[0].toUpperCase() + color.slice(1) + 'Px'] || 0;
    const same = base === cv;
    const valid = ['gold', 'cyan', 'white'].includes(base);
    // Prefer the stronger scan when the two probes disagree. A close tie
    // cannot change the established line on a single flash.
    if (valid && !same && cvPx(cv) <= (ocr[base + 'Px'] || 0) * 1.5) return ocr;
    return { ...ocr, lineColor: cv, goldPx: cvPx('gold') + (same ? ocr.goldPx || 0 : 0),
      cyanPx: cvPx('cyan') + (same ? ocr.cyanPx || 0 : 0),
      whitePx: cvPx('white') + (same ? ocr.whitePx || 0 : 0) };
  }

  _confirmedLine(ocr, now) {
    const color = ocr.lineColor;
    if (!['gold', 'cyan', 'white'].includes(color)) return;
    const pixels = ocr[color + 'Px'];
    const strong = pixels >= 75 && (color === 'white' || pixels > ocr.whitePx);
    const prev = this.lineCandidate;
    if (prev?.color !== color || now - prev.at > 400) {
      this.lineCandidate = { color, at: now, strong };
    } else if (now - prev.at >= (prev.strong && strong ? 30 : 65)) {
      return color;
    }
  }

  _observeLine(color) {
    // A starting Hold can last several seconds before awarding points.
    // After the first decoded hit, score evidence takes precedence.
    if (this.hasBrokenCombo || this.breakTracker.bad || this.breakTracker.miss || this.chartPosition?.losses ||
        this.liveJudges || (this.curScore && this.lockedTotalNotes >= 50)) return;
    if (color === 'cyan') this.playStatus = 'FC';
    else if (color === 'gold' && this.playStatus !== 'FC') this.playStatus = 'AP';
  }

  _isZeroRetry(ocr, now, score, bar, color) {
    // A run with only Bad/Miss has no score drop on retry. Require the HUD
    // to actually disappear, not just seven visible but unreadable digits.
    const { bad, miss, lastMark } = this.breakTracker;
    if (!bad && !miss && !this.chartPosition?.losses) return false;
    const gap = this.zeroRetry;
    const hidden = score === null && !ocr.hasProgressBar && !ocr.hasComboWord && (ocr.comboInk ?? 0) < 18 &&
      !String(ocr.scoreText ?? ocr.hudText ?? '').trim() && (ocr.templateScoreGroups ?? 0) < 5;
    if (hidden) {
      if (!gap || now - gap.last > 300) this.zeroRetry = { start: now, last: now, bar: this.lastRunBar };
      else gap.last = now;
      this.lineCandidate = null;
      return false;
    }
    if (!gap) return false;

    // Resuming a pause retains the old progress or the broken (white) line.
    // Only a stable gold line with zero points can confirm a new opening.
    const resumed = bar != null && (bar > 0.03 || (gap.bar != null && bar >= gap.bar - 0.003));
    if (gap.last - gap.start < 180 || now - gap.last > 800 || resumed || score > 0 ||
        lastMark > gap.last || ocr.lineColor === 'white' || ocr.lineColor === 'cyan') {
      this.zeroRetry = null;
      return false;
    }
    if (score !== 0 || ocr.lineColor !== 'gold' || ocr.goldPx <= ocr.whitePx) return false;
    return color === 'gold';
  }

  _recomputeLiveJudges(combo, now, lineColor) {
    if (this.settlementLocked) return false;
    let changed = combo !== null && this._trySelfCalibrateN(this.curScore, combo, now);
    const history = this.scoreDecoder.history;
    if (!this.lockedTotalNotes && this.curScore !== history.at(-1)?.score) {
      const notes = fitScoreNotes(history);
      if (notes) {
        this.calibratedNotes = notes;
        this.lockedTotalNotes = notes;
        this._tryFingerprintLock(now, 0);
        changed = true;
      }
    }
    const previous = this.scoreDecoder.notes === this.lockedTotalNotes ? this.liveJudges : null;
    const decoded = this.scoreDecoder.observe(this.curScore, combo, this.lockedTotalNotes, { lineColor, at: now });
    this.liveJudges = decoded;
    if (decoded) {
      const hits = decoded.perfect + decoded.good;
      // If every new hit was needed to reach a new record, we know the
      // streak at the last scoring hit even when its digits were covered.
      if (previous && decoded.peak > previous.peak && decoded.peak >= 3) {
        const added = hits - previous.perfect - previous.good;
        if (previous.tail + added === decoded.peak) {
          this.curCombo = decoded.peak;
          this.lastComboScore = this.curScore;
          this.comboDrop = null;
          this.pendingCombo = null;
        }
      }
      this.maxCombo = Math.max(this.maxCombo, decoded.peak);
      if (decoded.peak < hits) this.hasBrokenCombo = true;
      if (this.hasBrokenCombo || this.chartPosition?.losses) this.playStatus = 'PLAYING';
      else this.playStatus = decoded.good ? 'FC' : 'AP';
    } else if (this.hasBrokenCombo) {
      this.playStatus = 'PLAYING';
    }
    return changed;
  }

  // Optional synchronous chart provider. Return the frame identity below,
  // synced: true and completedNotes, counting only closed judgement windows
  // (including Hold releases). A progress percentage cannot supply this.
  _observeChart(now, bar, combo, scoreVisible = true) {
    if (this.settlementLocked) return;
    const song = this.lockedEntry?.id || this.lockedTitle;
    const difficulty = this.lockedDiff;
    const totalNotes = this.lockedTotalNotes;
    const runStartedAt = this.runStartedAt;
    const previous = this.chartFrame ?? this.chartPosition;
    if (previous && (previous.song !== song || previous.difficulty !== difficulty ||
        previous.totalNotes !== totalNotes || previous.runStartedAt !== runStartedAt)) {
      this.chartPosition = null;
      this.chartStreak = null;
      this._clearChartPending();
      this.breakTracker.notes.clearChart();
    }
    if (!song || !difficulty || !totalNotes) return this._clearChartPending();
    const hits = !scoreVisible || this.pendingScore ? null : this.liveJudges
      ? this.liveJudges.perfect + this.liveJudges.good : (this.curScore === 0 ? 0 : null);
    const explained = this.breakTracker.mergedLosses(this.chartPosition, this.breakTracker.confirmedLosses);
    let position;
    try {
      position = this.getChartPosition({ song, difficulty, totalNotes, runStartedAt, now,
        songId: this.lockedEntry?.id, title: this.lockedTitle, gameVersion: this.lockedEntry?.gameVersion,
        durationSec: this.lockedEntry?.durationSec, losses: explained,
        hasProgressBar: bar != null, progressRatio: bar, hits, combo, scoreChanged: this.lastScoreChangeAt === now });
    } catch {
      return this._clearChartPending();
    }
    if (position?.synced !== true || position.song !== song || position.difficulty !== difficulty ||
        position.runStartedAt !== runStartedAt || position.now !== now || position.totalNotes !== totalNotes ||
        position.frozen || position.paused) return this._clearChartPending();
    const completed = position.completedNotes;
    const opened = position.openedNotes ?? totalNotes;
    if (!Number.isInteger(completed) || completed < 0 || completed > opened ||
        !Number.isInteger(opened) || opened > totalNotes || hits > opened || position.residualMs > 340) {
      return this._clearChartPending();
    }
    if (hits == null || position.boundsValid === false) {
      this._clearChartPending();
      this.chartFrame = position;
      return;
    }
    let lower = Math.max(0, completed - hits);
    const upper = opened - hits;
    this.chartBounds = { lower, upper };
    this.chartFrame = position;
    // H - Combo identifies the start of an uninterrupted streak. Opening
    // new windows cannot make older duplicate effects valid again.
    const tracker = this.breakTracker;
    const prior = this.chartStreak;
    if (combo >= 8 && combo === this.liveJudges?.tail && hits > combo) {
      const start = hits - combo;
      const same = prior?.start === start && prior.mark === tracker.lastMark && now - prior.at <= 650;
      this.chartStreak = { start, mark: tracker.lastMark, at: now, upper: same ? Math.min(prior.upper, upper) : upper };
    } else if (combo != null || (prior && now - prior.at > 650)) this.chartStreak = null;
    // During a continuous scoring streak a drifting clock cannot confirm
    // more gaps than the prior windows allow. A stall or the final releases
    // can still establish new losses without a visible combo reset.
    if (this.chartStreak && !position.tail && now - this.lastScoreChangeAt < 650) {
      lower = Math.min(lower, Math.max(this.chartStreak.upper, tracker.bad + tracker.miss, this.chartPosition?.losses ?? 0));
    }
    if (position.stationary) return;
    // Older providers only emitted timestamped closed counts. Full timeline
    // providers must advance both their own clock and the actual HUD bar.
    const legacy = position.chartTimeMs == null && position.openedNotes == null;
    const time = legacy ? now : position.chartTimeMs;
    const margin = legacy ? 100 : Math.max(120, position.marginMs || 0);
    let confirmed = Math.min(this.chartPosition?.losses ?? 0, upper);
    let prefix = this.chartPosition?.completed;
    const pending = this.pendingChartDeficits;
    for (const level of pending.keys()) {
      if (level > lower || level <= confirmed) pending.delete(level);
    }
    for (let level = confirmed + 1; level <= lower; level++) {
      const first = pending.get(level);
      const valid = first && now > first.last && now - first.last <= 1000 && time >= first.time;
      const moving = valid && (legacy || position.tail ||
        (bar != null && first.bar != null && bar > first.bar && position.barMoving !== false));
      if (valid && (this.curScore > first.score || (moving && now - first.now >= margin && time - first.time >= margin))) {
        confirmed = level;
        prefix = first.completed;
        pending.delete(level);
      } else if (valid) first.last = now;
      else pending.set(level, { now, last: now, time, bar, score: this.curScore, completed, losses: level });
    }
    this.pendingChartLoss = pending.get(confirmed + 1) ?? null;
    this.chartPosition = confirmed ? { song, difficulty, totalNotes, runStartedAt, losses: confirmed, completed: prefix } : null;
    if (confirmed) this.playStatus = 'PLAYING';
  }

  _liveCounts() {
    if (this.settlementLocked && this.finalCounts) return { ...this.finalCounts };
    const hits = this.liveJudges || this.scoreDecoder.display;
    const tracker = this.breakTracker;
    let losses = tracker.mergedLosses(this.chartPosition);
    const streak = this.chartStreak;
    if (streak && this.chartFrame && streak.mark === tracker.lastMark && this.chartFrame.now - streak.at <= 650) {
      // In the outro, prefer verified effects and closed notes over old
      // trajectory estimates while the same combo is still visible.
      const visual = this.chartFrame.tail && this.chartPosition ? tracker.confirmedLosses : losses;
      losses = Math.max(this.chartPosition?.losses ?? 0, Math.min(visual, streak.upper));
    }
    losses = Math.max(tracker.bad, tracker.confirmedDrops, Math.min(losses, this.chartBounds?.upper ?? Infinity));
    const tracked = losses > 0 || (tracker.available && this.curScore > 0);
    const noHits = tracked && this.curScore === 0;
    const remaining = this.lockedTotalNotes >= 50
      ? Math.max(0, this.lockedTotalNotes - (hits?.perfect || 0) - (hits?.good || 0)) : Infinity;
    const bad = tracked ? Math.min(tracker.bad, remaining) : null;
    const miss = tracked ? Math.max(0, Math.min(losses, remaining) - bad) : null;
    const hasJudges = Boolean(hits || tracked);
    return {
      hasJudges,
      perfect: hits?.perfect ?? (noHits ? 0 : null),
      good: hits?.good ?? (noHits ? 0 : null),
      bad,
      miss,
      judgesSource: this.liveJudges ? 'score_delta' : (hasJudges ? 'live_estimate' : ''),
      judgesConfidence: 0
    };
  }

  _observeBreaks(ocr, now, combo, dropped, scoreVisible, color) {
    if (this.settlementLocked) return;
    // Only a score-compatible combo can establish a streak. Keep the
    // lower readings during debounce so even short runs can be tracked.
    const stalled = now - this.lastScoreChangeAt >= 2000;
    const visible = (combo === this.curCombo && this.curScore === this.lastComboScore) ||
      (!stalled && this.comboDrop && combo === this.comboDrop.last && this.comboDrop.at === now);
    const hits = !scoreVisible ? null : this.liveJudges ? this.liveJudges.perfect + this.liveJudges.good : (this.curScore === 0 ? 0 : null);
    this.breakTracker.observe(ocr, now, {
      combo: visible ? combo : null, dropped, scoreVisible, streak: this.curCombo, hits,
      peak: this.liveJudges?.peak, white: color === 'white',
      useCvEffects: this.useCvEffects, chart: this.chartFrame, chartLosses: this.chartPosition?.losses ?? 0,
      scoreIdle: this.curScore === 0 || stalled, stalled
    });
    if (this.chartBounds) {
      this.breakTracker.limitLosses(this.chartBounds.upper);
      this.hasBrokenCombo = this.confirmedDrop || Boolean(this.liveJudges && this.liveJudges.peak < hits);
      if (!this.hasBrokenCombo && !this.chartPosition && this.liveJudges) this.playStatus = this.liveJudges.good ? 'FC' : 'AP';
    }
    if (this.breakTracker.bad || this.breakTracker.miss) {
      this.hasBrokenCombo = true;
      this.playStatus = 'PLAYING';
    }
  }

  // ==================== ANTI-GLITCH ANCHORED PROGRESS TIMELINE ====================
  // Primary: smooth monotonic anchored timeline.
  // Secondary: gentle anchor calibration ONLY from >=3 consecutive stable top-bar frames
  // (strictly rejects single-frame >4% spikes, flashes, white lines & irrational velocities!).
  _updateProgressSmooth(ocr, now) {
    const dur = Math.max(30, this.lockedDuration || 145);
    if (this.timelineAnchorAt <= 0) {
      this.timelineAnchorAt = now - Math.round(this.progressRatio * dur * 1000);
    }

    let timelineProg = Math.max(0.005, Math.min(0.995, (now - this.timelineAnchorAt) / 1000 / dur));
    let isPaused = false;

    const rawValid = Boolean(ocr.hasProgressBar) &&
      typeof ocr.progressRatio === 'number' &&
      ocr.progressRatio >= 0 &&
      ocr.progressRatio < 0.992;

    if (!rawValid) {
      if (this.barStreak.length && (now - this.barStreak[this.barStreak.length - 1].t) > 450) {
        this.barStreak = [];
      }
    } else {
      const r = ocr.progressRatio;
      const prev = this.barStreak.length ? this.barStreak[this.barStreak.length - 1] : null;

      if (!prev || (now - prev.t) > 500) {
        this.barStreak = [{ ratio: r, t: now }];
      } else {
        const jump = Math.abs(r - prev.ratio);
        const dtSec = Math.max(0.03, (now - prev.t) / 1000);
        const rate = (r - prev.ratio) / dtSec;
        const maxPlausibleRate = Math.max(0.06, 3.5 / dur);

        // STRICT SPIKE FILTER: reject any single-frame jump > 4% or implausible sweep velocity!
        if (jump > 0.04 || r < prev.ratio - 0.018 || rate > maxPlausibleRate) {
          this.barStreak = [{ ratio: r, t: now }];
        } else {
          this.barStreak.push({ ratio: r, t: now });
          if (this.barStreak.length > 5) this.barStreak.shift();
        }
      }

      // Only trust top-bar once >= 3 consecutive stable frames agree tightly!
      if (this.barStreak.length >= 3) {
        const last3 = this.barStreak.slice(-3);
        const vals = last3.map((x) => x.ratio).sort((a, b) => a - b);
        const spread = vals[2] - vals[0];
        const dtSpan = Math.max(0.05, (last3[2].t - last3[0].t) / 1000);
        const spanRate = (last3[2].ratio - last3[0].ratio) / dtSpan;

        if (spread <= 0.035 && spanRate >= -0.015 && spanRate <= Math.max(0.055, 3.0 / dur)) {
          const stableBar = vals[1]; // median of 3 consecutive stable frames
          if (!this.lowScoreStreak && !this.zeroRetry) this.lastRunBar = stableBar;
          const delta = stableBar - timelineProg;

          // Detect genuine in-game pause (score unchanged > 3.5s AND confirmed top bar not moving)
          const scoreIdleMs = this.lastScoreChangeAt > 0 ? (now - this.lastScoreChangeAt) : 0;
          if (scoreIdleMs >= 3500 && this.lastStableBar >= 0 && Math.abs(stableBar - this.lastStableBar) < 0.005 && (now - this.lastStableBarAt) >= 900) {
            isPaused = true;
          }
          if (this.lastStableBar < 0 || Math.abs(stableBar - this.lastStableBar) >= 0.005) {
            this.lastStableBar = stableBar;
            this.lastStableBarAt = now;
          }

          if (!this.barCalibratedOnce && this.curScore >= 12000 && Math.abs(delta) > 0.035) {
            // Mid-song join lock-in: glide smoothly toward real bar position (never 1-frame teleport)
            const step = Math.max(-0.025, Math.min(0.025, delta * 0.35));
            const nextP = Math.max(0.01, Math.min(0.985, timelineProg + step));
            this.timelineAnchorAt = now - Math.round(nextP * dur * 1000);
            timelineProg = nextP;
            if (Math.abs(stableBar - nextP) < 0.015) this.barCalibratedOnce = true;
          } else if (isPaused) {
            // Paused: hold anchor gently at real bar so timer doesn't drift ahead while paused
            const step = Math.max(-0.008, Math.min(0.008, delta * 0.25));
            const nextP = Math.max(0.01, Math.min(0.985, timelineProg + step));
            this.timelineAnchorAt = now - Math.round(nextP * dur * 1000);
            timelineProg = nextP;
          } else {
            // Normal active gameplay: reject huge spurious offsets once calibrated; gently calibrate small drift!
            if (Math.abs(delta) <= 0.16 || !this.barCalibratedOnce) {
              const nudge = Math.max(-0.005, Math.min(0.005, delta * 0.12));
              const nextP = Math.max(0.005, Math.min(0.995, timelineProg + nudge));
              this.timelineAnchorAt = now - Math.round(nextP * dur * 1000);
              timelineProg = nextP;
              this.barCalibratedOnce = true;
            }
          }
        }
      }
    }

    if (isPaused) {
      // Allow gentle hold during pause without jitter
      this.progressRatio = Math.max(0.005, Math.min(0.995, timelineProg));
    } else {
      // During active gameplay: strictly smooth monotonic advance, capped against sudden forward leaps!
      const maxAdvance = (!this.barCalibratedOnce && this.curScore >= 12000) ? 0.025 : Math.max(0.012, (2.5 / dur));
      const clampedNext = Math.min(this.progressRatio + maxAdvance, timelineProg);
      this.progressRatio = Math.max(this.progressRatio, Math.min(0.995, clampedNext));
    }
  }

  _emitCurrentPlaying(incSong, isMetaChange = false) {
    const metaParts = [];
    if (this.lockedLevelLabel) metaParts.push(this.lockedLevelLabel);
    if (this.lockedBpm) metaParts.push(`BPM ${this.lockedBpm}`);

    const counts = this._liveCounts();
    const status = counts.bad || counts.miss ? 'PLAYING' : this.playStatus;
    if (this.status.lastRaw) {
      this.status.lastRaw.playStatus = status;
      this.status.lastRaw.judges = counts.hasJudges
        ? [counts.perfect, counts.good, counts.bad, counts.miss].map((value, index) => {
          if (value === null) return '—';
          return index >= 2 || counts.judgesSource === 'live_estimate' ? '≈' + value : value;
        }).join('/') : '';
    }
    const payload = {
      phase: 'playing',
      score: this.curScore,
      combo: this.curCombo,
      playStatus: status,
      progressRatio: this.progressRatio,
      ...counts,
      acc: null,
      totalNotes: this.lockedTotalNotes,
      title: this.lockedTitle || undefined,
      meta: metaParts.length ? metaParts.join(' · ') : undefined,
      totalSec: this.lockedDuration || 145,
      coverUrl: this.lockedCoverUrl || undefined,
      incSong: Boolean(incSong)
    };

    if (incSong || isMetaChange) {
      this.onStateUpdate(payload);
    } else {
      this.onRhythmTick(payload);
    }
  }

  _handleSongSelect(ocr) {
    if (!this.catalog) return;
    let matched = null;

    // 1. Try visual jacket hash on Song Select RIGHT jacket first (immune to Japanese/Traditional OCR errors!)
    if (ocr.songSelectJacketHash && this.catalog.matchByVisualHash) {
      const vm = this.catalog.matchByVisualHash(ocr.songSelectJacketHash, {});
      if (vm && vm.entry) matched = { entry: vm.entry, method: 'songselect_vhash', confidence: vm.confidence };
    }

    // 2. Fallback / confirm with left song-list OCR candidates
    if (!matched && Array.isArray(ocr.songSelectTitleCandidates) && ocr.songSelectTitleCandidates.length) {
      const tm = this.catalog.matchSong(ocr.songSelectTitleCandidates, {});
      if (tm && tm.matched && tm.similarity >= 0.78) {
        matched = { entry: tm.entry, method: 'songselect_ocr', confidence: tm.similarity };
      }
    }

    if (!matched || !matched.entry) return;
    const ent = matched.entry;
    const key = ent._key || ent.title;

    // Save offline Song Select RIGHT jacket crop if no official cover exists yet!
    const jacket = ocr.songSelectJacket || ocr.songSelectJacketB64;
    if (jacket && this.catalog.saveCroppedCover) {
      this.catalog.saveCroppedCover(ent, jacket, ocr.songSelectJacketHash);
    } else if (ocr.songSelectJacketHash && this.catalog.setVisualHash) {
      this.catalog.setVisualHash(ent.id || ent.title, ocr.songSelectJacketHash, true);
    }

    // Pre-warm official cover & metadata in background before user presses PLAY
    if (this.catalog.enrichSong && key !== this.lastSongSelectKey) {
      this.lastSongSelectKey = key;
      this.catalog.enrichSong(ent).then(() => this.syncVisualHashes().catch(() => {})).catch(() => {});
    }
  }

  _processAnalysis(ocr, now) {
    this.frameTime = now;
    const rawResultCombo = `${ocr.resultTopText || ''}\n${ocr.resultPgmText || ''}`;
    const isSongSelect = Boolean(ocr.isSongSelect) || /\bEZ\b[\s\S]{0,25}\bHD\b[\s\S]{0,25}\bIN\b/i.test(rawResultCombo);
    if (isSongSelect) {
      this._clearChartPending();
      this.chartSync?.resetRun();
      this.runStartedAt = 0;
      this.playEntryStreak = 0;
      this.noScoreStreak++;
      if (this.phase === 'playing') {
        this.phase = 'idle';
        this.status.phase = 'idle';
      }
      this.onIdle?.('waiting');
      this._handleSongSelect(ocr);
      return;
    }

    ocr = this._fuseLine(ocr);
    const comboInk = typeof ocr.comboInk === 'number' ? ocr.comboInk : 999;
    const hasComboWord = Boolean(ocr.hasComboWord);
    const templateComboText = cleanNumericToken(ocr.templateComboText || '');
    const templateComboConfidence = Number(ocr.templateComboConfidence) || 0;
    const templateComboGroups = Number(ocr.templateComboGroups) || 0;
    const comboTemplateReliable = templateComboText.length >= 1 &&
      templateComboText.length <= 4 &&
      templateComboGroups === templateComboText.length &&
      templateComboConfidence >= 0.86;
    const { score, combo, corroborated } = this._readHud(ocr, now, comboInk);
    const levelObj = ocr.levelText ? parsePhigrosLevel(ocr.levelText) : null;
    const titleCandidates = Array.isArray(ocr.titleCandidates) && ocr.titleCandidates.length
      ? ocr.titleCandidates
      : (ocr.titleText ? [ocr.titleText] : []);
    const settlement = (ocr.resultTopText || ocr.resultPgmText || ocr.resultPgmPacked || ocr.resultColumns?.length)
      ? parseSettlementSplit(ocr.resultTopText, ocr.resultPgmText, this.lockedTotalNotes,
        ocr.resultPgmPacked, ocr.resultPgmGroupCount, ocr.resultColumns)
      : null;

    // Preserve the last confirmed result until a new gameplay HUD is stable.
    const bar = ocr.hasProgressBar && Number.isFinite(ocr.progressRatio) &&
      ocr.progressRatio >= 0 && ocr.progressRatio <= 1 ? ocr.progressRatio : null;
    // A late mid-song HUD can contain both a score and a level. Require an
    // opening HUD or a return through song select before releasing results.
    if (this.settlementLocked && (settlement || (this.runStartedAt && (bar > 0.1 || score > 8000)))) {
      this.playEntryStreak = 0;
      return;
    }
    const paused = this.phase === 'idle' && this.runStartedAt > 0;
    const continuing = this.phase === 'playing' || paused;
    let color = continuing && !settlement ? this._confirmedLine(ocr, now) : null;
    const zeroRetry = !settlement && continuing && this.curScore === 0 && this._isZeroRetry(ocr, now, score, bar, color);
    if (!settlement && this.phase !== 'playing') {
      if (score === null || !(ocr.hasProgressBar || levelObj || score === 0)) {
        this.playEntryStreak = 0;
        if (this.phase === 'result' || score !== null) return;
      } else {
        const consistent = this.lastEntryScore === -1 ||
          (score >= this.lastEntryScore && score - this.lastEntryScore <= 150000);
        this.playEntryStreak = consistent ? this.playEntryStreak + 1 : 1;
        this.lastEntryScore = score;
        const clearEntry = ocr.hasProgressBar && levelObj && (!this.settlementLocked || score === 0);
        if (this.playEntryStreak < 2 && !clearEntry) return;
      }
    }

    this.status.lastRaw = {
      score: this.curScore,
      rawScore: score,
      combo: this.curCombo,
      rawCombo: combo,
      title: this.lockedTitle || (titleCandidates[0] || '').trim().slice(0, 32),
      level: levelObj ? levelObj.label : (this.lockedLevelLabel || null),
      progressRatio: Math.round(this.progressRatio * 1000) / 1000,
      rawBarRatio: ocr.progressRatio,
      lineColor: ocr.lineColor,
      notes: this.lockedTotalNotes || 0,
      judges: this.status.lastRaw?.judges || '',
      playStatus: this.playStatus,
      settlement: settlement ? '等待确认' : '',
      settlementSource: settlement ? settlement.source : '',
      settlementConfidence: settlement ? settlement.confidence : 0
    };

    // ==================== 1. SETTLEMENT SCREEN ====================
    if (settlement) {
      this._clearChartPending();
      this.chartSync?.onPause(now);
      this.phase = 'result';
      this.status.phase = 'result';
      this.playEntryStreak = 0;
      this.lastEntryScore = -1;
      if (settlement.hasJudges) {
        const key = [settlement.perfect, settlement.good, settlement.bad, settlement.miss].join('/');
        this.settlementCandidateStreak = key === this.settlementCandidateKey ? this.settlementCandidateStreak + 1 : 1;
        this.settlementCandidateKey = key;
        this.settlementLocked = this.settlementCandidateStreak >= 2;
      } else {
        this.settlementCandidateStreak = 0;
      }

      // Only adopt Settlement bottom-left level if gameplay did NOT already lock a valid level (prevents "AT Lv.15" -> "AT Lv.1"!)
      const resLvl = ocr.resultLevelText ? parsePhigrosLevel(ocr.resultLevelText) : null;
      if (resLvl && (!this.lockedLevelLabel || (this.lockedLevelNum === 0 && resLvl.levelNum > 0))) {
        this.lockedDiff = resLvl.diff;
        this.lockedLevelNum = resLvl.levelNum || this.lockedLevelNum;
        this.lockedLevelLabel = resLvl.label;
      }

      const exactN = this.settlementLocked
        ? (settlement.perfect + settlement.good + settlement.bad + settlement.miss)
        : 0;

      // Identify / verify song on Settlement via: (1) visual hash of Settlement Left jacket, (2) exact N fingerprint, (3) Settlement title OCR!
      const resTitles = Array.isArray(ocr.resultTitleCandidates) ? ocr.resultTitleCandidates : [];
      if (resTitles.length) {
        this.rawTitleHistory.push(...resTitles);
        if (this.rawTitleHistory.length > 14) this.rawTitleHistory = this.rawTitleHistory.slice(-14);
      }

      if (!this.titleStrongLocked && this.catalog) {
        let lockedOnRes = false;
        if (ocr.resultJacketHash && this.catalog.matchByVisualHash) {
          const vm = this.catalog.matchByVisualHash(ocr.resultJacketHash, { diff: this.lockedDiff, level: this.lockedLevelNum });
          if (vm && vm.entry) {
            this._applyLockedEntry(vm.entry, vm.method, now, true);
            lockedOnRes = true;
          }
        }
        if (!lockedOnRes && exactN >= 50) {
          lockedOnRes = this._tryFingerprintLock(now, exactN);
        }
        if (!lockedOnRes && resTitles.length) {
          const tm = this.catalog.matchSong(resTitles, {
            diff: this.lockedDiff,
            level: this.lockedLevelNum,
            notes: exactN,
            noteTolerance: 1
          });
          if (tm && tm.matched) {
            this._applyLockedEntry(tm.entry, 'settlement_ocr', now, true);
          }
        }
      }

      // Persist exact verified total notes N = P + G + B + M back into catalog
      if (exactN >= 50 && this.lockedTitle && this.lockedDiff && this.catalog && this.catalog.recordChartNotes) {
        this.catalog.recordChartNotes(this.lockedTitle, this.lockedDiff, exactN);
      }

      // Offline Fallback: permanently cache Settlement Left jacket crop (and visual hash!) to runtime/covers/
      if (this.lockedTitle && this.catalog) {
        const jacket = ocr.resultJacket || ocr.resultJacketB64;
        if (jacket && this.catalog.saveCroppedCover && !this.settlementCropSavedForRun) {
          const savedUrl = this.catalog.saveCroppedCover(this.lockedEntry || this.lockedTitle, jacket, ocr.resultJacketHash);
          if (savedUrl) {
            this.lockedCoverUrl = savedUrl;
            this.settlementCropSavedForRun = true;
          }
        } else if (ocr.resultJacketHash && this.catalog.setVisualHash) {
          this.catalog.setVisualHash((this.lockedEntry && this.lockedEntry.id) || this.lockedTitle, ocr.resultJacketHash, true);
        }
      }

      const finalScore = settlement.score !== null ? settlement.score : this.curScore;
      const finalCombo = settlement.maxCombo !== null ? settlement.maxCombo : Math.max(this.maxCombo, this.curCombo);
      let counts = this._liveCounts();
      let finalStatus = counts.bad || counts.miss ? 'PLAYING' : this.playStatus;
      if (this.settlementLocked) {
        counts = {
          hasJudges: true,
          perfect: settlement.perfect,
          good: settlement.good,
          bad: settlement.bad,
          miss: settlement.miss,
          judgesSource: settlement.source,
          judgesConfidence: settlement.confidence
        };
        finalStatus = counts.bad || counts.miss ? 'PLAYING' : (counts.good === 0 ? 'AP' : 'FC');
        this.finalCounts = { ...counts };
        this.scoreDecoder.recovery = null;
        this.status.lastRaw.judges = this.settlementCandidateKey;
        this.status.lastRaw.settlement = this.settlementCandidateKey;
        this.lockedTotalNotes = exactN;
      }
      Object.assign(this.status.lastRaw, {
        score: finalScore, combo: finalCombo, playStatus: finalStatus,
        notes: this.lockedTotalNotes, progressRatio: 1,
        title: this.lockedTitle || this.status.lastRaw.title, level: this.lockedLevelLabel
      });
      const incSong = !this.runCounted;
      this.runCounted = true;

      const metaParts = [];
      if (this.lockedLevelLabel) metaParts.push(this.lockedLevelLabel);
      if (this.lockedBpm) metaParts.push(`BPM ${this.lockedBpm}`);

      this.progressRatio = 1;
      this.onStateUpdate({
        phase: 'result',
        score: finalScore,
        combo: finalCombo,
        acc: settlement.acc,
        ...counts,
        playStatus: finalStatus,
        progressRatio: 1,
        title: this.lockedTitle || undefined,
        meta: metaParts.length ? metaParts.join(' · ') : undefined,
        totalSec: this.lockedDuration || 145,
        coverUrl: this.lockedCoverUrl || undefined,
        incSong
      });
      return;
    }

    // ==================== 2. ACTIVE GAMEPLAY ====================
    if (score !== null) {
      const gapMs = continuing && this.noScoreStreak && this.lastValidScoreAt ? now - this.lastValidScoreAt : 0;
      // OCR can fail for half a second while the progress strip stays visible.
      const afterTransition = gapMs >= 500 && this.hudHiddenSince != null && now - this.hudHiddenSince >= 180;
      this.hudHiddenSince = null;
      this.hiddenMs += gapMs;
      this.noScoreStreak = 0;
      this.lastValidScoreAt = now;

      // The smoothed timeline advances during a pause. Compare actual HUD
      // positions, including the first few percent before calibration.
      const comparable = bar != null && this.lastRunBar != null;
      const rewound = comparable && bar < this.lastRunBar - 0.003;
      const priorScore = this.scoreDecoder.trustedAnchors.at(-1)?.score ?? this.curScore;
      // Mid-song effects can mimic a shorter bar. Beyond the first 3%,
      // require a substantial rewind paired with a significant score drop.
      const substantialReset = rewound && this.lastRunBar - bar > 0.025 &&
        (afterTransition || (priorScore >= 18000 && bar <= 0.1));
      const earlyRetry = this.lowScoreStreak >= 2 && priorScore > 8000 && score <= 3000 && combo == null;
      const openingLimit = Math.min(30000, Math.max(15000, 18000000 / (this.lockedTotalNotes || 1000)));
      const opening = bar == null || (bar <= 0.03 && (!comparable || rewound)) || substantialReset;
      const plausibleRestart = score === 0 || afterTransition || (ocr.lineColor !== 'cyan' &&
        (earlyRetry || (rewound && score <= openingLimit && changedDigits(score, priorScore) > 1)));
      const lowScore = continuing && opening && plausibleRestart && score < priorScore && (score === 0 || earlyRetry ||
        (priorScore >= 18000 && score <= 8000) || (rewound && score <= priorScore * 0.5));
      const stable = bar == null || this.retryBar == null || Math.abs(bar - this.retryBar) <= 0.01;
      this.lowScoreStreak = lowScore ? (stable ? this.lowScoreStreak + 1 : 1) : 0;
      this.retryBar = lowScore ? bar : null;
      const resetAfterGap = afterTransition && substantialReset && lowScore;
      const isRetry = zeroRetry || resetAfterGap || this.lowScoreStreak >= (priorScore >= 18000 ? 2 : 3);
      const isFreshStart = !continuing || isRetry;
      this.phase = 'playing';
      this.status.phase = 'playing';
      let incSongNow = false;
      let isMetaChange = false;
      let brokeCombo = false;
      // A single blue flash cannot permanently confirm a disputed Good.
      const scoreColor = !isFreshStart && color === 'cyan' ? color : (ocr.lineColor === 'gold' ? 'gold' : undefined);

      if (isFreshStart) {
        this.curScore = score;
        this.pendingScore = null;
        this._resetJudges();
        color = this._confirmedLine(ocr, now);
        if (zeroRetry) this.playStatus = 'AP';
        const initialNotes = isRetry ? this.lockedTotalNotes : this.fixedTotalNotes;
        const limits = this.scoreDecoder.comboLimits(score, initialNotes);
        this.curCombo = (score >= 200 && combo !== null && combo <= limits.peak) ? combo : 0;
        this.maxCombo = this.curCombo;
        this.lastComboScore = this.curScore;
        this.comboDrop = null;
        this.pendingCombo = null;
        this.lowScoreStreak = 0;
        this.retryBar = null;
        this.runStartedAt = now;
        this.chartSync?.resetRun({ preserveChart: isRetry, runStartedAt: now });
        this.onRun?.();
        this.timelineAnchorAt = now;
        this.lastScoreChangeAt = now;
        this.lastMatchingScoreAt = now;
        this.runCounted = false;
        this.hiddenMs = 0;
        this.lastRunBar = bar;
        this.progressRatio = 0.01;
        this.barStreak = [];
        this.barCalibratedOnce = false;
        this.lastStableBar = -1;
        this.lastStableBarAt = 0;
        this.metaLocked = false;
        this.titleStrongLocked = false;
        this.titleVotes = new Map();
        this.titleVoteFrames = 0;
        this.rawTitleHistory = [];
        this.titleMatchMethod = '';
        this.pendingTitle = '';
        this.titleConfirmCount = 0;
        this.lastMetaReadAt = 0;
        this.settlementCropSavedForRun = false;
        // Clear previous song's locked metadata on genuine fresh start (not retry of same song!)
        if (!isRetry) {
          this.lockedEntry = null;
          this.lockedTitle = '';
          this.lockedDiff = '';
          this.lockedLevelNum = 0;
          this.lockedLevelLabel = '';
          this.lockedBpm = '';
          this.lockedDuration = 145;
          this.lockedTotalNotes = this.fixedTotalNotes;
          this.catalogNotesLocked = Boolean(this.fixedTotalNotes);
          this.lockedCoverUrl = '';
        }
        isMetaChange = true;
      } else {
        if (!lowScore) this._filterScore(score, now, combo, ocr.comboInk >= 18, scoreColor, corroborated);
        brokeCombo = this.curScore === score && this._filterCombo(combo, comboInk, hasComboWord, now, comboTemplateReliable);
        if (brokeCombo) this.confirmedDrop = this.hasBrokenCombo = true;

        // Smooth anchored timeline + anti-glitch top-bar gentle calibration!
        if (this.lastRunBar == null) this.lastRunBar = bar;
        this._updateProgressSmooth(ocr, now);
      }

      if (!this.runCounted && (this.curScore > 0 || this.curCombo >= 3 || now - this.runStartedAt - this.hiddenMs >= 2500)) {
        this.runCounted = true;
        incSongNow = true;
      }

      // Update level first so title voting & fingerprint lookup immediately benefit from (diff, level) priors!
      if (levelObj) {
        if (levelObj.label !== this.lockedLevelLabel) isMetaChange = true;
        this.lockedDiff = levelObj.diff;
        this.lockedLevelNum = levelObj.levelNum || this.lockedLevelNum;
        this.lockedLevelLabel = levelObj.label;
        if (!this.fixedTotalNotes && this.lockedEntry && this.lockedEntry.notes && this.lockedEntry.notes[this.lockedDiff]) {
          this.lockedTotalNotes = this.lockedEntry.notes[this.lockedDiff];
          this.catalogNotesLocked = true;
        }
      }

      if (!this.titleStrongLocked) {
        if (titleCandidates.length && this._voteTitleCandidates(titleCandidates, now)) {
          isMetaChange = true;
        }
        if (this.calibratedNotes >= 50 && this._tryFingerprintLock(now, 0)) {
          isMetaChange = true;
        }
      }

      // A stale combo over a newer score would constrain every later hit.
      const syncedCombo = this.curScore === score && this.curCombo === combo && this.lastComboScore === score ? combo : null;
      if (this._recomputeLiveJudges(syncedCombo, now, scoreColor)) isMetaChange = true;
      if (isRetry ? score > 0 : !lowScore) {
        if (this.getChartPosition) this._observeChart(now, bar, syncedCombo, this.curScore === score);
        this._observeBreaks(ocr, now, combo, brokeCombo, this.curScore === score, color);
        this._observeLine(color);
      } else this._clearChartPending();

      if (this.status.lastRaw) {
        this.status.lastRaw.score = this.curScore;
        this.status.lastRaw.combo = this.curCombo;
        this.status.lastRaw.title = this.lockedTitle || this.status.lastRaw.title;
        this.status.lastRaw.level = this.lockedLevelLabel || this.status.lastRaw.level;
        this.status.lastRaw.progressRatio = Math.round(this.progressRatio * 1000) / 1000;
        this.status.lastRaw.notes = this.lockedTotalNotes || 0;
        this.status.lastRaw.matchMethod = this.titleMatchMethod || '';
      }

      this._emitCurrentPlaying(incSongNow, isMetaChange);
    } else {
      this.noScoreStreak++;
      if (ocr.hasProgressBar || ocr.hasComboWord) this.hudHiddenSince = null;
      else this.hudHiddenSince ??= this.noScoreStreak === 1 ? this.lastValidScoreAt : now;
      if (this.phase === 'playing' && this.getChartPosition && (bar != null || this.chartSync?.synced)) {
        this._observeChart(now, bar, null, false);
      }
      else if (this.phase === 'playing' && this.noScoreStreak === 1) {
        this._clearChartPending();
        this.chartSync?.onPause(now);
      }
      if (this.phase === 'playing') {
        const { bad, miss } = this.breakTracker;
        const previousStatus = this.playStatus;
        if (ocr.hasProgressBar) this._observeBreaks(ocr, now, combo, false, false, color);
        // The opening line can animate in while both HUD strips are hidden.
        if (ocr.hasProgressBar || now - this.lastValidScoreAt <= 500) this._observeLine(color);
        if (previousStatus !== this.playStatus || bad !== this.breakTracker.bad || miss !== this.breakTracker.miss) {
          this._emitCurrentPlaying(false);
        }
      }
      if (this.phase === 'playing' && !ocr.hasProgressBar && this.lastValidScoreAt > 0 && (now - this.lastValidScoreAt) >= 4500) {
        this.phase = 'idle';
        this.status.phase = 'idle';
        this.chartSync?.onPause(now);
        this.onIdle?.('paused');
      }
    }
  }
}

module.exports = {
  PhigrosReader,
  normalizeCaptureConfig,
  parseHudStrip,
  extractHudCandidates,
  parsePhigrosLevel,
  parseSettlementSplit
};
