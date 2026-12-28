<script setup lang="ts">
import { ref } from 'vue';
import { useReaderStore } from '@/stores/reader';
import type { SourceItem } from '@/types/api';
import MdIcon from './MdIcon.vue';

const store = useReaderStore();
const menuOpen = ref(false);

async function openMenu() {
  await store.refreshSources(store.selectedSourceType);
}

function switchType(type: 'wgc' | 'obs') {
  void store.refreshSources(type);
}

function choose(item: SourceItem) {
  store.selectSource(item);
  menuOpen.value = false;
}

defineExpose({
  open: () => {
    menuOpen.value = true;
    void openMenu();
  },
});
</script>

<template>
  <v-menu v-model="menuOpen" :close-on-content-click="false" location="bottom start" @update:model-value="v => v && openMenu()">
    <template #activator="{ props: menuProps }">
      <button
        v-bind="menuProps"
        type="button"
        class="source-trigger md-label-large"
        :title="store.sourceDisplayLabel"
        aria-label="选择采集来源"
      >
        <MdIcon :name="store.selectedSource?.type === 'obs' ? 'sensors' : 'desktop_windows'" :size="18" />
        <span class="source-label">{{ store.sourceDisplayLabel }}</span>
        <MdIcon name="arrow_drop_down" :size="20" />
      </button>
    </template>

    <div class="source-menu-panel" role="dialog" aria-label="来源选择">
      <div class="source-menu-header">
        <div class="source-segmented" role="tablist" aria-label="来源类型">
          <button
            type="button"
            role="tab"
            class="seg-btn md-label-medium"
            :aria-selected="store.selectedSourceType === 'wgc'"
            :class="{ 'is-selected': store.selectedSourceType === 'wgc' }"
            @click="switchType('wgc')"
          >
            窗口直采
          </button>
          <button
            type="button"
            role="tab"
            class="seg-btn md-label-medium"
            :aria-selected="store.selectedSourceType === 'obs'"
            :class="{ 'is-selected': store.selectedSourceType === 'obs' }"
            @click="switchType('obs')"
          >
            OBS 来源
          </button>
        </div>

        <button
          type="button"
          class="refresh-btn"
          :disabled="store.sourcesLoading"
          aria-label="刷新来源列表"
          title="刷新列表"
          @click="store.refreshSources(store.selectedSourceType)"
        >
          <MdIcon name="refresh" :size="18" />
        </button>
      </div>

      <div v-if="store.sourcesLoading" class="menu-state md-body-medium">正在刷新...</div>
      <div v-else-if="store.sourcesError" class="menu-state is-error md-body-medium">
        {{ store.sourcesError }}
      </div>
      <div v-else-if="store.sources.length === 0" class="menu-state md-body-medium">
        未找到可用来源
      </div>

      <ul v-else class="source-list" role="listbox" aria-label="可用来源">
        <li v-for="(item, idx) in store.sources" :key="`${item.type}-${item.hwnd ?? item.name ?? idx}`">
          <button
            type="button"
            class="source-option"
            :class="{
              'is-active':
                item.type === 'obs'
                  ? store.selectedSource?.type === 'obs' && store.selectedSource?.name === item.name
                  : store.selectedSource?.type === 'wgc' &&
                    ((item.hwnd && store.selectedSource?.hwnd === item.hwnd) ||
                      (!item.hwnd && store.selectedSource?.title === item.title)),
            }"
            @click="choose(item)"
          >
            <div class="option-title md-body-medium">
              {{ item.type === 'obs' ? item.name : item.title || `窗口 #${item.hwnd}` }}
            </div>
            <div v-if="item.processName || item.kind" class="option-sub md-label-small">
              {{ item.processName || item.kind }}
              <span v-if="item.width && item.height" class="mono-nums"> · {{ item.width }}×{{ item.height }}</span>
            </div>
          </button>
        </li>
      </ul>
    </div>
  </v-menu>
</template>

<style scoped>
.source-trigger {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 40px;
  max-width: min(360px, 46vw);
  padding: 0 12px 0 14px;
  border-radius: var(--md-sys-shape-md);
  border: 1px solid var(--md-sys-color-outline);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface);
  cursor: pointer;
}

.source-trigger:hover {
  background: var(--md-sys-color-surface-container-high);
}

.source-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.source-menu-panel {
  width: min(360px, 90vw);
  max-height: 420px;
  display: flex;
  flex-direction: column;
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface);
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-md);
  box-shadow: var(--md-sys-elevation-2);
  overflow: hidden;
}

.source-menu-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
}

.source-segmented {
  display: inline-flex;
  border: 1px solid var(--md-sys-color-outline);
  border-radius: var(--md-sys-shape-full);
  overflow: hidden;
}

.seg-btn {
  height: 32px;
  padding: 0 14px;
  border: none;
  background: transparent;
  color: var(--md-sys-color-on-surface);
  cursor: pointer;
}

.seg-btn + .seg-btn {
  border-left: 1px solid var(--md-sys-color-outline);
}

.seg-btn.is-selected {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}

.refresh-btn {
  width: 34px;
  height: 34px;
  border-radius: var(--md-sys-shape-full);
  border: none;
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.refresh-btn:hover {
  background: var(--md-sys-color-surface-container-highest);
}

.menu-state {
  padding: 20px 16px;
  color: var(--md-sys-color-on-surface-variant);
  text-align: center;
}

.menu-state.is-error {
  color: var(--md-sys-color-error);
}

.source-list {
  list-style: none;
  margin: 0;
  padding: 6px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.source-option {
  width: 100%;
  text-align: left;
  border: none;
  border-radius: var(--md-sys-shape-sm);
  background: transparent;
  color: var(--md-sys-color-on-surface);
  padding: 9px 12px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.source-option:hover {
  background: var(--md-sys-color-surface-container-highest);
}

.source-option.is-active {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
}

.option-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.option-sub {
  color: var(--md-sys-color-on-surface-variant);
}
</style>
