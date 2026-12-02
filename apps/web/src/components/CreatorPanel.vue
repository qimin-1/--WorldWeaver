<script setup lang="ts">
/**
 * Region creator panel (§22.2, §49.15).
 *
 * The whole pipeline is visible in one column: blueprint → approval → package → sandbox →
 * canary → active → retired. Nothing here is a shortcut: the buttons that appear are exactly the
 * transitions the status allows, and a failed sandbox removes the promotion button rather than
 * showing an error after the fact.
 *
 * The demo blueprint is synthetic (a fixture adapter), and its generated UI is rendered by
 * `UiSpecView` — data, not code.
 */
import { computed, onMounted, ref } from 'vue';

import {
  ApiFailure,
  api,
  type BlueprintView,
  type PackageView,
  type SandboxReport,
  type SimilarityHit,
} from '../api.js';
import { worldStore } from '../store.js';
import UiSpecView from './UiSpecView.vue';

const blueprints = ref<BlueprintView[]>([]);
const packages = ref<Record<string, PackageView>>({});
const reports = ref<Record<string, SandboxReport>>({});
const similar = ref<SimilarityHit[]>([]);
const busy = ref(false);
const error = ref<string | null>(null);
const notice = ref<string | null>(null);

const latest = computed(() => blueprints.value[blueprints.value.length - 1] ?? null);
const latestPackage = computed(() =>
  latest.value === null ? null : (packages.value[latest.value.blueprint_id] ?? null),
);
const latestReport = computed(() =>
  latestPackage.value === null ? null : (reports.value[latestPackage.value.package_id] ?? null),
);

function demoBlueprint(): Record<string, unknown> {
  const suffix = Date.now().toString(36).slice(-5);
  return {
    slug: `demo-feed-${suffix}`,
    title: 'Demo feed region',
    purpose:
      'Shows a synthetic feed region so the creation pipeline can be exercised without touching core code.',
    regionKind: 'information',
    providerCandidates: [{ name: 'demo', source: 'server-side fixture adapter', license: 'MIT' }],
    dataInputs: ['synthetic fixture items'],
    capabilities: ['demo.items.read.v1'],
    roles: ['observer'],
    memoryScopes: ['region:demo'],
    capacity: { workers: 1, observers: 2 },
    nodes: [],
    budget: { modelMinorPerDay: 0 },
    events: ['region.created'],
    uiSpec: {
      title: 'Demo feed',
      nodes: [
        { kind: 'heading', text: 'Synthetic feed', level: 1 },
        { kind: 'text', text: 'Rendered from a declarative spec by the host application.' },
        { kind: 'stat', label: 'Items', value: '3' },
        { kind: 'badge', label: 'sandbox', tone: 'warn' },
        {
          kind: 'section',
          title: 'Latest items',
          children: [
            { kind: 'list', items: ['first synthetic item', 'second synthetic item'] },
            { kind: 'link', label: 'Source', href: 'https://example.invalid/source' },
            { kind: 'button', label: 'Refresh', action: { kind: 'refresh' } },
          ],
        },
      ],
    },
    tests: ['contract:demo.items.read.v1'],
    rolloutPlan: { steps: ['canary', 'activate'] },
    exitPlan: {
      steps: ['stop tasks', 'export fixtures'],
      dataHandling: 'delete the fixture copies',
    },
    risks: ['synthetic data must not be mistaken for real news'],
  };
}

async function guard(action: () => Promise<void>): Promise<void> {
  busy.value = true;
  error.value = null;
  notice.value = null;
  try {
    await action();
  } catch (err) {
    error.value = err instanceof ApiFailure ? err.detail.message : 'the action failed';
  } finally {
    busy.value = false;
  }
}

async function load(): Promise<void> {
  blueprints.value = (await api.blueprints()).blueprints;
}

async function create(): Promise<void> {
  await guard(async () => {
    const result = await api.createBlueprint(demoBlueprint());
    similar.value = result.similar;
    notice.value =
      result.similar.length > 0
        ? `Created. ${result.similar.length} similar item(s) found — reusing one may be cheaper.`
        : 'Created. Nothing similar exists yet.';
    await load();
  });
}

async function step(
  blueprint: BlueprintView,
  action: 'approve' | 'package' | 'sandbox' | 'canary' | 'activate' | 'retire',
): Promise<void> {
  await guard(async () => {
    if (action === 'approve') {
      await api.approveBlueprint(blueprint.blueprint_id);
      notice.value = 'Approved. The blueprint can now be packaged.';
    } else if (action === 'package') {
      const result = await api.packageBlueprint(blueprint.blueprint_id);
      packages.value[blueprint.blueprint_id] = result.package;
      notice.value = `Packaged: ${result.package.digest.slice(0, 20)}…`;
    } else if (action === 'sandbox') {
      const pkg = packages.value[blueprint.blueprint_id];
      if (pkg === undefined) {
        error.value = 'Package it first.';
        return;
      }
      reports.value[pkg.package_id] = await api.runSandbox(pkg.package_id);
      notice.value = `Sandbox ${reports.value[pkg.package_id]!.status}.`;
    } else if (action === 'canary') {
      await api.promoteBlueprint(blueprint.blueprint_id);
      notice.value = 'In canary. Activate when you are satisfied.';
    } else if (action === 'activate') {
      await api.activateBlueprint(blueprint.blueprint_id);
      notice.value = 'Active.';
    } else {
      await api.retireBlueprint(blueprint.blueprint_id);
      notice.value = 'Retired, following its exit plan.';
    }
    await load();
  });
}

function can(blueprint: BlueprintView, action: string): boolean {
  const map: Record<string, string> = {
    approve: 'proposed',
    package: 'approved',
    sandbox: 'packaged',
    canary: 'tested',
    activate: 'canary',
    retire: 'active',
  };
  return map[action] === blueprint.status;
}

onMounted(() => void guard(load));
</script>

<template>
  <div class="panel-body">
    <header class="head">
      <div>
        <h2>Region creator</h2>
        <p class="dim" style="font-size: 12px">
          Blueprint → approval → package → sandbox → canary → active. A new region is data plus an
          adapter; nothing here changes the core.
        </p>
      </div>
      <button class="ghost" @click="worldStore.toggleCreator()">Close</button>
    </header>

    <div class="actions">
      <button class="primary" :disabled="busy" @click="create">New demo blueprint</button>
    </div>

    <p v-if="blueprints.length === 0" class="dim empty">
      No blueprints yet. The demo blueprint describes a synthetic feed region and is safe to create.
    </p>

    <ul v-else class="rows">
      <li v-for="blueprint in blueprints" :key="blueprint.blueprint_id" class="row">
        <div class="row-main">
          <span class="row-title">{{ blueprint.title }}</span>
          <span class="faint row-sub mono">
            {{ blueprint.slug }} · {{ blueprint.region_kind }} · v{{ blueprint.version }}
          </span>
        </div>
        <span class="chip">{{ blueprint.status }}</span>
      </li>
    </ul>

    <div v-if="latest" class="card inner">
      <h3 class="section-title">Pipeline · {{ latest.slug }}</h3>
      <div class="actions">
        <button
          v-if="can(latest, 'approve')"
          class="primary"
          :disabled="busy"
          @click="step(latest, 'approve')"
        >
          Approve blueprint
        </button>
        <button
          v-if="can(latest, 'package')"
          class="primary"
          :disabled="busy"
          @click="step(latest, 'package')"
        >
          Generate package
        </button>
        <button
          v-if="can(latest, 'sandbox')"
          class="primary"
          :disabled="busy"
          @click="step(latest, 'sandbox')"
        >
          Run sandbox
        </button>
        <button
          v-if="can(latest, 'canary')"
          class="primary"
          :disabled="busy"
          @click="step(latest, 'canary')"
        >
          Promote to canary
        </button>
        <button
          v-if="can(latest, 'activate')"
          class="primary"
          :disabled="busy"
          @click="step(latest, 'activate')"
        >
          Activate
        </button>
        <button
          v-if="can(latest, 'retire')"
          class="ghost"
          :disabled="busy"
          @click="step(latest, 'retire')"
        >
          Retire
        </button>
      </div>

      <p class="faint small">
        capabilities: {{ latest.capabilities.join(', ') }} · exit:
        {{ latest.exit_plan.dataHandling }}
      </p>

      <div v-if="latestPackage" class="package">
        <div class="fact">
          <span class="k">Package</span>
          <span class="v mono"
            >{{ latestPackage.version }} · {{ latestPackage.digest.slice(0, 24) }}…</span
          >
        </div>
        <div class="fact">
          <span class="k">Production secrets</span>
          <span class="v mono">
            {{ latestPackage.manifest.productionSecrets.length }} (a new region starts with none)
          </span>
        </div>
      </div>

      <div v-if="latestReport" class="report" :class="latestReport.status">
        <div class="fact">
          <span class="k">Sandbox</span>
          <span class="v">{{ latestReport.status }}</span>
        </div>
        <div class="fact">
          <span class="k">Contract</span>
          <span class="v mono">
            {{ latestReport.contract.filter((check) => check.passed).length }}/{{
              latestReport.contract.length
            }}
          </span>
        </div>
        <div class="fact">
          <span class="k">Faults</span>
          <span class="v mono">
            {{ latestReport.fault.filter((check) => check.passed).length }}/{{
              latestReport.fault.length
            }}
          </span>
        </div>
        <div class="fact">
          <span class="k">Cleanup</span>
          <span class="v mono">
            released {{ latestReport.cleanup.released }}, leaked {{ latestReport.cleanup.leaked }}
          </span>
        </div>
        <div class="fact">
          <span class="k">Production grants</span>
          <span class="v mono">{{ latestReport.productionGrants.length }}</span>
        </div>
        <ul v-if="latestReport.status === 'failed'" class="checks">
          <li
            v-for="check in [...latestReport.contract, ...latestReport.fault].filter(
              (item) => !item.passed,
            )"
            :key="check.name"
            class="faint small"
          >
            {{ check.name }}: {{ check.detail }}
          </li>
        </ul>
      </div>

      <h3 class="section-title">Generated UI (rendered from the spec)</h3>
      <UiSpecView :spec="latest.ui_spec" />
    </div>

    <ul v-if="similar.length > 0" class="notices">
      <li v-for="hit in similar" :key="hit.id" class="notice-line">
        similar {{ hit.kind }}: {{ hit.label }} — {{ hit.reason }}
      </li>
    </ul>
    <p v-if="notice" class="notice-text">{{ notice }}</p>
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
}

.inner {
  padding: 12px 14px;
  display: grid;
  gap: 10px;
}

.section-title {
  margin: 6px 0 0;
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--text-faint);
}

.fact {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  font-size: 12px;
}

.k {
  color: var(--text-faint);
  font-size: 10.5px;
  text-transform: uppercase;
  letter-spacing: 0.07em;
}

.report {
  display: grid;
  gap: 4px;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
}

.report.passed {
  border-color: #24513c;
}

.report.failed {
  border-color: #71222b;
}

.checks {
  margin: 4px 0 0;
  padding-left: 16px;
}

.empty {
  font-size: 12.5px;
  padding: 6px 0;
}

.small {
  font-size: 11.5px;
  margin: 0;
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
  color: var(--warn);
}

.notice-text {
  margin: 0;
  font-size: 11.5px;
  color: var(--accent);
}

.err {
  margin: 0;
  font-size: 12px;
  color: var(--danger);
}
</style>
