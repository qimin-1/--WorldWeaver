<script setup lang="ts">
/**
 * The inspector.
 *
 * One drawer, three subjects. It only reads what the server returned for the selected id — a task
 * timeline is the server's event list, not a client-side reconstruction.
 */
import { computed, ref } from 'vue';
import {
  X,
  Send,
  Pause,
  Play,
  Ban,
  RotateCcw,
  Cpu,
  Smartphone,
  Boxes,
  Clock,
  ArrowUpRight,
} from 'lucide-vue-next';

import { store } from '../store';
import type { VerificationCheckView } from '../api';
import {
  ago,
  capabilityPhrase,
  dateTime,
  duration,
  label,
  money,
  shortId,
  verdictOf,
  verdictText,
  verdictTone,
} from '../labels';
import ChatThread from './ChatThread.vue';

const s = store.state;
const draft = ref('');
const sending = ref(false);

const region = computed(() =>
  s.selectedRegionId === null ? null : (store.regionById.value.get(s.selectedRegionId) ?? null),
);
const agent = computed(() =>
  s.selectedAgentId === null ? null : (store.agentById.value.get(s.selectedAgentId) ?? null),
);
const task = computed(() =>
  s.selectedTaskId === null ? null : (store.taskById.value.get(s.selectedTaskId) ?? null),
);

const open = computed(() => region.value !== null || agent.value !== null || task.value !== null);

const template = computed(() => {
  if (region.value === null) return null;
  return store.templateById.value.get(region.value.slug) ?? null;
});

const peopleHere = computed(() => {
  if (region.value === null) return [];
  return store.agentsByRegion.value.get(region.value.region_id) ?? [];
});

const agentTask = computed(() => {
  const id = agent.value?.task_id ?? s.agentDetail?.agent.current_task_id ?? null;
  if (id === null) return null;
  return store.taskById.value.get(id) ?? null;
});

function kindIcon(kind: string): unknown {
  return kind === 'device' ? Smartphone : kind === 'virtual' ? Boxes : Cpu;
}

async function send(): Promise<void> {
  const id = s.selectedAgentId;
  const body = draft.value.trim();
  if (id === null || body.length === 0 || sending.value) return;
  sending.value = true;
  draft.value = '';
  await store.sendMessage(id, body);
  sending.value = false;
}

function openTask(id: string): void {
  void store.selectTask(id);
}
function openAgent(id: string): void {
  void store.selectAgent(id);
}

const timeline = computed(() => {
  const detail = s.taskDetail;
  if (detail === null) return [];
  return [...detail.timeline].sort(
    (a, b) => new Date(a.occurred_at).getTime() - new Date(b.occurred_at).getTime(),
  );
});

/**
 * The individual checks the verifier recorded (§13.2).
 *
 * Shown one by one rather than as a single pass/fail: "failed" without the reason is the one
 * answer an operator cannot act on, and the reason lives in the check rows.
 */
const checks = computed<VerificationCheckView[]>(() => {
  const raw = s.taskDetail?.verification?.checks;
  if (!Array.isArray(raw)) return [];
  return (raw as VerificationCheckView[]).filter(
    (check) => typeof check?.name === 'string' && typeof check?.passed === 'boolean',
  );
});

/**
 * The independent judge's own words, when a judge ran.
 *
 * The verdict mapping lives in `labels.ts` so it is covered by a test: the judge answers with the
 * strings `pass` / `fail`, and reading those as booleans made every task show 否.
 */
const judge = computed(() => {
  const result = s.taskDetail?.task.result;
  if (result === null || result === undefined) return null;
  const value = (result as { judge?: unknown }).judge;
  if (value === null || typeof value !== 'object') return null;
  const record = value as { grounded?: unknown; criteria?: unknown; reason?: unknown };
  return {
    grounded: verdictOf(record.grounded),
    criteria: verdictOf(record.criteria),
    reason: typeof record.reason === 'string' ? record.reason : null,
  };
});

/**
 * A task that can be put back in the queue, and how.
 *
 * The state machine decides, not this file: `running` and `waiting_tool` can move to `retry_wait`
 * and keep their attempt history; everything else that has stopped needs a new task built from the
 * same spec. `result_unknown` is excluded in both cases — an external side effect may already have
 * happened, so reconciliation is the only legal next step (§6.5).
 */
const requeue = computed<'retry' | 'rerun' | null>(() => {
  const status = task.value?.status ?? '';
  if (status === 'running' || status === 'waiting_tool') return 'retry';
  if (['failed', 'blocked', 'cancelled'].includes(status)) return 'rerun';
  return null;
});

/**
 * Why the server would refuse a rerun, when it says so.
 *
 * A stopped task with no recorded completion criterion cannot be rebuilt into a valid one, and
 * `result_unknown` needs reconciliation. The server states both on the detail view so this panel
 * shows the reason instead of a button that answers 400.
 */
const rerunBlocked = computed(() => s.taskDetail?.task.rerun_blocked_reason ?? null);
</script>

<template>
  <Transition name="slide">
    <aside v-if="open" class="dock" aria-label="详情">
      <!-- ───────────────────────────── region ───────────────────────────── -->
      <template v-if="region">
        <header class="dock__head">
          <div class="dock__title">
            <component :is="kindIcon(region.kind)" :size="16" class="dock__ico" />
            <div>
              <h2>{{ region.display_name }}</h2>
              <p class="mono">{{ region.slug }}</p>
            </div>
          </div>
          <button
            class="btn btn-icon btn-sm btn-ghost"
            type="button"
            aria-label="关闭"
            @click="store.closeSelection()"
          >
            <X :size="15" />
          </button>
        </header>

        <div class="dock__body">
          <div class="chips">
            <span class="chip" :class="`chip-${label.healthTone(region.health)}`">
              <span class="dot" />{{ label.health(region.health) }}
            </span>
            <span class="chip" :class="region.state === 'active' ? 'chip-teal' : ''">
              {{ label.regionState(region.state) }}
            </span>
            <span class="chip">{{ label.regionKind(region.kind) }}</span>
          </div>

          <section class="block">
            <h3 class="eyebrow">在场</h3>
            <dl class="kv">
              <dt>执行者</dt>
              <dd class="num">
                {{ s.regionCapacity?.workers ?? region.worker_count }} /
                {{ s.regionCapacity?.max_workers ?? '—' }}
              </dd>
            </dl>
            <dl class="kv">
              <dt>观察员</dt>
              <dd class="num">
                {{ s.regionCapacity?.observers ?? region.observer_count }} /
                {{ s.regionCapacity?.max_observers ?? '—' }}
              </dd>
            </dl>
            <dl class="kv">
              <dt>运行中任务</dt>
              <dd class="num">{{ region.running_tasks }}</dd>
            </dl>
            <dl class="kv">
              <dt>待审批</dt>
              <dd class="num">{{ region.pending_approvals }}</dd>
            </dl>
          </section>

          <section v-if="peopleHere.length > 0" class="block">
            <h3 class="eyebrow">智能体</h3>
            <ul class="rows">
              <li v-for="person in peopleHere" :key="person.agent_instance_id">
                <button class="row" type="button" @click="openAgent(person.agent_instance_id)">
                  <span
                    class="row__dot"
                    :class="`row__dot--${label.activityTone(person.activity)}`"
                  />
                  <span class="row__main">
                    <span class="row__name truncate">{{ person.display_name }}</span>
                    <span class="row__sub truncate">
                      {{ label.role(person.role) }} · {{ label.activity(person.activity) }}
                    </span>
                  </span>
                  <ArrowUpRight :size="14" class="row__go" />
                </button>
              </li>
            </ul>
          </section>

          <section v-if="s.regionDrain" class="block">
            <h3 class="eyebrow">排空状态</h3>
            <dl class="kv">
              <dt>已排空</dt>
              <dd>{{ s.regionDrain.drained ? '是' : '否' }}</dd>
            </dl>
            <dl class="kv">
              <dt>活跃会话</dt>
              <dd class="num">{{ s.regionDrain.active_sessions }}</dd>
            </dl>
            <dl class="kv">
              <dt>未终态任务</dt>
              <dd class="num">{{ s.regionDrain.open_tasks }}</dd>
            </dl>
          </section>

          <section v-if="template" class="block">
            <h3 class="eyebrow">区域模板</h3>
            <p class="prose">{{ template.objective }}</p>
            <dl class="kv">
              <dt>范围</dt>
              <dd>{{ template.scope === 'current' ? '当前' : '保留' }}</dd>
            </dl>
            <dl class="kv">
              <dt>角色</dt>
              <dd>{{ template.roles.map(label.role).join('、') }}</dd>
            </dl>
            <h4 class="eyebrow eyebrow--sub">能力</h4>
            <ul class="tags">
              <li v-for="cap in template.capabilities" :key="cap" class="tag mono">{{ cap }}</li>
            </ul>
            <h4 class="eyebrow eyebrow--sub">禁止</h4>
            <ul class="tags">
              <li v-for="item in template.forbidden" :key="item" class="tag tag--no">{{ item }}</li>
            </ul>
            <h4 class="eyebrow eyebrow--sub">界面模块</h4>
            <ul class="tags">
              <li v-for="item in template.ui" :key="item" class="tag">{{ item }}</li>
            </ul>
            <p class="prose prose--dim">验收：{{ template.acceptance }}</p>
          </section>
        </div>
      </template>

      <!-- ───────────────────────────── agent ───────────────────────────── -->
      <template v-else-if="agent">
        <header class="dock__head">
          <div class="dock__title">
            <div class="avatar" :class="`avatar--${label.activityTone(agent.activity)}`">
              {{ agent.display_name.slice(0, 1) }}
            </div>
            <div>
              <h2>{{ agent.display_name }}</h2>
              <p>{{ label.role(agent.role) }}</p>
            </div>
          </div>
          <button
            class="btn btn-icon btn-sm btn-ghost"
            type="button"
            aria-label="关闭"
            @click="store.closeSelection()"
          >
            <X :size="15" />
          </button>
        </header>

        <div class="dock__body">
          <div class="chips">
            <span class="chip" :class="`chip-${label.activityTone(agent.activity)}`">
              <span class="dot" />{{ label.activity(agent.activity) }}
            </span>
            <span v-if="agent.possibly_stalled" class="chip chip-amber">
              <Clock :size="11" />停滞
            </span>
            <span v-if="agent.region_id" class="chip">
              {{ store.regionById.value.get(agent.region_id)?.display_name ?? '未进入区域' }}
            </span>
            <span v-else class="chip">未进入区域</span>
          </div>

          <section class="block">
            <h3 class="eyebrow">对话</h3>
            <ChatThread
              :messages="s.agentDetail?.messages ?? []"
              :agent-name="agent.display_name"
              :user-id="s.user?.id ?? null"
              :conversation-key="agent.agent_instance_id"
            />
          </section>

          <section class="block">
            <h3 class="eyebrow">状态</h3>
            <dl class="kv">
              <dt>当前步骤</dt>
              <dd>{{ s.agentDetail?.agent.current_step ?? agent.current_step ?? '—' }}</dd>
            </dl>
            <dl class="kv">
              <dt>最后进展</dt>
              <dd :title="dateTime(agent.last_progress_at)">
                {{ ago(agent.last_progress_at, Date.now()) }}
              </dd>
            </dl>
            <dl class="kv">
              <dt>最后心跳</dt>
              <dd :title="dateTime(s.agentDetail?.agent.last_heartbeat_at)">
                {{ ago(s.agentDetail?.agent.last_heartbeat_at, Date.now()) }}
              </dd>
            </dl>
            <dl class="kv">
              <dt>花费</dt>
              <dd class="num">{{ money(agent.spent_minor) }}</dd>
            </dl>
            <dl class="kv">
              <dt>实例</dt>
              <dd class="mono">{{ shortId(agent.agent_instance_id) }}</dd>
            </dl>
          </section>

          <section v-if="agentTask" class="block">
            <h3 class="eyebrow">当前任务</h3>
            <button class="card" type="button" @click="openTask(agentTask.task_id)">
              <span class="card__title truncate">{{ agentTask.title }}</span>
              <span class="card__sub">
                <span class="chip" :class="`chip-${label.taskTone(agentTask.status)}`">
                  {{ label.taskStatus(agentTask.status) }}
                </span>
              </span>
            </button>
          </section>

          <section class="block">
            <h3 class="eyebrow">控制</h3>
            <div class="actions">
              <button
                v-if="agent.activity !== 'paused'"
                class="btn btn-sm"
                type="button"
                @click="store.pauseAgent(agent.agent_instance_id)"
              >
                <Pause :size="13" /><span>暂停</span>
              </button>
              <button
                v-else
                class="btn btn-sm btn-primary"
                type="button"
                @click="store.resumeAgent(agent.agent_instance_id)"
              >
                <Play :size="13" /><span>恢复</span>
              </button>
            </div>
          </section>
        </div>

        <form class="dock__composer" @submit.prevent="send">
          <input
            v-model="draft"
            class="input"
            :placeholder="'发给' + agent.display_name"
            :disabled="sending"
            aria-label="消息内容"
          />
          <button
            class="btn btn-primary btn-icon"
            type="submit"
            :disabled="draft.trim().length === 0 || sending"
            aria-label="发送"
          >
            <Send :size="14" />
          </button>
        </form>
      </template>

      <!-- ───────────────────────────── task ───────────────────────────── -->
      <template v-else-if="task">
        <header class="dock__head">
          <div class="dock__title">
            <div>
              <h2>{{ task.title }}</h2>
              <p class="mono">{{ shortId(task.task_id) }}</p>
            </div>
          </div>
          <button
            class="btn btn-icon btn-sm btn-ghost"
            type="button"
            aria-label="关闭"
            @click="store.closeSelection()"
          >
            <X :size="15" />
          </button>
        </header>

        <div class="dock__body">
          <div class="chips">
            <span class="chip" :class="`chip-${label.taskTone(task.status)}`">
              <span class="dot" />{{ label.taskStatus(task.status) }}
            </span>
            <span class="chip">优先级 {{ task.priority }}</span>
            <span v-if="s.taskDetail?.attempts.length" class="chip">
              第 {{ s.taskDetail.attempts.length }} 次尝试
            </span>
          </div>

          <section v-if="s.taskDetail?.task.goal" class="block">
            <h3 class="eyebrow">目标</h3>
            <p class="prose">{{ s.taskDetail.task.goal }}</p>
          </section>

          <section class="block">
            <h3 class="eyebrow">计时与预算</h3>
            <dl class="kv">
              <dt>创建</dt>
              <dd class="mono">{{ dateTime(s.taskDetail?.task.created_at ?? task.created_at) }}</dd>
            </dl>
            <dl class="kv">
              <dt>开始</dt>
              <dd class="mono">{{ dateTime(s.taskDetail?.task.started_at ?? task.started_at) }}</dd>
            </dl>
            <dl class="kv">
              <dt>结束</dt>
              <dd class="mono">{{ dateTime(s.taskDetail?.task.finished_at) }}</dd>
            </dl>
            <dl class="kv">
              <dt>已花费</dt>
              <dd class="num">{{ money(s.taskDetail?.task.spent_model_minor ?? 0) }}</dd>
            </dl>
            <dl v-if="s.taskDetail?.task.budget.max_model_cost !== undefined" class="kv">
              <dt>预算上限</dt>
              <dd class="num">{{ money(Number(s.taskDetail.task.budget.max_model_cost)) }}</dd>
            </dl>
          </section>

          <section v-if="(s.taskDetail?.attempts.length ?? 0) > 0" class="block">
            <h3 class="eyebrow">尝试</h3>
            <ul class="rows">
              <li v-for="attempt in s.taskDetail?.attempts" :key="attempt.id" class="attempt">
                <span class="attempt__no num">#{{ attempt.attempt_no }}</span>
                <span class="chip" :class="`chip-${label.taskTone(attempt.status)}`">
                  {{ label.taskStatus(attempt.status) }}
                </span>
                <span v-if="attempt.superseded" class="chip">已被取代</span>
                <span class="attempt__time mono">{{
                  duration(
                    attempt.finished_at === null || attempt.started_at === null
                      ? null
                      : (new Date(attempt.finished_at).getTime() -
                          new Date(attempt.started_at).getTime()) /
                          1000,
                  )
                }}</span>
              </li>
            </ul>
          </section>

          <!-- The verdict and its reasons. Before this block the panel said "failed" and nothing
               else, so the one thing §13.2 exists to make visible was only in the database. -->
          <section v-if="s.taskDetail?.verification" class="block">
            <h3 class="eyebrow">独立校验</h3>
            <div class="chips">
              <span
                class="chip"
                :class="
                  s.taskDetail.verification.conclusion === 'passed' ? 'chip-teal' : 'chip-rose'
                "
              >
                <span class="dot" />{{ s.taskDetail.verification.conclusion }}
              </span>
              <span class="chip mono">
                {{ s.taskDetail.verification.verifier_principal_id }}
              </span>
            </div>
            <p v-if="s.taskDetail.verification.failure_reason" class="prose">
              {{ s.taskDetail.verification.failure_reason }}
            </p>
            <ul v-if="checks.length > 0" class="rows">
              <li v-for="check in checks" :key="check.name" class="check">
                <span
                  class="check__mark"
                  :class="check.passed ? 'check__mark--ok' : 'check__mark--no'"
                >
                  {{ check.passed ? '✓' : '✗' }}
                </span>
                <div class="check__body">
                  <span class="check__name">{{ check.name }}</span>
                  <span v-if="check.actual" class="check__actual">{{ check.actual }}</span>
                </div>
              </li>
            </ul>
            <div v-if="judge" class="judge">
              <span class="chip" :class="verdictTone(judge.grounded)">
                有据 {{ verdictText(judge.grounded) }}
              </span>
              <span class="chip" :class="verdictTone(judge.criteria)">
                达标 {{ verdictText(judge.criteria) }}
              </span>
              <p v-if="judge.reason" class="prose">{{ judge.reason }}</p>
            </div>
          </section>

          <section v-if="timeline.length > 0" class="block">
            <h3 class="eyebrow">事件时间线</h3>
            <ol class="tl">
              <li v-for="ev in timeline" :key="ev.event_id" class="tl__row">
                <span class="tl__rail"><span class="tl__dot" /></span>
                <div class="tl__body">
                  <div class="tl__head">
                    <span class="tl__type">{{ label.event(ev.type) }}</span>
                    <span class="tl__time mono">{{ dateTime(ev.occurred_at) }}</span>
                  </div>
                  <p v-if="Object.keys(ev.data).length > 0" class="tl__data mono">
                    <template v-for="(value, key) in ev.data" :key="key">
                      <span class="tl__k">{{ key }}</span>
                      <span class="tl__v">{{
                        key === 'capability' ? capabilityPhrase(String(value)) : String(value)
                      }}</span>
                    </template>
                  </p>
                </div>
              </li>
            </ol>
          </section>

          <section v-if="['running', 'queued', 'verifying'].includes(task.status)" class="block">
            <h3 class="eyebrow">控制</h3>
            <button
              class="btn btn-sm btn-danger"
              type="button"
              @click="store.cancelTask(task.task_id, 'cancelled from console')"
            >
              <Ban :size="13" /><span>取消任务</span>
            </button>
          </section>

          <section v-if="requeue" class="block">
            <h3 class="eyebrow">控制</h3>
            <button
              v-if="requeue === 'retry' || rerunBlocked === null"
              class="btn btn-sm btn-ghost"
              type="button"
              @click="store.retryTask(task.task_id, 'requeued from console')"
            >
              <RotateCcw :size="13" /><span>{{ requeue === 'retry' ? '重新排队' : '重跑' }}</span>
            </button>
            <p v-else class="prose">{{ rerunBlocked }}</p>
          </section>
        </div>
      </template>
    </aside>
  </Transition>
</template>

<style scoped>
.dock {
  position: absolute;
  /* Inset from the edges so all four corners can be rounded. A panel flush to the frame can only
     ever show two rounded corners, which is what made it look like a hard-edged slab. */
  top: var(--s-3);
  right: var(--s-3);
  bottom: var(--s-3);
  width: 400px;
  z-index: 20;
  display: flex;
  flex-direction: column;
  background: var(--bg-1);
  border: 1px solid var(--line-2);
  border-radius: var(--r-4);
  box-shadow: var(--sh-3);
  overflow: hidden;
  min-height: 0;
}

.dock__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--s-3);
  padding: var(--s-4) var(--s-5);
  border-bottom: 1px solid var(--line-1);
  flex: none;
}
.dock__title {
  display: flex;
  align-items: center;
  gap: var(--s-3);
  min-width: 0;
}
.dock__title h2 {
  font-size: var(--t-16);
  font-weight: 650;
  letter-spacing: -0.01em;
}
.dock__title p {
  font-size: var(--t-12);
  color: var(--ink-4);
}
.dock__ico {
  color: var(--ink-3);
  flex: none;
}

.dock__body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: var(--s-4) var(--s-5) var(--s-8);
  display: flex;
  flex-direction: column;
  gap: var(--s-5);
}

.dock__composer {
  flex: none;
  display: flex;
  align-items: center;
  gap: var(--s-2);
  padding: 10px var(--s-5) calc(10px + env(safe-area-inset-bottom));
  border-top: 1px solid var(--line-1);
  background: var(--bg-1);
  border-radius: 0 0 var(--r-4) var(--r-4);
}
.dock__composer .input {
  flex: 1;
  min-width: 0;
}

.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.block {
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
}
.block > h3 {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 2px;
}
.eyebrow--sub {
  margin-top: var(--s-2);
}

.prose {
  font-size: var(--t-13);
  color: var(--ink-2);
  line-height: 1.6;
}
.prose--dim {
  color: var(--ink-4);
}

.avatar {
  width: 34px;
  height: 34px;
  border-radius: 10px;
  display: grid;
  place-items: center;
  font-size: var(--t-14);
  font-weight: 700;
  color: #ffffff;
  background: var(--ink-4);
  flex: none;
}
.avatar--teal {
  background: var(--teal);
}
.avatar--amber {
  background: var(--amber);
}
.avatar--rose {
  background: var(--rose);
}
.avatar--sky {
  background: var(--sky);
}

.rows {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.row {
  width: 100%;
  display: flex;
  align-items: center;
  gap: var(--s-3);
  padding: var(--s-2) var(--s-3);
  border-radius: var(--r-2);
  text-align: left;
  transition: background var(--fast) var(--ease);
}
.row:hover {
  background: var(--bg-3);
}
.row__dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--ink-4);
  flex: none;
}
.row__dot--teal {
  background: var(--teal);
}
.row__dot--amber {
  background: var(--amber);
}
.row__dot--rose {
  background: var(--rose);
}
.row__dot--sky {
  background: var(--sky);
}
.row__main {
  display: flex;
  flex-direction: column;
  min-width: 0;
  flex: 1;
}
.row__name {
  font-size: var(--t-13);
  color: var(--ink-1);
}
.row__sub {
  font-size: var(--t-12);
  color: var(--ink-4);
}
.row__go {
  color: var(--ink-4);
  flex: none;
}

.tags {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.tag {
  font-size: var(--t-11);
  padding: 3px 8px;
  border-radius: var(--r-1);
  background: var(--bg-3);
  border: 1px solid var(--line-1);
  color: var(--ink-2);
}
.tag--no {
  background: var(--rose-dim);
  border-color: var(--rose-line);
  color: var(--rose);
}

.card {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-3);
  padding: var(--s-3);
  border-radius: var(--r-2);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
  text-align: left;
  transition: border-color var(--fast) var(--ease);
}
.card:hover {
  border-color: var(--line-3);
}
.card__title {
  font-size: var(--t-13);
  font-weight: 550;
}

.actions {
  display: flex;
  gap: var(--s-2);
}

.attempt {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  padding: 6px 0;
  font-size: var(--t-13);
}
.attempt__no {
  color: var(--ink-4);
  font-weight: 600;
}
.attempt__time {
  margin-left: auto;
  color: var(--ink-4);
  font-size: var(--t-12);
}

/* ---- verification ---- */

.check {
  display: flex;
  align-items: flex-start;
  gap: var(--s-2);
  padding: 6px 0;
  font-size: var(--t-13);
}
.check__mark {
  flex: none;
  width: 16px;
  text-align: center;
  font-weight: 700;
}
.check__mark--ok {
  color: var(--teal);
}
.check__mark--no {
  color: var(--rose);
}
.check__body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.check__name {
  color: var(--ink-1);
  font-weight: 550;
}
.check__actual {
  color: var(--ink-3);
  font-size: var(--t-12);
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.judge {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--s-2);
  margin-top: var(--s-3);
  padding-top: var(--s-3);
  border-top: 1px solid var(--line-1);
}
.judge .prose {
  flex-basis: 100%;
}

/* ---- timeline ---- */

.tl {
  display: flex;
  flex-direction: column;
}
.tl__row {
  display: flex;
  gap: var(--s-3);
}
.tl__rail {
  position: relative;
  width: 12px;
  flex: none;
  display: flex;
  justify-content: center;
}
.tl__rail::before {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  width: 1px;
  background: var(--line-2);
}
.tl__row:last-child .tl__rail::before {
  bottom: 50%;
}
.tl__dot {
  position: relative;
  margin-top: 5px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--bg-1);
  border: 1.5px solid var(--teal);
  flex: none;
}
.tl__body {
  flex: 1;
  min-width: 0;
  padding: 2px 0 var(--s-4);
}
.tl__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--s-2);
}
.tl__type {
  font-size: var(--t-13);
  font-weight: 550;
  color: var(--ink-1);
}
.tl__time {
  font-size: var(--t-11);
  color: var(--ink-4);
  flex: none;
}
.tl__data {
  margin-top: 4px;
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  font-size: var(--t-11);
  color: var(--ink-3);
}
.tl__k {
  color: var(--ink-4);
  margin-right: 4px;
}
.tl__k::after {
  content: '=';
}

/* ---- motion ---- */

.slide-enter-active,
.slide-leave-active {
  transition:
    opacity var(--mid) var(--ease),
    transform var(--mid) var(--ease);
}
.slide-enter-from,
.slide-leave-to {
  opacity: 0;
  transform: translateX(16px);
}

@media (max-width: 900px) {
  .dock {
    width: auto;
    left: var(--s-3);
  }
}
</style>
