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
import { humanError, label } from '../labels.js';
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
    title: '演示信息流区域',
    purpose: '展示一个合成的信息流区域，用来走通创建流水线，不需要改动核心代码。',
    regionKind: 'information',
    providerCandidates: [{ name: 'demo', source: '服务端固定适配器', license: 'MIT' }],
    dataInputs: ['合成固定数据'],
    capabilities: ['demo.items.read.v1'],
    roles: ['observer'],
    memoryScopes: ['region:demo'],
    capacity: { workers: 1, observers: 2 },
    nodes: [],
    budget: { modelMinorPerDay: 0 },
    events: ['region.created'],
    uiSpec: {
      title: '演示信息流',
      nodes: [
        { kind: 'heading', text: '合成信息流', level: 1 },
        { kind: 'text', text: '由宿主应用按声明式规范渲染。' },
        { kind: 'stat', label: '条目', value: '3' },
        { kind: 'badge', label: '沙箱', tone: 'warn' },
        {
          kind: 'section',
          title: '最新条目',
          children: [
            { kind: 'list', items: ['第一条合成数据', '第二条合成数据'] },
            { kind: 'link', label: '来源', href: 'https://example.invalid/source' },
            { kind: 'button', label: '刷新', action: { kind: 'refresh' } },
          ],
        },
      ],
    },
    tests: ['contract:demo.items.read.v1'],
    testPlan: {
      contract: ['contract:demo.items.read.v1'],
      fault: ['fault:timeout:demo.items.read.v1'],
      security: ['security:no-write'],
      recovery: ['recovery:restart'],
    },
    rolloutPlan: { steps: ['canary', 'activate'] },
    exitPlan: {
      steps: ['停止任务', '导出固定数据'],
      dataHandling: '删除固定数据副本',
    },
    risks: ['合成数据不能被误认为真实新闻'],
  };
}

async function guard(action: () => Promise<void>): Promise<void> {
  busy.value = true;
  error.value = null;
  notice.value = null;
  try {
    await action();
  } catch (err) {
    error.value = err instanceof ApiFailure ? humanError(err, '操作失败') : '操作失败';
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
        ? `已创建。发现 ${result.similar.length} 个相似条目——复用可能更省事。`
        : '已创建。目前没有相似条目。';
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
      notice.value = '已批准。蓝图现在可以打包了。';
    } else if (action === 'package') {
      const result = await api.packageBlueprint(blueprint.blueprint_id);
      packages.value[blueprint.blueprint_id] = result.package;
      notice.value = `已打包：${result.package.digest.slice(0, 20)}…`;
    } else if (action === 'sandbox') {
      const pkg = packages.value[blueprint.blueprint_id];
      if (pkg === undefined) {
        error.value = '请先打包。';
        return;
      }
      reports.value[pkg.package_id] = await api.runSandbox(pkg.package_id);
      notice.value = `沙箱结果：${label(reports.value[pkg.package_id]!.status)}。`;
    } else if (action === 'canary') {
      await api.promoteBlueprint(blueprint.blueprint_id);
      notice.value = '已进入灰度。满意后再激活。';
    } else if (action === 'activate') {
      await api.activateBlueprint(blueprint.blueprint_id);
      notice.value = '已激活。';
    } else {
      await api.retireBlueprint(blueprint.blueprint_id);
      notice.value = '已按退出计划退役。';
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
        <h2>区域创建器</h2>
        <p class="dim" style="font-size: 12px">
          蓝图 → 审批 → 打包 → 沙箱 → 灰度 → 激活。新区域是数据加适配器，这里不会改动核心。
        </p>
      </div>
      <button class="ghost" @click="worldStore.toggleCreator()">关闭</button>
    </header>

    <div class="actions">
      <button class="primary" :disabled="busy" @click="create">新建演示蓝图</button>
    </div>

    <p v-if="blueprints.length === 0" class="dim empty">
      还没有蓝图。演示蓝图描述一个合成的信息流区域，创建它是安全的。
    </p>

    <ul v-else class="rows">
      <li v-for="blueprint in blueprints" :key="blueprint.blueprint_id" class="row">
        <div class="row-main">
          <span class="row-title">{{ blueprint.title }}</span>
          <span class="faint row-sub mono">
            {{ blueprint.slug }} · {{ label(blueprint.region_kind) }} · v{{ blueprint.version }}
          </span>
        </div>
        <span class="chip">{{ label(blueprint.status) }}</span>
      </li>
    </ul>

    <div v-if="latest" class="card inner">
      <h3 class="section-title">流水线 · {{ latest.slug }}</h3>
      <div class="actions">
        <button
          v-if="can(latest, 'approve')"
          class="primary"
          :disabled="busy"
          @click="step(latest, 'approve')"
        >
          批准蓝图
        </button>
        <button
          v-if="can(latest, 'package')"
          class="primary"
          :disabled="busy"
          @click="step(latest, 'package')"
        >
          生成包
        </button>
        <button
          v-if="can(latest, 'sandbox')"
          class="primary"
          :disabled="busy"
          @click="step(latest, 'sandbox')"
        >
          运行沙箱
        </button>
        <button
          v-if="can(latest, 'canary')"
          class="primary"
          :disabled="busy"
          @click="step(latest, 'canary')"
        >
          推进到灰度
        </button>
        <button
          v-if="can(latest, 'activate')"
          class="primary"
          :disabled="busy"
          @click="step(latest, 'activate')"
        >
          激活
        </button>
        <button
          v-if="can(latest, 'retire')"
          class="ghost"
          :disabled="busy"
          @click="step(latest, 'retire')"
        >
          退役
        </button>
      </div>

      <p class="faint small">
        能力：{{ latest.capabilities.join('、') }} · 退出计划：
        {{ latest.exit_plan.dataHandling }}
      </p>

      <div v-if="latestPackage" class="package">
        <div class="fact">
          <span class="k">包</span>
          <span class="v mono"
            >{{ latestPackage.version }} · {{ latestPackage.digest.slice(0, 24) }}…</span
          >
        </div>
        <div class="fact">
          <span class="k">生产密钥</span>
          <span class="v mono">
            {{ latestPackage.manifest.productionSecrets.length }}（新区域从零开始）
          </span>
        </div>
      </div>

      <div v-if="latestReport" class="report" :class="latestReport.status">
        <div class="fact">
          <span class="k">沙箱</span>
          <span class="v">{{ label(latestReport.status) }}</span>
        </div>
        <div class="fact">
          <span class="k">契约检查</span>
          <span class="v mono">
            {{ latestReport.contract.filter((check) => check.passed).length }}/{{
              latestReport.contract.length
            }}
          </span>
        </div>
        <div class="fact">
          <span class="k">故障注入</span>
          <span class="v mono">
            {{ latestReport.fault.filter((check) => check.passed).length }}/{{
              latestReport.fault.length
            }}
          </span>
        </div>
        <div class="fact">
          <span class="k">清理</span>
          <span class="v mono">
            释放 {{ latestReport.cleanup.released }}，泄漏 {{ latestReport.cleanup.leaked }}
          </span>
        </div>
        <div class="fact">
          <span class="k">生产授权</span>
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

      <h3 class="section-title">生成的界面（按规范渲染）</h3>
      <UiSpecView :spec="latest.ui_spec" />
    </div>

    <ul v-if="similar.length > 0" class="notices">
      <li v-for="hit in similar" :key="hit.id" class="notice-line">
        类似 {{ hit.kind }}：{{ hit.label }} — {{ hit.reason }}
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
