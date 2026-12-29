<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useReaderStore } from '@/stores/reader';
import MdIcon from '@/components/MdIcon.vue';

const store = useReaderStore();

const manifest = computed(() => store.activeManifest);

const fixedNotesInput = ref(0);
const chartTimelineEnabled = computed(
  () => store.config.pluginSettings?.[store.activeGameId]?.chartTimelineEnabled !== false,
);
const cachedChartsCount = computed(() => store.chartsStatus?.cache.count ?? null);

watch(
  () => store.config.pluginSettings?.[store.activeGameId]?.fixedTotalNotes,
  val => {
    fixedNotesInput.value = Number(val ?? 0);
  },
  { immediate: true },
);

onMounted(() => {
  if (manifest.value?.capabilities?.charts || store.activeGameId === 'phigros') {
    void store.loadChartsStatus(false, true);
  }
});

const capabilityLabels: Record<string, string> = {
  score: '实时分数',
  combo: '实时连击',
  maxCombo: '最大连击',
  progress: '曲目进度',
  settlement: '结算确认',
  catalog: '内置曲库',
  charts: '谱面时间轴',
};

const inputLabels: Record<string, string> = {
  wgc: '窗口直采 (WGC)',
  obs: 'OBS 来源',
  replay: '离线回放',
};

function applyFixedNotes() {
  const safe = Math.max(0, Math.floor(Number(fixedNotesInput.value) || 0));
  fixedNotesInput.value = safe;
  const currentSettings = store.config.pluginSettings ?? {};
  const gameKey = store.activeGameId;
  void store.updateConfig({
    pluginSettings: {
      ...currentSettings,
      [gameKey]: {
        ...(currentSettings[gameKey] ?? {}),
        fixedTotalNotes: safe,
      },
    },
  });
  if (store.isRunning) {
    void store.startRecognition({ fixedTotalNotes: safe });
  }
}

function toggleChartTimeline(enabled: boolean) {
  const currentSettings = store.config.pluginSettings ?? {};
  const gameKey = store.activeGameId;
  void store.updateConfig({
    pluginSettings: {
      ...currentSettings,
      [gameKey]: {
        ...(currentSettings[gameKey] ?? {}),
        chartTimelineEnabled: enabled,
      },
    },
  });
}
</script>

<template>
  <div class="games-view">
    <header class="page-header">
      <h1 class="md-headline-small">游戏插件</h1>
    </header>

    <div v-if="store.games.length > 1" class="plugin-selector" role="tablist" aria-label="可用游戏">
      <button
        v-for="item in store.games"
        :key="item.id"
        type="button"
        role="tab"
        class="plugin-tab md-label-large"
        :aria-selected="store.activeGameId === item.id"
        :class="{ 'is-selected': store.activeGameId === item.id }"
        @click="store.activeGameId = item.id"
      >
        <MdIcon :name="item.icon || 'sports_esports'" :size="18" />
        <span>{{ item.name }}</span>
      </button>
    </div>

    <div v-if="manifest" class="plugin-layout">
      <section class="surface-section">
        <div class="plugin-head">
          <div class="plugin-icon">
            <MdIcon :name="manifest.icon || 'music_note'" :size="26" />
          </div>
          <div>
            <h2 class="md-title-medium">{{ manifest.name }}</h2>
            <div class="md-label-medium muted mono-nums">
              v{{ manifest.version }} · 协议 v{{ manifest.protocolVersion }}
            </div>
          </div>
        </div>

        <dl class="kv-list">
          <div class="kv-row">
            <dt class="md-label-medium muted">支持平台</dt>
            <dd class="md-body-medium mono-nums">{{ manifest.platforms.join(', ') }}</dd>
          </div>
          <div class="kv-row">
            <dt class="md-label-medium muted">支持来源</dt>
            <dd class="chip-row">
              <span v-for="inp in manifest.inputs" :key="inp" class="info-chip md-label-medium">
                {{ inputLabels[inp] || inp }}
              </span>
            </dd>
          </div>
          <div class="kv-row">
            <dt class="md-label-medium muted">支持能力</dt>
            <dd class="chip-row">
              <span
                v-for="(enabled, key) in manifest.capabilities"
                v-show="enabled"
                :key="key"
                class="info-chip md-label-medium"
              >
                {{ capabilityLabels[key] || key }}
              </span>
            </dd>
          </div>
          <div class="kv-row">
            <dt class="md-label-medium muted">状态集合</dt>
            <dd class="chip-row">
              <span v-for="st in manifest.statuses" :key="st" class="info-chip md-label-medium mono-nums">
                {{ st }}
              </span>
            </dd>
          </div>
        </dl>
      </section>

      <section class="surface-section">
        <h2 class="md-title-medium section-title">判定项声明</h2>
        <div class="judge-spec-list">
          <div v-for="item in manifest.judgements" :key="item.id" class="judge-spec-row">
            <span class="mono-nums md-label-medium muted">#{{ item.order }}</span>
            <span class="md-body-medium">{{ item.name }}</span>
            <span class="md-label-medium muted mono-nums">{{ item.id }}</span>
          </div>
        </div>
      </section>

      <section v-if="manifest.settings?.fixedTotalNotes || manifest.settings?.chartTimelineEnabled" class="surface-section">
        <h2 class="md-title-medium section-title">插件设置</h2>
        <div v-if="manifest.settings?.fixedTotalNotes" class="setting-row">
          <div class="setting-info">
            <label for="fixed-notes-input" class="md-body-medium">固定谱面物量</label>
            <span class="md-label-medium muted">设为 0 时按曲库与分数自动校准</span>
          </div>
          <div class="setting-control">
            <input
              id="fixed-notes-input"
              v-model.number="fixedNotesInput"
              type="number"
              min="0"
              step="1"
              class="md-number-input mono-nums"
              @change="applyFixedNotes"
            />
          </div>
        </div>
        <div v-if="manifest.settings?.chartTimelineEnabled || manifest.capabilities?.charts" class="setting-row">
          <div class="setting-info">
            <label for="sw-chart-timeline" class="md-body-medium">谱面时间轴辅助</label>
            <span class="md-label-medium muted mono-nums">
              {{ cachedChartsCount !== null ? `已缓存 ${cachedChartsCount} 份本地谱面` : '仅使用本地已缓存谱面' }}
            </span>
          </div>
          <v-switch
            id="sw-chart-timeline"
            :model-value="chartTimelineEnabled"
            @update:model-value="v => toggleChartTimeline(Boolean(v))"
          />
        </div>
      </section>
    </div>

    <div v-else class="empty-state md-body-medium muted">未检测到可用游戏插件</div>
  </div>
</template>

<style scoped>
.games-view {
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding: 16px;
  max-width: 960px;
  width: 100%;
  margin: 0 auto;
}

.page-header h1 {
  margin: 0;
}

.plugin-selector {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.plugin-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 36px;
  padding: 0 16px;
  border-radius: var(--md-sys-shape-sm);
  border: 1px solid var(--md-sys-color-outline);
  background: transparent;
  color: var(--md-sys-color-on-surface);
  cursor: pointer;
}

.plugin-tab.is-selected {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
  border-color: transparent;
}

.plugin-layout {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.surface-section {
  background: var(--md-sys-color-surface-container-low);
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-lg);
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.section-title {
  margin: 0;
}

.plugin-head {
  display: flex;
  align-items: center;
  gap: 12px;
}

.plugin-head h2 {
  margin: 0;
}

.plugin-icon {
  width: 44px;
  height: 44px;
  border-radius: var(--md-sys-shape-md);
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  display: flex;
  align-items: center;
  justify-content: center;
}

.muted {
  color: var(--md-sys-color-on-surface-variant);
}

.kv-list {
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.kv-row {
  display: grid;
  grid-template-columns: 100px minmax(0, 1fr);
  gap: 12px;
  align-items: center;
}

.kv-row dd {
  margin: 0;
}

.chip-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.info-chip {
  padding: 3px 10px;
  border-radius: var(--md-sys-shape-xs);
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface);
}

.judge-spec-list {
  display: flex;
  flex-direction: column;
}

.judge-spec-row {
  display: grid;
  grid-template-columns: 44px minmax(0, 1fr) auto;
  align-items: center;
  gap: 12px;
  padding: 8px 4px;
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
}

.judge-spec-row:last-child {
  border-bottom: none;
}

.setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}

.setting-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.md-number-input {
  width: 120px;
  height: 40px;
  padding: 0 12px;
  border-radius: var(--md-sys-shape-sm);
  border: 1px solid var(--md-sys-color-outline);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface);
  font-size: 14px;
}

.empty-state {
  padding: 32px;
  text-align: center;
}
</style>
