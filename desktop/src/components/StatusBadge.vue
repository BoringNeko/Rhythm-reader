<script setup lang="ts">
import { computed } from 'vue';
import MdIcon from './MdIcon.vue';

const props = defineProps<{
  status: string | null | undefined;
  phase?: string | null;
  settlementLocked?: boolean;
}>();

const badge = computed(() => {
  const raw = (props.status || '').toUpperCase();
  if (raw === 'AP' || raw === 'PM' || raw === 'PFC') {
    return { text: raw, icon: 'verified', tone: 'gold' };
  }
  if (raw === 'FC' || raw === 'FR') {
    return { text: raw, icon: 'check_circle', tone: 'blue' };
  }
  if (raw === 'PLAYING') {
    return { text: 'PLAYING', icon: 'graphic_eq', tone: 'success' };
  }
  if (props.phase === 'result') {
    return {
      text: props.settlementLocked ? '结算确认' : '结算待确认',
      icon: props.settlementLocked ? 'task_alt' : 'hourglass_top',
      tone: 'neutral',
    };
  }
  if (props.phase === 'paused') {
    return { text: '已暂停', icon: 'pause_circle', tone: 'neutral' };
  }
  if (props.phase === 'stopped') {
    return { text: '已停止', icon: 'stop_circle', tone: 'neutral' };
  }
  return { text: '等待开局', icon: 'schedule', tone: 'neutral' };
});
</script>

<template>
  <span class="status-badge md-label-large" :data-tone="badge.tone" role="status">
    <MdIcon :name="badge.icon" :size="16" filled />
    <span>{{ badge.text }}</span>
  </span>
</template>

<style scoped>
.status-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 12px;
  border-radius: var(--md-sys-shape-sm);
  white-space: nowrap;
  flex-shrink: 0;
}

.status-badge[data-tone='gold'] {
  background: var(--md-judge-gold-container);
  color: var(--md-judge-gold-on-container);
}

.status-badge[data-tone='blue'] {
  background: var(--md-judge-blue-container);
  color: var(--md-judge-blue-on-container);
}

.status-badge[data-tone='success'] {
  background: var(--md-judge-success-container);
  color: var(--md-judge-success-on-container);
}

.status-badge[data-tone='neutral'] {
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface-variant);
}
</style>
