<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useReaderStore } from '@/stores/reader';
import type { ChartDifficulty } from '@/types/api';
import MdIcon from '@/components/MdIcon.vue';

const props = defineProps<{
  modelValue: boolean;
}>();

const emit = defineEmits<{
  'update:modelValue': [value: boolean];
}>();

const store = useReaderStore();

const selected = ref<ChartDifficulty[]>(['IN']);

const open = computed({
  get: () => props.modelValue,
  set: value => emit('update:modelValue', value),
});

const status = computed(() => store.chartsStatus);
const task = computed(() => status.value?.task ?? null);
const isRunning = computed(() => task.value?.state === 'running');
const difficulties = computed(() => status.value?.difficulties ?? []);

const selectedRows = computed(() =>
  difficulties.value.filter(row => selected.value.includes(row.difficulty)),
);

const selectedPendingCount = computed(() =>
  selectedRows.value.reduce((sum, row) => sum + row.pending, 0),
);

const selectedTotalCount = computed(() =>
  selectedRows.value.reduce((sum, row) => sum + row.total, 0),
);

const selectedEstimatedBytes = computed(() =>
  selectedRows.value.reduce((sum, row) => sum + row.estimatedBytes, 0),
);

const progressPercent = computed(() => {
  const t = task.value;
  if (!t || t.total <= 0) return 0;
  return Math.min(100, Math.round((t.completed / t.total) * 100));
});

const isResumable = computed(() => {
  const state = task.value?.state;
  return (state === 'cancelled' || state === 'failed' || (state === 'completed' && (task.value?.failed ?? 0) > 0)) &&
    selectedPendingCount.value > 0;
});

const canStart = computed(() => {
  if (isRunning.value || store.chartsBusy || store.chartsLoading) return false;
  if (!status.value?.source.manifestReady) return false;
  return selected.value.length > 0 && selectedPendingCount.value > 0;
});

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function toggleDifficulty(diff: ChartDifficulty) {
  if (isRunning.value) return;
  if (selected.value.includes(diff)) {
    selected.value = selected.value.filter(item => item !== diff);
  } else {
    selected.value = [...selected.value, diff];
  }
}

function handleRefresh() {
  void store.loadChartsStatus(true);
}

function handleStart() {
  if (!canStart.value) return;
  void store.startChartsDownload(selected.value);
}

function handleCancel() {
  if (!isRunning.value || store.chartsBusy) return;
  void store.cancelChartsDownload();
}

watch(
  () => props.modelValue,
  visible => {
    if (!visible) return;
    const needRefresh = !store.chartsStatus?.source.manifestReady;
    void store.loadChartsStatus(needRefresh);
  },
);

watch(
  () => task.value?.difficulties,
  diffs => {
    if (isRunning.value && diffs?.length) {
      selected.value = [...diffs];
    }
  },
  { immediate: true },
);
</script>

<template>
  <v-dialog v-model="open" max-width="520" :retain-focus="false">
    <section class="chart-dialog" role="dialog" aria-modal="true" aria-labelledby="chart-dialog-title">
      <header class="dialog-header">
        <div class="header-main">
          <h2 id="chart-dialog-title" class="md-headline-small">下载谱面</h2>
          <span v-if="status?.source.gameVersion" class="version-chip md-label-small mono-nums">
            v{{ status.source.gameVersion }}
          </span>
        </div>

        <div class="header-actions">
          <button
            type="button"
            class="icon-btn"
            :disabled="store.chartsLoading || isRunning"
            aria-label="刷新谱面清单"
            title="刷新清单"
            @click="handleRefresh"
          >
            <MdIcon name="refresh" :size="20" />
          </button>
          <button
            type="button"
            class="icon-btn"
            aria-label="关闭"
            title="关闭"
            @click="open = false"
          >
            <MdIcon name="close" :size="20" />
          </button>
        </div>
      </header>

      <div class="dialog-body">
        <div
          v-if="store.chartsError || status?.source.manifestError"
          class="inline-alert is-error md-body-medium"
          role="alert"
        >
          <MdIcon name="error" :size="18" />
          <span class="alert-text">{{ store.chartsError || status?.source.manifestError }}</span>
          <button
            type="button"
            class="alert-action md-label-large"
            :disabled="store.chartsLoading || isRunning"
            @click="handleRefresh"
          >
            重试
          </button>
        </div>

        <div v-if="store.chartsLoading && !difficulties.length" class="loading-state md-body-medium muted">
          正在获取谱面清单...
        </div>

        <div v-else-if="difficulties.length" class="difficulty-list" role="group" aria-label="选择下载难度">
          <label
            v-for="row in difficulties"
            :key="row.difficulty"
            class="difficulty-row"
            :class="{ 'is-selected': selected.includes(row.difficulty), 'is-disabled': isRunning }"
          >
            <span class="check-cell">
              <input
                type="checkbox"
                class="md-checkbox"
                :checked="selected.includes(row.difficulty)"
                :disabled="isRunning"
                :aria-label="`${row.difficulty}，共 ${row.total} 份，待下载 ${row.pending} 份`"
                @change="toggleDifficulty(row.difficulty)"
              />
              <span class="diff-code md-title-small mono-nums">{{ row.difficulty }}</span>
            </span>

            <span class="count-cell md-body-medium mono-nums">
              <span>共 {{ row.total }}</span>
              <span class="muted">·</span>
              <span :class="row.pending === 0 ? 'cached-text' : ''">
                {{ row.pending === 0 ? '已全部缓存' : `待下载 ${row.pending}` }}
              </span>
            </span>

            <span class="size-cell md-label-medium muted mono-nums">
              {{ formatBytes(row.estimatedBytes) }}
            </span>
          </label>
        </div>

        <div v-else-if="!store.chartsLoading" class="loading-state md-body-medium muted">
          暂无可用谱面清单
        </div>

        <div v-if="difficulties.length" class="selection-summary md-label-medium muted mono-nums">
          <template v-if="selected.length === 0">请选择至少一个难度</template>
          <template v-else-if="selectedPendingCount === 0">
            已选 {{ selectedTotalCount }} 份谱面均已缓存
          </template>
          <template v-else>
            已选 {{ selected.length }} 个难度 · 待下载 {{ selectedPendingCount }} / {{ selectedTotalCount }} 份 · 预计 {{ formatBytes(selectedEstimatedBytes) }}
          </template>
        </div>

        <div v-if="task && task.state !== 'idle'" class="task-panel" role="status" aria-live="polite">
          <div class="task-head md-body-medium">
            <span class="task-state-label">
              <MdIcon
                :name="
                  task.state === 'running'
                    ? 'downloading'
                    : task.state === 'completed' && task.failed === 0
                      ? 'check_circle'
                      : task.state === 'cancelled'
                        ? 'pause_circle'
                        : 'error'
                "
                :size="18"
              />
              <span v-if="task.state === 'running'">正在后台下载</span>
              <span v-else-if="task.state === 'completed' && task.failed === 0">下载完成</span>
              <span v-else-if="task.state === 'completed'">下载结束，部分失败</span>
              <span v-else-if="task.state === 'cancelled'">已取消，已完成项已保留</span>
              <span v-else>{{ task.error || '下载失败' }}</span>
            </span>
            <span class="mono-nums md-label-medium">
              {{ task.completed }} / {{ task.total }}
            </span>
          </div>

          <div
            v-if="task.total > 0"
            class="progress-track"
            role="progressbar"
            :aria-valuenow="progressPercent"
            aria-valuemin="0"
            aria-valuemax="100"
            aria-label="谱面下载进度"
          >
            <div class="progress-fill" :style="{ width: `${progressPercent}%` }" />
          </div>

          <div class="task-stats md-label-medium muted mono-nums">
            <span>新增 {{ task.downloaded }}</span>
            <span>跳过 {{ task.skipped }}</span>
            <span :class="{ 'error-text': task.failed > 0 }">失败 {{ task.failed }}</span>
            <span v-if="task.currentItem && task.state === 'running'" class="current-item" :title="task.currentItem">
              {{ task.currentItem }}
            </span>
          </div>
        </div>
      </div>

      <footer class="dialog-actions">
        <template v-if="isRunning">
          <button type="button" class="text-btn md-label-large" @click="open = false">
            后台运行
          </button>
          <button
            type="button"
            class="danger-outlined-btn md-label-large"
            :disabled="store.chartsBusy"
            @click="handleCancel"
          >
            取消下载
          </button>
        </template>
        <template v-else>
          <button type="button" class="text-btn md-label-large" @click="open = false">
            关闭
          </button>
          <button
            type="button"
            class="filled-btn md-label-large"
            :disabled="!canStart"
            @click="handleStart"
          >
            <MdIcon name="download" :size="18" />
            <span>{{ isResumable ? '继续下载' : '开始下载' }}</span>
          </button>
        </template>
      </footer>
    </section>
  </v-dialog>
</template>

<style scoped>
.chart-dialog {
  display: flex;
  flex-direction: column;
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface);
  border-radius: var(--md-sys-shape-xl);
  border: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: var(--md-sys-elevation-2);
  overflow: hidden;
}

.dialog-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 20px 20px 12px 24px;
}

.header-main {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.header-main h2 {
  margin: 0;
}

.version-chip {
  padding: 2px 8px;
  border-radius: var(--md-sys-shape-xs);
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}

.header-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.icon-btn {
  width: 40px;
  height: 40px;
  border: none;
  border-radius: var(--md-sys-shape-full);
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.icon-btn:hover:not(:disabled) {
  background: var(--md-sys-color-surface-container-highest);
}

.icon-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.dialog-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 4px 24px 16px;
}

.inline-alert {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--md-sys-shape-md);
}

.inline-alert.is-error {
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
}

.alert-text {
  flex: 1;
  min-width: 0;
  word-break: break-word;
}

.alert-action {
  border: none;
  background: transparent;
  color: inherit;
  padding: 4px 10px;
  border-radius: var(--md-sys-shape-full);
  cursor: pointer;
  white-space: nowrap;
}

.alert-action:hover:not(:disabled) {
  background: rgba(0, 0, 0, 0.08);
}

.loading-state {
  padding: 24px 8px;
  text-align: center;
}

.difficulty-list {
  display: flex;
  flex-direction: column;
  border-top: 1px solid var(--md-sys-color-outline-variant);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
}

.difficulty-row {
  display: grid;
  grid-template-columns: 88px minmax(0, 1fr) auto;
  align-items: center;
  gap: 12px;
  min-height: 48px;
  padding: 8px 6px;
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
  cursor: pointer;
  user-select: none;
}

.difficulty-row:last-child {
  border-bottom: none;
}

.difficulty-row:hover:not(.is-disabled) {
  background: var(--md-sys-color-surface-container-highest);
}

.difficulty-row.is-disabled {
  cursor: default;
  opacity: 0.78;
}

.check-cell {
  display: inline-flex;
  align-items: center;
  gap: 10px;
}

.md-checkbox {
  width: 18px;
  height: 18px;
  margin: 0;
  accent-color: var(--md-sys-color-primary);
  cursor: pointer;
}

.difficulty-row.is-disabled .md-checkbox {
  cursor: default;
}

.diff-code {
  color: var(--md-sys-color-primary);
  font-weight: 600;
}

.count-cell {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.cached-text {
  color: var(--md-judge-success);
}

.size-cell {
  text-align: right;
  white-space: nowrap;
}

.selection-summary {
  padding: 2px 2px 0;
}

.task-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border-radius: var(--md-sys-shape-md);
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
}

.task-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.task-state-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.progress-track {
  height: 6px;
  width: 100%;
  border-radius: var(--md-sys-shape-full);
  background: var(--md-sys-color-surface-container-highest);
  overflow: hidden;
}

.progress-fill {
  height: 100%;
  background: var(--md-sys-color-primary);
  border-radius: var(--md-sys-shape-full);
  transition: width var(--md-sys-motion-fast) var(--md-sys-motion-easing);
}

.task-stats {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 14px;
}

.current-item {
  margin-left: auto;
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.error-text {
  color: var(--md-sys-color-error);
}

.muted {
  color: var(--md-sys-color-on-surface-variant);
}

.dialog-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 24px 20px;
}

.text-btn {
  height: 40px;
  padding: 0 16px;
  border: none;
  border-radius: var(--md-sys-shape-full);
  background: transparent;
  color: var(--md-sys-color-primary);
  cursor: pointer;
}

.text-btn:hover {
  background: var(--md-sys-color-surface-container-highest);
}

.filled-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 40px;
  padding: 0 20px;
  border: none;
  border-radius: var(--md-sys-shape-full);
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
  cursor: pointer;
}

.filled-btn:hover:not(:disabled) {
  filter: brightness(1.08);
}

.filled-btn:disabled {
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 12%, transparent);
  color: color-mix(in srgb, var(--md-sys-color-on-surface) 38%, transparent);
  opacity: 1;
  cursor: not-allowed;
}

.danger-outlined-btn {
  height: 40px;
  padding: 0 18px;
  border: 1px solid var(--md-sys-color-error);
  border-radius: var(--md-sys-shape-full);
  background: transparent;
  color: var(--md-sys-color-error);
  cursor: pointer;
}

.danger-outlined-btn:hover:not(:disabled) {
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
}

.danger-outlined-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

@media (max-width: 520px) {
  .dialog-header {
    padding: 16px 16px 10px 20px;
  }

  .dialog-body {
    padding: 4px 20px 14px;
  }

  .dialog-actions {
    padding: 10px 20px 16px;
  }

  .difficulty-row {
    grid-template-columns: 76px minmax(0, 1fr) auto;
    gap: 8px;
  }
}
</style>
