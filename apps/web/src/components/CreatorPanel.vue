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
  type RegionTemplateView,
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
const selectedBlueprintId = ref<string | null>(null);
const busy = ref(false);
const error = ref<string | null>(null);
const notice = ref<string | null>(null);

const latest = computed(
  () =>
    blueprints.value.find((blueprint) => blueprint.blueprint_id === selectedBlueprintId.value) ??
    blueprints.value[blueprints.value.length - 1] ??
    null,
);
const latestPackage = computed(() =>
  latest.value === null ? null : (packages.value[latest.value.blueprint_id] ?? null),
);
const latestReport = computed(() =>
  latestPackage.value === null ? null : (reports.value[latestPackage.value.package_id] ?? null),
);

const state = worldStore.state;
const templates = ref<RegionTemplateView[]>([]);
const templateCounts = ref({ current: 0, retained: 0 });
const currentTemplates = computed(() =>
  templates.value.filter((template) => template.scope === 'current'),
);
const activeSlugs = computed(
  () => new Set((state.view?.world.regions ?? []).map((region) => region.slug)),
);
const blueprintBySlug = computed(
  () => new Map(blueprints.value.map((blueprint) => [blueprint.slug, blueprint])),
);

const TEMPLATE_INSTANCE_SLUGS: Readonly<Record<string, string>> = {
  'coding-workspace': 'coding-primary',
  'server-management': 'server-prod',
  phone: 'phone-main',
};

function templateSlug(template: RegionTemplateView): string {
  return TEMPLATE_INSTANCE_SLUGS[template.template_id] ?? template.template_id;
}

function templateKind(template: RegionTemplateView): string {
  if (template.template_id === 'phone') return 'device';
  if (
    [
      'coding-workspace',
      'region-creator',
      'isolated-sandbox',
      'replica',
      'archive',
      'knowledge-base',
      'memory-management',
    ].includes(template.template_id)
  ) {
    return 'workspace';
  }
  return 'service';
}

function templateBlueprint(template: RegionTemplateView): Record<string, unknown> {
  const adapters = [...new Set(template.capabilities.map((item) => item.split('.')[0] ?? item))];
  return {
    slug: template.template_id,
    title: template.name,
    purpose: template.objective,
    regionKind: templateKind(template),
    providerCandidates: adapters.map((name) => ({
      name,
      source: `模板占位：${template.name} 尚未绑定适配器`,
      license: 'unlicensed',
    })),
    dataInputs: [],
    capabilities: [...template.capabilities],
    roles: [...template.roles],
    memoryScopes: [`region:${template.template_id}`],
    capacity: { workers: 1, observers: 2 },
    nodes: [],
    budget: { modelMinorPerDay: 0 },
    events: ['region.created'],
    uiSpec: {
      title: template.name,
      nodes: [
        { kind: 'heading', text: template.name, level: 1 },
        { kind: 'text', text: template.objective },
        { kind: 'list', items: [...template.ui] },
        { kind: 'badge', label: template.acceptance, tone: 'warn' },
      ],
    },
    tests: template.capabilities.map((capability) => `contract:${capability}`),
    testPlan: {
      contract: template.capabilities.map((capability) => `contract:${capability}`),
      fault: template.capabilities.map((capability) => `fault:timeout:${capability}`),
      security: ['security:no-write'],
      recovery: ['recovery:restart'],
    },
    rolloutPlan: { steps: ['canary', 'activate'] },
    exitPlan: {
      steps: ['停止任务', '导出固定数据'],
      dataHandling: '删除区域数据副本',
    },
    risks: ['模板适配器未绑定，不能打包或激活'],
  };
}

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
  const [blueprintResult, packageResult, templateResult] = await Promise.all([
    api.blueprints(),
    api.packages(),
    api.regionTemplates(),
  ]);
  blueprints.value = blueprintResult.blueprints;
  templates.value = templateResult.templates;
  templateCounts.value = {
    current: templateResult.current_template_count,
    retained: templateResult.retained_template_count,
  };
  if (
    selectedBlueprintId.value === null ||
    !blueprints.value.some((item) => item.blueprint_id === selectedBlueprintId.value)
  ) {
    selectedBlueprintId.value =
      blueprints.value.find((item) => item.status === 'canary' || item.status === 'active')
        ?.blueprint_id ??
      blueprints.value[blueprints.value.length - 1]?.blueprint_id ??
      null;
  }

  packages.value = {};
  reports.value = {};
  const latestByBlueprint = new Map<string, PackageView>();
  for (const pkg of packageResult.packages) latestByBlueprint.set(pkg.blueprint_id, pkg);
  for (const pkg of latestByBlueprint.values()) {
    packages.value[pkg.blueprint_id] = pkg;
    try {
      const report = await api.sandboxReport(pkg.package_id);
      if (report.report !== null) reports.value[pkg.package_id] = report.report;
    } catch {
      // A package that has never entered the sandbox has no report; the status chip is enough.
    }
  }
}

async function create(): Promise<void> {
  await guard(async () => {
    const result = await api.createBlueprint(demoBlueprint());
    selectedBlueprintId.value = result.blueprint.blueprint_id;
    similar.value = result.similar;
    notice.value =
      result.similar.length > 0
        ? `已创建。发现 ${result.similar.length} 个相似条目——复用可能更省事。`
        : '已创建。目前没有相似条目。';
    await load();
  });
}

async function createFromTemplate(template: RegionTemplateView): Promise<void> {
  await guard(async () => {
    const result = await api.createBlueprint(templateBlueprint(template));
    selectedBlueprintId.value = result.blueprint.blueprint_id;
    similar.value = result.similar;
    notice.value = `已创建模板蓝图：${template.name}`;
    await load();
  });
}

function selectTemplate(template: RegionTemplateView): void {
  const blueprint = blueprintBySlug.value.get(template.template_id);
  if (blueprint !== undefined) selectedBlueprintId.value = blueprint.blueprint_id;
}

function templateActive(template: RegionTemplateView): boolean {
  return activeSlugs.value.has(templateSlug(template));
}

function templateBlueprintExists(template: RegionTemplateView): boolean {
  return blueprintBySlug.value.has(template.template_id);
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

    <section class="directory">
      <div class="section-head">
        <h3>区域目录</h3>
        <span class="faint"
          >{{ templateCounts.current }} 当前 · {{ templateCounts.retained }} 保留</span
        >
      </div>
      <ul class="template-grid">
        <li v-for="template in currentTemplates" :key="template.template_id" class="template-card">
          <div class="template-top">
            <strong>{{ template.name }}</strong>
            <span v-if="templateActive(template)" class="chip ok">已激活</span>
          </div>
          <span class="faint mono template-slug">{{ templateSlug(template) }}</span>
          <p class="template-objective">{{ template.objective }}</p>
          <div class="caps">
            <span
              v-for="capability in template.capabilities.slice(0, 3)"
              :key="capability"
              class="cap"
            >
              {{ capability }}
            </span>
          </div>
          <div class="template-actions">
            <button
              v-if="!templateActive(template) && templateBlueprintExists(template)"
              class="ghost"
              :disabled="busy"
              @click="selectTemplate(template)"
            >
              查看蓝图
            </button>
            <button
              v-else-if="!templateActive(template)"
              class="ghost"
              :disabled="busy"
              @click="createFromTemplate(template)"
            >
              创建蓝图
            </button>
          </div>
        </li>
      </ul>
    </section>

    <div class="actions">
      <button class="primary" :disabled="busy" @click="create">新建演示蓝图</button>
    </div>

    <p v-if="blueprints.length === 0" class="dim empty">
      还没有蓝图。演示蓝图描述一个合成的信息流区域，创建它是安全的。
    </p>

    <ul v-else class="rows">
      <li
        v-for="blueprint in blueprints"
        :key="blueprint.blueprint_id"
        class="row"
        :class="{ selected: selectedBlueprintId === blueprint.blueprint_id }"
        role="button"
        tabindex="0"
        @click="selectedBlueprintId = blueprint.blueprint_id"
        @keydown.enter="selectedBlueprintId = blueprint.blueprint_id"
        @keydown.space.prevent="selectedBlueprintId = blueprint.blueprint_id"
      >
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

.row.selected {
  border-color: var(--accent);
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

.directory {
  display: grid;
  gap: 7px;
}

.section-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
}

.section-head h3 {
  margin: 0;
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--text-faint);
}

.section-head .faint {
  font-size: 11px;
}

.template-grid {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 6px;
  max-height: 360px;
  overflow: auto;
}

.template-card {
  display: grid;
  gap: 4px;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--bg-raised);
}

.template-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12.5px;
}

.template-slug {
  font-size: 10.5px;
}

.template-objective {
  margin: 0;
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--text-dim);
}

.caps {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.cap {
  padding: 1px 5px;
  border: 1px solid var(--border);
  border-radius: 4px;
  font-size: 10px;
  color: var(--text-faint);
}

.template-actions {
  display: flex;
  gap: 6px;
  justify-content: flex-end;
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
