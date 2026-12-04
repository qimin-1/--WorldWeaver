<script setup lang="ts">
import { ref } from 'vue';
import { ShieldCheck, Check, X, Clock } from 'lucide-vue-next';

import { store } from '../store';
import { capabilityPhrase, dateTime, label, shortId } from '../labels';

const s = store.state;
const busyId = ref<string | null>(null);

async function decide(id: string, decision: 'approve' | 'reject', hash: string): Promise<void> {
  if (busyId.value !== null) return;
  busyId.value = id;
  await store.decide(id, decision, hash);
  busyId.value = null;
}
</script>

<template>
  <div class="page">
    <header class="page__head">
      <div>
        <h1>审批</h1>
        <p>决定必须引用你看到的这份提案；服务端会按哈希校验</p>
      </div>
      <span
        class="chip"
        :class="store.counts.value.pending_approvals > 0 ? 'chip-amber' : 'chip-teal'"
      >
        <span class="dot" />{{ store.counts.value.pending_approvals }} 待决
      </span>
    </header>

    <div v-if="s.approvals.length === 0" class="panel">
      <div class="empty">
        <ShieldCheck :size="26" />
        <p>当前没有待审批的提案</p>
      </div>
    </div>

    <div v-else class="list">
      <article v-for="item in s.approvals" :key="item.approval_id" class="card">
        <header class="card__head">
          <div>
            <h2>{{ capabilityPhrase(item.capability) }}</h2>
            <p class="mono">{{ item.capability }}</p>
          </div>
          <div class="card__chips">
            <span
              class="chip"
              :class="item.risk === 'R3' || item.risk === 'R4' ? 'chip-rose' : 'chip-amber'"
            >
              {{ label.risk(item.risk) }}
            </span>
            <span class="chip"> <Clock :size="11" />到期 {{ dateTime(item.expires_at) }} </span>
          </div>
        </header>

        <dl class="kv">
          <dt>提案哈希</dt>
          <dd class="mono">{{ shortId(item.proposal_hash, 12) }}</dd>
        </dl>
        <dl class="kv">
          <dt>任务</dt>
          <dd class="mono">{{ shortId(item.task_id) }}</dd>
        </dl>
        <dl class="kv">
          <dt>状态</dt>
          <dd>{{ item.status }}</dd>
        </dl>

        <pre v-if="Object.keys(item.preview).length > 0" class="preview">{{
          JSON.stringify(item.preview, null, 2)
        }}</pre>

        <footer class="card__foot">
          <button
            class="btn btn-sm btn-danger"
            type="button"
            :disabled="busyId !== null || item.status !== 'pending'"
            @click="decide(item.approval_id, 'reject', item.proposal_hash)"
          >
            <X :size="13" /><span>拒绝</span>
          </button>
          <button
            class="btn btn-sm btn-primary"
            type="button"
            :disabled="busyId !== null || item.status !== 'pending'"
            @click="decide(item.approval_id, 'approve', item.proposal_hash)"
          >
            <Check :size="13" /><span>批准</span>
          </button>
        </footer>
      </article>
    </div>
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

.list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(380px, 1fr));
  gap: var(--s-4);
}

.card {
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
  padding: var(--s-5);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
  border-radius: var(--r-3);
}
.card__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--s-3);
}
.card__head h2 {
  font-size: var(--t-16);
  font-weight: 620;
  text-transform: capitalize;
}
.card__head p {
  font-size: var(--t-11);
  color: var(--ink-4);
}
.card__chips {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 5px;
  flex: none;
}

.preview {
  margin: 0;
  padding: var(--s-3);
  border-radius: var(--r-2);
  background: var(--bg-0);
  border: 1px solid var(--line-1);
  font-family: var(--font-mono);
  font-size: var(--t-11);
  color: var(--ink-2);
  max-height: 180px;
  overflow: auto;
}

.card__foot {
  display: flex;
  justify-content: flex-end;
  gap: var(--s-2);
  padding-top: var(--s-2);
  border-top: 1px dashed var(--line-1);
}

@media (max-width: 760px) {
  .page {
    padding: var(--s-4);
  }
  .list {
    grid-template-columns: 1fr;
  }
}
</style>
