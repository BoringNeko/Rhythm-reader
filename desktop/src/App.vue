<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useTheme } from 'vuetify';
import { useReaderStore, type NavTab } from '@/stores/reader';
import appLogo from '@/assets/logo.png';
import MdIcon from '@/components/MdIcon.vue';
import StatusBar from '@/components/StatusBar.vue';
import RecognizeView from '@/views/RecognizeView.vue';
import GamesView from '@/views/GamesView.vue';
import CatalogView from '@/views/CatalogView.vue';
import SettingsView from '@/views/SettingsView.vue';

const store = useReaderStore();
const vuetifyTheme = useTheme();

const navItems: Array<{ id: NavTab; label: string; icon: string }> = [
  { id: 'recognize', label: '识别', icon: 'radar' },
  { id: 'games', label: '游戏', icon: 'sports_esports' },
  { id: 'catalog', label: '曲库', icon: 'library_music' },
  { id: 'settings', label: '设置', icon: 'settings' },
];

const mediaDark = window.matchMedia('(prefers-color-scheme: dark)');
const systemPrefersDark = ref(mediaDark.matches);

const resolvedDark = computed(() => {
  if (store.config.theme === 'dark') return true;
  if (store.config.theme === 'light') return false;
  return systemPrefersDark.value;
});

function applyTheme(isDark: boolean) {
  document.documentElement.setAttribute('data-md3-theme', isDark ? 'dark' : 'light');
  vuetifyTheme.global.name.value = isDark ? 'md3Dark' : 'md3Light';
}

function onMediaChange(e: MediaQueryListEvent) {
  systemPrefersDark.value = e.matches;
}

function onDocumentVisibility() {
  store.windowVisible = !document.hidden;
  void store.syncPreviewState();
}

watch(resolvedDark, applyTheme, { immediate: true });

onMounted(() => {
  mediaDark.addEventListener('change', onMediaChange);
  document.addEventListener('visibilitychange', onDocumentVisibility);
  void store.initialize();
});

onBeforeUnmount(() => {
  mediaDark.removeEventListener('change', onMediaChange);
  document.removeEventListener('visibilitychange', onDocumentVisibility);
  store.dispose();
});
</script>

<template>
  <v-app>
    <div class="app-shell">
      <nav class="nav-rail" aria-label="主导航">
        <div class="rail-brand" aria-hidden="true">
          <img
            :src="appLogo"
            alt=""
            class="rail-brand-logo"
            width="36"
            height="36"
            draggable="false"
          />
        </div>
        <button
          v-for="item in navItems"
          :key="item.id"
          type="button"
          class="rail-item"
          :class="{ 'is-active': store.activeTab === item.id }"
          :aria-current="store.activeTab === item.id ? 'page' : undefined"
          @click="store.activeTab = item.id"
        >
          <span class="rail-indicator">
            <MdIcon :name="item.icon" :size="22" :filled="store.activeTab === item.id" />
          </span>
          <span class="md-label-medium">{{ item.label }}</span>
        </button>
      </nav>

      <div class="app-body">
        <main class="app-main">
          <RecognizeView v-show="store.activeTab === 'recognize'" />
          <GamesView v-if="store.activeTab === 'games'" />
          <CatalogView v-if="store.activeTab === 'catalog'" />
          <SettingsView v-if="store.activeTab === 'settings'" />
        </main>

        <StatusBar />
      </div>

      <nav class="nav-bottom" aria-label="主导航">
        <button
          v-for="item in navItems"
          :key="item.id"
          type="button"
          class="bottom-item"
          :class="{ 'is-active': store.activeTab === item.id }"
          :aria-current="store.activeTab === item.id ? 'page' : undefined"
          @click="store.activeTab = item.id"
        >
          <span class="bottom-indicator">
            <MdIcon :name="item.icon" :size="22" :filled="store.activeTab === item.id" />
          </span>
          <span class="md-label-small">{{ item.label }}</span>
        </button>
      </nav>
    </div>
  </v-app>
</template>

<style scoped>
.app-shell {
  display: flex;
  height: 100vh;
  width: 100vw;
  overflow: hidden;
  background: var(--md-sys-color-surface);
  color: var(--md-sys-color-on-surface);
}

/* Wide windows: MD3 Navigation Rail */
.nav-rail {
  width: 80px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 16px 8px;
  gap: 12px;
  background: var(--md-sys-color-surface-container);
  border-right: 1px solid var(--md-sys-color-outline-variant);
}

.rail-brand {
  width: 40px;
  height: 40px;
  margin-bottom: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.rail-brand-logo {
  width: 36px;
  height: 36px;
  display: block;
  border-radius: var(--md-sys-shape-sm);
  user-select: none;
}

.rail-item {
  width: 64px;
  border: none;
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 4px 0;
  cursor: pointer;
}

.rail-indicator {
  width: 56px;
  height: 32px;
  border-radius: var(--md-sys-shape-full);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.rail-item:hover .rail-indicator {
  background: var(--md-sys-color-surface-container-highest);
}

.rail-item.is-active {
  color: var(--md-sys-color-on-surface);
}

.rail-item.is-active .rail-indicator {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}

.app-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.app-main {
  flex: 1;
  overflow-y: auto;
  overflow-x: hidden;
}

/* Narrow windows: MD3 Navigation Bar */
.nav-bottom {
  display: none;
}

@media (max-width: 839px) {
  .app-shell {
    flex-direction: column;
  }

  .nav-rail {
    display: none;
  }

  .nav-bottom {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    height: 64px;
    flex-shrink: 0;
    background: var(--md-sys-color-surface-container);
    border-top: 1px solid var(--md-sys-color-outline-variant);
    padding: 6px 8px;
  }

  .bottom-item {
    border: none;
    background: transparent;
    color: var(--md-sys-color-on-surface-variant);
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 3px;
    cursor: pointer;
  }

  .bottom-indicator {
    width: 56px;
    height: 28px;
    border-radius: var(--md-sys-shape-full);
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }

  .bottom-item.is-active {
    color: var(--md-sys-color-on-surface);
  }

  .bottom-item.is-active .bottom-indicator {
    background: var(--md-sys-color-secondary-container);
    color: var(--md-sys-color-on-secondary-container);
  }
}
</style>
