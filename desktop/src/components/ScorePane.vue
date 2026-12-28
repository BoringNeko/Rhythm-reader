<script setup lang="ts">
import { computed } from 'vue';
import { useReaderStore } from '@/stores/reader';
import MdIcon from './MdIcon.vue';
import StatusBadge from './StatusBadge.vue';

const store = useReaderStore();

const snap = computed(() => store.snapshot);
const song = computed(() => snap.value?.song);

const coverSrc = computed(() => store.client.resolveAssetUrl(song.value?.coverUrl));

const formattedScore = computed(() => {
  const value = snap.value?.score;
  if (value === null || value === undefined) return '—';
  return String(Math.round(value)).padStart(7, '0');
});

const formattedCombo = computed(() => {
  const value = snap.value?.combo;
  return value === null || value === undefined ? '—' : String(value);
});

const formattedMaxCombo = computed(() => {
  const value = snap.value?.maxCombo;
  return value === null || value === undefined ? '—' : String(value);
});

const formattedAccuracy = computed(() => {
  const value = snap.value?.accuracy;
  if (value === null || value === undefined) return '—';
  return `${value.toFixed(2)}%`;
});

const progressPercent = computed(() => {
  const p = snap.value?.progress;
  if (p === null || p === undefined || !Number.isFinite(p)) return 0;
  return Math.max(0, Math.min(100, p * 100));
});

const hasProgress = computed(() => {
  const p = snap.value?.progress;
  return p !== null && p !== undefined && Number.isFinite(p);
});

const difficultyLabel = computed(() => {
  const diff = song.value?.difficulty;
  const lv = song.value?.level;
  if (!diff && !lv) return null;
  if (diff && lv !== null && lv !== undefined) return `${diff} Lv.${lv}`;
  return diff || `Lv.${lv}`;
});
</script>

<template>
  <section class="score-pane" aria-label="实时成绩">
    <div class="song-row">
      <div class="cover-box" aria-hidden="true">
        <img v-if="coverSrc" :src="coverSrc" alt="" class="cover-img" />
        <MdIcon v-else name="album" :size="30" />
      </div>

      <div class="song-meta">
        <div class="song-title-row">
          <h2 class="song-title md-headline-small" :title="song?.title || '未识别曲目'">
            {{ song?.title || '未识别曲目' }}
          </h2>
          <StatusBadge
            :status="snap?.status"
            :phase="snap?.phase"
            :settlement-locked="Boolean(snap?.extra?.settlementLocked)"
          />
        </div>

        <div class="meta-chips md-label-medium">
          <span v-if="difficultyLabel" class="meta-pill is-accent">{{ difficultyLabel }}</span>
          <span class="meta-item">
            <span class="meta-key">BPM</span>
            <span class="mono-nums">{{ song?.bpm ?? '—' }}</span>
          </span>
          <span class="meta-item">
            <span class="meta-key">物量</span>
            <span class="mono-nums">{{ song?.notes ?? '—' }}</span>
          </span>
        </div>
      </div>
    </div>

    <div class="score-main">
      <div class="score-block">
        <span class="field-label md-label-medium">分数</span>
        <div class="md-display-score score-digits">{{ formattedScore }}</div>
      </div>

      <div class="combo-stats">
        <div class="stat-item">
          <span class="field-label md-label-medium">Combo</span>
          <span class="stat-value mono-nums">{{ formattedCombo }}</span>
        </div>
        <div class="stat-item">
          <span class="field-label md-label-medium">Max Combo</span>
          <span class="stat-value mono-nums">{{ formattedMaxCombo }}</span>
        </div>
        <div class="stat-item">
          <span class="field-label md-label-medium">
            {{ snap?.phase === 'result' ? '结算准确率' : '准确率' }}
          </span>
          <span class="stat-value mono-nums">{{ formattedAccuracy }}</span>
        </div>
      </div>
    </div>

    <div class="progress-section">
      <div class="progress-header md-label-medium">
        <span>进度</span>
        <span class="mono-nums">{{ hasProgress ? `${progressPercent.toFixed(1)}%` : '—' }}</span>
      </div>
      <div
        class="progress-track"
        role="progressbar"
        :aria-valuenow="Math.round(progressPercent)"
        aria-valuemin="0"
        aria-valuemax="100"
        aria-label="乐曲进度"
      >
        <div class="progress-fill" :style="{ width: `${progressPercent}%` }" />
      </div>
    </div>
  </section>
</template>

<style scoped>
.score-pane {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 16px;
  background: var(--md-sys-color-surface-container-low);
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-lg);
  padding: 16px;
  min-width: 0;
}

.song-row {
  display: flex;
  align-items: flex-start;
  gap: 14px;
  min-width: 0;
}

.cover-box {
  width: 68px;
  height: 68px;
  border-radius: var(--md-sys-shape-md);
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface-variant);
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  flex-shrink: 0;
}

.cover-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.song-meta {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.song-title-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  min-width: 0;
}

.song-title {
  margin: 0;
  color: var(--md-sys-color-on-surface);
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  word-break: break-word;
  min-width: 0;
}

.meta-chips {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  color: var(--md-sys-color-on-surface-variant);
}

.meta-pill {
  padding: 2px 8px;
  border-radius: var(--md-sys-shape-xs);
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}

.meta-item {
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
}

.meta-key {
  color: var(--md-sys-color-on-surface-variant);
}

.score-main {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 12px 14px;
  border-radius: var(--md-sys-shape-md);
  background: var(--md-sys-color-surface-container);
}

.score-block {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.field-label {
  color: var(--md-sys-color-on-surface-variant);
}

.score-digits {
  color: var(--md-sys-color-on-surface);
  min-width: 7ch;
}

.combo-stats {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
  padding-top: 10px;
  border-top: 1px solid var(--md-sys-color-outline-variant);
}

.stat-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.stat-value {
  font-size: 1.125rem;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
  min-width: 4ch;
}

.progress-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.progress-header {
  display: flex;
  justify-content: space-between;
  color: var(--md-sys-color-on-surface-variant);
}

.progress-track {
  height: 6px;
  border-radius: var(--md-sys-shape-full);
  background: var(--md-sys-color-surface-container-highest);
  overflow: hidden;
}

.progress-fill {
  height: 100%;
  border-radius: var(--md-sys-shape-full);
  background: var(--md-sys-color-primary);
  transition: width var(--md-sys-motion-fast) linear;
}
</style>
