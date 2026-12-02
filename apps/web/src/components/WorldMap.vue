<script setup lang="ts">
/**
 * Production world map.
 *
 * The 2.5D scene is the approved replacement for the old card/dot map. This wrapper keeps the
 * component's public camera methods stable for the top bar while sharing the renderer with the
 * design archive.
 */
import { ref } from 'vue';

import WorldScene from '../prototype/WorldScene.vue';

const scene = ref<InstanceType<typeof WorldScene> | null>(null);

defineExpose({
  fitView: () => scene.value?.fitView(),
  zoomIn: () => scene.value?.zoomIn(),
  zoomOut: () => scene.value?.zoomOut(),
});
</script>

<template>
  <WorldScene ref="scene" />
</template>
