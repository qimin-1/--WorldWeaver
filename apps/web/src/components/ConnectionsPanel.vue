<script setup lang="ts">
/**
 * Model API connection panel (§9, §23.1, §49.7).
 *
 * The material is write-only: it goes to the vault on save and is never included in a response.
 * Re-saving an existing slug rotates the secret; the provider and the tenant's default profile are
 * updated in the same request.
 */
import { computed, onMounted, ref } from 'vue';

import {
  ApiFailure,
  api,
  type ModelConnectionResult,
  type ModelProfileView,
  type ModelProviderView,
} from '../api.js';
import { humanError, label } from '../labels.js';
import { worldStore } from '../store.js';

const state = worldStore.state;
const providers = ref<ModelProviderView[]>([]);
const profiles = ref<ModelProfileView[]>([]);
const loading = ref(false);
const busy = ref(false);
const error = ref<string | null>(null);
const notice = ref<string | null>(null);

const slug = ref('');
const displayName = ref('');
const baseUrl = ref('');
const model = ref('');
const apiKey = ref('');
const maxSensitivity = ref('internal');

const canManage = computed(() => state.user?.role === 'owner');
const defaultProfile = computed(
  () => profiles.value.find((profile) => profile.slug === 'default') ?? null,
);
const primary = computed(() => {
  const value = defaultProfile.value?.config['primary'];
  if (typeof value !== 'object' || value === null) return null;
  const record = value as { provider_slug?: unknown; model?: unknown };
  return {
    providerSlug: typeof record.provider_slug === 'string' ? record.provider_slug : null,
    model: typeof record.model === 'string' ? record.model : null,
  };
});

function healthLabel(value: string): string {
  if (value === 'healthy') return '正常';
  if (value === 'degraded') return '降级';
  if (value === 'unhealthy') return '不可用';
  return '未检测';
}

function healthTone(value: string): string {
  if (value === 'healthy') return 'ok';
  if (value === 'degraded') return 'warn';
  if (value === 'unhealthy') return 'bad';
  return 'quiet';
}

async function load(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    const [providerResult, profileResult] = await Promise.all([
      api.modelProviders(),
      api.modelProfiles(),
    ]);
    providers.value = providerResult.providers;
    profiles.value = profileResult.profiles;
  } catch (err) {
    error.value =
      err instanceof ApiFailure ? humanError(err, '无法加载模型接入') : '无法加载模型接入';
  } finally {
    loading.value = false;
  }
}

function edit(provider: ModelProviderView): void {
  slug.value = provider.slug;
  displayName.value = provider.display_name;
  baseUrl.value = provider.base_url ?? '';
  model.value = provider.models[0] ?? '';
  apiKey.value = '';
  notice.value = null;
}

function reset(): void {
  slug.value = '';
  displayName.value = '';
  baseUrl.value = '';
  model.value = '';
  apiKey.value = '';
  maxSensitivity.value = 'internal';
  notice.value = null;
}

async function save(): Promise<void> {
  busy.value = true;
  error.value = null;
  notice.value = null;
  try {
    const result: ModelConnectionResult = await api.connectModelProvider({
      slug: slug.value.trim(),
      displayName: displayName.value.trim(),
      baseUrl: baseUrl.value.trim(),
      model: model.value.trim(),
      apiKey: apiKey.value,
      maxSensitivity: maxSensitivity.value,
    });
    notice.value = `已接入 ${result.provider.display_name}`;
    apiKey.value = '';
    await load();
  } catch (err) {
    error.value = err instanceof ApiFailure ? humanError(err, '接入失败') : '接入失败';
  } finally {
    busy.value = false;
  }
}

async function test(provider: ModelProviderView): Promise<void> {
  busy.value = true;
  error.value = null;
  notice.value = null;
  try {
    const result = await api.testModelProvider(provider.slug);
    notice.value = `${provider.display_name}：${healthLabel(result.health.state)}`;
    await load();
  } catch (err) {
    error.value = err instanceof ApiFailure ? humanError(err, '测试失败') : '测试失败';
  } finally {
    busy.value = false;
  }
}

async function disable(provider: ModelProviderView): Promise<void> {
  busy.value = true;
  error.value = null;
  notice.value = null;
  try {
    await api.disableModelProvider(provider.slug);
    notice.value = `已停用 ${provider.display_name}`;
    await load();
  } catch (err) {
    error.value = err instanceof ApiFailure ? humanError(err, '停用失败') : '停用失败';
  } finally {
    busy.value = false;
  }
}

onMounted(load);
</script>

<template>
  <div class="panel-body">
    <header class="head">
      <h2>模型接入</h2>
      <button class="ghost" @click="worldStore.toggleConnections()">关闭</button>
    </header>

    <p v-if="loading" class="dim empty">正在读取…</p>

    <section v-if="canManage" class="form">
      <label class="field">
        <span class="k">名称</span>
        <input v-model="displayName" type="text" maxlength="80" />
      </label>
      <label class="field">
        <span class="k">标识</span>
        <input v-model="slug" type="text" maxlength="48" placeholder="deepseek" />
      </label>
      <label class="field">
        <span class="k">Base URL</span>
        <input v-model="baseUrl" type="url" placeholder="https://api.example.com/v1" />
      </label>
      <label class="field">
        <span class="k">模型</span>
        <input v-model="model" type="text" maxlength="120" placeholder="deepseek-chat" />
      </label>
      <label class="field">
        <span class="k">API Key</span>
        <input v-model="apiKey" type="password" autocomplete="new-password" />
      </label>
      <label class="field">
        <span class="k">最高敏感度</span>
        <select v-model="maxSensitivity">
          <option value="public">public</option>
          <option value="internal">internal</option>
          <option value="private">private</option>
          <option value="sensitive">sensitive</option>
          <option value="secret">secret</option>
        </select>
      </label>
      <div class="actions span">
        <button
          class="primary"
          :disabled="
            busy ||
            slug.trim().length === 0 ||
            displayName.trim().length === 0 ||
            baseUrl.trim().length === 0 ||
            model.trim().length === 0 ||
            apiKey.length === 0
          "
          @click="save"
        >
          {{ busy ? '保存中…' : '保存接入' }}
        </button>
        <button class="ghost" :disabled="busy" @click="reset">清空</button>
      </div>
    </section>

    <p v-if="providers.length === 0 && !loading" class="dim empty">还没有模型接入。</p>

    <ul v-else class="rows">
      <li v-for="provider in providers" :key="provider.slug" class="row">
        <div class="row-main">
          <span class="row-title">{{ provider.display_name }}</span>
          <span class="row-sub mono">{{ provider.base_url ?? '—' }}</span>
          <span class="row-sub">{{ provider.models.join(', ') || '—' }}</span>
        </div>
        <span class="chip" :class="healthTone(provider.health)">
          {{ provider.enabled ? healthLabel(provider.health) : '已停用' }}
        </span>
        <div v-if="canManage" class="row-actions">
          <button class="ghost small" :disabled="busy" @click="test(provider)">测试</button>
          <button class="ghost small" :disabled="busy" @click="edit(provider)">轮换</button>
          <button
            v-if="provider.enabled"
            class="ghost small danger"
            :disabled="busy"
            @click="disable(provider)"
          >
            停用
          </button>
        </div>
      </li>
    </ul>

    <section v-if="defaultProfile" class="card inner">
      <div class="fact">
        <span class="k">默认路由</span>
        <span class="v mono">
          {{ primary?.providerSlug ?? '—' }} / {{ primary?.model ?? '—' }}
        </span>
      </div>
      <div class="fact">
        <span class="k">最高敏感度</span>
        <span class="v">{{ label(defaultProfile.max_sensitivity) }}</span>
      </div>
    </section>

    <p v-if="notice" class="notice" role="status">{{ notice }}</p>
    <p v-if="error" class="err" role="alert">{{ error }}</p>
  </div>
</template>

<style scoped>
.panel-body {
  padding: 16px;
  display: grid;
  gap: 14px;
}

.head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.head h2 {
  font-size: 16px;
}

.form {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 10px;
}

.field {
  display: grid;
  gap: 4px;
}

.k {
  font-size: 10.5px;
  text-transform: uppercase;
  letter-spacing: 0.07em;
  color: var(--text-faint);
}

.field input,
.field select {
  padding: 7px 9px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--bg-raised);
  color: var(--text);
}

.span {
  grid-column: 1 / -1;
}

.actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.rows {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 6px;
}

.row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 11px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--bg-raised);
  flex-wrap: wrap;
}

.row-main {
  display: grid;
  gap: 1px;
  min-width: 0;
  flex: 1;
}

.row-title {
  font-size: 12.5px;
}

.row-sub {
  font-size: 11px;
  overflow-wrap: anywhere;
}

.row-actions {
  display: flex;
  gap: 5px;
}

.small {
  padding: 4px 8px;
  font-size: 11px;
}

.danger {
  color: var(--danger);
}

.chip.ok {
  border-color: #24513c;
  color: var(--accent);
}

.chip.warn {
  border-color: #6b5320;
  color: var(--warn);
}

.chip.bad {
  border-color: #71222b;
  color: var(--danger);
}

.empty {
  font-size: 12.5px;
  padding: 8px 0;
}

.inner {
  padding: 12px 14px;
  display: grid;
  gap: 8px;
}

.fact {
  display: flex;
  gap: 10px;
  align-items: baseline;
}

.fact .k {
  min-width: 74px;
}

.v {
  font-size: 12.5px;
}

.notice {
  margin: 0;
  font-size: 12px;
  color: var(--accent);
}

.err {
  margin: 0;
  font-size: 12px;
  color: var(--danger);
}
</style>
