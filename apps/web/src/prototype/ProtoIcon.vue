<script setup lang="ts">
import { computed } from 'vue';

const props = withDefaults(defineProps<{ name: string; size?: number }>(), { size: 16 });

const paths: Record<string, string[]> = {
  world: [
    'M12 3.2a8.8 8.8 0 1 0 0 17.6a8.8 8.8 0 0 0 0-17.6Z',
    'M3.6 12h16.8',
    'M12 3.4c2.4 2.3 3.7 5.3 3.7 8.6s-1.3 6.3-3.7 8.6c-2.4-2.3-3.7-5.3-3.7-8.6S9.6 5.7 12 3.4Z',
  ],
  check: ['M4 6.5h9', 'M4 12h6', 'M4 17.5h5', 'm14.5 16.5 2 2 4-4.5'],
  briefcase: [
    'M4 8.5h16v10H4z',
    'M9 8.5V6.8c0-.7.6-1.3 1.3-1.3h3.4c.7 0 1.3.6 1.3 1.3v1.7',
    'M4 12.5h16',
  ],
  shield: ['M12 3.5 19 6v5.2c0 4.2-2.9 7.5-7 9.3-4.1-1.8-7-5.1-7-9.3V6l7-2.5Z', 'm9 12 2 2 4-4.2'],
  pause: ['M8 5.5v13', 'M16 5.5v13'],
  play: ['M8 5.5 18 12 8 18.5Z'],
  plus: ['M12 5v14', 'M5 12h14'],
  minus: ['M5 12h14'],
  fit: ['M4 9V4h5', 'M20 9V4h-5', 'M4 15v5h5', 'M20 15v5h-5'],
  close: ['m6 6 12 12', 'm18 6-12 12'],
  chevron: ['m8 10 4 4 4-4'],
  layers: ['m12 4 8 4.5-8 4.5-8-4.5L12 4Z', 'm4 12 8 4.5 8-4.5', 'm4 15.5 8 4.5 8-4.5'],
  wrench: [
    'M14.7 6.3a4 4 0 0 0-5.1 5.1L4.4 16.6a2 2 0 0 0 2.8 2.8l5.2-5.2a4 4 0 0 0 5.1-5.1l-2.4 2.4-2.4-2.4 2-2.8Z',
  ],
  user: ['M12 12a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z', 'M5 20c.8-3.3 3.4-5 7-5s6.2 1.7 7 5'],
  spark: ['m12 3 1.4 5.1L18.5 9.5l-5.1 1.4L12 16l-1.4-5.1L5.5 9.5l5.1-1.4L12 3Z'],
  bot: [
    'M7 9h10a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2Z',
    'M12 6v3',
    'M9 13h.01',
    'M15 13h.01',
    'M9.5 16h5',
  ],
  building: [
    'M5 20V7l7-3 7 3v13',
    'M3 20h18',
    'M9 20v-4h6v4',
    'M9 10h.01',
    'M12 10h.01',
    'M15 10h.01',
  ],
  task: ['M6 4h9l3 3v13H6z', 'M14 4v4h4', 'M9 12h6', 'M9 15.5h4'],
  tool: [
    'M14.5 6.5a3.5 3.5 0 0 0-4.4 4.4L5 16l3 3 5.1-5.1a3.5 3.5 0 0 0 4.4-4.4l-2.2 2.2-2-2 2.2-2.2Z',
  ],
  arrow: ['M7 17 17 7', 'M9 7h8v8'],
  refresh: ['M20 11a8 8 0 1 0-2.3 5.7', 'M20 4v7h-7'],
  pulse: ['M3 12h4l2.5-6 4 12 2.5-6h5'],
};

const iconPaths = computed(() => paths[props.name] ?? paths.world);
</script>

<template>
  <svg
    class="p-icon"
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path v-for="path in iconPaths" :key="path" :d="path" />
  </svg>
</template>
