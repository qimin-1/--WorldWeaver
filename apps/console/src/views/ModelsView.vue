<script setup lang="ts">
import { ref } from 'vue';
import { Plug, KeyRound, Activity, PowerOff, Plus } from 'lucide-vue-next';

import type { ModelProfileView } from '../api';
import { store } from '../store';
import { dateTime, label } from '../labels';

const s = store.state;

const form = ref({
  slug: '',
  displayName: '',
  baseUrl: '',
  model: '',
  apiKey: '',
  maxSensitivity: 'internal',
});
const busy = ref(false);
const showForm = ref(false);

/**
 * The models each connected provider serves.
 *
 * A profile can only route to a model its provider declared, so the picker is built from what was
 * recorded rather than from free text. That is the difference between "four models are registered"
 * and "four models are usable".
 */
function modelsOf(providerSlug: string): readonly string[] {
  return s.providers.find((provider) => provider.slug === providerSlug)?.models ?? [];
}

/** Which provider and model a profile currently routes to. */
function primaryOf(profile: ModelProfileView): { provider_slug: string; model: string } {
  const primary = (profile.config as { primary?: { provider_slug?: unknown; model?: unknown } })
    .primary;
  return {
    provider_slug: typeof primary?.provider_slug === 'string' ? primary.provider_slug : '',
    model: typeof primary?.model === 'string' ? primary.model : '',
  };
}

const PRESETS = [
  { slug: 'openai', name: 'OpenAI', base: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  {
    slug: 'deepseek',
    name: 'DeepSeek',
    base: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
  },
  {
    slug: 'moonshot',
    name: 'Moonshot',
    base: 'https://api.moonshot.cn/v1',
    model: 'moonshot-v1-8k',
  },
  {
    slug: 'zhipu',
    name: '智谱',
    base: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4-flash',
  },
  {
    slug: 'qwen',
    name: '通义千问',
    base: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus',
  },
];

function applyPreset(preset: { slug: string; name: string; base: string; model: string }): void {
  form.value.slug = preset.slug;
  form.value.displayName = preset.name;
  form.value.baseUrl = preset.base;
  form.value.model = preset.model;
}

const valid = (): boolean =>
  form.value.slug.trim().length > 0 &&
  form.value.displayName.trim().length > 0 &&
  form.value.baseUrl.trim().length > 0 &&
  form.value.model.trim().length > 0 &&
  form.value.apiKey.length > 0;

async function submit(): Promise<void> {
  if (busy.value || !valid()) return;
  busy.value = true;
  const ok = await store.connectProvider({
    slug: form.value.slug.trim(),
    displayName: form.value.displayName.trim(),
    baseUrl: form.value.baseUrl.trim(),
    model: form.value.model.trim(),
    apiKey: form.value.apiKey,
    maxSensitivity: form.value.maxSensitivity,
  });
  busy.value = false;
  if (ok) {
    form.value.apiKey = '';
    showForm.value = false;
  }
}
</script>

<template>
  <div class="page">
    <header class="page__head">
      <div>
        <h1>接入</h1>
        <p>密钥只写入加密保险柜，响应不回显；保存后下一次对话即生效，无需重启</p>
      </div>
      <button class="btn btn-primary" type="button" @click="showForm = !showForm">
        <Plus :size="14" /><span>{{ showForm ? '收起' : '接入提供方' }}</span>
      </button>
    </header>

    <section v-if="showForm" class="panel">
      <div class="panel-head">
        <h2>新提供方</h2>
        <div class="presets">
          <button
            v-for="preset in PRESETS"
            :key="preset.slug"
            class="btn btn-sm btn-ghost"
            type="button"
            @click="applyPreset(preset)"
          >
            {{ preset.name }}
          </button>
        </div>
      </div>
      <form class="form" @submit.prevent="submit">
        <div class="field">
          <label for="p-slug">标识</label>
          <input
            id="p-slug"
            v-model="form.slug"
            class="input mono"
            placeholder="openai"
            spellcheck="false"
          />
        </div>
        <div class="field">
          <label for="p-name">显示名</label>
          <input id="p-name" v-model="form.displayName" class="input" placeholder="OpenAI" />
        </div>
        <div class="field field--wide">
          <label for="p-base">接口地址</label>
          <input
            id="p-base"
            v-model="form.baseUrl"
            class="input mono"
            placeholder="https://api.openai.com/v1"
            spellcheck="false"
          />
        </div>
        <div class="field">
          <label for="p-model">模型</label>
          <input
            id="p-model"
            v-model="form.model"
            class="input mono"
            placeholder="gpt-4o-mini"
            spellcheck="false"
          />
        </div>
        <div class="field">
          <label for="p-sens">最高敏感度</label>
          <select id="p-sens" v-model="form.maxSensitivity" class="select">
            <option value="public">公开</option>
            <option value="internal">内部</option>
            <option value="private">私有</option>
            <option value="sensitive">敏感</option>
          </select>
        </div>
        <div class="field field--wide">
          <label for="p-key">密钥</label>
          <input
            id="p-key"
            v-model="form.apiKey"
            class="input mono"
            type="password"
            placeholder="sk-…"
            autocomplete="off"
          />
        </div>
        <div class="form__foot">
          <button class="btn btn-ghost" type="button" @click="showForm = false">取消</button>
          <button class="btn btn-primary" type="submit" :disabled="!valid() || busy">
            <KeyRound :size="14" /><span>{{ busy ? '保存中…' : '保存并接入' }}</span>
          </button>
        </div>
      </form>
    </section>

    <section class="panel">
      <div class="panel-head">
        <h2>提供方</h2>
        <span class="chip">{{ s.providers.length }}</span>
      </div>
      <div v-if="s.providers.length === 0" class="empty">
        <Plug :size="26" />
        <p>还没有接入任何模型提供方</p>
      </div>
      <div v-else class="table">
        <div class="table__row table__row--head">
          <span>提供方</span>
          <span>模型</span>
          <span>健康</span>
          <span>启用</span>
          <span class="table__end">操作</span>
        </div>
        <div v-for="p in s.providers" :key="p.id" class="table__row">
          <span class="cell-name truncate">
            {{ p.display_name }}
            <small class="mono">{{ p.slug }}</small>
          </span>
          <span class="mono truncate">{{ p.models.join(', ') || '—' }}</span>
          <span>
            <span class="chip" :class="p.health === 'healthy' ? 'chip-teal' : 'chip-amber'">
              <span class="dot" />{{ p.health }}
            </span>
          </span>
          <span>
            <span class="chip" :class="p.enabled ? 'chip-teal' : 'chip-rose'">
              {{ p.enabled ? '启用' : '停用' }}
            </span>
          </span>
          <span class="table__end">
            <button class="btn btn-sm btn-ghost" type="button" @click="store.testProvider(p.slug)">
              <Activity :size="13" /><span>探测</span>
            </button>
            <button
              class="btn btn-sm btn-ghost"
              type="button"
              :disabled="!p.enabled"
              @click="store.disableProvider(p.slug)"
            >
              <PowerOff :size="13" /><span>停用</span>
            </button>
          </span>
        </div>
      </div>
    </section>

    <section class="panel">
      <div class="panel-head">
        <h2>路由档案</h2>
        <span class="chip">{{ s.profiles.length }}</span>
      </div>
      <div v-if="s.profiles.length === 0" class="empty">
        <p>接入提供方后会自动生成 default 档案</p>
      </div>
      <div v-else class="table">
        <div v-for="profile in s.profiles" :key="profile.id" class="table__row table__row--two">
          <span class="cell-name truncate">
            {{ profile.display_name }}
            <small class="mono">{{ profile.slug }}</small>
          </span>
          <span class="route">
            <select
              class="select"
              :value="primaryOf(profile).model"
              :disabled="modelsOf(primaryOf(profile).provider_slug).length === 0"
              @change="
                store.switchProfileModel(
                  profile.slug,
                  primaryOf(profile).provider_slug,
                  ($event.target as HTMLSelectElement).value,
                )
              "
            >
              <option
                v-for="model in modelsOf(primaryOf(profile).provider_slug)"
                :key="model"
                :value="model"
              >
                {{ model }}
              </option>
            </select>
            <span class="chip">{{ label.sensitivity(profile.max_sensitivity) }}</span>
          </span>
        </div>
      </div>
    </section>

    <section class="panel">
      <div class="panel-head">
        <h2>保险柜</h2>
        <span class="chip">{{ s.secrets.length }}</span>
      </div>
      <div v-if="s.secrets.length === 0" class="empty">
        <KeyRound :size="26" />
        <p>保险柜里没有密钥</p>
      </div>
      <div v-else class="table">
        <div class="table__row table__row--head">
          <span>名称</span>
          <span>类型</span>
          <span>范围</span>
          <span>轮换</span>
          <span>状态</span>
        </div>
        <div v-for="secret in s.secrets" :key="secret.secret_id" class="table__row">
          <span class="cell-name truncate">{{ secret.name }}</span>
          <span class="mono">{{ secret.provider_kind }}</span>
          <span class="mono truncate">{{ secret.scopes.join(', ') || '—' }}</span>
          <span class="mono">{{ dateTime(secret.rotated_at) }}</span>
          <span>
            <span class="chip" :class="secret.revoked_at === null ? 'chip-teal' : 'chip-rose'">
              {{ secret.revoked_at === null ? '有效' : '已撤销' }}
            </span>
          </span>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.page {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: var(--s-6) var(--s-8) var(--s-10);
  display: flex;
  flex-direction: column;
  gap: var(--s-5);
}

.page__head {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: var(--s-4);
}
.page__head h1 {
  font-size: var(--t-28);
  font-weight: 680;
  letter-spacing: -0.02em;
}
.page__head p {
  margin-top: 2px;
  font-size: var(--t-13);
  color: var(--ink-3);
}

.presets {
  display: flex;
  gap: 2px;
}

/* The routing row: a model picker plus the profile's sensitivity. */
.route {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  justify-content: flex-end;
}
.route .select {
  max-width: 220px;
}

.form {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: var(--s-4);
  padding: var(--s-5);
}
.field--wide {
  grid-column: 1 / -1;
}
.form__foot {
  grid-column: 1 / -1;
  display: flex;
  justify-content: flex-end;
  gap: var(--s-2);
  padding-top: var(--s-2);
}

.table {
  display: flex;
  flex-direction: column;
}
.table__row {
  display: grid;
  grid-template-columns: 1.6fr 1.4fr 0.8fr 0.7fr 1.4fr;
  gap: var(--s-4);
  align-items: center;
  padding: var(--s-3) var(--s-5);
  border-bottom: 1px solid var(--line-1);
  font-size: var(--t-13);
  color: var(--ink-2);
}
.table__row:last-child {
  border-bottom: 0;
}
.table__row--two {
  grid-template-columns: 1fr auto;
}
.table__row--head {
  font-size: var(--t-11);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--ink-4);
  font-weight: 600;
}
.table__end {
  display: flex;
  justify-content: flex-end;
  gap: 2px;
}

.cell-name {
  display: flex;
  align-items: baseline;
  gap: var(--s-2);
  color: var(--ink-1);
  font-weight: 550;
}
.cell-name small {
  font-size: var(--t-11);
  color: var(--ink-4);
  font-weight: 400;
}

@media (max-width: 900px) {
  .page {
    padding: var(--s-4);
  }
  .form {
    grid-template-columns: 1fr;
  }
  .table__row {
    grid-template-columns: 1fr auto;
  }
  .table__row--head {
    display: none;
  }
  .table__row > span:nth-child(n + 3) {
    display: none;
  }
  /* The model picker is the point of the row on a phone: keep it, drop the sensitivity chip. */
  .table__row--two > .route {
    display: flex;
  }
}
</style>
