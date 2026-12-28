<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useReaderStore } from '@/stores/reader';
import MdIcon from './MdIcon.vue';

const store = useReaderStore();

const canvasRef = ref<HTMLCanvasElement | null>(null);
const hasFrame = ref(false);
const frameWidth = ref(16);
const frameHeight = ref(9);
const previewConnected = ref(false);

let ws: WebSocket | null = null;
let reconnectTimer: number | null = null;
let decoding = false;

const aspectRatio = computed(() => {
  const w = store.metrics.frameWidth || frameWidth.value || 16;
  const h = store.metrics.frameHeight || frameHeight.value || 9;
  return `${w} / ${h}`;
});

const roiList = computed(() => store.activeManifest?.roi ?? []);

const showRoi = computed({
  get: () => store.config.showRoi,
  set: (val: boolean) => void store.updateConfig({ showRoi: val }),
});

function stopStream() {
  if (reconnectTimer) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (ws) {
    ws.onclose = null;
    ws.close();
    ws = null;
  }
  previewConnected.value = false;
  hasFrame.value = false;
  void store.syncPreviewState();
}

async function drawBlob(blob: Blob) {
  if (decoding || !canvasRef.value) return;
  decoding = true;
  try {
    const bitmap = await createImageBitmap(blob);
    const canvas = canvasRef.value;
    if (!canvas) {
      bitmap.close();
      return;
    }
    if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
    }
    frameWidth.value = bitmap.width;
    frameHeight.value = bitmap.height;
    const ctx = canvas.getContext('2d');
    ctx?.drawImage(bitmap, 0, 0);
    bitmap.close();
    hasFrame.value = true;
  } catch {
    // skip invalid preview frame
  } finally {
    decoding = false;
  }
}

function startStream() {
  if (!store.shouldStreamPreview) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  void store.syncPreviewState();
  try {
    const socket = new WebSocket(store.client.wsUrl('/api/v1/preview'));
    socket.binaryType = 'blob';
    ws = socket;
    socket.onopen = () => {
      previewConnected.value = true;
    };
    socket.onmessage = event => {
      if (event.data instanceof Blob) {
        void drawBlob(event.data);
      }
    };
    socket.onclose = () => {
      if (ws === socket) ws = null;
      previewConnected.value = false;
      if (store.shouldStreamPreview) {
        reconnectTimer = window.setTimeout(startStream, 1500);
      }
    };
    socket.onerror = () => {
      // handled in onclose
    };
  } catch {
    reconnectTimer = window.setTimeout(startStream, 2000);
  }
}

watch(
  () => store.shouldStreamPreview,
  active => {
    if (active) startStream();
    else stopStream();
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  stopStream();
});

function togglePreviewFps() {
  const next = store.config.previewFps === 30 ? 15 : 30;
  void store.updateConfig({ previewFps: next });
}
</script>

<template>
  <section class="preview-pane" aria-label="画面预览">
    <div class="preview-toolbar">
      <div class="preview-toolbar-left">
        <span class="md-title-small">预览</span>
        <span v-if="store.previewVisible && store.isRunning" class="mono-nums md-label-medium preview-fps-tag">
          {{ store.metrics.previewFps.toFixed(0) }} FPS
        </span>
      </div>
      <div class="preview-toolbar-actions">
        <button
          v-if="store.previewVisible"
          type="button"
          class="md-tonal-chip md-label-medium"
          :class="{ 'is-active': showRoi }"
          :aria-pressed="showRoi"
          @click="showRoi = !showRoi"
        >
          <MdIcon name="crop_free" :size="16" />
          <span>ROI</span>
        </button>
        <button
          v-if="store.previewVisible"
          type="button"
          class="md-tonal-chip md-label-medium mono-nums"
          :aria-label="`切换预览帧率，当前 ${store.config.previewFps} FPS`"
          @click="togglePreviewFps"
        >
          {{ store.config.previewFps }} FPS
        </button>
        <button
          type="button"
          class="md-icon-action"
          :aria-label="store.previewVisible ? '隐藏预览' : '显示预览'"
          :title="store.previewVisible ? '隐藏预览' : '显示预览'"
          @click="store.previewVisible = !store.previewVisible"
        >
          <MdIcon :name="store.previewVisible ? 'visibility_off' : 'visibility'" :size="18" />
        </button>
      </div>
    </div>

    <div v-if="store.previewVisible" class="preview-viewport">
      <div class="preview-stage" :style="{ aspectRatio }">
        <canvas v-show="hasFrame" ref="canvasRef" class="preview-canvas" />

        <div v-if="!hasFrame" class="preview-placeholder">
          <MdIcon :name="store.isRunning ? 'videocam' : 'desktop_windows'" :size="32" />
          <span class="md-body-medium">
            {{
              store.demoMode
                ? '模拟画面'
                : store.isRunning
                  ? previewConnected
                    ? '等待画面'
                    : '连接预览中'
                  : '未采集'
            }}
          </span>
        </div>

        <svg
          v-if="showRoi && roiList.length > 0"
          class="roi-overlay"
          viewBox="0 0 1000 562.5"
          preserveAspectRatio="none"
          aria-label="识别区域标记"
        >
          <g v-for="roi in roiList" :key="roi.id">
            <rect
              :x="roi.x * 1000"
              :y="roi.y * 562.5"
              :width="roi.w * 1000"
              :height="roi.h * 562.5"
              class="roi-rect"
            />
            <text
              :x="roi.x * 1000 + 8"
              :y="roi.y < 0.04 ? (roi.y + roi.h) * 562.5 + 18 : Math.max(18, roi.y * 562.5 + 18)"
              class="roi-label"
            >
              {{ roi.label }}
            </text>
          </g>
        </svg>
      </div>
    </div>

    <div v-else class="preview-collapsed md-label-medium">
      <span>预览已暂停</span>
      <button type="button" class="md-text-btn md-label-medium" @click="store.previewVisible = true">
        显示预览
      </button>
    </div>
  </section>
</template>

<style scoped>
.preview-pane {
  display: flex;
  flex-direction: column;
  gap: 8px;
  background: var(--md-sys-color-surface-container-low);
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-lg);
  padding: 12px;
  min-width: 0;
}

.preview-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 32px;
}

.preview-toolbar-left {
  display: flex;
  align-items: center;
  gap: 8px;
}

.preview-fps-tag {
  color: var(--md-sys-color-on-surface-variant);
}

.preview-toolbar-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.md-tonal-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 32px;
  padding: 0 10px;
  border-radius: var(--md-sys-shape-sm);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  cursor: pointer;
}

.md-tonal-chip:hover {
  background: var(--md-sys-color-surface-container-high);
}

.md-tonal-chip.is-active {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
  border-color: transparent;
}

.md-icon-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border: none;
  border-radius: var(--md-sys-shape-full);
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  cursor: pointer;
}

.md-icon-action:hover {
  background: var(--md-sys-color-surface-container-high);
}

.preview-viewport {
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--md-sys-color-surface-container-lowest);
  border-radius: var(--md-sys-shape-md);
  overflow: hidden;
  min-height: 180px;
}

.preview-stage {
  position: relative;
  width: 100%;
  max-height: 440px;
  background: #0d1014;
  display: flex;
  align-items: center;
  justify-content: center;
}

.preview-canvas {
  width: 100%;
  height: 100%;
  display: block;
  object-fit: contain;
}

.preview-placeholder {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: #aeb6c2;
  padding: 24px;
}

.roi-overlay {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
}

.roi-rect {
  fill: rgba(148, 204, 255, 0.1);
  stroke: #94ccff;
  stroke-width: 2;
  vector-effect: non-scaling-stroke;
}

.roi-label {
  fill: #ffffff;
  font-size: 14px;
  font-weight: 600;
  paint-order: stroke;
  stroke: #000000;
  stroke-width: 3px;
}

.preview-collapsed {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 4px 0;
  color: var(--md-sys-color-on-surface-variant);
}

.md-text-btn {
  border: none;
  background: transparent;
  color: var(--md-sys-color-primary);
  cursor: pointer;
  padding: 4px 8px;
  border-radius: var(--md-sys-shape-full);
}

.md-text-btn:hover {
  background: var(--md-sys-color-primary-container);
}
</style>
