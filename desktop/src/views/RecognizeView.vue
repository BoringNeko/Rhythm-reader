<script setup lang="ts">
import { computed, ref } from 'vue';
import { useReaderStore } from '@/stores/reader';
import MdIcon from '@/components/MdIcon.vue';
import SourcePickerMenu from '@/components/SourcePickerMenu.vue';
import PreviewPane from '@/components/PreviewPane.vue';
import ScorePane from '@/components/ScorePane.vue';
import JudgementBar from '@/components/JudgementBar.vue';

const store = useReaderStore();
const sourcePickerRef = ref<InstanceType<typeof SourcePickerMenu> | null>(null);

const judgementsSpecs = computed(() => store.activeManifest?.judgements ?? []);
const judgementValues = computed(() => store.snapshot?.judgements ?? []);
const canStart = computed(() => Boolean(store.selectedSource || store.status?.source || store.config.source) || store.isRunning);

function reopenSourcePicker() {
  sourcePickerRef.value?.open();
}
</script>

<template>
  <div class="recognize-view">
    <header class="top-action-bar">
      <div class="top-left">
        <v-menu v-if="store.games.length > 1" location="bottom start">
          <template #activator="{ props: gameMenuProps }">
            <button
              v-bind="gameMenuProps"
              type="button"
              class="game-pill is-interactive md-label-large"
              aria-label="选择游戏"
            >
              <MdIcon :name="store.activeManifest?.icon || 'music_note'" :size="18" />
              <span>{{ store.activeManifest?.name || 'Phigros' }}</span>
              <MdIcon name="arrow_drop_down" :size="18" />
            </button>
          </template>
          <div class="game-menu-panel" role="listbox" aria-label="游戏列表">
            <button
              v-for="item in store.games"
              :key="item.id"
              type="button"
              role="option"
              class="game-menu-item md-body-medium"
              :aria-selected="store.activeGameId === item.id"
              :class="{ 'is-active': store.activeGameId === item.id }"
              @click="store.selectGame(item.id)"
            >
              <MdIcon :name="item.icon || 'sports_esports'" :size="18" />
              <span>{{ item.name }}</span>
            </button>
          </div>
        </v-menu>

        <span v-else class="game-pill md-label-large">
          <MdIcon :name="store.activeManifest?.icon || 'music_note'" :size="18" />
          <span>{{ store.activeManifest?.name || 'Phigros' }}</span>
        </span>
        <SourcePickerMenu ref="sourcePickerRef" />
      </div>

      <div class="top-right">
        <button
          v-if="store.isRunning"
          type="button"
          class="icon-outlined-btn"
          :disabled="store.actionBusy"
          aria-label="重新连接来源"
          title="重新连接"
          @click="store.reconnectSource()"
        >
          <MdIcon name="sync" :size="20" />
        </button>

        <button
          type="button"
          class="primary-action-btn md-label-large"
          :class="store.isRunning ? 'is-stop' : 'is-start'"
          :disabled="store.actionBusy || (!store.isRunning && !store.serviceReachable && !store.demoMode) || !canStart"
          @click="store.toggleRecognition()"
        >
          <MdIcon :name="store.isRunning ? 'stop' : 'play_arrow'" :size="20" filled />
          <span>{{ store.isRunning ? '停止识别' : '开始识别' }}</span>
        </button>
      </div>
    </header>

    <div v-if="store.duplicateWindows" class="inline-banner is-warning" role="alert">
      <div class="banner-body">
        <MdIcon name="warning" :size="20" />
        <span class="md-body-medium">找到多个同名窗口</span>
      </div>
      <button type="button" class="banner-action md-label-large" @click="reopenSourcePicker">
        重新选择
      </button>
    </div>

    <div v-else-if="store.primaryErrorText" class="inline-banner is-error" role="alert">
      <div class="banner-body">
        <MdIcon name="error" :size="20" />
        <span class="md-body-medium">{{ store.primaryErrorText }}</span>
      </div>
      <button
        v-if="!store.serviceReachable"
        type="button"
        class="banner-action md-label-large"
        @click="store.refreshStatus()"
      >
        重试连接
      </button>
    </div>

    <div class="workspace-grid">
      <div class="preview-slot">
        <PreviewPane />
      </div>
      <div class="score-slot">
        <ScorePane />
      </div>
    </div>

    <JudgementBar :specs="judgementsSpecs" :values="judgementValues" />
  </div>
</template>

<style scoped>
.recognize-view {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 14px 16px 16px;
  max-width: 1440px;
  width: 100%;
  margin: 0 auto;
}

.top-action-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 12px;
}

.top-left,
.top-right {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.game-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 40px;
  padding: 0 14px;
  border: none;
  border-radius: var(--md-sys-shape-md);
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface);
  white-space: nowrap;
}

.game-pill.is-interactive {
  cursor: pointer;
  padding-right: 10px;
}

.game-pill.is-interactive:hover {
  background: var(--md-sys-color-surface-container-highest);
}

.game-menu-panel {
  min-width: 180px;
  padding: 6px;
  border-radius: var(--md-sys-shape-md);
  background: var(--md-sys-color-surface-container-high);
  border: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: var(--md-sys-elevation-2);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.game-menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 8px 12px;
  border: none;
  border-radius: var(--md-sys-shape-sm);
  background: transparent;
  color: var(--md-sys-color-on-surface);
  cursor: pointer;
  text-align: left;
}

.game-menu-item:hover {
  background: var(--md-sys-color-surface-container-highest);
}

.game-menu-item.is-active {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
}

.primary-action-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 40px;
  padding: 0 20px;
  border: none;
  border-radius: var(--md-sys-shape-full);
  cursor: pointer;
  white-space: nowrap;
}

.primary-action-btn.is-start {
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
}

.primary-action-btn.is-start:hover:not(:disabled) {
  filter: brightness(1.08);
}

.primary-action-btn.is-stop {
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
}

.primary-action-btn.is-stop:hover:not(:disabled) {
  filter: brightness(0.96);
}

.primary-action-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.icon-outlined-btn {
  width: 40px;
  height: 40px;
  border-radius: var(--md-sys-shape-full);
  border: 1px solid var(--md-sys-color-outline);
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.icon-outlined-btn:hover:not(:disabled) {
  background: var(--md-sys-color-surface-container-high);
}

.icon-outlined-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.inline-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 14px;
  border-radius: var(--md-sys-shape-md);
}

.inline-banner.is-error {
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
}

.inline-banner.is-warning {
  background: var(--md-judge-gold-container);
  color: var(--md-judge-gold-on-container);
}

.banner-body {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.banner-action {
  border: none;
  background: transparent;
  color: inherit;
  padding: 6px 12px;
  border-radius: var(--md-sys-shape-full);
  cursor: pointer;
  white-space: nowrap;
  font-weight: 600;
}

.banner-action:hover {
  background: rgba(0, 0, 0, 0.08);
}

.workspace-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr);
  gap: 14px;
  align-items: stretch;
}

.preview-slot,
.score-slot {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.preview-slot > *,
.score-slot > * {
  flex: 1;
}

/* Narrow windows: prioritize score + judgements over preview */
@media (max-width: 839px) {
  .recognize-view {
    padding: 12px;
    gap: 12px;
  }

  .workspace-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .score-slot {
    order: 1;
  }

  .preview-slot {
    order: 2;
  }
}
</style>
