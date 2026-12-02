<script setup lang="ts">
/**
 * Production top bar.
 *
 * The hierarchy and visual treatment were approved in the 2.5D prototype; the implementation is
 * shared with `prototype.html` so the design archive cannot drift from the product. All counters,
 * the stop control and panel switches call the real store/API.
 */
import PrototypeTopBar from '../prototype/PrototypeTopBar.vue';

defineEmits<{ fit: [] }>();
</script>

<template>
  <PrototypeTopBar @fit="$emit('fit')" />
</template>
