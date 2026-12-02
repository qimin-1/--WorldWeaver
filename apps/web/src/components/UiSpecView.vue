<script setup lang="ts">
/**
 * Renderer for a generated region's declarative UI (§35.11).
 *
 * This component is the entire "generated UI" runtime, and it is deliberately a `v-for` over a
 * closed set of node kinds. There is no `v-html`, no dynamic component resolution, no script slot:
 * a region that wants a widget the host does not have gets nothing rendered for it, which is the
 * safe failure. Declared buttons are shown disabled — their actions belong to the host, and wiring
 * one is a host change, not a region change.
 */
import type { UiNode, UiSpec } from '../api.js';
import { label } from '../labels.js';

defineProps<{ spec: UiSpec & { hideTitle?: boolean } }>();

const SEMANTIC_KINDS = [
  'status_card',
  'metric_chart',
  'task_list',
  'task_timeline',
  'agent_chat',
  'tool_lease_board',
  'artifact_list',
  'observation_feed',
  'memory_list',
  'approval_card',
  'provider_health',
  'region_designer',
];

function isKnown(node: UiNode): boolean {
  return (
    ['heading', 'text', 'stat', 'badge', 'list', 'table', 'link', 'button', 'section'].includes(
      node.kind,
    ) || SEMANTIC_KINDS.includes(node.kind)
  );
}
</script>

<template>
  <div class="generated">
    <h4 v-if="spec.hideTitle !== true" class="gen-title">{{ spec.title }}</h4>
    <template v-for="(node, index) in spec.nodes" :key="index">
      <template v-if="isKnown(node)">
        <h5 v-if="node.kind === 'heading'" class="gen-heading">{{ node.text }}</h5>

        <p v-else-if="node.kind === 'text'" class="gen-text">{{ node.text }}</p>

        <div v-else-if="node.kind === 'stat'" class="gen-stat">
          <span class="gen-k">{{ node.label }}</span>
          <span class="gen-v mono">{{ node.value }}</span>
        </div>

        <span
          v-else-if="node.kind === 'badge'"
          class="chip"
          :class="node.tone === 'bad' ? 'bad' : node.tone === 'warn' ? 'warn' : 'ok'"
        >
          {{ node.label }}
        </span>

        <ul v-else-if="node.kind === 'list'" class="gen-list">
          <li v-for="(item, itemIndex) in node.items ?? []" :key="itemIndex">{{ item }}</li>
        </ul>

        <table v-else-if="node.kind === 'table'" class="gen-table">
          <thead>
            <tr>
              <th v-for="(column, columnIndex) in node.columns ?? []" :key="columnIndex">
                {{ column }}
              </th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, rowIndex) in node.rows ?? []" :key="rowIndex">
              <td v-for="(cell, cellIndex) in row" :key="cellIndex">{{ cell }}</td>
            </tr>
          </tbody>
        </table>

        <a
          v-else-if="node.kind === 'link'"
          class="gen-link"
          :href="node.href"
          target="_blank"
          rel="noreferrer"
          >{{ node.label }}</a
        >

        <button
          v-else-if="node.kind === 'button'"
          class="ghost"
          disabled
          :title="`声明的动作：${label(node.action?.kind)}`"
        >
          {{ node.label }} <span class="faint">（{{ label(node.action?.kind) }}）</span>
        </button>

        <section v-else-if="node.kind === 'section'" class="gen-section">
          <h5 class="gen-heading">{{ node.title }}</h5>
          <UiSpecView
            v-if="node.children"
            :spec="{ title: '', nodes: node.children, hideTitle: true }"
          />
        </section>

        <section v-else class="gen-component">
          <header class="gen-component-head">
            <h5 class="gen-heading">{{ node.title }}</h5>
            <span class="chip">{{ label(node.kind) }}</span>
          </header>
          <p v-if="node.data_binding" class="faint gen-binding">
            数据：{{ node.data_binding.path }}
          </p>
          <p v-if="node.loading_state" class="faint">加载：{{ node.loading_state }}</p>
          <p v-if="node.empty_state" class="faint">空状态：{{ node.empty_state }}</p>
          <p v-if="node.error_state" class="faint">错误：{{ node.error_state }}</p>
          <p v-if="node.stale_state" class="faint">过期：{{ node.stale_state }}</p>
          <div v-if="node.actions && node.actions.length > 0" class="gen-actions">
            <button
              v-for="(action, actionIndex) in node.actions"
              :key="actionIndex"
              class="ghost"
              disabled
              :title="`声明的动作：${label(action.kind)}`"
            >
              {{ action.label ?? label(action.kind) }}
            </button>
          </div>
        </section>
      </template>
      <p v-else class="faint gen-unknown">不支持的节点类型「{{ node.kind }}」未渲染</p>
    </template>
  </div>
</template>

<style scoped>
.generated {
  display: grid;
  gap: 8px;
  padding: 10px 12px;
  border: 1px dashed var(--border-strong);
  border-radius: var(--radius-sm);
  background: var(--bg-sunken);
}

.gen-title {
  margin: 0;
  font-size: 13px;
}

.gen-heading {
  margin: 4px 0 0;
  font-size: 12.5px;
  color: var(--text-dim);
}

.gen-text {
  margin: 0;
  font-size: 12.5px;
}

.gen-stat {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  font-size: 12px;
}

.gen-k {
  color: var(--text-faint);
  text-transform: uppercase;
  font-size: 10.5px;
  letter-spacing: 0.07em;
}

.gen-v {
  color: var(--text);
}

.gen-list {
  margin: 0;
  padding-left: 16px;
  font-size: 12px;
  display: grid;
  gap: 2px;
}

.gen-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 11.5px;
}

.gen-table th,
.gen-table td {
  text-align: left;
  padding: 3px 6px;
  border-bottom: 1px solid var(--border);
}

.gen-table th {
  color: var(--text-faint);
  font-weight: 500;
}

.gen-link {
  font-size: 12px;
  color: var(--info);
}

.gen-section {
  display: grid;
  gap: 6px;
}

.gen-component {
  display: grid;
  gap: 4px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
}

.gen-component-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.gen-binding {
  font-size: 10.5px;
  font-family: var(--mono);
}

.gen-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding-top: 2px;
}

.gen-unknown {
  font-size: 11.5px;
}

.chip.ok {
  border-color: #24513c;
  color: var(--accent);
}

/* A chip is a label, not a row: in the grid it must hug its text. */
.generated .chip {
  justify-self: start;
}

.chip.warn {
  border-color: #6b5320;
  color: var(--warn);
}

.chip.bad {
  border-color: #71222b;
  color: var(--danger);
}
</style>
