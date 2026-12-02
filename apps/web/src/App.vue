<script setup lang="ts">
/**
 * Production shell.
 *
 * The 2.5D stage was approved from the design prototype; the shell now points at that scene and
 * keeps the original store/API/WebSocket/permission/stop logic. The prototype entry remains only
 * as a design archive (`prototype.html`).
 */
import PrototypeApp from './prototype/PrototypeApp.vue';
</script>

<template>
  <PrototypeApp />
</template>
