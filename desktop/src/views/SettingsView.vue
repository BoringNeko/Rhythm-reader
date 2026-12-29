<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import { useReaderStore } from '@/stores/reader';
import type { ThemePreference } from '@/types/api';
import MdIcon from '@/components/MdIcon.vue';

const store = useReaderStore();

const obsUrlInput = ref(store.config.obsUrl);
const obsSourceInput = ref(store.config.fallbackObsSource);
const obsPasswordInput = ref('');
const apiUrlInput = ref(store.apiBaseUrl);
const legacyDirInput = ref('');

watch(
  () => store.config,
  cfg => {
    obsUrlInput.value = cfg.obsUrl;
    obsSourceInput.value = cfg.fallbackObsSource;
  },
  { deep: true },
);

watch(
  () => store.apiBaseUrl,
  val => {
    apiUrlInput.value = val;
  },
);

const themeOptions: Array<{ value: ThemePreference; label: string; icon: string }> = [
  { value: 'system', label: '跟随系统', icon: 'brightness_auto' },
  { value: 'light', label: '浅色', icon: 'light_mode' },
  { value: 'dark', label: '深色', icon: 'dark_mode' },
];

function setTheme(theme: ThemePreference) {
  void store.updateConfig({ theme });
}

function setTargetFps(fps: number) {
  void store.updateConfig({ targetFps: fps });
}

function setPreviewFps(fps: 15 | 30) {
  void store.updateConfig({ previewFps: fps });
}

function commitObsNetwork() {
  void store.updateConfig({
    obsUrl: obsUrlInput.value.trim() || 'ws://127.0.0.1:4455',
    fallbackObsSource: obsSourceInput.value.trim(),
  });
}

function saveObsPassword() {
  void store.updateConfig({ obsPassword: obsPasswordInput.value });
  obsPasswordInput.value = '';
}

function clearObsPassword() {
  obsPasswordInput.value = '';
  void store.updateConfig({ obsPassword: '' });
}

function applyApiEndpoint() {
  void store.setApiEndpoint(apiUrlInput.value);
}

function runLegacyImport() {
  void store.importLegacyData(legacyDirInput.value);
}

function envStatusIcon(status: string): string {
  if (status === 'ok') return 'check_circle';
  if (status === 'warn') return 'warning';
  if (status === 'error') return 'error';
  return 'remove_circle_outline';
}

function envStatusLabel(status: string): string {
  if (status === 'ok') return '正常';
  if (status === 'warn') return '注意';
  if (status === 'error') return '缺失';
  return '跳过';
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTime(entry: { timestamp?: number; ts?: number }): string {
  const raw = entry.timestamp ?? entry.ts;
  if (!raw || !Number.isFinite(raw)) return '—';
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleTimeString('zh-CN', { hour12: false });
}

onMounted(() => {
  void store.loadLogs();
  void store.loadEnvironment();
  void store.loadCoverCacheStats();
});
</script>

<template>
  <div class="settings-view">
    <header class="page-header">
      <h1 class="md-headline-small">设置</h1>
    </header>

    <section class="settings-section" aria-label="外观">
      <h2 class="md-title-medium section-heading">外观</h2>
      <div class="setting-row">
        <span class="md-body-medium">主题</span>
        <div class="segmented-group" role="radiogroup" aria-label="主题模式">
          <button
            v-for="opt in themeOptions"
            :key="opt.value"
            type="button"
            role="radio"
            class="seg-item md-label-medium"
            :aria-checked="store.config.theme === opt.value"
            :class="{ 'is-selected': store.config.theme === opt.value }"
            @click="setTheme(opt.value)"
          >
            <MdIcon :name="opt.icon" :size="16" />
            <span>{{ opt.label }}</span>
          </button>
        </div>
      </div>
    </section>

    <section class="settings-section" aria-label="采集与备用来源">
      <h2 class="md-title-medium section-heading">采集与备用来源</h2>

      <div class="setting-row">
        <span class="md-body-medium">WGC 目标帧率</span>
        <div class="segmented-group" role="radiogroup" aria-label="目标帧率">
          <button
            v-for="fps in [30, 60]"
            :key="fps"
            type="button"
            role="radio"
            class="seg-item md-label-medium mono-nums"
            :aria-checked="store.config.targetFps === fps"
            :class="{ 'is-selected': store.config.targetFps === fps }"
            @click="setTargetFps(fps)"
          >
            {{ fps }} FPS
          </button>
        </div>
      </div>

      <div class="setting-row">
        <span class="md-body-medium">预览帧率</span>
        <div class="segmented-group" role="radiogroup" aria-label="预览帧率">
          <button
            v-for="fps in ([15, 30] as const)"
            :key="fps"
            type="button"
            role="radio"
            class="seg-item md-label-medium mono-nums"
            :aria-checked="store.config.previewFps === fps"
            :class="{ 'is-selected': store.config.previewFps === fps }"
            @click="setPreviewFps(fps)"
          >
            {{ fps }} FPS
          </button>
        </div>
      </div>

      <div class="setting-row">
        <label for="sw-remember-source" class="md-body-medium">记住上次来源</label>
        <v-switch
          id="sw-remember-source"
          :model-value="store.config.rememberSource"
          @update:model-value="v => store.updateConfig({ rememberSource: Boolean(v) })"
        />
      </div>

      <div class="setting-row">
        <label for="sw-pause-preview" class="md-body-medium">最小化或隐藏至托盘时暂停预览</label>
        <v-switch
          id="sw-pause-preview"
          :model-value="store.config.pausePreviewWhenHidden"
          @update:model-value="v => store.updateConfig({ pausePreviewWhenHidden: Boolean(v) })"
        />
      </div>

      <div class="setting-row">
        <label for="sw-auto-reconnect" class="md-body-medium">来源中断时自动重连</label>
        <v-switch
          id="sw-auto-reconnect"
          :model-value="store.config.autoReconnect"
          @update:model-value="v => store.updateConfig({ autoReconnect: Boolean(v) })"
        />
      </div>

      <div class="setting-row">
        <label for="sw-auto-fallback" class="md-body-medium">WGC 断线时切换至 OBS 备用并自动切回</label>
        <v-switch
          id="sw-auto-fallback"
          :model-value="store.config.autoFallback"
          @update:model-value="v => store.updateConfig({ autoFallback: Boolean(v) })"
        />
      </div>

      <div class="field-grid">
        <div class="field-item">
          <label for="obs-url-input" class="md-label-medium muted">OBS WebSocket 地址</label>
          <input
            id="obs-url-input"
            v-model="obsUrlInput"
            type="text"
            class="md-text-input mono-nums"
            placeholder="ws://127.0.0.1:4455"
            @blur="commitObsNetwork"
            @keydown.enter="commitObsNetwork"
          />
        </div>

        <div class="field-item">
          <label for="obs-source-input" class="md-label-medium muted">OBS 备用来源名称</label>
          <input
            id="obs-source-input"
            v-model="obsSourceInput"
            type="text"
            class="md-text-input"
            placeholder="输入 OBS 场景输入名称"
            @blur="commitObsNetwork"
            @keydown.enter="commitObsNetwork"
          />
        </div>
      </div>

      <div class="field-item">
        <div class="field-label-row">
          <label for="obs-pass-input" class="md-label-medium muted">OBS WebSocket 密码</label>
          <span class="cred-state md-label-small" :class="{ 'is-set': store.config.obsPasswordConfigured }">
            {{ store.config.obsPasswordConfigured ? '已配置' : '未配置' }}
          </span>
        </div>
        <div class="inline-control">
          <input
            id="obs-pass-input"
            v-model="obsPasswordInput"
            type="password"
            class="md-text-input"
            placeholder="输入新密码以更新"
            autocomplete="new-password"
            @keydown.enter="saveObsPassword"
          />
          <button
            type="button"
            class="outlined-btn md-label-large"
            :disabled="!obsPasswordInput"
            @click="saveObsPassword"
          >
            更新凭据
          </button>
          <button
            v-if="store.config.obsPasswordConfigured"
            type="button"
            class="text-danger-btn md-label-large"
            @click="clearObsPassword"
          >
            清除
          </button>
        </div>
      </div>
    </section>

    <section class="settings-section" aria-label="托盘与启动">
      <h2 class="md-title-medium section-heading">托盘与启动</h2>

      <div class="setting-row">
        <label for="sw-min-tray" class="md-body-medium">关闭主窗口时隐藏至系统托盘</label>
        <v-switch
          id="sw-min-tray"
          :model-value="store.config.minimizeToTray"
          @update:model-value="v => store.updateConfig({ minimizeToTray: Boolean(v) })"
        />
      </div>

      <div class="setting-row">
        <label for="sw-start-min" class="md-body-medium">启动时最小化至托盘</label>
        <v-switch
          id="sw-start-min"
          :model-value="store.config.startMinimized"
          @update:model-value="v => store.updateConfig({ startMinimized: Boolean(v) })"
        />
      </div>

      <div class="setting-row">
        <label for="sw-auto-start" class="md-body-medium">启动时自动开始识别</label>
        <v-switch
          id="sw-auto-start"
          :model-value="store.config.autoStartRecognition"
          @update:model-value="v => store.updateConfig({ autoStartRecognition: Boolean(v) })"
        />
      </div>
    </section>

    <section class="settings-section" aria-label="本机接口与诊断">
      <div class="section-header-row">
        <h2 class="md-title-medium section-heading">本机接口与诊断</h2>
        <div class="header-actions">
          <button
            v-if="store.isDesktopRuntime"
            type="button"
            class="text-btn md-label-large"
            @click="store.openDirectory('logs')"
          >
            <MdIcon name="folder_open" :size="18" />
            <span>打开日志目录</span>
          </button>
          <button type="button" class="text-btn md-label-large" :disabled="store.logsLoading" @click="store.loadLogs()">
            <MdIcon name="refresh" :size="18" />
            <span>刷新日志</span>
          </button>
        </div>
      </div>

      <div class="field-item">
        <label for="api-url-input" class="md-label-medium muted">识别服务地址</label>
        <div class="inline-control">
          <input
            id="api-url-input"
            v-model="apiUrlInput"
            type="text"
            class="md-text-input mono-nums"
            @keydown.enter="applyApiEndpoint"
          />
          <button type="button" class="outlined-btn md-label-large" @click="applyApiEndpoint">
            应用地址
          </button>
        </div>
      </div>

      <div class="diag-grid">
        <div class="diag-item">
          <span class="md-label-small muted">应用版本</span>
          <span class="md-body-medium mono-nums">{{ store.status?.version ? `v${store.status.version}` : '—' }}</span>
        </div>
        <div class="diag-item">
          <span class="md-label-small muted">连接状态</span>
          <span class="md-body-medium">{{ store.serviceReachable ? '已连接' : '未连接' }}</span>
        </div>
        <div class="diag-item">
          <span class="md-label-small muted">服务 PID</span>
          <span class="md-body-medium mono-nums">{{ store.status?.pid ?? '—' }}</span>
        </div>
        <div class="diag-item">
          <span class="md-label-small muted">协议版本</span>
          <span class="md-body-medium mono-nums">{{ store.status ? `v${store.status.protocolVersion}` : '—' }}</span>
        </div>
        <div class="diag-item">
          <span class="md-label-small muted">进程归属</span>
          <span class="md-body-medium">
            {{
              store.desktopInfo
                ? store.desktopInfo.ownedService
                  ? '桌面端托管'
                  : '独立服务'
                : '本机连接'
            }}
          </span>
        </div>
      </div>

      <div v-if="store.logs" class="log-panel">
        <div class="log-meta md-label-small muted mono-nums">
          <span>{{ store.logs.logDir }}</span>
          <span>保留 {{ store.logs.maxDays }} 天 · 上限 {{ Math.round(store.logs.maxBytes / 1048576) }} MB</span>
        </div>
        <div v-if="store.logs.entries.length === 0" class="log-empty md-label-medium muted">暂无日志记录</div>
        <ul v-else class="log-list mono-nums md-label-small">
          <li v-for="(entry, i) in store.logs.entries.slice(-30).reverse()" :key="i" class="log-row">
            <span class="muted">{{ formatTime(entry) }}</span>
            <span class="log-level" :data-level="entry.level">{{ entry.level.toUpperCase() }}</span>
            <span class="log-msg">{{ entry.message }}</span>
          </li>
        </ul>
      </div>
    </section>

    <section class="settings-section" aria-label="运行环境与旧版迁移">
      <div class="section-header-row">
        <h2 class="md-title-medium section-heading">运行环境检查</h2>
        <div class="header-actions">
          <button
            v-if="store.isDesktopRuntime"
            type="button"
            class="text-btn md-label-large"
            @click="store.openDirectory('data')"
          >
            <MdIcon name="folder_open" :size="18" />
            <span>打开数据目录</span>
          </button>
          <button
            type="button"
            class="text-btn md-label-large"
            :disabled="store.environmentLoading"
            @click="store.loadEnvironment(Boolean(store.config.fallbackObsSource || store.selectedSource?.type === 'obs'))"
          >
            <MdIcon name="refresh" :size="18" />
            <span>重新检测</span>
          </button>
        </div>
      </div>

      <div v-if="store.directoryError" class="import-feedback is-error md-label-medium" role="alert">
        {{ store.directoryError }}
      </div>

      <div v-if="store.environment" class="env-list" role="list">
        <div v-for="item in store.environment.checks" :key="item.id" class="env-row" role="listitem">
          <div class="env-main">
            <span class="env-status-chip md-label-small" :data-status="item.status">
              <MdIcon :name="envStatusIcon(item.status)" :size="14" />
              <span>{{ envStatusLabel(item.status) }}</span>
            </span>
            <span class="md-body-medium env-name">{{ item.name }}</span>
            <span class="md-label-medium muted mono-nums env-detail">{{ item.detail }}</span>
          </div>
          <div v-if="item.impact || item.recovery" class="env-hint md-label-small muted">
            <span v-if="item.impact">{{ item.impact }}</span>
            <span v-if="item.impact && item.recovery"> · </span>
            <span v-if="item.recovery">{{ item.recovery }}</span>
          </div>
        </div>
      </div>

      <div class="setting-row cache-row">
        <div class="cache-meta">
          <span class="md-body-medium">曲绘缓存</span>
          <span class="md-label-medium muted mono-nums">
            {{
              store.coverCache
                ? `${store.coverCache.count} 张 · ${formatBytes(store.coverCache.bytes)}`
                : '—'
            }}
          </span>
        </div>
        <button
          type="button"
          class="outlined-btn md-label-large"
          :disabled="store.coverCacheBusy || !store.coverCache || store.coverCache.count === 0"
          @click="store.clearCoverCache()"
        >
          {{ store.coverCacheBusy ? '清理中...' : '清理缓存' }}
        </button>
      </div>
      <div
        v-if="store.coverCacheResult"
        class="import-feedback md-label-medium"
        :class="store.coverCacheResult.ok ? 'is-ok' : 'is-error'"
        role="status"
      >
        <template v-if="store.coverCacheResult.ok">
          已清理 {{ store.coverCacheResult.clearedCount }} 张曲绘缓存，释放 {{ formatBytes(store.coverCacheResult.freedBytes) }}
        </template>
        <template v-else>
          {{ store.coverCacheResult.error || '曲绘缓存清理失败' }}
        </template>
      </div>

      <div class="field-item legacy-import-box">
        <label for="legacy-dir-input" class="md-label-medium muted">旧版数据目录</label>
        <div class="inline-control">
          <input
            id="legacy-dir-input"
            v-model="legacyDirInput"
            type="text"
            class="md-text-input mono-nums"
            placeholder="旧版程序目录或 data 目录路径"
            @keydown.enter="runLegacyImport"
          />
          <button
            type="button"
            class="outlined-btn md-label-large"
            :disabled="store.importBusy || !legacyDirInput.trim()"
            @click="runLegacyImport"
          >
            {{ store.importBusy ? '导入中...' : '导入配置与曲库' }}
          </button>
        </div>
        <div
          v-if="store.importResult"
          class="import-feedback md-label-medium"
          :class="store.importResult.ok ? 'is-ok' : 'is-error'"
          role="status"
        >
          <template v-if="store.importResult.ok">
            已导入 {{ store.importResult.importedFields.length }} 项配置、{{ store.importResult.importedCatalogCount }} 首曲目
            <span v-if="store.importResult.preservedFields.length">
              （保留 {{ store.importResult.preservedFields.length }} 项已修改配置）
            </span>
          </template>
          <template v-else>
            {{ store.importResult.error || '导入失败' }}
          </template>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.settings-view {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 16px;
  max-width: 920px;
  width: 100%;
  margin: 0 auto;
}

.page-header h1 {
  margin: 0;
}

.settings-section {
  background: var(--md-sys-color-surface-container-low);
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-lg);
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.section-heading {
  margin: 0;
}

.section-header-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}

.header-actions {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
}

.cache-row {
  padding-top: 2px;
}

.cache-meta {
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex-wrap: wrap;
}

.setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  min-height: 40px;
  flex-wrap: wrap;
}

.muted {
  color: var(--md-sys-color-on-surface-variant);
}

.segmented-group {
  display: inline-flex;
  border: 1px solid var(--md-sys-color-outline);
  border-radius: var(--md-sys-shape-full);
  overflow: hidden;
}

.seg-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 36px;
  padding: 0 14px;
  border: none;
  background: transparent;
  color: var(--md-sys-color-on-surface);
  cursor: pointer;
}

.seg-item + .seg-item {
  border-left: 1px solid var(--md-sys-color-outline);
}

.seg-item.is-selected {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}

.field-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 12px;
}

.field-item {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.field-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.cred-state {
  padding: 2px 8px;
  border-radius: var(--md-sys-shape-xs);
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface-variant);
}

.cred-state.is-set {
  background: var(--md-judge-success-container);
  color: var(--md-judge-success-on-container);
}

.inline-control {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.md-text-input {
  width: 100%;
  height: 40px;
  padding: 0 12px;
  border-radius: var(--md-sys-shape-sm);
  border: 1px solid var(--md-sys-color-outline);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface);
  font-size: 14px;
}

.inline-control .md-text-input {
  flex: 1 1 220px;
  width: auto;
}

.outlined-btn {
  height: 40px;
  padding: 0 16px;
  border-radius: var(--md-sys-shape-full);
  border: 1px solid var(--md-sys-color-outline);
  background: transparent;
  color: var(--md-sys-color-primary);
  cursor: pointer;
}

.outlined-btn:hover:not(:disabled) {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
}

.outlined-btn:focus-visible,
.text-btn:focus-visible,
.text-danger-btn:focus-visible {
  outline: 2px solid var(--md-sys-color-primary);
  outline-offset: 2px;
}

.seg-item:focus-visible {
  outline: 2px solid var(--md-sys-color-primary);
  outline-offset: -3px;
  box-shadow: inset 0 0 0 2px var(--md-sys-color-primary);
}

.outlined-btn:disabled,
.text-btn:disabled,
.text-danger-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.text-btn,
.text-danger-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 36px;
  padding: 0 12px;
  border: none;
  border-radius: var(--md-sys-shape-full);
  background: transparent;
  cursor: pointer;
}

.text-btn {
  color: var(--md-sys-color-primary);
}

.text-btn:hover:not(:disabled) {
  background: var(--md-sys-color-surface-container-highest);
}

.text-danger-btn {
  color: var(--md-sys-color-error);
}

.text-danger-btn:hover:not(:disabled) {
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
}

.diag-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(128px, 1fr));
  gap: 10px 16px;
  padding: 12px 14px;
  border-radius: var(--md-sys-shape-md);
  background: var(--md-sys-color-surface-container);
}

.diag-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.log-panel {
  border-radius: var(--md-sys-shape-md);
  background: var(--md-sys-color-surface-container-lowest);
  border: 1px solid var(--md-sys-color-outline-variant);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.log-meta {
  display: flex;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}

.log-list {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: 180px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.log-row {
  display: grid;
  grid-template-columns: 74px 48px minmax(0, 1fr);
  gap: 8px;
}

.log-level[data-level='error'] {
  color: var(--md-sys-color-error);
}
.log-level[data-level='warn'] {
  color: var(--md-judge-gold);
}

.log-msg {
  word-break: break-word;
}

.env-list {
  display: flex;
  flex-direction: column;
  border-top: 1px solid var(--md-sys-color-outline-variant);
}

.env-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 9px 2px;
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
}

.env-main {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 10px;
}

.env-status-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: var(--md-sys-shape-xs);
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface-variant);
}

.env-status-chip[data-status='ok'] {
  background: var(--md-judge-success-container);
  color: var(--md-judge-success-on-container);
}

.env-status-chip[data-status='warn'] {
  background: var(--md-judge-gold-container);
  color: var(--md-judge-gold-on-container);
}

.env-status-chip[data-status='error'] {
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
}

.env-name {
  color: var(--md-sys-color-on-surface);
}

.env-detail {
  margin-left: auto;
  word-break: break-word;
}

.env-hint {
  padding-left: 2px;
}

.legacy-import-box {
  padding-top: 4px;
}

.import-feedback {
  padding: 8px 12px;
  border-radius: var(--md-sys-shape-sm);
}

.import-feedback.is-ok {
  background: var(--md-judge-success-container);
  color: var(--md-judge-success-on-container);
}

.import-feedback.is-error {
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
}
</style>
