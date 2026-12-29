import { computed, ref } from 'vue';
import { defineStore } from 'pinia';
import { ApiError, ServiceClient, resolveApiBaseUrl, saveApiBaseUrl } from '@/api/client';
import {
  getDesktopServiceInfo,
  isTauriRuntime,
  listenDesktopEvents,
  openAppDirectory,
  syncTrayState,
  syncWindowClosePolicy,
  type DesktopServiceInfo,
} from '@/api/desktop';
import type {
  AppConfig,
  CaptureSourceConfig,
  CatalogSong,
  CatalogSyncResult,
  ChartDifficulty,
  ChartImportResult,
  ChartStatusResponse,
  ClearCoverCacheResult,
  CoverCacheStats,
  EnvironmentReport,
  LegacyImportResult,
  LogsResponse,
  PluginManifest,
  ServiceMetrics,
  ServiceStatus,
  SnapshotV1,
  SourceItem,
  ThemePreference,
} from '@/types/api';

export type NavTab = 'recognize' | 'games' | 'catalog' | 'settings';

const DEFAULT_CONFIG: AppConfig = {
  theme: 'system',
  source: null,
  targetFps: 60,
  previewFps: 15,
  pausePreviewWhenHidden: true,
  showRoi: false,
  rememberSource: true,
  autoReconnect: true,
  autoFallback: true,
  minimizeToTray: true,
  startMinimized: false,
  autoStartRecognition: false,
  obsUrl: 'ws://127.0.0.1:4455',
  fallbackObsSource: '',
  obsPasswordConfigured: false,
  pluginSettings: { phigros: { fixedTotalNotes: 0, chartTimelineEnabled: true } },
};

const EMPTY_METRICS: ServiceMetrics = {
  targetFps: null,
  captureFps: 0,
  recognitionFps: 0,
  previewFps: 0,
  previewEnabled: false,
  captureMs: 0,
  processingMs: 0,
  latencyP95Ms: null,
  droppedFrames: 0,
  reconnects: 0,
  connected: false,
  activeSource: null,
  fallback: false,
  connectedClients: 0,
  previewClients: 0,
  frameWidth: null,
  frameHeight: null,
  lastFrameAt: null,
  lastError: null,
};

function createDemoPayload(mode: string): { manifest: PluginManifest; snapshot: SnapshotV1; metrics: ServiceMetrics; running: boolean } | null {
  const baseRoi = [
    { id: 'progress', label: '进度条', x: 0, y: 0, w: 1, h: 0.018 },
    { id: 'combo', label: '连击', x: 0.38, y: 0.01, w: 0.24, h: 0.1 },
    { id: 'score', label: '分数', x: 0.72, y: 0.01, w: 0.27, h: 0.09 },
    { id: 'title', label: '曲名', x: 0.01, y: 0.91, w: 0.45, h: 0.08 },
    { id: 'difficulty', label: '难度', x: 0.78, y: 0.91, w: 0.21, h: 0.08 },
    { id: 'playfield', label: '判定区', x: 0.04, y: 0.14, w: 0.92, h: 0.74 },
  ];
  const makeManifest = (judgements: PluginManifest['judgements'], statuses: string[]): PluginManifest => ({
    id: 'phigros',
    name: 'Phigros',
    version: '0.1.0',
    protocolVersion: 1,
    icon: 'music_note',
    modes: ['standard'],
    platforms: ['win32-x64'],
    inputs: ['wgc', 'obs', 'replay'],
    judgements,
    statuses,
    capabilities: { score: true, combo: true, maxCombo: true, progress: true, settlement: true, catalog: true, charts: true },
    settings: {
      fixedTotalNotes: { type: 'integer', min: 0, default: 0 },
      chartTimelineEnabled: { type: 'boolean', default: true },
    },
    roi: baseRoi,
  });

  const now = Date.now();
  const baseMetrics: ServiceMetrics = {
    ...EMPTY_METRICS,
    targetFps: 60,
    captureFps: 59.8,
    recognitionFps: 56.4,
    previewFps: 15.0,
    previewEnabled: true,
    captureMs: 2.3,
    processingMs: 6.4,
    latencyP95Ms: 14.2,
    droppedFrames: 1,
    reconnects: 0,
    connected: true,
    activeSource: 'wgc',
    fallback: false,
    connectedClients: 2,
    previewClients: 1,
    frameWidth: 1920,
    frameHeight: 1080,
    lastFrameAt: now,
  };

  if (mode === '3') {
    const manifest = makeManifest(
      [
        { id: 'pure', name: 'Pure', order: 1, color: 'purple' },
        { id: 'far', name: 'Far', order: 2, color: 'blue' },
        { id: 'lost', name: 'Lost', order: 3, color: 'error' },
      ],
      ['PM', 'FR', 'PLAYING'],
    );
    return {
      manifest,
      running: true,
      metrics: baseMetrics,
      snapshot: {
        version: 1,
        game: 'phigros',
        mode: 'standard',
        runId: 'demo-3',
        seq: 42,
        timestamp: now,
        elapsedMs: 48200,
        phase: 'playing',
        status: 'FR',
        song: { title: 'Testify (Demo 3-Judge)', difficulty: 'BYD', level: 12, notes: 2221, bpm: '178' },
        score: 9842105,
        combo: 814,
        maxCombo: 814,
        accuracy: null,
        progress: 0.44,
        extra: { connected: true, activeSource: 'wgc' },
        judgements: [
          { id: 'pure', value: 801, source: 'calculated' },
          { id: 'far', value: 13, source: 'estimated' },
          { id: 'lost', value: null, source: 'unknown' },
        ],
      },
    };
  }
  if (mode === '5') {
    const manifest = makeManifest(
      [
        { id: 'perfect', name: 'Perfect', order: 1, color: 'gold' },
        { id: 'great', name: 'Great', order: 2, color: 'purple' },
        { id: 'good', name: 'Good', order: 3, color: 'blue' },
        { id: 'bad', name: 'Bad', order: 4, color: 'error' },
        { id: 'miss', name: 'Miss', order: 5, color: 'neutral' },
      ],
      ['AP', 'FC', 'PLAYING'],
    );
    return {
      manifest,
      running: true,
      metrics: baseMetrics,
      snapshot: {
        version: 1,
        game: 'phigros',
        mode: 'standard',
        runId: 'demo-5',
        seq: 55,
        timestamp: now,
        elapsedMs: 61500,
        phase: 'playing',
        status: 'PLAYING',
        song: { title: 'Sample Five-Judgement Chart', difficulty: 'MASTER', level: 32, notes: 1480, bpm: '205' },
        score: 862450,
        combo: 312,
        maxCombo: 540,
        accuracy: 98.42,
        progress: 0.62,
        extra: { connected: true, activeSource: 'wgc' },
        judgements: [
          { id: 'perfect', value: 912, source: 'direct' },
          { id: 'great', value: 24, source: 'direct' },
          { id: 'good', value: 0, source: 'confirmed' },
          { id: 'bad', value: null, source: 'unknown' },
          { id: 'miss', value: 2, source: 'estimated' },
        ],
      },
    };
  }
  if (mode === '6') {
    const manifest = makeManifest(
      [
        { id: 'max', name: 'MAX', order: 1, color: 'cyan' },
        { id: 'j300', name: '300', order: 2, color: 'gold' },
        { id: 'j200', name: '200', order: 3, color: 'blue' },
        { id: 'j100', name: '100', order: 4, color: 'purple' },
        { id: 'j50', name: '50', order: 5, color: 'neutral' },
        { id: 'miss', name: 'Miss', order: 6, color: 'error' },
      ],
      ['PFC', 'FC', 'PLAYING'],
    );
    return {
      manifest,
      running: true,
      metrics: baseMetrics,
      snapshot: {
        version: 1,
        game: 'phigros',
        mode: 'standard',
        runId: 'demo-6',
        seq: 88,
        timestamp: now,
        elapsedMs: 84000,
        phase: 'playing',
        status: 'FC',
        song: { title: 'Sample Six-Judgement Mania Track', difficulty: 'MX', level: 15, notes: 2048, bpm: '190' },
        score: 941280,
        combo: 1204,
        maxCombo: 1204,
        accuracy: 99.18,
        progress: 0.71,
        extra: { connected: true, activeSource: 'wgc' },
        judgements: [
          { id: 'max', value: 1020, source: 'direct' },
          { id: 'j300', value: 162, source: 'direct' },
          { id: 'j200', value: 18, source: 'direct' },
          { id: 'j100', value: 4, source: 'direct' },
          { id: 'j50', value: 0, source: 'confirmed' },
          { id: 'miss', value: 0, source: 'confirmed' },
        ],
      },
    };
  }
  if (mode === '4' || mode === 'longtitle' || mode === 'disconnect' || mode === 'result') {
    const manifest = makeManifest(
      [
        { id: 'perfect', name: 'Perfect', order: 1, color: 'gold' },
        { id: 'good', name: 'Good', order: 2, color: 'blue' },
        { id: 'bad', name: 'Bad', order: 3, color: 'error' },
        { id: 'miss', name: 'Miss', order: 4, color: 'neutral' },
      ],
      ['AP', 'FC', 'PLAYING'],
    );
    const isLong = mode === 'longtitle';
    const isDisconnect = mode === 'disconnect';
    const isResult = mode === 'result';
    return {
      manifest,
      running: true,
      metrics: isDisconnect
        ? { ...baseMetrics, connected: false, captureFps: 0, recognitionFps: 0, previewFps: 0, reconnects: 3 }
        : baseMetrics,
      snapshot: {
        version: 1,
        game: 'phigros',
        mode: 'standard',
        runId: `demo-${mode}`,
        seq: 128,
        timestamp: now,
        elapsedMs: isResult ? 132000 : 54300,
        phase: isResult ? 'result' : 'playing',
        status: isResult ? 'FC' : 'AP',
        song: {
          title: isLong
            ? 'DESTRUCTION 3,2,1 (Extended Very Long Chart Title For Layout Verification Mix)'
            : 'Cthugha',
          difficulty: 'IN',
          level: 16,
          notes: 1333,
          bpm: '215',
          durationSec: 132,
        },
        score: isResult ? 994218 : 482910,
        combo: isResult ? 1333 : 612,
        maxCombo: isResult ? 1333 : 612,
        accuracy: isResult ? 99.64 : 100.0,
        progress: isResult ? 1 : 0.46,
        extra: {
          connected: !isDisconnect,
          activeSource: isDisconnect ? null : 'wgc',
          reconnecting: isDisconnect,
          settlementLocked: isResult,
          windowError: isDisconnect ? '投屏窗口已关闭' : null,
        },
        judgements: isResult
          ? [
              { id: 'perfect', value: 1321, source: 'confirmed' },
              { id: 'good', value: 12, source: 'confirmed' },
              { id: 'bad', value: 0, source: 'confirmed' },
              { id: 'miss', value: 0, source: 'confirmed' },
            ]
          : [
              { id: 'perfect', value: 612, source: 'calculated' },
              { id: 'good', value: 0, source: 'calculated' },
              { id: 'bad', value: 0, source: 'estimated' },
              { id: 'miss', value: 0, source: 'estimated' },
            ],
      },
    };
  }
  return null;
}

export const useReaderStore = defineStore('reader', () => {
  const client = new ServiceClient(resolveApiBaseUrl());

  const activeTab = ref<NavTab>('recognize');
  const apiBaseUrl = ref(client.baseUrl);
  const desktopInfo = ref<DesktopServiceInfo | null>(null);

  const serviceReachable = ref(false);
  const serviceError = ref<string | null>(null);
  const status = ref<ServiceStatus | null>(null);
  const metrics = ref<ServiceMetrics>({ ...EMPTY_METRICS });
  const games = ref<PluginManifest[]>([]);
  const activeGameId = ref('phigros');
  const snapshot = ref<SnapshotV1 | null>(null);
  const config = ref<AppConfig>({ ...DEFAULT_CONFIG });

  const selectedSourceType = ref<'wgc' | 'obs'>('wgc');
  const selectedSource = ref<CaptureSourceConfig | null>(null);
  const sources = ref<SourceItem[]>([]);
  const sourcesLoading = ref(false);
  const sourcesError = ref<string | null>(null);

  const actionBusy = ref(false);
  const actionError = ref<string | null>(null);

  const previewVisible = ref(true);
  const windowVisible = ref(true);
  const metricsExpanded = ref(false);

  const catalog = ref<CatalogSong[]>([]);
  const catalogLoading = ref(false);
  const catalogSyncing = ref(false);
  const catalogSyncResult = ref<CatalogSyncResult | null>(null);
  const catalogQuery = ref('');
  const catalogDifficulty = ref('');

  const chartsStatus = ref<ChartStatusResponse | null>(null);
  const chartsLoading = ref(false);
  const chartsBusy = ref(false);
  const chartsError = ref<string | null>(null);

  const logs = ref<LogsResponse | null>(null);
  const logsLoading = ref(false);
  const environment = ref<EnvironmentReport | null>(null);
  const environmentLoading = ref(false);
  const coverCache = ref<CoverCacheStats | null>(null);
  const coverCacheBusy = ref(false);
  const coverCacheResult = ref<ClearCoverCacheResult | null>(null);
  const directoryError = ref<string | null>(null);
  const importBusy = ref(false);
  const importResult = ref<LegacyImportResult | null>(null);

  const isDesktopRuntime = computed(() => isTauriRuntime());

  const demoMode = ref<string | null>(new URLSearchParams(window.location.search).get('demo'));

  let eventsWs: WebSocket | null = null;
  let wsReconnectTimer: number | null = null;
  let metricsTimer: number | null = null;
  let chartsPollTimer: number | null = null;
  let unlistenDesktop: (() => void) | null = null;

  const activeManifest = computed<PluginManifest | null>(() => {
    return games.value.find(g => g.id === activeGameId.value) ?? games.value[0] ?? null;
  });

  const isRunning = computed(() => Boolean(status.value?.running));

  const shouldStreamPreview = computed(() => {
    if (demoMode.value) return false;
    if (!isRunning.value) return false;
    if (!previewVisible.value) return false;
    if (activeTab.value !== 'recognize') return false;
    if (config.value.pausePreviewWhenHidden && !windowVisible.value) return false;
    return true;
  });

  const duplicateWindows = computed(() => {
    const dup = snapshot.value?.extra?.duplicateWindows;
    if (Array.isArray(dup) && dup.length > 1) return dup;
    if (typeof dup === 'number' && dup > 1) return dup;
    return null;
  });

  const sourceDisplayLabel = computed(() => {
    const src = selectedSource.value ?? status.value?.source ?? config.value.source;
    if (!src) return '选择窗口';
    if (src.type === 'obs') {
      return `OBS · ${src.name || src.obsSourceName || '未命名输入'}`;
    }
    const title = (src.title || '').trim();
    if (title) return title;
    if (src.hwnd) return `窗口 #${src.hwnd}`;
    return '选择窗口';
  });

  const captureMethodLabel = computed(() => {
    if (!isRunning.value) return '未采集';
    const active = metrics.value.activeSource || snapshot.value?.extra?.activeSource;
    if (metrics.value.fallback || snapshot.value?.extra?.fallback) return '已切换至 OBS';
    if (active === 'obs') return 'OBS 来源';
    if (active === 'wgc') return '窗口直采 (WGC)';
    return selectedSource.value?.type === 'obs' ? 'OBS 来源' : '窗口直采 (WGC)';
  });

  const connectionStatusText = computed(() => {
    if (!serviceReachable.value && !demoMode.value) {
      return serviceError.value || '识别服务未连接';
    }
    if (!isRunning.value) {
      if (snapshot.value?.phase === 'stopped') return '已停止';
      if (!selectedSource.value) return '未选择来源';
      return '就绪';
    }
    if (snapshot.value?.extra?.reconnecting || (!metrics.value.connected && snapshot.value?.extra?.windowError)) {
      return '投屏已断开，正在重连';
    }
    if (metrics.value.fallback || snapshot.value?.extra?.fallback) {
      return '已切换至 OBS';
    }
    switch (snapshot.value?.phase) {
      case 'playing':
        return '识别中';
      case 'paused':
        return '已暂停';
      case 'result':
        return snapshot.value.extra?.settlementLocked ? '结算已确认' : '结算确认中';
      case 'waiting':
      case 'idle':
      default:
        return metrics.value.connected ? '等待开局' : '正在连接来源';
    }
  });

  const primaryErrorText = computed<string | null>(() => {
    if (demoMode.value) return null;
    if (desktopInfo.value?.portConflict) return desktopInfo.value.portConflict;
    if (!serviceReachable.value) return serviceError.value;
    if (actionError.value) return actionError.value;
    const winErr = snapshot.value?.extra?.windowError;
    if (typeof winErr === 'string' && winErr && !snapshot.value?.extra?.reconnecting) return winErr;
    return null;
  });

  function updateTray() {
    const running = isRunning.value;
    const gameName = activeManifest.value?.name || 'Phigros';
    const songTitle = snapshot.value?.song?.title;
    let tooltip = 'Rhythm Reader';
    if (primaryErrorText.value) {
      tooltip = `Rhythm Reader · ${primaryErrorText.value}`;
    } else if (running && snapshot.value?.phase === 'playing' && songTitle) {
      tooltip = `${gameName} · ${songTitle} · ${metrics.value.recognitionFps.toFixed(0)} FPS`;
    } else if (running) {
      tooltip = `${gameName} · ${connectionStatusText.value}`;
    } else {
      tooltip = `Rhythm Reader · ${connectionStatusText.value}`;
    }
    void syncTrayState({
      running,
      tooltip,
      toggleLabel: running ? '停止识别' : '开始识别',
    });
  }

  function applySnapshot(next: SnapshotV1) {
    if (
      snapshot.value &&
      snapshot.value.runId &&
      next.runId &&
      snapshot.value.runId === next.runId &&
      next.seq < snapshot.value.seq
    ) {
      return;
    }
    if (next.game && games.value.some(g => g.id === next.game) && (isRunning.value || !snapshot.value)) {
      activeGameId.value = next.game;
    }
    snapshot.value = next;
    updateTray();
  }

  function connectEventsWs() {
    if (demoMode.value) return;
    if (eventsWs && (eventsWs.readyState === WebSocket.OPEN || eventsWs.readyState === WebSocket.CONNECTING)) {
      return;
    }
    if (wsReconnectTimer) {
      window.clearTimeout(wsReconnectTimer);
      wsReconnectTimer = null;
    }
    try {
      const ws = new WebSocket(client.wsUrl('/api/v1/events'));
      eventsWs = ws;
      ws.onopen = () => {
        serviceReachable.value = true;
        serviceError.value = null;
      };
      ws.onmessage = event => {
        try {
          const msg = JSON.parse(String(event.data));
          if ((msg.type === 'snapshot' || msg.type === 'state') && msg.data) {
            applySnapshot(msg.data as SnapshotV1);
          }
        } catch {
          // ignore malformed event
        }
      };
      ws.onclose = () => {
        if (eventsWs === ws) eventsWs = null;
        wsReconnectTimer = window.setTimeout(() => {
          void refreshStatus();
          connectEventsWs();
        }, 2000);
      };
      ws.onerror = () => {
        // handled by onclose
      };
    } catch {
      wsReconnectTimer = window.setTimeout(connectEventsWs, 2500);
    }
  }

  async function refreshStatus() {
    if (demoMode.value) return;
    try {
      const prevRunning = Boolean(status.value?.running);
      const st = await client.getStatus();
      status.value = st;
      metrics.value = { ...EMPTY_METRICS, ...st.metrics };
      if (st.running && st.activeGame && games.value.some(g => g.id === st.activeGame)) {
        activeGameId.value = st.activeGame;
      }
      if (st.source && (st.running || !selectedSource.value)) {
        selectedSource.value = st.source;
        selectedSourceType.value = st.source.type;
      }
      serviceReachable.value = true;
      serviceError.value = null;
      if (prevRunning !== Boolean(st.running)) {
        void syncPreviewState();
      }
      updateTray();
    } catch (err) {
      serviceReachable.value = false;
      serviceError.value = err instanceof Error ? err.message : '无法连接本机识别服务';
      updateTray();
    }
  }

  function selectGame(id: string) {
    if (!games.value.some(g => g.id === id)) return;
    activeGameId.value = id;
    sources.value = [];
    if (activeTab.value === 'catalog') {
      void loadCatalog();
    }
  }

  async function loadGames() {
    if (demoMode.value) return;
    const list = await client.getGames();
    games.value = list;
    if (list.length === 1) {
      activeGameId.value = list[0].id;
    } else if (!list.some(g => g.id === activeGameId.value) && list[0]) {
      activeGameId.value = list[0].id;
    }
  }

  async function loadConfig() {
    if (demoMode.value) return;
    try {
      const cfg = await client.getConfig();
      config.value = { ...DEFAULT_CONFIG, ...cfg };
      if (config.value.rememberSource && config.value.source && !selectedSource.value) {
        selectedSource.value = config.value.source;
        selectedSourceType.value = config.value.source.type;
      }
      void syncWindowClosePolicy(config.value.minimizeToTray);
    } catch {
      // keep default config if older service lacks /config
    }
  }

  async function updateConfig(patch: Partial<AppConfig> & { obsPassword?: string }) {
    if (demoMode.value) {
      config.value = { ...config.value, ...patch };
      return;
    }
    try {
      const saved = await client.patchConfig(patch);
      config.value = { ...DEFAULT_CONFIG, ...saved };
      if (patch.minimizeToTray !== undefined) {
        void syncWindowClosePolicy(config.value.minimizeToTray);
      }
      if (patch.previewFps !== undefined && shouldStreamPreview.value) {
        await client.setPreview(true, config.value.previewFps).catch(() => {});
      }
      actionError.value = null;
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '保存配置失败';
    }
  }

  async function refreshSources(type = selectedSourceType.value) {
    selectedSourceType.value = type;
    if (demoMode.value) {
      sources.value =
        type === 'wgc'
          ? [
              { type: 'wgc', hwnd: 102400, title: 'Scrcpy - Phigros (1920x1080)', processName: 'scrcpy.exe' },
              { type: 'wgc', hwnd: 102401, title: 'MuMu Player 12', processName: 'MuMuPlayer.exe' },
            ]
          : [{ type: 'obs', name: 'Phigros 投屏采集', kind: 'window_capture' }];
      return;
    }
    sourcesLoading.value = true;
    sourcesError.value = null;
    try {
      sources.value = await client.getSources(type, activeGameId.value);
    } catch (err) {
      sources.value = [];
      sourcesError.value = err instanceof Error ? err.message : '无法获取来源列表';
    } finally {
      sourcesLoading.value = false;
    }
  }

  function selectSource(item: SourceItem) {
    if (item.type === 'obs') {
      selectedSource.value = {
        type: 'obs',
        name: (item.name || '').trim(),
      };
    } else {
      selectedSource.value = {
        type: 'wgc',
        hwnd: Number(item.hwnd ?? 0),
        title: item.title || '',
        obsSourceName: config.value.autoFallback ? config.value.fallbackObsSource : '',
      };
    }
    actionError.value = null;
    if (config.value.rememberSource && !demoMode.value) {
      void updateConfig({ source: selectedSource.value });
    }
  }

  async function startRecognition(overrides?: { targetFps?: number; fixedTotalNotes?: number }) {
    if (demoMode.value) {
      if (status.value) status.value.running = true;
      return;
    }
    const src = selectedSource.value ?? status.value?.source ?? config.value.source;
    if (!src) {
      actionError.value = '请先选择窗口或 OBS 来源';
      return;
    }
    actionBusy.value = true;
    actionError.value = null;
    try {
      const pluginFixed = Number(config.value.pluginSettings?.[activeGameId.value]?.fixedTotalNotes ?? 0);
      const next = await client.startRecognition({
        game: activeGameId.value,
        source: {
          ...src,
          obsSourceName:
            src.type === 'wgc' && config.value.autoFallback
              ? config.value.fallbackObsSource || src.obsSourceName || ''
              : src.obsSourceName || src.name || '',
        },
        targetFps: overrides?.targetFps ?? config.value.targetFps,
        fixedTotalNotes: overrides?.fixedTotalNotes ?? pluginFixed,
      });
      applySnapshot(next);
      await refreshStatus();
      if (shouldStreamPreview.value) {
        await client.setPreview(true, config.value.previewFps).catch(() => {});
      }
    } catch (err) {
      actionError.value = err instanceof ApiError ? err.message : '启动识别失败';
    } finally {
      actionBusy.value = false;
      updateTray();
    }
  }

  async function stopRecognition() {
    if (demoMode.value) {
      if (status.value) status.value.running = false;
      if (snapshot.value) snapshot.value.phase = 'stopped';
      return;
    }
    actionBusy.value = true;
    actionError.value = null;
    try {
      await client.setPreview(false).catch(() => {});
      const next = await client.stopRecognition();
      applySnapshot(next);
      await refreshStatus();
    } catch (err) {
      actionError.value = err instanceof ApiError ? err.message : '停止识别失败';
    } finally {
      actionBusy.value = false;
      updateTray();
    }
  }

  async function toggleRecognition() {
    if (isRunning.value) {
      await stopRecognition();
    } else {
      await startRecognition();
    }
  }

  async function reconnectSource() {
    if (demoMode.value || !isRunning.value) return;
    actionBusy.value = true;
    actionError.value = null;
    try {
      const next = await client.reconnectSource();
      applySnapshot(next);
      await refreshStatus();
    } catch (err) {
      actionError.value = err instanceof ApiError ? err.message : '重新连接失败';
    } finally {
      actionBusy.value = false;
    }
  }

  async function loadCatalog() {
    if (demoMode.value) {
      catalog.value = [
        {
          id: 'Cthugha.USAO',
          title: 'Cthugha',
          composer: 'USAO',
          bpm: '215',
          durationSec: 132,
          notes: { EZ: 421, HD: 842, IN: 1333, AT: 1612 },
          levels: { EZ: 6, HD: 12, IN: 15, AT: 16 },
          constants: { EZ: 6.5, HD: 12.2, IN: 15.6, AT: 16.4 },
        },
        {
          id: 'Igallta.Se-U-Ra',
          title: 'Igallta',
          composer: 'Se-U-Ra',
          bpm: '220',
          durationSec: 145,
          notes: { EZ: 488, HD: 924, IN: 1298, AT: 1534 },
          levels: { EZ: 7, HD: 12, IN: 15, AT: 16 },
          constants: { EZ: 7.2, HD: 12.6, IN: 15.8, AT: 16.7 },
        },
        {
          id: 'Rrharil.TeamGrimoire',
          title: "Rrhar'il",
          composer: 'Team Grimoire',
          bpm: '195',
          durationSec: 156,
          notes: { EZ: 510, HD: 980, IN: 1412, AT: 1690 },
          levels: { EZ: 7, HD: 12, IN: 15, AT: 16 },
          constants: { EZ: 7.4, HD: 12.8, IN: 15.9, AT: 16.8 },
        },
      ];
      return;
    }
    catalogLoading.value = true;
    try {
      catalog.value = await client.getCatalog(activeGameId.value, catalogQuery.value, catalogDifficulty.value);
    } catch {
      catalog.value = [];
    } finally {
      catalogLoading.value = false;
    }
  }

  async function syncCatalog() {
    if (demoMode.value) {
      catalogSyncResult.value = { ok: true, count: catalog.value.length, syncedAt: Date.now() };
      return;
    }
    catalogSyncing.value = true;
    try {
      const res = await client.syncCatalog(activeGameId.value);
      catalogSyncResult.value = res;
      if (res.ok) await loadCatalog();
    } catch (err) {
      catalogSyncResult.value = {
        ok: false,
        count: catalog.value.length,
        error: err instanceof Error ? err.message : '曲库在线同步失败，已沿用本地数据',
      };
    } finally {
      catalogSyncing.value = false;
    }
  }

  function createDemoChartsStatus(): ChartStatusResponse {
    return {
      game: 'phigros',
      source: {
        repo: '7aGiven/Phigros_Resource',
        branch: 'chart',
        commit: 'ab2c7af3172ba7f010ae19ad0bc7398a00adbd3f',
        gameVersion: '4.2.0',
        manifestReady: true,
        manifestFetchedAt: Date.now(),
        manifestError: null,
      },
      difficulties: [
        { difficulty: 'EZ', total: 339, downloaded: 0, pending: 339, estimatedBytes: 420 * 1024 * 1024 },
        { difficulty: 'HD', total: 338, downloaded: 0, pending: 338, estimatedBytes: 680 * 1024 * 1024 },
        { difficulty: 'IN', total: 338, downloaded: 338, pending: 0, estimatedBytes: 0 },
        { difficulty: 'AT', total: 59, downloaded: 0, pending: 59, estimatedBytes: 185 * 1024 * 1024 },
        { difficulty: 'SP', total: 1, downloaded: 0, pending: 1, estimatedBytes: 3 * 1024 * 1024 },
      ],
      cache: { count: 338, bytes: 4280000 },
      task: {
        state: 'idle',
        difficulties: [],
        total: 0,
        completed: 0,
        downloaded: 0,
        skipped: 0,
        failed: 0,
        bytesDownloaded: 0,
        estimatedBytes: 0,
        currentItem: null,
        error: null,
        failedItems: [],
      },
    };
  }

  function stopChartsPolling() {
    if (chartsPollTimer) {
      window.clearInterval(chartsPollTimer);
      chartsPollTimer = null;
    }
  }

  function syncChartsPolling(statusResp: ChartStatusResponse | null) {
    if (statusResp?.task.state === 'running' && !demoMode.value) {
      if (!chartsPollTimer) {
        chartsPollTimer = window.setInterval(() => {
          void loadChartsStatus(false, true);
        }, 600);
      }
    } else {
      stopChartsPolling();
    }
  }

  async function loadChartsStatus(refresh = false, silent = false) {
    if (demoMode.value) {
      if (!chartsStatus.value || refresh) {
        chartsStatus.value = createDemoChartsStatus();
      }
      chartsError.value = null;
      return;
    }
    if (!silent) chartsLoading.value = true;
    chartsError.value = null;
    try {
      const next = await client.getChartsStatus(activeGameId.value, refresh);
      chartsStatus.value = next;
      syncChartsPolling(next);
    } catch (err) {
      chartsError.value = err instanceof Error ? err.message : '无法获取谱面清单';
      stopChartsPolling();
    } finally {
      if (!silent) chartsLoading.value = false;
    }
  }

  async function startChartsDownload(difficulties: ChartDifficulty[]) {
    if (!difficulties.length) return;
    if (demoMode.value) {
      const base = chartsStatus.value ?? createDemoChartsStatus();
      const targetRows = base.difficulties.filter(d => difficulties.includes(d.difficulty));
      const total = targetRows.reduce((s, d) => s + d.total, 0);
      const skipped = targetRows.reduce((s, d) => s + d.downloaded, 0);
      const downloaded = total - skipped;
      chartsStatus.value = {
        ...base,
        difficulties: base.difficulties.map(d =>
          difficulties.includes(d.difficulty)
            ? { ...d, downloaded: d.total, pending: 0, estimatedBytes: 0 }
            : d,
        ),
        cache: { count: base.cache.count + downloaded, bytes: base.cache.bytes + downloaded * 12000 },
        task: {
          state: 'completed',
          difficulties: [...difficulties],
          total,
          completed: total,
          downloaded,
          skipped,
          failed: 0,
          bytesDownloaded: downloaded * 12000,
          estimatedBytes: 0,
          currentItem: null,
          error: null,
          failedItems: [],
        },
      };
      return;
    }
    chartsBusy.value = true;
    chartsError.value = null;
    try {
      const next = await client.startChartsDownload(difficulties, activeGameId.value);
      chartsStatus.value = next;
      syncChartsPolling(next);
    } catch (err) {
      chartsError.value = err instanceof Error ? err.message : '无法启动谱面下载';
    } finally {
      chartsBusy.value = false;
    }
  }

  async function cancelChartsDownload() {
    if (demoMode.value) return;
    chartsBusy.value = true;
    chartsError.value = null;
    try {
      const next = await client.cancelChartsDownload(activeGameId.value);
      chartsStatus.value = next;
      syncChartsPolling(next);
    } catch (err) {
      chartsError.value = err instanceof Error ? err.message : '取消下载失败';
    } finally {
      chartsBusy.value = false;
    }
  }

  async function importLocalCharts(sourcePath: string): Promise<ChartImportResult> {
    const trimmed = sourcePath.trim();
    if (!trimmed) {
      return { ok: false, imported: 0, skipped: 0, failed: 0, error: '请输入谱面文件或目录路径' };
    }
    if (demoMode.value) {
      return { ok: true, imported: 1, skipped: 0, failed: 0 };
    }
    chartsBusy.value = true;
    try {
      const res = await client.importCharts(trimmed, activeGameId.value);
      await loadChartsStatus(false, true);
      return res;
    } catch (err) {
      return {
        ok: false,
        imported: 0,
        skipped: 0,
        failed: 0,
        error: err instanceof Error ? err.message : '谱面导入失败',
      };
    } finally {
      chartsBusy.value = false;
    }
  }

  async function loadLogs() {
    if (demoMode.value) {
      logs.value = {
        logDir: './data/logs',
        maxDays: 7,
        maxBytes: 52428800,
        entries: [{ ts: Date.now(), level: 'info', scope: 'service', message: '演示模式已启用' }],
      };
      return;
    }
    logsLoading.value = true;
    try {
      logs.value = await client.getLogs();
    } catch {
      logs.value = null;
    } finally {
      logsLoading.value = false;
    }
  }

  async function loadEnvironment(checkObs = false) {
    if (demoMode.value) {
      environment.value = {
        platform: 'win32',
        arch: 'x64',
        mode: 'portable',
        dataDir: './data',
        dataDirWritable: true,
        telemetryEnabled: false,
        debugScreenshotsEnabled: false,
        rawFrameSaveEnabled: false,
        checks: [
          { id: 'webview2', name: 'WebView2 运行时', status: 'ok', detail: '模拟环境' },
          { id: 'wgc', name: '窗口直采 (WGC)', status: 'ok', detail: 'Windows 11 x64' },
          { id: 'ocr', name: 'WinRT OCR 语言', status: 'ok', detail: 'en-US, zh-Hans-CN' },
        ],
      };
      return;
    }
    environmentLoading.value = true;
    try {
      environment.value = await client.getEnvironment(checkObs);
    } catch {
      environment.value = null;
    } finally {
      environmentLoading.value = false;
    }
  }

  async function loadCoverCacheStats() {
    if (demoMode.value) {
      coverCache.value = { count: 12, bytes: 3145728 };
      return;
    }
    try {
      const summary = await client.getCatalogSummary(activeGameId.value);
      coverCache.value = summary.coverCache ?? { count: summary.withCovers ?? 0, bytes: 0 };
    } catch {
      coverCache.value = null;
    }
  }

  async function clearCoverCache() {
    if (demoMode.value) {
      const prev = coverCache.value ?? { count: 0, bytes: 0 };
      coverCache.value = { count: 0, bytes: 0 };
      coverCacheResult.value = {
        ok: true,
        clearedCount: prev.count,
        freedBytes: prev.bytes,
        remainingCount: 0,
        remainingBytes: 0,
      };
      return;
    }
    coverCacheBusy.value = true;
    coverCacheResult.value = null;
    try {
      const res = await client.clearCoverCache(activeGameId.value);
      coverCache.value = { count: res.remainingCount, bytes: res.remainingBytes };
      coverCacheResult.value = res;
      await Promise.all([loadCatalog(), loadLogs()]);
    } catch (err) {
      coverCacheResult.value = {
        ok: false,
        clearedCount: 0,
        freedBytes: 0,
        remainingCount: coverCache.value?.count ?? 0,
        remainingBytes: coverCache.value?.bytes ?? 0,
        error: err instanceof Error ? err.message : '曲绘缓存清理失败',
      };
    } finally {
      coverCacheBusy.value = false;
    }
  }

  async function openDirectory(target: 'data' | 'logs') {
    directoryError.value = null;
    try {
      await openAppDirectory(target);
    } catch (err) {
      directoryError.value = err instanceof Error ? err.message : String(err);
    }
  }

  async function importLegacyData(sourceDir: string) {
    const trimmed = sourceDir.trim();
    if (!trimmed) {
      importResult.value = {
        ok: false,
        importedConfig: false,
        importedFields: [],
        preservedFields: [],
        importedObsPassword: false,
        importedCatalogCount: 0,
        error: '请输入旧版目录路径',
      };
      return;
    }
    importBusy.value = true;
    try {
      const res = await client.importLegacy(trimmed);
      importResult.value = res;
      if (res.ok) {
        await Promise.all([loadConfig(), loadCatalog(), loadLogs()]);
      }
    } catch (err) {
      importResult.value = {
        ok: false,
        importedConfig: false,
        importedFields: [],
        preservedFields: [],
        importedObsPassword: false,
        importedCatalogCount: 0,
        error: err instanceof Error ? err.message : '导入旧版数据失败',
      };
    } finally {
      importBusy.value = false;
    }
  }

  async function setApiEndpoint(url: string) {
    const normalized = saveApiBaseUrl(url);
    apiBaseUrl.value = normalized;
    client.setBaseUrl(normalized);
    if (eventsWs) {
      eventsWs.close();
      eventsWs = null;
    }
    await initialize();
  }

  async function syncPreviewState() {
    if (demoMode.value || !serviceReachable.value) return;
    try {
      await client.setPreview(shouldStreamPreview.value, config.value.previewFps);
    } catch {
      // ignore if service does not yet support preview endpoint
    }
  }

  async function initialize() {
    if (demoMode.value) {
      const demo = createDemoPayload(demoMode.value);
      if (demo) {
        games.value = [demo.manifest];
        activeGameId.value = demo.manifest.id;
        snapshot.value = demo.snapshot;
        metrics.value = demo.metrics;
        status.value = {
          service: 'rhythm-reader',
          version: '0.1.0',
          protocolVersion: 1,
          pid: 12345,
          running: demo.running,
          activeGame: demo.manifest.id,
          source: { type: 'wgc', hwnd: 102400, title: 'Scrcpy - Phigros (1920x1080)' },
          metrics: demo.metrics,
        };
        selectedSource.value = status.value.source;
        serviceReachable.value = true;
        const themeParam = new URLSearchParams(window.location.search).get('theme');
        if (themeParam === 'light' || themeParam === 'dark' || themeParam === 'system') {
          config.value.theme = themeParam as ThemePreference;
        }
        if (new URLSearchParams(window.location.search).get('roi') === '1') {
          config.value.showRoi = true;
        }
        await loadCatalog();
        return;
      }
    }

    const info = await getDesktopServiceInfo();
    if (info) {
      desktopInfo.value = info;
      apiBaseUrl.value = info.baseUrl;
      client.setBaseUrl(info.baseUrl);
    }

    if (!unlistenDesktop) {
      unlistenDesktop = await listenDesktopEvents({
        onVisibilityChange: visible => {
          windowVisible.value = visible;
          void syncPreviewState();
        },
        onTrayAction: action => {
          if (action === 'toggle') void toggleRecognition();
          else if (action === 'reconnect') void reconnectSource();
          else if (action === 'settings') activeTab.value = 'settings';
        },
      });
    }

    await refreshStatus();
    if (serviceReachable.value) {
      await Promise.all([loadGames(), loadConfig(), client.getState().then(applySnapshot).catch(() => {})]);
      if (config.value.autoStartRecognition && !isRunning.value && selectedSource.value) {
        void startRecognition();
      }
    }
    connectEventsWs();

    if (!metricsTimer) {
      metricsTimer = window.setInterval(() => {
        void refreshStatus();
      }, 1000);
    }
  }

  function dispose() {
    if (metricsTimer) window.clearInterval(metricsTimer);
    if (wsReconnectTimer) window.clearTimeout(wsReconnectTimer);
    stopChartsPolling();
    eventsWs?.close();
    unlistenDesktop?.();
  }

  return {
    client,
    activeTab,
    apiBaseUrl,
    desktopInfo,
    serviceReachable,
    serviceError,
    status,
    metrics,
    games,
    activeGameId,
    activeManifest,
    snapshot,
    config,
    selectedSourceType,
    selectedSource,
    sources,
    sourcesLoading,
    sourcesError,
    actionBusy,
    actionError,
    previewVisible,
    windowVisible,
    metricsExpanded,
    catalog,
    catalogLoading,
    catalogSyncing,
    catalogSyncResult,
    catalogQuery,
    catalogDifficulty,
    chartsStatus,
    chartsLoading,
    chartsBusy,
    chartsError,
    logs,
    logsLoading,
    environment,
    environmentLoading,
    coverCache,
    coverCacheBusy,
    coverCacheResult,
    directoryError,
    isDesktopRuntime,
    importBusy,
    importResult,
    demoMode,
    isRunning,
    shouldStreamPreview,
    duplicateWindows,
    sourceDisplayLabel,
    captureMethodLabel,
    connectionStatusText,
    primaryErrorText,
    initialize,
    dispose,
    refreshStatus,
    selectGame,
    refreshSources,
    selectSource,
    startRecognition,
    stopRecognition,
    toggleRecognition,
    reconnectSource,
    updateConfig,
    loadCatalog,
    syncCatalog,
    loadChartsStatus,
    startChartsDownload,
    cancelChartsDownload,
    importLocalCharts,
    loadLogs,
    loadEnvironment,
    loadCoverCacheStats,
    clearCoverCache,
    openDirectory,
    importLegacyData,
    setApiEndpoint,
    syncPreviewState,
  };
});
