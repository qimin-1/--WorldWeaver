<script setup lang="ts">
/**
 * Approval centre (§29.3, §39.4).
 *
 * The preview shown here is the whole point: a user must see the parameters, the risk and the
 * expiry before deciding. The button carries the proposal hash so a decision cannot be applied to a
 * proposal the user did not see (§4.6). Sensitive values arrive already masked from the server —
 * the UI does not do the masking (§24.2).
 */
import { onMounted, ref, watch } from 'vue';

import { ApiFailure, api, type ApprovalDetail } from '../api.js';
import { fieldLabel, humanError, riskLabel } from '../labels.js';
import { worldStore } from '../store.js';

const state = worldStore.state;
const approvals = ref<ApprovalDetail[]>([]);
const error = ref<string | null>(null);
const busy = ref<string | null>(null);

async function load(): Promise<void> {
  error.value = null;
  try {
    approvals.value = (await api.approvals()).approvals;
  } catch (err) {
    error.value =
      err instanceof ApiFailure ? humanError(err, '无法加载审批列表') : '无法加载审批列表';
  }
}

async function decide(approval: ApprovalDetail, decision: 'approve' | 'reject'): Promise<void> {
  busy.value = approval.approval_id;
  error.value = null;
  try {
    // The list is only a summary. Re-read the authoritative preview immediately before
    // deciding; a changed hash requires a fresh review instead of approving stale content.
    const fresh = (await api.approval(approval.approval_id)).approval;
    if (fresh.proposal_hash !== approval.proposal_hash) {
      const index = approvals.value.findIndex((item) => item.approval_id === approval.approval_id);
      if (index >= 0) approvals.value[index] = fresh;
      throw new ApiFailure(409, {
        code: 'APPROVAL_STALE',
        message: '预览已变化，请重新核对后再决定',
        retryable: false,
      });
    }
    if (secondsLeft(fresh.expires_at) <= 0 || fresh.status !== 'awaiting_user') {
      await load();
      throw new ApiFailure(409, {
        code: 'APPROVAL_STALE',
        message: '该审批已过期或已处理',
        retryable: false,
      });
    }
    await api.decide(fresh.approval_id, decision, fresh.proposal_hash);
    await load();
    await worldStore.refresh();
  } catch (err) {
    error.value =
      err instanceof ApiFailure ? humanError(err, '审批决定未被接受') : '审批决定未被接受';
  } finally {
    busy.value = null;
  }
}

function riskTone(risk: string): string {
  if (risk === 'R3' || risk === 'R4') return 'bad';
  if (risk === 'R2') return 'warn';
  return 'neutral';
}

function secondsLeft(expiresAt: string): number {
  return Math.max(0, Math.round((new Date(expiresAt).getTime() - Date.now()) / 1000));
}

onMounted(load);
watch(() => state.view?.as_of_sequence, load);
</script>

<template>
  <div class="panel-body">
    <header class="head">
      <div>
        <h2>审批中心</h2>
        <p class="dim" style="font-size: 12px; margin: 2px 0 0">
          高风险操作会停在这里。批准即绑定当前看到的预览内容。
        </p>
      </div>
      <button class="ghost" @click="worldStore.toggleApprovals()">关闭</button>
    </header>

    <p v-if="approvals.length === 0" class="dim empty">当前没有待你处理的审批。</p>

    <article v-for="approval in approvals" :key="approval.approval_id" class="approval">
      <div class="approval-head">
        <span class="chip" :class="riskTone(approval.risk)">{{ riskLabel(approval.risk) }}</span>
        <span class="mono cap">{{ approval.capability }}</span>
        <span class="faint mono left">剩余 {{ secondsLeft(approval.expires_at) }} 秒</span>
      </div>

      <dl class="preview">
        <template v-for="(value, key) in approval.preview" :key="key">
          <dt>{{ fieldLabel(key) }}</dt>
          <dd class="mono">{{ value === null ? '—' : String(value) }}</dd>
        </template>
      </dl>

      <p class="hash faint mono">提案 {{ approval.proposal_hash.slice(0, 18) }}…</p>

      <div class="actions">
        <button
          class="primary"
          :disabled="busy === approval.approval_id || secondsLeft(approval.expires_at) <= 0"
          @click="decide(approval, 'approve')"
        >
          批准此提案
        </button>
        <button
          class="danger"
          :disabled="busy === approval.approval_id || secondsLeft(approval.expires_at) <= 0"
          @click="decide(approval, 'reject')"
        >
          拒绝
        </button>
      </div>
    </article>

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

.empty {
  font-size: 13px;
}

.approval {
  padding: 14px;
  border-radius: var(--radius);
  border: 1px solid var(--border);
  background: var(--bg-raised);
  display: grid;
  gap: 10px;
}

.approval-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.cap {
  font-size: 11.5px;
  color: var(--text);
}

.left {
  margin-left: auto;
  font-size: 11px;
}

.preview {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 4px 14px;
  margin: 0;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: var(--bg-sunken);
  border: 1px solid var(--border);
}

.preview dt {
  font-size: 11px;
  color: var(--text-faint);
  text-transform: uppercase;
  letter-spacing: 0.06em;
}

.preview dd {
  margin: 0;
  font-size: 12.5px;
}

.hash {
  margin: 0;
  font-size: 10.5px;
}

.actions {
  display: flex;
  gap: 8px;
}

.chip.bad {
  color: var(--danger);
  border-color: #71222b;
}
.chip.warn {
  color: var(--warn);
  border-color: #6b5320;
}

.err {
  margin: 0;
  font-size: 12px;
  color: var(--danger);
}
</style>
