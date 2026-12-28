<script setup lang="ts">
import { computed } from 'vue';
import { useReaderStore } from '@/stores/reader';
import MdIcon from './MdIcon.vue';

const store = useReaderStore();

const statusTone = computed(() => {
  if (!store.serviceReachable && !store.demoMode) return 'error';
  if (store.snapshot?.extra?.reconnecting) return 'warning';
  if (store.metrics.fallback || store.snapshot?.extra?.fallback) return 'warning';
  if (store.isRunning && store.metrics.connected) return 'ok';
  return 'neutral';
});

const formattedP95 = computed(() => {
  const v = store.metrics.latencyP95Ms;
  return v === null || v === undefined ? '—' : `${v.toFixed(1)} ms`;
});
</script>

<template>
  <footer class="status-bar" aria-label="运行状态与性能">
    <div class="status-summary">
      <div class="status-group">
        <span class="status-dot" :data-tone="statusTone" aria-hidden="true" />
        <span class="md-label-large status-text">{{ store.connectionStatusText }}</span>
        <span class="divider-dot" aria-hidden="true">·</span>
        <span class="md-label-medium muted">{{ store.captureMethodLabel }}</span>
      </div>

      <div class="fps-group">
        <span class="fps-item md-label-medium">
          <span class="muted">采集</span>
          <strong class="mono-nums fps-num">{{ store.metrics.captureFps.toFixed(1) }}</strong>
          <span class="muted">FPS</span>
        </span>
        <span class="fps-item md-label-medium">
          <span class="muted">识别</span>
          <strong class="mono-nums fps-num">{{ store.metrics.recognitionFps.toFixed(1) }}</strong>
          <span class="muted">FPS</span>
        </span>
        <button
          type="button"
          class="expand-btn md-label-medium"
          :aria-expanded="store.metricsExpanded"
          aria-controls="perf-detail-grid"
          @click="store.metricsExpanded = !store.metricsExpanded"
        >
          <span>{{ store.metricsExpanded ? '收起' : '明细' }}</span>
          <MdIcon :name="store.metricsExpanded ? 'expand_less' : 'expand_more'" :size="18" />
        </button>
      </div>
    </div>

    <div v-if="store.metricsExpanded" id="perf-detail-grid" class="metrics-grid md-label-medium">
      <div class="metric-cell">
        <span class="muted">采集耗时</span>
        <span class="mono-nums">{{ store.metrics.captureMs.toFixed(1) }} ms</span>
      </div>
      <div class="metric-cell">
        <span class="muted">处理耗时</span>
        <span class="mono-nums">{{ store.metrics.processingMs.toFixed(1) }} ms</span>
      </div>
      <div class="metric-cell">
        <span class="muted">延迟 P95</span>
        <span class="mono-nums">{{ formattedP95 }}</span>
      </div>
      <div class="metric-cell">
        <span class="muted">预览帧率</span>
        <span class="mono-nums">{{ store.metrics.previewFps.toFixed(1) }} FPS</span>
      </div>
      <div class="metric-cell">
        <span class="muted">跳帧</span>
        <span class="mono-nums">{{ store.metrics.droppedFrames }}</span>
      </div>
      <div class="metric-cell">
        <span class="muted">重连次数</span>
        <span class="mono-nums">{{ store.metrics.reconnects }}</span>
      </div>
      <div class="metric-cell">
        <span class="muted">已连接客户端</span>
        <span class="mono-nums">{{ store.metrics.connectedClients ?? 0 }}</span>
      </div>
    </div>
  </footer>
</template>

<style scoped>
.status-bar {
  background: var(--md-sys-color-surface-container);
  border-top: 1px solid var(--md-sys-color-outline-variant);
  padding: 8px 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.status-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 16px;
}

.status-group {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.status-dot {
  width: 8px;
  height: 8px;
  border-radius: var(--md-sys-shape-full);
  flex-shrink: 0;
  background: var(--md-sys-color-outline);
}

.status-dot[data-tone='ok'] {
  background: var(--md-judge-success);
}
.status-dot[data-tone='warning'] {
  background: var(--md-judge-gold);
}
.status-dot[data-tone='error'] {
  background: var(--md-sys-color-error);
}

.status-text {
  color: var(--md-sys-color-on-surface);
}

.muted {
  color: var(--md-sys-color-on-surface-variant);
}

.divider-dot {
  color: var(--md-sys-color-outline);
}

.fps-group {
  display: flex;
  align-items: center;
  gap: 14px;
  flex-wrap: wrap;
}

.fps-item {
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
}

.fps-num {
  min-width: 4.5ch;
  text-align: right;
  color: var(--md-sys-color-on-surface);
}

.expand-btn {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  border: none;
  background: transparent;
  color: var(--md-sys-color-primary);
  padding: 4px 8px;
  border-radius: var(--md-sys-shape-full);
  cursor: pointer;
}

.expand-btn:hover {
  background: var(--md-sys-color-primary-container);
}

.metrics-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
  gap: 8px 16px;
  padding-top: 8px;
  border-top: 1px solid var(--md-sys-color-outline-variant);
}

.metric-cell {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  align-items: baseline;
}
</style>
