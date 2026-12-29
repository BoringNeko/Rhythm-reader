import type {
  AppConfig,
  CaptureSourceConfig,
  CatalogSong,
  CatalogSummary,
  CatalogSyncResult,
  ChartDifficulty,
  ChartImportResult,
  ChartStatusResponse,
  ClearCoverCacheResult,
  EnvironmentReport,
  LegacyImportResult,
  LogsResponse,
  PluginManifest,
  ServiceMetrics,
  ServiceStatus,
  SnapshotV1,
  SourceItem,
} from '@/types/api';

const DEFAULT_BASE_URL = 'http://127.0.0.1:3722';

export function resolveApiBaseUrl(): string {
  const fromQuery = new URLSearchParams(window.location.search).get('api');
  if (fromQuery) return fromQuery.replace(/\/+$/, '');
  const saved = window.localStorage.getItem('rr.apiBaseUrl');
  if (saved) return saved.replace(/\/+$/, '');
  if (
    typeof window !== 'undefined' &&
    /^https?:$/.test(window.location.protocol) &&
    !['5173', '4173', '4174'].includes(window.location.port) &&
    window.location.hostname !== 'tauri.localhost'
  ) {
    return window.location.origin;
  }
  return DEFAULT_BASE_URL;
}

export function saveApiBaseUrl(url: string): string {
  const normalized = url.trim().replace(/\/+$/, '') || DEFAULT_BASE_URL;
  window.localStorage.setItem('rr.apiBaseUrl', normalized);
  return normalized;
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export class ServiceClient {
  baseUrl: string;

  constructor(baseUrl = resolveApiBaseUrl()) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  setBaseUrl(url: string) {
    this.baseUrl = url.trim().replace(/\/+$/, '') || DEFAULT_BASE_URL;
  }

  wsUrl(path: string): string {
    const u = new URL(this.baseUrl);
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    u.pathname = path;
    u.search = '';
    return u.toString();
  }

  resolveAssetUrl(url: string | null | undefined): string | null {
    if (!url) return null;
    if (/^https?:\/\//i.test(url) || url.startsWith('data:')) return url;
    return `${this.baseUrl}${url.startsWith('/') ? '' : '/'}${url}`;
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.headers ?? {}),
      },
    });
    const text = await res.text();
    let payload: unknown = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = { error: text };
      }
    }
    if (!res.ok) {
      const msg =
        payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string'
          ? payload.error
          : `请求失败 (${res.status})`;
      throw new ApiError(res.status, msg);
    }
    return payload as T;
  }

  getStatus(): Promise<ServiceStatus> {
    return this.request<ServiceStatus>('/api/v1/status');
  }

  getGames(): Promise<PluginManifest[]> {
    return this.request<PluginManifest[]>('/api/v1/games');
  }

  getSources(type: 'wgc' | 'obs', game?: string): Promise<SourceItem[]> {
    const params = new URLSearchParams({ type });
    if (game) params.set('game', game);
    return this.request<SourceItem[]>(`/api/v1/sources?${params.toString()}`);
  }

  getMetrics(): Promise<ServiceMetrics> {
    return this.request<ServiceMetrics>('/api/v1/metrics');
  }

  getState(): Promise<SnapshotV1> {
    return this.request<SnapshotV1>('/api/v1/state');
  }

  getConfig(): Promise<AppConfig> {
    return this.request<AppConfig>('/api/v1/config');
  }

  patchConfig(patch: Partial<AppConfig> & { obsPassword?: string }): Promise<AppConfig> {
    return this.request<AppConfig>('/api/v1/config', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  getCatalog(game = 'phigros', q = '', difficulty = ''): Promise<CatalogSong[]> {
    const params = new URLSearchParams();
    if (game) params.set('game', game);
    if (q.trim()) params.set('q', q.trim());
    if (difficulty) params.set('difficulty', difficulty);
    return this.request<CatalogSong[]>(`/api/v1/catalog?${params.toString()}`);
  }

  syncCatalog(game = 'phigros'): Promise<CatalogSyncResult> {
    return this.request<CatalogSyncResult>('/api/v1/catalog/sync', {
      method: 'POST',
      body: JSON.stringify({ game }),
    });
  }

  getCatalogSummary(game = 'phigros'): Promise<CatalogSummary> {
    const params = new URLSearchParams({ summary: '1' });
    if (game) params.set('game', game);
    return this.request<CatalogSummary>(`/api/v1/catalog?${params.toString()}`);
  }

  clearCoverCache(game = 'phigros'): Promise<ClearCoverCacheResult> {
    return this.request<ClearCoverCacheResult>('/api/v1/catalog/clear-covers', {
      method: 'POST',
      body: JSON.stringify({ game }),
    });
  }

  getLogs(): Promise<LogsResponse> {
    return this.request<LogsResponse>('/api/v1/logs');
  }

  getEnvironment(checkObs = false): Promise<EnvironmentReport> {
    return this.request<EnvironmentReport>(`/api/v1/environment${checkObs ? '?checkObs=1' : ''}`);
  }

  importLegacy(sourceDir: string): Promise<LegacyImportResult> {
    return this.request<LegacyImportResult>('/api/v1/import-legacy', {
      method: 'POST',
      body: JSON.stringify({ sourceDir }),
    });
  }

  startRecognition(payload: {
    game?: string;
    source?: CaptureSourceConfig;
    targetFps?: number;
    fixedTotalNotes?: number;
  }): Promise<SnapshotV1> {
    return this.request<SnapshotV1>('/api/v1/start', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  stopRecognition(): Promise<SnapshotV1> {
    return this.request<SnapshotV1>('/api/v1/stop', {
      method: 'POST',
      body: '{}',
    });
  }

  reconnectSource(): Promise<SnapshotV1> {
    return this.request<SnapshotV1>('/api/v1/reconnect', {
      method: 'POST',
      body: '{}',
    });
  }

  setPreview(enabled: boolean, fps?: 15 | 30): Promise<{ enabled: boolean; fps: number }> {
    return this.request<{ enabled: boolean; fps: number }>('/api/v1/preview', {
      method: 'POST',
      body: JSON.stringify(fps ? { enabled, fps } : { enabled }),
    });
  }

  getChartsStatus(game = 'phigros', refresh = false): Promise<ChartStatusResponse> {
    const params = new URLSearchParams();
    if (game) params.set('game', game);
    if (refresh) params.set('refresh', '1');
    const query = params.toString();
    return this.request<ChartStatusResponse>(`/api/v1/charts/status${query ? `?${query}` : ''}`);
  }

  startChartsDownload(difficulties: ChartDifficulty[], game = 'phigros'): Promise<ChartStatusResponse> {
    return this.request<ChartStatusResponse>('/api/v1/charts/download', {
      method: 'POST',
      body: JSON.stringify({ game, difficulties }),
    });
  }

  cancelChartsDownload(game = 'phigros'): Promise<ChartStatusResponse> {
    return this.request<ChartStatusResponse>('/api/v1/charts/cancel', {
      method: 'POST',
      body: JSON.stringify({ game }),
    });
  }

  importCharts(sourcePath: string, game = 'phigros'): Promise<ChartImportResult> {
    return this.request<ChartImportResult>('/api/v1/charts/import', {
      method: 'POST',
      body: JSON.stringify({ game, sourcePath }),
    });
  }
}
