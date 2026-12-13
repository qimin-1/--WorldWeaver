<script setup lang="ts">
/**
 * Renders one message body.
 *
 * The parser returns structured blocks; every span is printed as text, so raw HTML in a message
 * stays visible text instead of becoming markup.
 */
import { computed } from 'vue';

import { parseMessage } from '../message-format';
import MessageSpans from './MessageSpans.vue';

const props = defineProps<{ text: string }>();

const blocks = computed(() => parseMessage(props.text.length > 0 ? props.text : '—'));
</script>

<template>
  <div class="chat-body">
    <template v-for="(block, index) in blocks" :key="index">
      <p v-if="block.kind === 'paragraph'">
        <template v-for="(line, lineIndex) in block.lines" :key="lineIndex">
          <br v-if="lineIndex > 0" />
          <MessageSpans :spans="line" />
        </template>
      </p>

      <h4 v-else-if="block.kind === 'heading'" class="chat-heading">
        <MessageSpans :spans="block.spans" />
      </h4>

      <ol v-else-if="block.kind === 'list' && block.ordered">
        <li v-for="(item, itemIndex) in block.items" :key="itemIndex">
          <MessageSpans :spans="item" />
        </li>
      </ol>

      <ul v-else-if="block.kind === 'list'">
        <li v-for="(item, itemIndex) in block.items" :key="itemIndex">
          <MessageSpans :spans="item" />
        </li>
      </ul>

      <pre v-else-if="block.kind === 'code'" class="chat-code"><code>{{ block.text }}</code></pre>

      <div v-else-if="block.kind === 'table'" class="chat-table">
        <table>
          <thead>
            <tr>
              <th v-for="(cell, cellIndex) in block.header" :key="cellIndex">
                <MessageSpans :spans="cell" />
              </th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, rowIndex) in block.rows" :key="rowIndex">
              <td v-for="(cell, cellIndex) in row" :key="cellIndex">
                <MessageSpans :spans="cell" />
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <blockquote v-else-if="block.kind === 'quote'">
        <MessageSpans :spans="block.spans" />
      </blockquote>
    </template>
  </div>
</template>

<style scoped>
.chat-body {
  min-width: 0;
}

.chat-body p {
  margin: 0 0 6px;
  line-height: 1.7;
}
.chat-body p:last-child {
  margin-bottom: 0;
}

.chat-heading {
  margin: 8px 0 4px;
  font-size: var(--t-13);
  font-weight: 650;
  line-height: 1.4;
  color: var(--ink-1);
}
.chat-body > .chat-heading:first-child {
  margin-top: 0;
}

.chat-body ul,
.chat-body ol {
  margin: 4px 0 6px;
  padding-left: 18px;
}
.chat-body li {
  margin: 2px 0;
  line-height: 1.65;
}
.chat-body li::marker {
  color: var(--ink-4);
}

.chat-body code {
  font-family: var(--font-mono);
  font-size: 0.9em;
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--bg-3);
  color: var(--ink-1);
}
.chat-body strong {
  font-weight: 650;
  color: var(--ink-1);
}
.chat-body a {
  color: var(--teal);
  text-decoration: none;
  border-bottom: 1px solid var(--teal-line);
}
.chat-body a:hover {
  border-bottom-color: var(--teal);
}

.chat-code {
  margin: 6px 0;
  padding: 9px 11px;
  border-radius: var(--r-1);
  border: 1px solid var(--line-1);
  background: var(--bg-3);
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.55;
  overflow-x: auto;
}
.chat-code code {
  padding: 0;
  background: transparent;
  font-size: inherit;
}

.chat-table {
  margin: 6px 0;
  border: 1px solid var(--line-1);
  border-radius: var(--r-1);
  overflow-x: auto;
  background: var(--bg-1);
}
.chat-table table {
  width: max-content;
  min-width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
.chat-table th,
.chat-table td {
  padding: 5px 9px;
  border-bottom: 1px solid var(--line-1);
  text-align: left;
  vertical-align: top;
  line-height: 1.5;
}
.chat-table td {
  max-width: 320px;
  overflow-wrap: anywhere;
}
.chat-table tr:last-child td {
  border-bottom: none;
}
.chat-table th {
  color: var(--ink-3);
  font-weight: 600;
  background: var(--bg-3);
  white-space: nowrap;
}
.chat-table td:first-child {
  color: var(--ink-2);
  white-space: nowrap;
}
.chat-table code {
  white-space: nowrap;
}

.chat-body blockquote {
  margin: 6px 0;
  padding: 2px 10px;
  border-left: 2px solid var(--teal-line);
  color: var(--ink-2);
}
</style>
