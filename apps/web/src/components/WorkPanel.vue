<script setup lang="ts">
/**
 * Work panel: the three information regions (§22, §13.4).
 *
 *  - **News** shows sources, runs a fetch, and renders the day's digest with facts and opinions
 *    apart. Every entry links to its source; the demo source says "synthetic" in its name.
 *  - **Discovery** lists candidates raised by news (each says it still needs repository evidence)
 *    and the scored proposals, which can be approved into a region-creation handoff — no install
 *    button exists because the region has no install capability.
 *  - **Review** shows the metrics from facts, the user's feedback, and optimisation proposals with
 *    the approve → canary → apply → rollback path laid out in that order.
 */
import { computed, onMounted, ref, watch } from 'vue';

import {
  ApiFailure,
  api,
  type DigestView,
  type DiscoveryCandidateView,
  type FeedbackView,
  type MetricsView,
  type NewsSourceView,
  type OptimizationView,
  type ProjectProposalView,
} from '../api.js';
import { humanError, label } from '../labels.js';
import { worldStore } from '../store.js';

type Tab = 'news' | 'discovery' | 'review' | 'domains';

const state = worldStore.state;
const tab = ref<Tab>('news');
const busy = ref(false);
const error = ref<string | null>(null);

const sources = ref<NewsSourceView[]>([]);
const digest = ref<DigestView | null>(null);
const candidates = ref<DiscoveryCandidateView[]>([]);
const proposals = ref<ProjectProposalView[]>([]);
const metrics = ref<MetricsView | null>(null);
const optimizations = ref<OptimizationView[]>([]);
const feedback = ref<FeedbackView[]>([]);
const notices = ref<string[]>([]);

const openFeedback = computed(() => feedback.value.filter((item) => item.proposal_id === null));

/** Domain-region demonstrations (§49.19–21). */
const quant = ref<{
  hash: string;
  replay: string;
  reproducible: boolean;
  equity: number;
  trades: number;
} | null>(null);
const commerce = ref<{ ok: number; write: string } | null>(null);
const media = ref<{ kind: string; detail: string } | null>(null);

async function runQuant(): Promise<void> {
  await guard(async () => {
    const result = await api.quantBacktest({ fast: 5, slow: 20, bars: 120 });
    quant.value = {
      hash: result.first.resultHash,
      replay: result.replay.resultHash,
      reproducible: result.reproducible,
      equity: result.first.finalEquity,
      trades: result.first.trades,
    };
    note(
      result.reproducible
        ? '两次相同参数的运行得到同一个哈希——回测可复现。'
        : '回放哈希不一致；引擎不确定。',
    );
  });
}

async function runCommerce(): Promise<void> {
  await guard(async () => {
    const read = await api.commerceRead();
    const write = await api.commerceWrite();
    commerce.value = {
      ok: read.results.filter((item) => item.kind === 'ok').length,
      write: write.detail,
    };
    note('读取请求已应答；写入按默认策略被拒绝——这正是设计意图。');
  });
}

async function runMedia(): Promise<void> {
  await guard(async () => {
    const result = await api.mediaRender();
    media.value = { kind: result.outcome.kind, detail: result.outcome.detail };
    note(`已在隔离工作区生成渲染清单（${result.workspace}）。`);
  });
}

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

async function loadNews(): Promise<void> {
  const [sourceList, digests] = await Promise.all([api.newsSources(), api.newsDigests()]);
  sources.value = sourceList.sources;
  digest.value = digests.digests[0] ?? null;
}

async function loadDiscovery(): Promise<void> {
  const [candidateList, proposalList] = await Promise.all([
    api.discoveryCandidates(),
    api.discoveryProposals(),
  ]);
  candidates.value = candidateList.candidates;
  proposals.value = proposalList.proposals;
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
    if (tab.value === 'news') await loadNews();
    else if (tab.value === 'discovery') await loadDiscovery();
    else if (tab.value === 'review') await loadReview();
    // The domains tab has no server-backed state until a button is pressed.
  });
}

async function addDemoSource(): Promise<void> {
  await guard(async () => {
    await api.addNewsSource({
      name: '演示新闻源（合成）',
      url: 'https://example.invalid/demo-wire/feed.json',
      timezone: 'Asia/Shanghai',
      topics: ['release', 'security', 'projects'],
    });
    note('已添加合成演示源。');
    await loadNews();
  });
}

async function fetchNow(): Promise<void> {
  await guard(async () => {
    const report = await api.runNewsCycle();
    note(
      `本轮：抓取 ${report.ran}，新增 ${report.inserted}，跳过 ${report.skipped}` +
        (report.failures.length > 0 ? `，失败 ${report.failures.length}` : ''),
    );
    await loadNews();
  });
}

async function buildDigest(): Promise<void> {
  await guard(async () => {
    const result = await api.buildDigest();
    note(
      result.delivered
        ? `已生成 ${result.digest?.digest_date ?? '今日'} 的简报。`
        : `未生成简报：${result.reason ?? '没有可播报的内容'}。`,
    );
    await loadNews();
  });
}

/** A candidate cannot be promoted without repository evidence — the panel says so, and so does the API. */
async function proposeFromCandidate(candidate: DiscoveryCandidateView): Promise<void> {
  await guard(async () => {
    await api.createDiscoveryProposal({
      name: 'acme/repo-audit-cli',
      repoUrl: 'https://github.com/acme/repo-audit-cli',
      version: 'synthetic-demo',
      license: 'Apache-2.0',
      summary: '由演示新闻条目生成的合成提案：读取公开仓库元数据，报告许可证、发布与依赖信号。',
      capabilities: ['public.repo.read.v1'],
      effortEstimate: '1-2 天',
      dimensions: {
        goal_fit: { score: 4, evidence: 'https://github.com/acme/repo-audit-cli#readme' },
        maintenance: { score: 3, evidence: 'commit:synthetic-demo' },
        license: { score: 5, evidence: 'license:Apache-2.0' },
        interface: { score: 4, evidence: 'https://github.com/acme/repo-audit-cli#cli' },
        resource_fit: { score: 4, evidence: 'tag:synthetic-demo' },
        data_risk: { score: 1, evidence: 'https://github.com/acme/repo-audit-cli#security' },
        overlap: { score: 2, evidence: 'issue:synthetic-overlap-check' },
      },
    });
    note(`已从「${candidate.title.slice(0, 48)}…」创建提案。`);
    await loadDiscovery();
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
      <div>
        <h2>工作</h2>
        <p class="dim" style="font-size: 12px">
          新闻、项目发现、审核与领域区域。每个区域只能做它的能力清单允许的事情。
        </p>
      </div>
      <button class="ghost" @click="worldStore.toggleWork()">关闭</button>
    </header>

    <div class="tabs" role="tablist">
      <button
        role="tab"
        :aria-selected="tab === 'news'"
        :class="{ on: tab === 'news' }"
        @click="tab = 'news'"
      >
        新闻
      </button>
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
        :aria-selected="tab === 'review'"
        :class="{ on: tab === 'review' }"
        @click="tab = 'review'"
      >
        审核
      </button>
      <button
        role="tab"
        :aria-selected="tab === 'domains'"
        :class="{ on: tab === 'domains' }"
        @click="tab = 'domains'"
      >
        领域
      </button>
    </div>

    <!-- ---------------------------------------------------------------- news -->
    <section v-if="tab === 'news'" class="stack">
      <div class="actions">
        <button v-if="sources.length === 0" class="primary" :disabled="busy" @click="addDemoSource">
          添加演示源
        </button>
        <button class="primary" :disabled="busy || sources.length === 0" @click="fetchNow">
          立即抓取
        </button>
        <button class="primary" :disabled="busy || sources.length === 0" @click="buildDigest">
          生成今日简报
        </button>
      </div>

      <p v-if="sources.length === 0" class="dim empty">
        还没有新闻源。演示源是合成的——名字里写明了，链接指向 example.invalid。
      </p>
      <ul v-else class="rows">
        <li v-for="source in sources" :key="source.id" class="row">
          <div class="row-main">
            <span class="row-title">{{ source.name }}</span>
            <span class="faint row-sub mono">
              {{ source.url }} · {{ source.timezone }} ·
              {{ source.lastFetchedAt ? `上次抓取 ${time(source.lastFetchedAt)}` : '尚未抓取' }}
            </span>
          </div>
          <span class="chip" :class="source.active ? 'ok' : 'bad'">
            {{ source.active ? '启用' : '暂停' }}
          </span>
        </li>
      </ul>

      <div v-if="digest" class="card inner">
        <h3 class="section-title">简报 {{ digest.digest_date }} · {{ digest.timezone }}</h3>

        <h4 class="sub">事实</h4>
        <p v-if="digest.facts.length === 0" class="dim small">本期简报没有事实类条目。</p>
        <ul v-else class="entries">
          <li v-for="entry in digest.facts" :key="entry.url">
            <a :href="entry.url" target="_blank" rel="noreferrer">{{ entry.title }}</a>
            <span class="faint small">
              — {{ entry.source
              }}<span v-if="entry.also_reported_by.length"
                >，另见 {{ entry.also_reported_by.join('、') }}</span
              >
            </span>
          </li>
        </ul>

        <h4 class="sub">观点与分析</h4>
        <p v-if="digest.opinions.length === 0" class="dim small">本期简报没有观点类条目。</p>
        <ul v-else class="entries">
          <li v-for="entry in digest.opinions" :key="entry.url">
            <a :href="entry.url" target="_blank" rel="noreferrer">{{ entry.title }}</a>
            <span class="faint small"> — {{ entry.source }}</span>
          </li>
        </ul>
      </div>
      <p v-else class="dim empty">当前租户还没有简报。</p>
    </section>

    <!-- ----------------------------------------------------------- discovery -->
    <section v-else-if="tab === 'discovery'" class="stack">
      <h3 class="section-title">新闻引出的候选项</h3>
      <p v-if="candidates.length === 0" class="dim empty">
        还没有候选项。先跑一轮新闻抓取；候选项在成为提案前仍然需要仓库证据。
      </p>
      <ul v-else class="rows">
        <li v-for="candidate in candidates" :key="candidate.news_item_id" class="row">
          <div class="row-main">
            <span class="row-title">{{ candidate.title }}</span>
            <span class="faint row-sub">{{ candidate.source }} · 需要仓库证据</span>
          </div>
          <button class="ghost" :disabled="busy" @click="proposeFromCandidate(candidate)">
            为合成仓库打分
          </button>
        </li>
      </ul>

      <h3 class="section-title">提案</h3>
      <p v-if="proposals.length === 0" class="dim empty">还没有提案。</p>
      <article v-for="proposal in proposals" :key="proposal.proposal_id" class="card inner">
        <div class="line">
          <strong>{{ proposal.name }}</strong>
          <span class="chip mono">得分 {{ proposal.score }}</span>
          <span class="chip" :class="proposal.status === 'proposed' ? '' : 'ok'">{{
            label(proposal.status)
          }}</span>
        </div>
        <a :href="proposal.repo_url" target="_blank" rel="noreferrer" class="link mono">
          {{ proposal.repo_url }}
        </a>
        <p class="small">{{ proposal.summary }}</p>
        <ul class="dims">
          <li v-for="dim in proposal.breakdown" :key="dim.key">
            <span class="faint">{{ label(dim.key) }}</span>
            <span class="mono">{{ dim.score }}/5 · +{{ dim.points }}</span>
          </li>
        </ul>
        <div v-if="proposal.status === 'proposed'" class="actions">
          <button class="primary" :disabled="busy" @click="decide(proposal, true)">
            批准进入创建
          </button>
          <button class="ghost" :disabled="busy" @click="decide(proposal, false)">拒绝</button>
        </div>
        <p v-else class="faint small">批准只是把这个想法交给区域创建器，不会在这里安装任何东西。</p>
      </article>
    </section>

    <!-- -------------------------------------------------------------- review -->
    <section v-else-if="tab === 'review'" class="stack">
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
            <span class="row-title">{{ item.note }}</span>
            <span class="faint row-sub mono">
              {{ label(item.kind) }} · 任务 {{ item.task_id.slice(0, 8) }} ·
              {{ time(item.created_at) }}
            </span>
          </div>
          <span class="chip" :class="item.proposal_id ? 'ok' : ''">
            {{ item.proposal_id ? '已关联提案' : '待处理' }}
          </span>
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
          <strong>{{ proposal.title }}</strong>
          <span class="chip mono">{{ label(proposal.area) }}</span>
          <span class="chip">{{ label(proposal.status) }} · {{ proposal.canary_percent }}%</span>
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

    <!-- ------------------------------------------------------------- domains -->
    <section v-else class="stack">
      <article class="card inner">
        <div class="line">
          <strong>量化 · 仅回测</strong>
          <span class="chip mono">quant.backtest.run.v1</span>
        </div>
        <p class="faint small">
          价格序列由数据集版本推导，所以同样的数据和参数必须产生同样的哈希。实盘交易按名称直接拒绝。
        </p>
        <div class="actions">
          <button class="primary small" :disabled="busy" @click="runQuant">连跑两次回测</button>
        </div>
        <div v-if="quant" class="report" :class="quant.reproducible ? 'passed' : 'failed'">
          <div class="fact">
            <span class="k">可复现</span>
            <span class="v">{{ quant.reproducible ? '是' : '否' }}</span>
          </div>
          <div class="fact">
            <span class="k">哈希</span>
            <span class="v mono">{{ quant.hash.slice(0, 26) }}…</span>
          </div>
          <div class="fact">
            <span class="k">交易数 / 净值</span>
            <span class="v mono">{{ quant.trades }} · {{ quant.equity }}</span>
          </div>
        </div>
      </article>

      <article class="card inner">
        <div class="line">
          <strong>商业 · 默认只读</strong>
          <span class="chip mono">commerce.orders.update.v1</span>
        </div>
        <p class="faint small">
          读取是已声明能力。写入需要显式授权并持有租约，所以这个按钮故意两者都不带，必须被拒绝。
        </p>
        <div class="actions">
          <button class="primary small" :disabled="busy" @click="runCommerce">
            读三次，尝试一次写入
          </button>
        </div>
        <div v-if="commerce" class="report failed">
          <div class="fact">
            <span class="k">读取应答</span>
            <span class="v mono">{{ commerce.ok }}/3</span>
          </div>
          <div class="fact">
            <span class="k">写入</span>
            <span class="v mono">{{ commerce.write }}</span>
          </div>
        </div>
      </article>

      <article class="card inner">
        <div class="line">
          <strong>媒体 · 隔离工作区</strong>
          <span class="chip mono">media.render.run.v1</span>
        </div>
        <p class="faint small">
          渲染器拒绝工作区之外的任何路径，写出清单后清理现场。这个版本没有编码器——清单里会注明。
        </p>
        <div class="actions">
          <button class="primary small" :disabled="busy" @click="runMedia">渲染一个合成任务</button>
        </div>
        <div v-if="media" class="report" :class="media.kind === 'ok' ? 'passed' : 'failed'">
          <div class="fact">
            <span class="k">结果</span>
            <span class="v mono">{{ media.kind }}</span>
          </div>
          <div class="fact">
            <span class="k">清单哈希</span>
            <span class="v mono">{{ media.detail.slice(0, 26) }}…</span>
          </div>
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
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.chip.ok {
  border-color: #24513c;
  color: var(--accent);
}

.chip.bad {
  border-color: #71222b;
  color: var(--danger);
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

.sub {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--text-dim);
}

.entries {
  margin: 0;
  padding-left: 16px;
  display: grid;
  gap: 6px;
  font-size: 12.5px;
}

.entries a {
  color: var(--info);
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
</style>
