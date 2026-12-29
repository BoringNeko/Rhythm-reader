<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useReaderStore } from '@/stores/reader';
import MdIcon from '@/components/MdIcon.vue';
import ChartDownloadDialog from '@/components/ChartDownloadDialog.vue';

const store = useReaderStore();

const difficulties = ['', 'EZ', 'HD', 'IN', 'AT', 'SP'];
const chartDialogOpen = ref(false);
let searchTimer: number | null = null;

const supportsCharts = computed(
  () => Boolean(store.activeManifest?.capabilities?.charts) || store.activeGameId === 'phigros',
);

const chartTask = computed(() => store.chartsStatus?.task ?? null);
const isDownloadingCharts = computed(() => chartTask.value?.state === 'running');

function formatDuration(sec?: number | null): string {
  if (!sec || !Number.isFinite(sec)) return '—';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function selectDifficulty(diff: string) {
  store.catalogDifficulty = diff;
  void store.loadCatalog();
}

watch(
  () => store.catalogQuery,
  () => {
    if (searchTimer) window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      void store.loadCatalog();
    }, 180);
  },
);

onMounted(() => {
  void store.loadCatalog();
  if (supportsCharts.value) {
    void store.loadChartsStatus(false, true);
  }
});
</script>

<template>
  <div class="catalog-view">
    <header class="catalog-header">
      <div class="header-title">
        <h1 class="md-headline-small">曲库</h1>
        <span class="md-label-medium muted mono-nums">{{ store.catalog.length }} 首</span>
      </div>

      <div class="header-actions">
        <button
          v-if="supportsCharts"
          type="button"
          class="outlined-btn md-label-large"
          @click="chartDialogOpen = true"
        >
          <MdIcon :name="isDownloadingCharts ? 'downloading' : 'download'" :size="18" />
          <span v-if="isDownloadingCharts && chartTask" class="mono-nums">
            下载中 {{ chartTask.completed }}/{{ chartTask.total }}
          </span>
          <span v-else>下载谱面</span>
        </button>

        <button
          type="button"
          class="tonal-btn md-label-large"
          :disabled="store.catalogSyncing"
          @click="store.syncCatalog()"
        >
          <MdIcon name="cloud_sync" :size="18" />
          <span>{{ store.catalogSyncing ? '正在同步...' : '在线同步' }}</span>
        </button>
      </div>
    </header>

    <div
      v-if="store.catalogSyncResult"
      class="sync-feedback md-body-medium"
      :class="store.catalogSyncResult.ok ? 'is-ok' : 'is-error'"
      role="status"
    >
      <MdIcon :name="store.catalogSyncResult.ok ? 'check_circle' : 'error'" :size="18" />
      <span v-if="store.catalogSyncResult.ok">
        已同步 {{ store.catalogSyncResult.count }} 首曲目
      </span>
      <span v-else>
        {{ store.catalogSyncResult.error || '同步失败，已保留本地曲库' }}
      </span>
    </div>

    <div class="filter-bar">
      <div class="search-box">
        <MdIcon name="search" :size="18" />
        <input
          v-model="store.catalogQuery"
          type="search"
          class="search-input md-body-medium"
          placeholder="搜索曲名或别名"
          aria-label="搜索曲名或别名"
        />
      </div>

      <div class="diff-chips" role="group" aria-label="按难度筛选">
        <button
          v-for="diff in difficulties"
          :key="diff || 'ALL'"
          type="button"
          class="filter-chip md-label-medium"
          :class="{ 'is-selected': store.catalogDifficulty === diff }"
          :aria-pressed="store.catalogDifficulty === diff"
          @click="selectDifficulty(diff)"
        >
          {{ diff || '全部' }}
        </button>
      </div>
    </div>

    <section class="catalog-list-container" aria-label="曲目列表">
      <div v-if="store.catalogLoading" class="list-state md-body-medium muted">正在读取曲库...</div>
      <div v-else-if="store.catalog.length === 0" class="list-state md-body-medium muted">没有匹配的曲目</div>

      <ul v-else class="song-list">
        <li v-for="song in store.catalog" :key="song.id" class="song-item">
          <div class="song-primary">
            <div class="song-name md-title-small" :title="song.title">{{ song.title }}</div>
            <div class="song-sub md-label-medium muted">
              <span v-if="song.composer">{{ song.composer }}</span>
              <span v-if="song.bpm" class="mono-nums">BPM {{ song.bpm }}</span>
              <span class="mono-nums">{{ formatDuration(song.durationSec) }}</span>
            </div>
          </div>

          <div class="diff-table">
            <div
              v-for="diff in ['EZ', 'HD', 'IN', 'AT', 'SP']"
              v-show="song.levels?.[diff] !== undefined || song.notes?.[diff] !== undefined"
              :key="diff"
              class="diff-cell"
            >
              <span class="diff-tag md-label-small">{{ diff }}</span>
              <span class="mono-nums md-label-medium">
                {{ song.constants?.[diff] ?? song.levels?.[diff] ?? '—' }}
              </span>
              <span class="mono-nums md-label-small muted">
                {{ song.notes?.[diff] ?? '—' }} 物量
              </span>
            </div>
          </div>
        </li>
      </ul>
    </section>

    <ChartDownloadDialog v-if="supportsCharts" v-model="chartDialogOpen" />
  </div>
</template>

<style scoped>
.catalog-view {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 16px;
  max-width: 1120px;
  width: 100%;
  margin: 0 auto;
}

.catalog-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
}

.header-actions {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.outlined-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 40px;
  padding: 0 18px;
  border: 1px solid var(--md-sys-color-outline);
  border-radius: var(--md-sys-shape-full);
  background: transparent;
  color: var(--md-sys-color-primary);
  cursor: pointer;
}

.outlined-btn:hover:not(:disabled) {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
}

.header-title {
  display: flex;
  align-items: baseline;
  gap: 10px;
}

.header-title h1 {
  margin: 0;
}

.muted {
  color: var(--md-sys-color-on-surface-variant);
}

.tonal-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 40px;
  padding: 0 18px;
  border: none;
  border-radius: var(--md-sys-shape-full);
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
  cursor: pointer;
}

.tonal-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.sync-feedback {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 14px;
  border-radius: var(--md-sys-shape-md);
}

.sync-feedback.is-ok {
  background: var(--md-judge-success-container);
  color: var(--md-judge-success-on-container);
}

.sync-feedback.is-error {
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
}

.filter-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
}

.search-box {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 42px;
  padding: 0 14px;
  flex: 1 1 260px;
  max-width: 420px;
  border-radius: var(--md-sys-shape-full);
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface-variant);
}

.search-input {
  flex: 1;
  border: none;
  background: transparent;
  color: var(--md-sys-color-on-surface);
  outline: none;
}

.diff-chips {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.filter-chip {
  height: 32px;
  padding: 0 12px;
  border-radius: var(--md-sys-shape-sm);
  border: 1px solid var(--md-sys-color-outline);
  background: transparent;
  color: var(--md-sys-color-on-surface);
  cursor: pointer;
}

.filter-chip.is-selected {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
  border-color: transparent;
}

.catalog-list-container {
  background: var(--md-sys-color-surface-container-low);
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-lg);
  overflow: hidden;
}

.list-state {
  padding: 28px 16px;
  text-align: center;
}

.song-list {
  list-style: none;
  margin: 0;
  padding: 0;
}

.song-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 16px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
}

.song-item:last-child {
  border-bottom: none;
}

.song-primary {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  flex: 1 1 220px;
}

.song-name {
  color: var(--md-sys-color-on-surface);
  word-break: break-word;
}

.song-sub {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}

.diff-table {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.diff-cell {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  padding: 4px 10px;
  border-radius: var(--md-sys-shape-sm);
  background: var(--md-sys-color-surface-container);
}

.diff-tag {
  color: var(--md-sys-color-primary);
  font-weight: 600;
}
</style>
