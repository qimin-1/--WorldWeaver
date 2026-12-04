<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';

import { ApiFailure, api, type ReplicaSpecView } from '../api.js';
import { humanError, label } from '../labels.js';
import { worldStore } from '../store.js';

const state = worldStore.state;
const specs = ref<ReplicaSpecView[]>([]);
const name = ref('小型文本短标识兼容提供方');
const busy = ref(false);
const error = ref<string | null>(null);
const notice = ref<string | null>(null);
const canOperate = computed(() => state.user?.role === 'owner' || state.user?.role === 'operator');
const isOwner = computed(() => state.user?.role === 'owner');

async function guard(action: () => Promise<void>): Promise<void> {
  busy.value = true;
  error.value = null;
  try {
    await action();
  } catch (err) {
    error.value = err instanceof ApiFailure ? humanError(err, '操作失败') : '操作失败';
  } finally {
    busy.value = false;
  }
}

async function load(): Promise<void> {
  specs.value = (await api.replicaSpecs()).specs;
}

async function create(): Promise<void> {
  await guard(async () => {
    await api.createReplicaSample({ name: name.value });
    notice.value = '复刻范围已冻结。';
    await load();
  });
}

async function stage(
  spec: ReplicaSpecView,
  next: 'review' | 'sandbox' | 'compare' | 'verify' | 'approve',
): Promise<void> {
  await guard(async () => {
    await api.replicaStage(spec.spec_id, next);
    notice.value = `${spec.name}：${label(next)}完成。`;
    await load();
  });
}

async function canary(spec: ReplicaSpecView): Promise<void> {
  await guard(async () => {
    await api.canaryReplica(spec.spec_id, 10);
    notice.value = `${spec.name}：10% 灰度已记录，原提供方保留。`;
    await load();
  });
}

async function rollback(spec: ReplicaSpecView): Promise<void> {
  if (!window.confirm(`回滚 ${spec.name} 并恢复原提供方路由？`)) return;
  await guard(async () => {
    await api.rollbackReplica(spec.spec_id, 'operator requested rollback from replica console');
    notice.value = `${spec.name}：已回滚。`;
    await load();
  });
}

onMounted(() => void guard(load));
</script>

<template>
  <div class="stack">
    <div class="card inner">
      <div class="line">
        <strong>text.slug.v1</strong>
        <span class="chip mono">低风险 · 无外部副作用</span>
      </div>
      <p class="small dim">公开行为契约 · 输入 ≤4096 字符 · 输出 ≤64 字符 · 1 秒上限</p>
      <div class="actions">
        <input v-model="name" aria-label="复刻名称" maxlength="80" />
        <button class="primary" :disabled="busy || !canOperate" @click="create">冻结范围</button>
      </div>
      <p v-if="!canOperate" class="faint small">
        创建需要操作员权限；批准、灰度和回滚需要所有者权限。
      </p>
    </div>

    <p v-if="error" class="message error">{{ error }}</p>
    <p v-if="notice" class="message ok">{{ notice }}</p>

    <article v-for="spec in specs" :key="spec.spec_id" class="card inner">
      <div class="line">
        <strong>{{ spec.name }}</strong>
        <span class="chip" :class="spec.status === 'rolled_back' ? 'bad' : 'ok'">{{
          label(spec.status)
        }}</span>
        <span class="chip mono">{{ spec.canary_percent }}%</span>
      </div>
      <p class="small">{{ spec.spec.goal }}</p>
      <dl class="facts">
        <div class="fact">
          <span class="k">能力</span><span class="v mono">{{ spec.capability }}</span>
        </div>
        <div class="fact">
          <span class="k">范围哈希</span
          ><span class="v mono">{{ spec.spec_hash.slice(0, 18) }}…</span>
        </div>
        <div class="fact">
          <span class="k">数据边界</span><span class="v">{{ spec.spec.data_boundary }}</span>
        </div>
        <div class="fact">
          <span class="k">许可证</span
          ><span class="v">{{ label(spec.spec.license_review.decision) }}</span>
        </div>
      </dl>
      <ul class="entries small">
        <li v-for="item in spec.spec.necessity_evidence" :key="item.candidate">
          {{ item.candidate }}：{{ item.failure }}（{{ item.evidence }}）
        </li>
      </ul>
      <div class="actions">
        <button
          v-if="spec.status === 'draft'"
          class="primary"
          :disabled="busy || !canOperate"
          @click="stage(spec, 'review')"
        >
          安全审查
        </button>
        <button
          v-if="spec.status === 'reviewed'"
          class="primary"
          :disabled="busy || !canOperate"
          @click="stage(spec, 'sandbox')"
        >
          隔离生成
        </button>
        <button
          v-if="spec.status === 'sandboxed'"
          class="primary"
          :disabled="busy || !canOperate"
          @click="stage(spec, 'compare')"
        >
          双向契约
        </button>
        <button
          v-if="spec.status === 'compared'"
          class="primary"
          :disabled="busy || !canOperate"
          @click="stage(spec, 'verify')"
        >
          独立核验
        </button>
        <button
          v-if="spec.status === 'verified'"
          class="primary"
          :disabled="busy || !isOwner"
          @click="stage(spec, 'approve')"
        >
          用户批准
        </button>
        <button
          v-if="spec.status === 'approved'"
          class="primary"
          :disabled="busy || !isOwner"
          @click="canary(spec)"
        >
          10% 灰度
        </button>
        <button
          v-if="spec.status === 'canary'"
          class="danger"
          :disabled="busy || !isOwner"
          @click="rollback(spec)"
        >
          回滚
        </button>
      </div>
    </article>
  </div>
</template>
