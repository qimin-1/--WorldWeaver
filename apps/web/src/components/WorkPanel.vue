<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';

import {
  ApiFailure,
  api,
  type DiscoveryCandidateView,
  type DiscoveryQueryView,
  type FeedbackView,
  type MetricsView,
  type OptimizationView,
  type ProjectProposalView,
} from '../api.js';
import ReplicaPanel from './ReplicaPanel.vue';
import { humanError, label } from '../labels.js';
import { worldStore } from '../store.js';

type Tab = 'discovery' | 'replica' | 'review';
const state = worldStore.state;
const tab = ref<Tab>('discovery');
const busy = ref(false);
const error = ref<string | null>(null);
const proposals = ref<ProjectProposalView[]>([]);
const queries = ref<DiscoveryQueryView[]>([]);
const candidates = ref<DiscoveryCandidateView[]>([]);
const selectedQueryId = ref('');
const queryName = ref('Pi RPC 运行时样板');
const queryGoal = ref('轻量编码 Agent 运行时，支持 RPC、SDK、会话恢复与隔离任务执行');
const metrics = ref<MetricsView | null>(null);
const optimizations = ref<OptimizationView[]>([]);
const feedback = ref<FeedbackView[]>([]);
const notices = ref<string[]>([]);
const openFeedback = computed(() => feedback.value.filter((item) => item.proposal_id === null));

function note(message: string): void {
  notices.value = [message, ...notices.value].slice(0, 4);
}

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

async function loadDiscovery(): Promise<void> {
  const [queryList, proposalList] = await Promise.all([
    api.discoveryQueries(),
    api.discoveryProposals(),
  ]);
  queries.value = queryList.queries;
  proposals.value = proposalList.proposals;
  if (
    selectedQueryId.value &&
    !queries.value.some((item) => item.query_id === selectedQueryId.value)
  ) {
    selectedQueryId.value = '';
    candidates.value = [];
  }
}

async function loadReview(): Promise<void> {
  const [snapshot, proposalList, feedbackList] = await Promise.all([
    api.optimizationMetrics(1),
    api.optimizationProposals(),
    api.feedback(),
  ]);
  metrics.value = snapshot;
  optimizations.value = proposalList.proposals;
  feedback.value = feedbackList.feedback;
}

async function refresh(): Promise<void> {
  await guard(async () => {
    if (tab.value === 'discovery') await loadDiscovery();
    else if (tab.value === 'review') await loadReview();
  });
}

async function runDiscovery(queryId?: string): Promise<void> {
  await guard(async () => {
    const id =
      queryId ??
      (
        await api.createDiscoveryQuery({
          name: queryName.value,
          goal: queryGoal.value,
          topics: ['coding', 'agent', 'RPC'],
          techStack: ['TypeScript', 'Node.js'],
          deployment: 'Linux 独立 worker',
          resourceLimit: '轻量单任务样板',
          licensePreference: ['MIT', 'Apache-2.0'],
          exclusions: ['生产部署', '私有仓库', '凭据访问'],
          sources: ['github', 'gitee', 'npm'],
        })
      ).query.query_id;
    selectedQueryId.value = id;
    const result = await api.searchDiscoveryQuery(id);
    candidates.value = result.candidates;
    note(
      `搜索 ${result.candidates.length} 个去重候选，形成 ${result.proposals.length} 份证据提案，失败 ${result.failures.length}。`,
    );
    await loadDiscovery();
  });
}

async function selectQuery(query: DiscoveryQueryView): Promise<void> {
  await guard(async () => {
    selectedQueryId.value = query.query_id;
    candidates.value = (await api.discoveryQueryCandidates(query.query_id)).candidates;
  });
}

async function evaluateCandidate(candidate: DiscoveryCandidateView): Promise<void> {
  await guard(async () => {
    const evaluated = await api.evaluateDiscoveryQuery(candidate.query_id, candidate.repo_url);
    note(`已固定 ${evaluated.proposal.name} 的提交版本并生成提案。`);
    await loadDiscovery();
  });
}

async function startReplica(proposal: ProjectProposalView): Promise<void> {
  await guard(async () => {
    await api.createReplicaSample({ proposalId: proposal.proposal_id });
    tab.value = 'replica';
  });
}

async function decide(proposal: ProjectProposalView, approve: boolean): Promise<void> {
  await guard(async () => {
    if (approve) {
      const result = await api.approveDiscoveryProposal(proposal.proposal_id);
      note(`已批准——已作为 ${String(result.handoff['kind'])} 交给区域创建器。`);
    } else {
      await api.rejectDiscoveryProposal(proposal.proposal_id);
      note('提案已拒绝。');
    }
    await loadDiscovery();
  });
}

async function raiseOptimization(): Promise<void> {
  const sample = openFeedback.value[0];
  if (sample === undefined) {
    error.value = '请先在某个任务上提交问题反馈——提案需要一个失败样本。';
    return;
  }
  await guard(async () => {
    await api.proposeOptimization({
      area: 'verifier',
      title: '数值结论必须给出引用来源',
      rootCause: 'verification_missing',
      summary: `来自任务 ${sample.task_id.slice(0, 8)} 的用户反馈：${sample.note}`,
      sampleTaskIds: [sample.task_id],
      proposedChange: { verifier: '没有来源引用的数值结论一律拒绝' },
      regressionTest: {
        name: 'verifier/unsourced-number',
        description: '回放该样本，并期望在改动前核验失败',
        sample_task_ids: [sample.task_id],
      },
      rollback: { steps: ['恢复上一版核验器'], verified_by: 'user:operator' },
    });
    note('已根据最新反馈样本提出优化提案。');
    await loadReview();
  });
}

async function advance(
  proposal: OptimizationView,
  step: 'approve' | 'canary' | 'apply' | 'rollback',
): Promise<void> {
  await guard(async () => {
    if (step === 'approve') await api.approveOptimization(proposal.proposal_id);
    else if (step === 'canary') await api.canaryOptimization(proposal.proposal_id, 100);
    else if (step === 'apply') await api.applyOptimization(proposal.proposal_id);
    else await api.rollbackOptimization(proposal.proposal_id, '从审核面板回滚');
    note(`${proposal.title}：${label(step)} 已完成。`);
    await loadReview();
  });
}

function time(value: string): string {
  return new Date(value).toLocaleString();
}
onMounted(refresh);
watch(tab, refresh);
watch(
  () => state.view?.as_of_sequence,
  () => void refresh(),
);
</script>

<template>
  <div class="panel-body">
    <header class="head">
      <h2>工作</h2>
      <button class="ghost" @click="worldStore.toggleWork()">关闭</button>
    </header>
    <div class="tabs" role="tablist">
      <button
        role="tab"
        :aria-selected="tab === 'discovery'"
        :class="{ on: tab === 'discovery' }"
        @click="tab = 'discovery'"
      >
        发现
      </button>
      <button
        role="tab"
        :aria-selected="tab === 'replica'"
        :class="{ on: tab === 'replica' }"
        @click="tab = 'replica'"
      >
        复刻
      </button>
      <button
        role="tab"
        :aria-selected="tab === 'review'"
        :class="{ on: tab === 'review' }"
        @click="tab = 'review'"
      >
        审核
      </button>
    </div>

    <section v-if="tab === 'discovery'" class="stack">
      <div class="card inner">
        <div class="actions">
          <input v-model="queryName" aria-label="查询名称" maxlength="80" />
        </div>
        <textarea v-model="queryGoal" aria-label="能力需求" rows="3"></textarea>
        <div class="actions">
          <button
            class="primary"
            :disabled="busy || !queryName || !queryGoal"
            @click="runDiscovery()"
          >
            搜索并评估
          </button>
        </div>
      </div>
      <ul v-if="queries.length > 0" class="rows">
        <li
          v-for="query in queries"
          :key="query.query_id"
          class="row"
          :class="{ selected: selectedQueryId === query.query_id }"
        >
          <button class="row-main query-select" @click="selectQuery(query)">
            <span class="row-title">{{ query.name }}</span>
            <span class="faint row-sub"
              >{{ query.requirement_version }} · {{ query.sources.join('、') }}</span
            >
          </button>
          <button class="ghost" :disabled="busy" @click="runDiscovery(query.query_id)">搜索</button>
        </li>
      </ul>

      <template v-if="selectedQueryId">
        <h3 class="section-title">去重候选</h3>
        <p v-if="candidates.length === 0" class="dim empty">暂无候选。</p>
        <ul v-else class="rows">
          <li v-for="candidate in candidates" :key="candidate.candidate_id" class="row">
            <div class="row-main">
              <span class="row-title">{{ candidate.name }}</span>
              <span class="faint row-sub mono">{{ candidate.canonical_repo_url }}</span>
              <span class="faint row-sub">{{ candidate.source_evidence.length }} 条来源证据</span>
            </div>
            <button class="ghost" :disabled="busy" @click="evaluateCandidate(candidate)">
              评估
            </button>
          </li>
        </ul>
      </template>

      <h3 class="section-title">提案</h3>
      <p v-if="proposals.length === 0" class="dim empty">还没有提案。</p>
      <article v-for="proposal in proposals" :key="proposal.proposal_id" class="card inner">
        <div class="line">
          <strong>{{ proposal.name }}</strong>
          <span class="chip mono">得分 {{ proposal.score }}</span>
          <span class="chip mono">证据覆盖 {{ proposal.coverage }}%</span>
          <span class="chip">{{ label(proposal.recommendation) }}</span>
          <span class="chip" :class="proposal.status === 'proposed' ? '' : 'ok'">{{
            label(proposal.status)
          }}</span>
        </div>
        <a :href="proposal.repo_url" target="_blank" rel="noreferrer" class="link mono">{{
          proposal.repo_url
        }}</a>
        <p class="small">{{ proposal.summary }}</p>
        <p class="faint small mono">
          固定版本 {{ proposal.version ?? '未知' }} · {{ proposal.weight_version }}
        </p>
        <ul v-if="proposal.unknowns?.length" class="entries small">
          <li v-for="unknown in proposal.unknowns" :key="unknown">待验证：{{ unknown }}</li>
        </ul>
        <ul class="dims">
          <li
            v-for="dim in proposal.breakdown"
            :key="dim.key"
            :title="`${dim.collectedAt} · ${dim.evidence}`"
          >
            <span class="faint">{{ label(dim.key) }}</span>
            <span v-if="dim.status === 'unknown'" class="mono">unknown</span>
            <span v-else class="mono">{{ dim.score }}/5 · +{{ dim.points }}</span>
          </li>
        </ul>
        <div v-if="proposal.status === 'proposed'" class="actions">
          <button class="primary" :disabled="busy" @click="decide(proposal, true)">
            批准进入创建
          </button>
          <button class="ghost" :disabled="busy" @click="startReplica(proposal)">
            进入复刻评估
          </button>
          <button class="ghost" :disabled="busy" @click="decide(proposal, false)">拒绝</button>
        </div>
      </article>
    </section>

    <section v-else-if="tab === 'replica'" class="stack"><ReplicaPanel /></section>

    <section v-else class="stack">
      <div v-if="metrics" class="facts card inner">
        <div class="fact">
          <span class="k">任务数</span><span class="v mono">{{ metrics.tasks.total }}</span>
        </div>
        <div class="fact">
          <span class="k">成功</span><span class="v mono">{{ metrics.tasks.succeeded }}</span>
        </div>
        <div class="fact">
          <span class="k">失败</span><span class="v mono">{{ metrics.tasks.failed }}</span>
        </div>
        <div class="fact">
          <span class="k">结果未知</span
          ><span class="v mono">{{ metrics.tasks.result_unknown }}</span>
        </div>
        <div class="fact">
          <span class="k">失败率</span><span class="v mono">{{ metrics.failure_rate }}%</span>
        </div>
        <div class="fact">
          <span class="k">重试次数</span><span class="v mono">{{ metrics.retries }}</span>
        </div>
        <div class="fact">
          <span class="k">模型花费（分）</span
          ><span class="v mono">{{ metrics.spent_model_minor }}</span>
        </div>
        <div class="fact">
          <span class="k">租约等待</span><span class="v mono">{{ metrics.lease_conflicts }}</span>
        </div>
      </div>
      <h3 class="section-title">用户反馈</h3>
      <p v-if="feedback.length === 0" class="dim empty">
        还没有反馈。从时间线打开一个任务，在下面提交问题。
      </p>
      <ul v-else class="rows">
        <li v-for="item in feedback" :key="item.feedback_id" class="row">
          <div class="row-main">
            <span class="row-title">{{ item.note }}</span><span class="faint row-sub mono"
              >{{ label(item.kind) }} · 任务 {{ item.task_id.slice(0, 8) }} ·
              {{ time(item.created_at) }}</span
            >
          </div>
          <span class="chip" :class="item.proposal_id ? 'ok' : ''">{{
            item.proposal_id ? '已关联提案' : '待处理'
          }}</span>
        </li>
      </ul>
      <div class="actions">
        <button
          class="primary"
          :disabled="busy || openFeedback.length === 0"
          @click="raiseOptimization"
        >
          根据最新反馈提出优化
        </button>
      </div>
      <h3 class="section-title">优化提案</h3>
      <p v-if="optimizations.length === 0" class="dim empty">还没有优化提案。</p>
      <article v-for="proposal in optimizations" :key="proposal.proposal_id" class="card inner">
        <div class="line">
          <strong>{{ proposal.title }}</strong><span class="chip mono">{{
            label(proposal.area)
          }}</span
          ><span class="chip">{{ label(proposal.status) }} · {{ proposal.canary_percent }}%</span>
        </div>
        <p class="small">{{ proposal.summary }}</p>
        <p class="faint small mono">
          根因：{{ label(proposal.root_cause) }} · 回归测试：{{ proposal.regression_test.name }}
        </p>
        <p class="faint small">回滚：{{ proposal.rollback.steps.join(' → ') }}</p>
        <div class="actions">
          <button
            v-if="proposal.status === 'proposed'"
            class="primary"
            :disabled="busy"
            @click="advance(proposal, 'approve')"
          >
            批准
          </button>
          <button
            v-if="proposal.status === 'approved'"
            class="primary"
            :disabled="busy"
            @click="advance(proposal, 'canary')"
          >
            灰度 100%
          </button>
          <button
            v-if="proposal.status === 'canary'"
            class="primary"
            :disabled="busy"
            @click="advance(proposal, 'apply')"
          >
            应用
          </button>
          <button
            v-if="['approved', 'canary', 'applied'].includes(proposal.status)"
            class="ghost"
            :disabled="busy"
            @click="advance(proposal, 'rollback')"
          >
            回滚
          </button>
        </div>
      </article>
    </section>

    <ul v-if="notices.length > 0" class="notices">
      <li v-for="(item, index) in notices" :key="index" class="notice-line">{{ item }}</li>
    </ul>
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
.tabs {
  display: flex;
  gap: 6px;
}
.tabs button {
  padding: 6px 12px;
  border-radius: 999px;
}
.tabs button.on {
  background: var(--panel-hover);
  color: var(--text);
  border-color: var(--border-strong);
}
.stack {
  display: grid;
  gap: 10px;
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
}
.row.selected {
  border-color: var(--accent);
}
.row-main {
  display: grid;
  gap: 1px;
  min-width: 0;
  flex: 1;
}
.query-select {
  text-align: left;
  border: 0;
  background: transparent;
  padding: 0;
}
.row-title {
  font-size: 12.5px;
}
.row-sub {
  font-size: 11px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.chip.ok {
  border-color: #24513c;
  color: var(--accent);
}
.inner {
  padding: 12px 14px;
  display: grid;
  gap: 8px;
}
.section-title {
  margin: 6px 0 0;
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--text-faint);
}
.entries {
  margin: 0;
  padding-left: 16px;
  display: grid;
  gap: 6px;
  font-size: 12.5px;
}
.small {
  font-size: 12px;
  margin: 0;
}
.empty {
  font-size: 12.5px;
  padding: 6px 0;
}
.line {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.link {
  color: var(--info);
  font-size: 11.5px;
  word-break: break-all;
}
.dims {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 2px;
  font-size: 11.5px;
}
.dims li {
  display: flex;
  justify-content: space-between;
  gap: 10px;
}
.facts {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px 14px;
}
.fact {
  display: flex;
  justify-content: space-between;
}
.k {
  font-size: 10.5px;
  text-transform: uppercase;
  letter-spacing: 0.07em;
  color: var(--text-faint);
}
.v {
  font-size: 12.5px;
}
.notices {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 3px;
}
.notice-line {
  font-size: 11.5px;
  color: var(--accent);
}
.err {
  margin: 0;
  font-size: 12px;
  color: var(--danger);
}
@media (max-width: 640px) {
  .tabs button {
    min-height: 44px;
    flex: 1;
  }
  .row {
    align-items: flex-start;
  }
}
</style>
