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
        ? 'Two identical runs produced the same hash — the backtest is reproducible.'
        : 'The replay hash differs; the engine is not deterministic.',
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
    note('Reads answered; the write was refused by default, as designed.');
  });
}

async function runMedia(): Promise<void> {
  await guard(async () => {
    const result = await api.mediaRender();
    media.value = { kind: result.outcome.kind, detail: result.outcome.detail };
    note(`Render manifest produced in the isolated workspace (${result.workspace}).`);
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
    error.value = err instanceof ApiFailure ? err.detail.message : 'the action failed';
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
      name: 'Demo Wire (synthetic)',
      url: 'https://example.invalid/demo-wire/feed.json',
      timezone: 'Asia/Shanghai',
      topics: ['release', 'security', 'projects'],
    });
    note('Added the synthetic demo source.');
    await loadNews();
  });
}

async function fetchNow(): Promise<void> {
  await guard(async () => {
    const report = await api.runNewsCycle();
    note(
      `Cycle: ${report.ran} fetched, ${report.inserted} new, ${report.skipped} skipped` +
        (report.failures.length > 0 ? `, ${report.failures.length} failing` : ''),
    );
    await loadNews();
  });
}

async function buildDigest(): Promise<void> {
  await guard(async () => {
    const result = await api.buildDigest();
    note(
      result.delivered
        ? `Digest built for ${result.digest?.digest_date ?? 'today'}.`
        : `No digest: ${result.reason ?? 'nothing to say'}.`,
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
      summary:
        'A synthetic proposal raised from the demo news item: reads public repository metadata and reports license, release and dependency signals.',
      capabilities: ['public.repo.read.v1'],
      effortEstimate: '1-2 days',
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
    note(`Proposal created from “${candidate.title.slice(0, 48)}…”.`);
    await loadDiscovery();
  });
}

async function decide(proposal: ProjectProposalView, approve: boolean): Promise<void> {
  await guard(async () => {
    if (approve) {
      const result = await api.approveDiscoveryProposal(proposal.proposal_id);
      note(`Approved — handed to the region-creator as ${String(result.handoff['kind'])}.`);
    } else {
      await api.rejectDiscoveryProposal(proposal.proposal_id);
      note('Proposal rejected.');
    }
    await loadDiscovery();
  });
}

async function raiseOptimization(): Promise<void> {
  const sample = openFeedback.value[0];
  if (sample === undefined) {
    error.value = 'File a problem on a task first — a proposal needs a failing sample.';
    return;
  }
  await guard(async () => {
    await api.proposeOptimization({
      area: 'verifier',
      title: 'Require a source citation for numeric claims',
      rootCause: 'verification_missing',
      summary: `Raised from user feedback on task ${sample.task_id.slice(0, 8)}: ${sample.note}`,
      sampleTaskIds: [sample.task_id],
      proposedChange: { verifier: 'reject numeric claims without a source citation' },
      regressionTest: {
        name: 'verifier/unsourced-number',
        description: 'replays the sample and expects a failed verification before the change',
        sample_task_ids: [sample.task_id],
      },
      rollback: { steps: ['restore the previous verifier'], verified_by: 'user:operator' },
    });
    note('Optimisation proposed from the newest feedback sample.');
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
    else await api.rollbackOptimization(proposal.proposal_id, 'rolled back from the review panel');
    note(`${proposal.title}: ${step} done.`);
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
        <h2>Work</h2>
        <p class="dim" style="font-size: 12px">
          News, project discovery, review and the domain regions. Each region can only do what its
          capability list allows.
        </p>
      </div>
      <button class="ghost" @click="worldStore.toggleWork()">Close</button>
    </header>

    <div class="tabs" role="tablist">
      <button
        role="tab"
        :aria-selected="tab === 'news'"
        :class="{ on: tab === 'news' }"
        @click="tab = 'news'"
      >
        News
      </button>
      <button
        role="tab"
        :aria-selected="tab === 'discovery'"
        :class="{ on: tab === 'discovery' }"
        @click="tab = 'discovery'"
      >
        Discovery
      </button>
      <button
        role="tab"
        :aria-selected="tab === 'review'"
        :class="{ on: tab === 'review' }"
        @click="tab = 'review'"
      >
        Review
      </button>
      <button
        role="tab"
        :aria-selected="tab === 'domains'"
        :class="{ on: tab === 'domains' }"
        @click="tab = 'domains'"
      >
        Domains
      </button>
    </div>

    <!-- ---------------------------------------------------------------- news -->
    <section v-if="tab === 'news'" class="stack">
      <div class="actions">
        <button v-if="sources.length === 0" class="primary" :disabled="busy" @click="addDemoSource">
          Add demo source
        </button>
        <button class="primary" :disabled="busy || sources.length === 0" @click="fetchNow">
          Fetch now
        </button>
        <button class="primary" :disabled="busy || sources.length === 0" @click="buildDigest">
          Build today's digest
        </button>
      </div>

      <p v-if="sources.length === 0" class="dim empty">
        No sources yet. The demo source is synthetic — its name says so, and its links point at
        example.invalid.
      </p>
      <ul v-else class="rows">
        <li v-for="source in sources" :key="source.id" class="row">
          <div class="row-main">
            <span class="row-title">{{ source.name }}</span>
            <span class="faint row-sub mono">
              {{ source.url }} · {{ source.timezone }} ·
              {{ source.lastFetchedAt ? `last ${time(source.lastFetchedAt)}` : 'never fetched' }}
            </span>
          </div>
          <span class="chip" :class="source.active ? 'ok' : 'bad'">
            {{ source.active ? 'active' : 'paused' }}
          </span>
        </li>
      </ul>

      <div v-if="digest" class="card inner">
        <h3 class="section-title">Digest {{ digest.digest_date }} · {{ digest.timezone }}</h3>

        <h4 class="sub">Facts</h4>
        <p v-if="digest.facts.length === 0" class="dim small">No facts in this digest.</p>
        <ul v-else class="entries">
          <li v-for="entry in digest.facts" :key="entry.url">
            <a :href="entry.url" target="_blank" rel="noreferrer">{{ entry.title }}</a>
            <span class="faint small">
              — {{ entry.source
              }}<span v-if="entry.also_reported_by.length"
                >, also {{ entry.also_reported_by.join(', ') }}</span
              >
            </span>
          </li>
        </ul>

        <h4 class="sub">Opinion and analysis</h4>
        <p v-if="digest.opinions.length === 0" class="dim small">
          No opinion pieces in this digest.
        </p>
        <ul v-else class="entries">
          <li v-for="entry in digest.opinions" :key="entry.url">
            <a :href="entry.url" target="_blank" rel="noreferrer">{{ entry.title }}</a>
            <span class="faint small"> — {{ entry.source }}</span>
          </li>
        </ul>
      </div>
      <p v-else class="dim empty">No digest yet for this tenant.</p>
    </section>

    <!-- ----------------------------------------------------------- discovery -->
    <section v-else-if="tab === 'discovery'" class="stack">
      <h3 class="section-title">Candidates raised by news</h3>
      <p v-if="candidates.length === 0" class="dim empty">
        Nothing raised. Run a news cycle first; a candidate still needs repository evidence before
        it can become a proposal.
      </p>
      <ul v-else class="rows">
        <li v-for="candidate in candidates" :key="candidate.news_item_id" class="row">
          <div class="row-main">
            <span class="row-title">{{ candidate.title }}</span>
            <span class="faint row-sub">{{ candidate.source }} · needs repository evidence</span>
          </div>
          <button class="ghost" :disabled="busy" @click="proposeFromCandidate(candidate)">
            Score a synthetic repo
          </button>
        </li>
      </ul>

      <h3 class="section-title">Proposals</h3>
      <p v-if="proposals.length === 0" class="dim empty">No proposals yet.</p>
      <article v-for="proposal in proposals" :key="proposal.proposal_id" class="card inner">
        <div class="line">
          <strong>{{ proposal.name }}</strong>
          <span class="chip mono">score {{ proposal.score }}</span>
          <span class="chip" :class="proposal.status === 'proposed' ? '' : 'ok'">{{
            proposal.status
          }}</span>
        </div>
        <a :href="proposal.repo_url" target="_blank" rel="noreferrer" class="link mono">
          {{ proposal.repo_url }}
        </a>
        <p class="small">{{ proposal.summary }}</p>
        <ul class="dims">
          <li v-for="dim in proposal.breakdown" :key="dim.key">
            <span class="faint">{{ dim.label }}</span>
            <span class="mono">{{ dim.score }}/5 · +{{ dim.points }}</span>
          </li>
        </ul>
        <div v-if="proposal.status === 'proposed'" class="actions">
          <button class="primary" :disabled="busy" @click="decide(proposal, true)">
            Approve for creation
          </button>
          <button class="ghost" :disabled="busy" @click="decide(proposal, false)">Reject</button>
        </div>
        <p v-else class="faint small">
          Approval hands the idea to the region-creator; it does not install anything here.
        </p>
      </article>
    </section>

    <!-- -------------------------------------------------------------- review -->
    <section v-else-if="tab === 'review'" class="stack">
      <div v-if="metrics" class="facts card inner">
        <div class="fact">
          <span class="k">Tasks</span><span class="v mono">{{ metrics.tasks.total }}</span>
        </div>
        <div class="fact">
          <span class="k">Succeeded</span><span class="v mono">{{ metrics.tasks.succeeded }}</span>
        </div>
        <div class="fact">
          <span class="k">Failed</span><span class="v mono">{{ metrics.tasks.failed }}</span>
        </div>
        <div class="fact">
          <span class="k">Unknown</span
          ><span class="v mono">{{ metrics.tasks.result_unknown }}</span>
        </div>
        <div class="fact">
          <span class="k">Failure rate</span><span class="v mono">{{ metrics.failure_rate }}%</span>
        </div>
        <div class="fact">
          <span class="k">Retries</span><span class="v mono">{{ metrics.retries }}</span>
        </div>
        <div class="fact">
          <span class="k">Spent (minor)</span
          ><span class="v mono">{{ metrics.spent_model_minor }}</span>
        </div>
        <div class="fact">
          <span class="k">Lease waits</span
          ><span class="v mono">{{ metrics.lease_conflicts }}</span>
        </div>
      </div>

      <h3 class="section-title">User feedback</h3>
      <p v-if="feedback.length === 0" class="dim empty">
        No feedback yet. Open a task from the timeline and report a problem there.
      </p>
      <ul v-else class="rows">
        <li v-for="item in feedback" :key="item.feedback_id" class="row">
          <div class="row-main">
            <span class="row-title">{{ item.note }}</span>
            <span class="faint row-sub mono">
              {{ item.kind }} · task {{ item.task_id.slice(0, 8) }} · {{ time(item.created_at) }}
            </span>
          </div>
          <span class="chip" :class="item.proposal_id ? 'ok' : ''">
            {{ item.proposal_id ? 'linked' : 'open' }}
          </span>
        </li>
      </ul>

      <div class="actions">
        <button
          class="primary"
          :disabled="busy || openFeedback.length === 0"
          @click="raiseOptimization"
        >
          Propose from newest feedback
        </button>
      </div>

      <h3 class="section-title">Optimisation proposals</h3>
      <p v-if="optimizations.length === 0" class="dim empty">No proposals yet.</p>
      <article v-for="proposal in optimizations" :key="proposal.proposal_id" class="card inner">
        <div class="line">
          <strong>{{ proposal.title }}</strong>
          <span class="chip mono">{{ proposal.area }}</span>
          <span class="chip">{{ proposal.status }} · {{ proposal.canary_percent }}%</span>
        </div>
        <p class="small">{{ proposal.summary }}</p>
        <p class="faint small mono">
          root cause: {{ proposal.root_cause }} · test: {{ proposal.regression_test.name }}
        </p>
        <p class="faint small">rollback: {{ proposal.rollback.steps.join(' → ') }}</p>
        <div class="actions">
          <button
            v-if="proposal.status === 'proposed'"
            class="primary"
            :disabled="busy"
            @click="advance(proposal, 'approve')"
          >
            Approve
          </button>
          <button
            v-if="proposal.status === 'approved'"
            class="primary"
            :disabled="busy"
            @click="advance(proposal, 'canary')"
          >
            Canary 100%
          </button>
          <button
            v-if="proposal.status === 'canary'"
            class="primary"
            :disabled="busy"
            @click="advance(proposal, 'apply')"
          >
            Apply
          </button>
          <button
            v-if="['approved', 'canary', 'applied'].includes(proposal.status)"
            class="ghost"
            :disabled="busy"
            @click="advance(proposal, 'rollback')"
          >
            Roll back
          </button>
        </div>
      </article>
    </section>

    <!-- ------------------------------------------------------------- domains -->
    <section v-else class="stack">
      <article class="card inner">
        <div class="line">
          <strong>Quant · backtest only</strong>
          <span class="chip mono">quant.backtest.run.v1</span>
        </div>
        <p class="faint small">
          The price series is derived from the dataset version, so the same data and parameters must
          produce the same hash. Live trading is refused by name.
        </p>
        <div class="actions">
          <button class="primary small" :disabled="busy" @click="runQuant">
            Run backtest twice
          </button>
        </div>
        <div v-if="quant" class="report" :class="quant.reproducible ? 'passed' : 'failed'">
          <div class="fact">
            <span class="k">Reproducible</span>
            <span class="v">{{ quant.reproducible ? 'yes' : 'no' }}</span>
          </div>
          <div class="fact">
            <span class="k">Hash</span>
            <span class="v mono">{{ quant.hash.slice(0, 26) }}…</span>
          </div>
          <div class="fact">
            <span class="k">Trades / equity</span>
            <span class="v mono">{{ quant.trades }} · {{ quant.equity }}</span>
          </div>
        </div>
      </article>

      <article class="card inner">
        <div class="line">
          <strong>Commerce · read-only by default</strong>
          <span class="chip mono">commerce.orders.update.v1</span>
        </div>
        <p class="faint small">
          Reads are declared capabilities. A write needs explicit authorisation and a held lease, so
          this button deliberately sends neither and must be refused.
        </p>
        <div class="actions">
          <button class="primary small" :disabled="busy" @click="runCommerce">
            Read three, attempt one write
          </button>
        </div>
        <div v-if="commerce" class="report failed">
          <div class="fact">
            <span class="k">Reads answered</span>
            <span class="v mono">{{ commerce.ok }}/3</span>
          </div>
          <div class="fact">
            <span class="k">Write</span>
            <span class="v mono">{{ commerce.write }}</span>
          </div>
        </div>
      </article>

      <article class="card inner">
        <div class="line">
          <strong>Media · isolated workspace</strong>
          <span class="chip mono">media.render.run.v1</span>
        </div>
        <p class="faint small">
          The renderer refuses any path outside its workspace, writes a manifest, then cleans up.
          This build has no encoder — the manifest says so.
        </p>
        <div class="actions">
          <button class="primary small" :disabled="busy" @click="runMedia">
            Render a synthetic job
          </button>
        </div>
        <div v-if="media" class="report" :class="media.kind === 'ok' ? 'passed' : 'failed'">
          <div class="fact">
            <span class="k">Outcome</span>
            <span class="v mono">{{ media.kind }}</span>
          </div>
          <div class="fact">
            <span class="k">Manifest hash</span>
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
