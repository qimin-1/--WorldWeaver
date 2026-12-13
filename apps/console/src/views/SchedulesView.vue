<script setup lang="ts">
import { computed, ref } from 'vue';
import { CalendarClock, Pause, Play, Plus } from 'lucide-vue-next';

import { store } from '../store';
import { dateTime, label, money, shortId } from '../labels';

const s = store.state;

const showForm = ref(false);
const busy = ref(false);
const pausingId = ref<string | null>(null);
const pauseReason = ref('');

const form = ref({
  slug: '',
  title: '',
  goal: '',
  criteria: '',
  regions: '',
  capabilities: '',
  mode: 'cron' as 'cron' | 'interval',
  cron: '0 9 * * *',
  intervalMinutes: 60,
  timezone: 'UTC',
  budgetMinor: '',
  dailyBudgetMinor: '',
  overlapPolicy: 'skip' as 'skip' | 'queue_one' | 'allow',
  catchUp: 'none' as 'none' | 'catch_up_once',
  jitterSeconds: 0,
  remainingRuns: '',
});

const list = computed(() => s.scheduleRows);

const valid = computed(
  () =>
    form.value.slug.trim().length > 0 &&
    form.value.title.trim().length > 0 &&
    form.value.goal.trim().length > 0 &&
    form.value.criteria.trim().length > 0 &&
    form.value.regions.trim().length > 0 &&
    (form.value.mode === 'cron'
      ? form.value.cron.trim().length > 0
      : Number.isInteger(form.value.intervalMinutes) && form.value.intervalMinutes > 0),
);

function lines(value: string): string[] {
  return value
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function words(value: string): string[] {
  return value
    .split(/[\s,]+/)
    .map((word) => word.trim())
    .filter((word) => word.length > 0);
}

function optionalNumber(value: string): number | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
}

async function submit(): Promise<void> {
  if (busy.value || !valid.value) return;
  busy.value = true;
  const ok = await store.createSchedule({
    slug: form.value.slug.trim(),
    title: form.value.title.trim(),
    goal: form.value.goal.trim(),
    completion_criteria: lines(form.value.criteria),
    allowed_regions: words(form.value.regions),
    allowed_capabilities: words(form.value.capabilities),
    ...(form.value.mode === 'cron'
      ? { cron: form.value.cron.trim(), interval_minutes: null }
      : { cron: null, interval_minutes: form.value.intervalMinutes }),
    timezone: form.value.timezone.trim() || 'UTC',
    budget_minor: optionalNumber(form.value.budgetMinor),
    daily_budget_minor: optionalNumber(form.value.dailyBudgetMinor),
    overlap_policy: form.value.overlapPolicy,
    catch_up: form.value.catchUp,
    jitter_seconds: form.value.jitterSeconds,
    remaining_runs: optionalNumber(form.value.remainingRuns),
  });
  busy.value = false;
  if (ok) showForm.value = false;
}

async function pause(id: string): Promise<void> {
  if (pauseReason.value.trim().length === 0) return;
  await store.pauseSchedule(id, pauseReason.value.trim());
  pausingId.value = null;
  pauseReason.value = '';
}

function clock(schedule: { cron: string | null; interval_minutes: number | null }): string {
  if (schedule.cron !== null) return schedule.cron;
  if (schedule.interval_minutes !== null) return `每 ${schedule.interval_minutes} 分钟`;
  return '—';
}
</script>

<template>
  <div class="page">
    <header class="page__head">
      <div>
        <h1>定时</h1>
        <p>{{ list.length }} 条记录</p>
      </div>
      <button class="btn btn-primary" type="button" @click="showForm = !showForm">
        <Plus :size="14" /><span>{{ showForm ? '收起' : '新建定时' }}</span>
      </button>
    </header>

    <section v-if="showForm" class="panel">
      <div class="panel-head">
        <h2>新定时</h2>
      </div>
      <form class="form" @submit.prevent="submit">
        <div class="field">
          <label for="s-slug">标识</label>
          <input id="s-slug" v-model="form.slug" class="input mono" placeholder="daily-report" />
        </div>
        <div class="field">
          <label for="s-title">标题</label>
          <input id="s-title" v-model="form.title" class="input" placeholder="每日巡检" />
        </div>
        <div class="field field--wide">
          <label for="s-goal">目标</label>
          <input id="s-goal" v-model="form.goal" class="input" placeholder="读取服务器负载并报告" />
        </div>
        <div class="field field--wide">
          <label for="s-criteria">完成标准（每行一条）</label>
          <textarea
            id="s-criteria"
            v-model="form.criteria"
            class="input input--area"
            rows="2"
            placeholder="负载已读取并在回答中报告"
          ></textarea>
        </div>
        <div class="field">
          <label for="s-regions">区域（逗号分隔）</label>
          <input
            id="s-regions"
            v-model="form.regions"
            class="input mono"
            placeholder="region-prod"
          />
        </div>
        <div class="field">
          <label for="s-caps">能力（逗号分隔）</label>
          <input
            id="s-caps"
            v-model="form.capabilities"
            class="input mono"
            placeholder="server.metrics.read.v1"
          />
        </div>
        <div class="field">
          <label for="s-mode">节拍</label>
          <select id="s-mode" v-model="form.mode" class="select">
            <option value="cron">cron</option>
            <option value="interval">固定间隔</option>
          </select>
        </div>
        <div v-if="form.mode === 'cron'" class="field">
          <label for="s-cron">cron（分 时 日 月 周）</label>
          <input id="s-cron" v-model="form.cron" class="input mono" placeholder="0 9 * * *" />
        </div>
        <div v-else class="field">
          <label for="s-interval">间隔分钟</label>
          <input id="s-interval" v-model.number="form.intervalMinutes" class="input num" />
        </div>
        <div class="field">
          <label for="s-tz">时区</label>
          <input id="s-tz" v-model="form.timezone" class="input mono" placeholder="Asia/Shanghai" />
        </div>
        <div class="field">
          <label for="s-budget">单次上限（分）</label>
          <input id="s-budget" v-model="form.budgetMinor" class="input num" placeholder="100" />
        </div>
        <div class="field">
          <label for="s-daily">当日上限（分）</label>
          <input
            id="s-daily"
            v-model="form.dailyBudgetMinor"
            class="input num"
            placeholder="1000"
          />
        </div>
        <div class="field">
          <label for="s-overlap">上一次未完成时</label>
          <select id="s-overlap" v-model="form.overlapPolicy" class="select">
            <option value="skip">跳过</option>
            <option value="queue_one">排队一个</option>
            <option value="allow">允许并行</option>
          </select>
        </div>
        <div class="field">
          <label for="s-catchup">错过时</label>
          <select id="s-catchup" v-model="form.catchUp" class="select">
            <option value="none">不补跑</option>
            <option value="catch_up_once">补跑一次</option>
          </select>
        </div>
        <div class="field">
          <label for="s-jitter">抖动秒</label>
          <input id="s-jitter" v-model.number="form.jitterSeconds" class="input num" />
        </div>
        <div class="field">
          <label for="s-runs">剩余次数</label>
          <input id="s-runs" v-model="form.remainingRuns" class="input num" placeholder="不限" />
        </div>
        <div class="form__foot">
          <button class="btn btn-ghost" type="button" @click="showForm = false">取消</button>
          <button class="btn btn-primary" type="submit" :disabled="!valid || busy">
            <CalendarClock :size="14" /><span>{{ busy ? '保存中…' : '保存' }}</span>
          </button>
        </div>
      </form>
    </section>

    <section class="panel">
      <div v-if="list.length === 0" class="empty">
        <CalendarClock :size="26" />
        <p>还没有定时</p>
      </div>
      <div v-else class="table">
        <div class="table__row table__row--head">
          <span>标题</span>
          <span>节拍</span>
          <span>下次</span>
          <span>上次</span>
          <span class="num">已跑</span>
          <span class="table__end">操作</span>
        </div>
        <button
          v-for="item in list"
          :key="item.schedule_id"
          class="table__row table__row--btn"
          :class="{ 'table__row--on': s.scheduleDetailId === item.schedule_id }"
          type="button"
          @click="store.selectSchedule(item.schedule_id)"
        >
          <span class="table__strong truncate">
            {{ item.title }}
            <small class="mono">{{ item.slug }}</small>
          </span>
          <span class="mono truncate">{{ clock(item) }}</span>
          <span class="mono">{{ dateTime(item.next_run_at) }}</span>
          <span class="mono">{{ dateTime(item.last_run_at) }}</span>
          <span class="num">{{ item.run_count }}</span>
          <span class="table__end">
            <span class="chip" :class="`chip-${label.scheduleTone(item.status)}`">
              <span class="dot" />{{ label.scheduleStatus(item.status) }}
            </span>
          </span>
        </button>
      </div>
    </section>

    <section v-if="s.scheduleDetail" class="panel">
      <div class="panel-head">
        <h2>{{ s.scheduleDetail.schedule.title }}</h2>
        <div class="panel-head__actions">
          <button
            v-if="s.scheduleDetail.schedule.status === 'active'"
            class="btn btn-sm btn-ghost"
            type="button"
            @click="pausingId = s.scheduleDetail.schedule.schedule_id"
          >
            <Pause :size="13" /><span>暂停</span>
          </button>
          <button
            v-else-if="s.scheduleDetail.schedule.status === 'paused'"
            class="btn btn-sm btn-ghost"
            type="button"
            @click="store.resumeSchedule(s.scheduleDetail.schedule.schedule_id)"
          >
            <Play :size="13" /><span>恢复</span>
          </button>
        </div>
      </div>

      <div v-if="pausingId === s.scheduleDetail.schedule.schedule_id" class="pause">
        <input
          v-model="pauseReason"
          class="input"
          placeholder="暂停原因"
          @keyup.enter="pause(s.scheduleDetail.schedule.schedule_id)"
        />
        <button
          class="btn btn-sm btn-primary"
          type="button"
          :disabled="pauseReason.trim().length === 0"
          @click="pause(s.scheduleDetail.schedule.schedule_id)"
        >
          确认
        </button>
        <button class="btn btn-sm btn-ghost" type="button" @click="pausingId = null">取消</button>
      </div>

      <dl class="kv">
        <dt>目标</dt>
        <dd>{{ s.scheduleDetail.schedule.goal }}</dd>
        <dt>完成标准</dt>
        <dd>
          <ul class="bullets">
            <li v-for="criterion in s.scheduleDetail.schedule.completion_criteria" :key="criterion">
              {{ criterion }}
            </li>
          </ul>
        </dd>
        <dt>区域</dt>
        <dd class="mono">{{ s.scheduleDetail.schedule.allowed_regions.join(', ') || '—' }}</dd>
        <dt>能力</dt>
        <dd class="mono">{{ s.scheduleDetail.schedule.allowed_capabilities.join(', ') || '—' }}</dd>
        <dt>时区</dt>
        <dd class="mono">{{ s.scheduleDetail.schedule.timezone }}</dd>
        <dt>单次上限</dt>
        <dd class="num">{{ money(s.scheduleDetail.schedule.budget_minor) }}</dd>
        <dt>当日上限</dt>
        <dd class="num">{{ money(s.scheduleDetail.schedule.daily_budget_minor) }}</dd>
        <dt>上一次未完成时</dt>
        <dd>{{ label.overlapPolicy(s.scheduleDetail.schedule.overlap_policy) }}</dd>
        <dt>错过时</dt>
        <dd>{{ label.catchUp(s.scheduleDetail.schedule.catch_up) }}</dd>
        <dt>抖动</dt>
        <dd class="num">{{ s.scheduleDetail.schedule.jitter_seconds }} 秒</dd>
        <dt>剩余次数</dt>
        <dd class="num">{{ s.scheduleDetail.schedule.remaining_runs ?? '不限' }}</dd>
        <dt v-if="s.scheduleDetail.schedule.pause_reason">暂停原因</dt>
        <dd v-if="s.scheduleDetail.schedule.pause_reason">
          {{ s.scheduleDetail.schedule.pause_reason }}
        </dd>
      </dl>

      <div v-if="s.scheduleDetail.unfinished.length > 0" class="sub">
        <h3>未完成的任务</h3>
        <div class="table">
          <div
            v-for="task in s.scheduleDetail.unfinished"
            :key="task.task_id"
            class="table__row table__row--two"
          >
            <span class="truncate">{{ task.title }}</span>
            <span>
              <span class="chip" :class="`chip-${label.taskTone(task.status)}`">
                {{ label.taskStatus(task.status) }}
              </span>
              <small class="mono">{{ shortId(task.task_id) }}</small>
            </span>
          </div>
        </div>
      </div>

      <div class="sub">
        <h3>触发记录</h3>
        <div v-if="s.scheduleDetail.runs.length === 0" class="empty empty--flat">
          <p>还没有触发过</p>
        </div>
        <div v-else class="table">
          <div
            v-for="run in s.scheduleDetail.runs"
            :key="run.run_id"
            class="table__row table__row--run"
          >
            <span class="mono">{{ dateTime(run.due_at) }}</span>
            <span>
              <span class="chip" :class="`chip-${label.scheduleOutcomeTone(run.outcome)}`">
                {{ label.scheduleOutcome(run.outcome) }}
              </span>
            </span>
            <span class="truncate">{{ run.detail ?? '—' }}</span>
            <span class="mono">{{ run.task_id === null ? '—' : shortId(run.task_id) }}</span>
          </div>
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

.form {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: var(--s-4);
  padding: var(--s-5);
}
.field--wide {
  grid-column: 1 / -1;
}
.input--area {
  resize: vertical;
  line-height: 1.5;
}
.form__foot {
  grid-column: 1 / -1;
  display: flex;
  justify-content: flex-end;
  gap: var(--s-2);
  padding-top: var(--s-2);
}

.panel-head__actions {
  display: flex;
  gap: 2px;
}

.pause {
  display: flex;
  gap: var(--s-2);
  padding: 0 var(--s-5) var(--s-4);
}
.pause .input {
  flex: 1;
}

.table {
  display: flex;
  flex-direction: column;
}
.table__row {
  display: grid;
  grid-template-columns: 1.8fr 1fr 1.2fr 1.2fr 0.5fr 1fr;
  gap: var(--s-4);
  align-items: center;
  padding: var(--s-3) var(--s-5);
  border-bottom: 1px solid var(--line-1);
  font-size: var(--t-13);
  color: var(--ink-2);
  text-align: left;
  width: 100%;
}
.table__row:last-child {
  border-bottom: 0;
}
.table__row--head {
  font-size: var(--t-11);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--ink-4);
  font-weight: 600;
}
.table__row--btn {
  transition: background var(--fast) var(--ease);
}
.table__row--btn:hover {
  background: var(--bg-3);
}
.table__row--on {
  background: var(--teal-dim);
}
.table__row--two {
  grid-template-columns: 1fr auto;
}
.table__row--two span:last-child {
  display: flex;
  align-items: center;
  gap: var(--s-2);
}
.table__row--run {
  grid-template-columns: 1.2fr 1fr 2fr 0.7fr;
}
.table__strong {
  display: flex;
  align-items: baseline;
  gap: var(--s-2);
  color: var(--ink-1);
  font-weight: 550;
}
.table__strong small,
.table__row--two small {
  font-size: var(--t-11);
  color: var(--ink-4);
  font-weight: 400;
}
.table__end {
  display: flex;
  justify-content: flex-end;
}

.kv {
  display: grid;
  grid-template-columns: 8rem 1fr;
  gap: var(--s-2) var(--s-4);
  padding: 0 var(--s-5) var(--s-4);
  font-size: var(--t-13);
}
.kv dt {
  color: var(--ink-4);
}
.kv dd {
  color: var(--ink-2);
}

.bullets {
  margin: 0;
  padding-left: var(--s-4);
}

.sub {
  border-top: 1px solid var(--line-1);
}
.sub h3 {
  padding: var(--s-4) var(--s-5) var(--s-2);
  font-size: var(--t-12);
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--ink-4);
  font-weight: 600;
}

.empty--flat {
  padding: var(--s-4) var(--s-5);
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
  .kv {
    grid-template-columns: 1fr;
  }
}
</style>
