<script setup lang="ts">
import type { InlineSpan } from '../message-format';

defineProps<{ spans: readonly InlineSpan[] }>();
</script>

<template>
  <template v-for="(span, index) in spans" :key="index">
    <code v-if="span.code">{{ span.text }}</code>
    <strong v-else-if="span.bold">{{ span.text }}</strong>
    <a v-else-if="span.href" :href="span.href" target="_blank" rel="noreferrer noopener">{{
      span.text
    }}</a>
    <template v-else>{{ span.text }}</template>
  </template>
</template>
