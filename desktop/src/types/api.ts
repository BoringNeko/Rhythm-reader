export type JudgementSource = 'direct' | 'calculated' | 'estimated' | 'confirmed' | 'unknown';

export interface JudgementSpec {
  id: string;
  name: string;
  order: number;
  color: string;
}

export interface RoiRegion {
  id: string;
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PluginSettingSpec {
  type: 'integer' | 'number' | 'boolean' | 'string';
  min?: number;
  max?: number;
  default: number | boolean | string;
  label?: string;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  protocolVersion: number;
  icon?: string;
  modes: string[];
  platforms: string[];
  inputs: string[];
  judgements: JudgementSpec[];
  statuses: string[];
  capabilities: Record<string, boolean>;
  settings?: Record<string, PluginSettingSpec>;
  roi?: RoiRegion[];
}

export interface JudgementValue {
  id: string;
  value: number | null;
  source: JudgementSource;
}

export interface SongInfo {
  title: string | null;
  difficulty: string | null;
  level: number | null;
  notes: number | null;
  bpm?: string | number | null;
  durationSec?: number | null;
  coverUrl?: string | null;
}

export interface SnapshotExtra {
  connected?: boolean;
  activeSource?: string | null;
  fallback?: boolean;
  reconnecting?: boolean;
  settlementLocked?: boolean;
  windowError?: string | null;
  lastError?: string | null;
  duplicateWindows?: Array<{ hwnd?: number; title?: string; processName?: string }> | number | null;
  [key: string]: unknown;
}

export interface SnapshotV1 {
  version: 1;
  game: string;
  mode: string;
  runId: string | null;
  seq: number;
  timestamp: number;
  elapsedMs: number | null;
  phase: 'idle' | 'waiting' | 'playing' | 'paused' | 'result' | 'stopped' | string;
  status: string | null;
  song: SongInfo;
  score: number | null;
  combo: number | null;
  maxCombo: number | null;
  accuracy: number | null;
  progress: number | null;
  extra: SnapshotExtra;
  judgements: JudgementValue[];
}

export interface CaptureSourceConfig {
  type: 'wgc' | 'obs';
  hwnd?: number;
  title?: string;
  name?: string;
  obsSourceName?: string;
}

export interface SourceItem {
  type: 'wgc' | 'obs';
  hwnd?: number;
  title?: string;
  processName?: string;
  width?: number;
  height?: number;
  name?: string;
  kind?: string;
}

export interface ServiceMetrics {
  targetFps: number | null;
  captureFps: number;
  recognitionFps: number;
  previewFps: number;
  previewEnabled?: boolean;
  captureMs: number;
  processingMs: number;
  latencyP95Ms: number | null;
  droppedFrames: number;
  reconnects: number;
  connected: boolean;
  activeSource: string | null;
  fallback: boolean;
  connectedClients?: number;
  previewClients?: number;
  frameWidth?: number | null;
  frameHeight?: number | null;
  lastFrameAt?: number | null;
  lastError?: string | null;
}

export interface ServiceStatus {
  service: string;
  version: string;
  protocolVersion: number;
  pid: number;
  running: boolean;
  activeGame: string;
  source: CaptureSourceConfig | null;
  metrics: ServiceMetrics;
  dataDir?: string;
}

export type ThemePreference = 'system' | 'light' | 'dark';

export interface AppConfig {
  version?: string;
  theme: ThemePreference;
  source?: CaptureSourceConfig | null;
  targetFps: number;
  previewFps: 15 | 30;
  pausePreviewWhenHidden: boolean;
  showRoi: boolean;
  rememberSource: boolean;
  autoReconnect: boolean;
  autoFallback: boolean;
  minimizeToTray: boolean;
  startMinimized: boolean;
  autoStartRecognition: boolean;
  obsUrl: string;
  fallbackObsSource: string;
  obsPasswordConfigured: boolean;
  pluginSettings: Record<string, Record<string, number | boolean | string>>;
}

export interface CatalogSong {
  id: string;
  title: string;
  composer?: string;
  bpm?: string | number;
  durationSec?: number | null;
  notes: Record<string, number>;
  levels: Record<string, string | number>;
  constants?: Record<string, number>;
  coverUrl?: string | null;
}

export interface CoverCacheStats {
  count: number;
  bytes: number;
}

export interface CatalogSummary {
  count: number;
  withNotes: number;
  withDuration: number;
  withCovers: number;
  withHashes: number;
  coverCache?: CoverCacheStats;
  syncing: boolean;
  lastSyncAt?: number | null;
}

export interface ClearCoverCacheResult {
  ok: boolean;
  clearedCount: number;
  freedBytes: number;
  remainingCount: number;
  remainingBytes: number;
  error?: string | null;
}

export interface CatalogSyncResult {
  ok: boolean;
  count: number;
  syncedAt?: number | null;
  error?: string | null;
}

export interface LogEntry {
  timestamp?: number;
  ts?: number;
  level: string;
  scope?: string;
  message: string;
}

export interface LogsResponse {
  logDir: string;
  maxDays: number;
  maxBytes: number;
  entries: LogEntry[];
}

export interface EnvironmentCheckItem {
  id: string;
  name: string;
  status: 'ok' | 'warn' | 'error' | 'skipped';
  detail: string;
  impact?: string | null;
  recovery?: string | null;
}

export interface EnvironmentReport {
  platform: string;
  arch: string;
  mode: string;
  dataDir: string;
  dataDirWritable: boolean;
  telemetryEnabled: boolean;
  debugScreenshotsEnabled: boolean;
  rawFrameSaveEnabled: boolean;
  logRetention?: { maxDays: number; maxBytes: number };
  checks: EnvironmentCheckItem[];
}

export interface LegacyImportResult {
  ok: boolean;
  importedConfig: boolean;
  importedFields: string[];
  preservedFields: string[];
  importedObsPassword: boolean;
  importedCatalogCount: number;
  error?: string | null;
}

export type ChartDifficulty = 'EZ' | 'HD' | 'IN' | 'AT' | 'SP';

export interface ChartDifficultySummary {
  difficulty: ChartDifficulty;
  total: number;
  downloaded: number;
  pending: number;
  estimatedBytes: number;
}

export interface ChartSourceInfo {
  repo: string;
  branch: string;
  commit: string | null;
  gameVersion: string | null;
  manifestReady: boolean;
  manifestFetchedAt: number | null;
  manifestError: string | null;
}

export interface ChartDownloadTask {
  state: 'idle' | 'running' | 'completed' | 'cancelled' | 'failed';
  difficulties: ChartDifficulty[];
  total: number;
  completed: number;
  downloaded: number;
  skipped: number;
  failed: number;
  bytesDownloaded: number;
  estimatedBytes: number;
  currentItem: string | null;
  error: string | null;
  failedItems?: Array<{ key: string; error: string }>;
}

export interface ChartStatusResponse {
  game: string;
  source: ChartSourceInfo;
  difficulties: ChartDifficultySummary[];
  cache: {
    count: number;
    bytes: number;
  };
  task: ChartDownloadTask;
}

export interface ChartImportResult {
  ok: boolean;
  imported: number;
  skipped: number;
  failed: number;
  error?: string | null;
}
