<script setup lang="ts">
withDefaults(
  defineProps<{
    name: string;
    filled?: boolean;
    size?: number;
  }>(),
  {
    filled: false,
    size: 20,
  },
);
</script>

<template>
  <span
    class="material-symbols-outlined"
    :class="{ 'is-filled': filled }"
    :style="{ fontSize: `${size}px`, width: `${size}px`, height: `${size}px` }"
    aria-hidden="true"
  >
    {{ name }}
  </span>
</template>
