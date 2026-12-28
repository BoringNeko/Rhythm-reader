<script setup lang="ts">
import { computed } from 'vue';
import type { JudgementSpec, JudgementValue } from '@/types/api';

const props = defineProps<{
  specs: JudgementSpec[];
  values: JudgementValue[];
}>();

const orderedColumns = computed(() => {
  const sortedSpecs = [...props.specs].sort((a, b) => a.order - b.order);
  const byId = new Map(props.values.map(item => [item.id, item]));
  return sortedSpecs.map(spec => {
    const val = byId.get(spec.id);
    const num = val?.value ?? null;
    const source = val?.source ?? 'unknown';
    const isUnknown = num === null || source === 'unknown';
    const isEstimated = !isUnknown && source === 'estimated';
    const displayText = isUnknown ? '—' : `${isEstimated ? '≈' : ''}${num}`;
    const sourceTitle =
      source === 'confirmed'
        ? '结算确认'
        : source === 'direct'
          ? '直接读取'
          : source === 'calculated'
            ? '推算'
            : source === 'estimated'
              ? '估算'
              : '未知';
    return {
      ...spec,
      displayText,
      isUnknown,
      isEstimated,
      sourceTitle,
      tone: resolveTone(spec.color),
    };
  });
});

function resolveTone(color: string): string {
  const key = color.toLowerCase();
  if (['gold', 'blue', 'error', 'neutral', 'purple', 'cyan', 'success'].includes(key)) return key;
  return 'neutral';
}
</script>

<template>
  <section
    class="judgement-bar"
    aria-label="实时判定"
    :style="{
      '--judge-cols': Math.max(1, orderedColumns.length),
      '--judge-cols-compact': orderedColumns.length <= 3 ? Math.max(1, orderedColumns.length) : orderedColumns.length === 4 ? 2 : 3,
    }"
  >
    <div
      v-for="col in orderedColumns"
      :key="col.id"
      class="judge-cell"
      :data-tone="col.tone"
      :title="`${col.name}：${col.displayText}（${col.sourceTitle}）`"
    >
      <div class="judge-header">
        <span class="judge-indicator" aria-hidden="true" />
        <span class="judge-name md-label-medium">{{ col.name }}</span>
      </div>
      <div class="judge-value mono-nums" :class="{ 'is-unknown': col.isUnknown }">
        {{ col.displayText }}
      </div>
    </div>
  </section>
</template>

<style scoped>
.judgement-bar {
  display: grid;
  grid-template-columns: repeat(var(--judge-cols, 4), minmax(0, 1fr));
  background: var(--md-sys-color-surface-container-low);
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-lg);
  overflow: hidden;
}

.judge-cell {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 12px 8px;
  min-width: 0;
  position: relative;
}

.judge-cell + .judge-cell {
  border-left: 1px solid var(--md-sys-color-outline-variant);
}

.judge-header {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
}

.judge-indicator {
  width: 8px;
  height: 8px;
  border-radius: var(--md-sys-shape-full);
  flex-shrink: 0;
  background: var(--judge-accent, var(--md-judge-neutral));
}

.judge-name {
  color: var(--md-sys-color-on-surface-variant);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.judge-value {
  font-size: clamp(1.25rem, 2.2vw, 1.75rem);
  font-weight: 600;
  line-height: 1.15;
  color: var(--judge-accent, var(--md-sys-color-on-surface));
  min-width: 4ch;
  text-align: center;
}

.judge-value.is-unknown {
  color: var(--md-sys-color-on-surface-variant);
  opacity: 0.72;
}

.judge-cell[data-tone='gold'] {
  --judge-accent: var(--md-judge-gold);
}
.judge-cell[data-tone='blue'] {
  --judge-accent: var(--md-judge-blue);
}
.judge-cell[data-tone='error'] {
  --judge-accent: var(--md-judge-error);
}
.judge-cell[data-tone='neutral'] {
  --judge-accent: var(--md-judge-neutral);
}
.judge-cell[data-tone='purple'] {
  --judge-accent: var(--md-judge-purple);
}
.judge-cell[data-tone='cyan'] {
  --judge-accent: var(--md-judge-cyan);
}
.judge-cell[data-tone='success'] {
  --judge-accent: var(--md-judge-success);
}

@media (max-width: 560px) {
  .judgement-bar {
    grid-template-columns: repeat(var(--judge-cols-compact, 2), minmax(0, 1fr));
    gap: 1px;
    background: var(--md-sys-color-outline-variant);
  }
  .judge-cell {
    background: var(--md-sys-color-surface-container-low);
    border-left: none;
    padding: 10px 6px;
  }
  .judge-cell + .judge-cell {
    border-left: none;
  }
}
</style>
