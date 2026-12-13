<script setup lang="ts">
import { computed, ref } from 'vue';
import { Cpu, Smartphone, Boxes, Search } from 'lucide-vue-next';

import { store } from '../store';
import { label } from '../labels';

const s = store.state;
const query = ref('');
const scope = ref<'current' | 'legacy-retained'>('current');

const regionRows = computed(() => {
  const q = query.value.trim().toLowerCase();
  return store.regions.value.filter((region) => {
    if (q.length > 0) {
      return region.display_name.toLowerCase().includes(q) || region.slug.toLowerCase().includes(q);
    }
    return true;
  });
});

const templates = computed(() => s.templates.filter((t) => t.scope === scope.value));

function kindIcon(kind: string): unknown {
  return kind === 'device' ? Smartphone : kind === 'virtual' ? Boxes : Cpu;
}

const peopleCount = (regionId: string): number =>
  store.agentsByRegion.value.get(regionId)?.length ?? 0;
</script>

<template>
  <div class="page">
    <header class="page__head">
      <div>
        <h1>区域</h1>
        <p>
          {{ store.regions.value.length }} 个已建 · {{ s.templateCounts.current }} 个当前模板 ·
          {{ s.templateCounts.retained }} 个保留模板
        </p>
      </div>
      <div class="search">
        <Search :size="14" />
        <input
          v-model="query"
          class="search__input"
          placeholder="按名称或标识筛选"
          aria-label="筛选区域"
        />
      </div>
    </header>

    <section class="panel">
      <div class="panel-head">
        <h2>已建区域</h2>
        <span class="chip">{{ regionRows.length }}</span>
      </div>
      <div class="table">
        <div class="table__row table__row--head">
          <span>区域</span>
          <span>类型</span>
          <span>状态</span>
          <span>健康</span>
          <span class="num">在场</span>
          <span class="num">任务</span>
          <span class="num">审批</span>
        </div>
        <button
          v-for="region in regionRows"
          :key="region.region_id"
          class="table__row table__row--btn"
          type="button"
          @click="store.selectRegion(region.region_id)"
        >
          <span class="cell-name truncate">
            <component :is="kindIcon(region.kind)" :size="14" class="cell-name__ico" />
            <span class="truncate">
              {{ region.display_name }}
              <small class="mono">{{ region.slug }}</small>
            </span>
          </span>
          <span>{{ label.regionKind(region.kind) }}</span>
          <span>
            <span class="chip" :class="region.state === 'active' ? 'chip-teal' : ''">
              {{ label.regionState(region.state) }}
            </span>
          </span>
          <span>
            <span class="chip" :class="`chip-${label.healthTone(region.health)}`">
              <span class="dot" />{{ label.health(region.health) }}
            </span>
          </span>
          <span class="num">{{ peopleCount(region.region_id) }}</span>
          <span class="num">{{ region.running_tasks }}</span>
          <span class="num">{{ region.pending_approvals }}</span>
        </button>
      </div>
    </section>

    <section class="panel">
      <div class="panel-head">
        <h2>区域模板</h2>
        <div class="tabs">
          <button
            class="tab"
            :class="{ 'tab--on': scope === 'current' }"
            type="button"
            @click="scope = 'current'"
          >
            当前 {{ s.templateCounts.current }}
          </button>
          <button
            class="tab"
            :class="{ 'tab--on': scope === 'legacy-retained' }"
            type="button"
            @click="scope = 'legacy-retained'"
          >
            保留 {{ s.templateCounts.retained }}
          </button>
        </div>
      </div>
      <div class="tpls">
        <article v-for="tpl in templates" :key="tpl.template_id" class="tpl">
          <h3>{{ tpl.name }}</h3>
          <p class="tpl__id mono">{{ tpl.template_id }}</p>
          <p class="tpl__obj">{{ tpl.objective }}</p>
          <dl class="kv">
            <dt>角色</dt>
            <dd>{{ tpl.roles.map(label.role).join('、') }}</dd>
          </dl>
          <dl class="kv">
            <dt>能力</dt>
            <dd class="num">
              {{ tpl.usable_capability_count ?? tpl.capabilities.length }} /
              {{ tpl.capabilities.length }} 可用
            </dd>
          </dl>
          <ul class="tags">
            <li
              v-for="cap in (
                tpl.capabilities_detail ??
                tpl.capabilities.map((name) => ({ name, usable: true, registered_only: false }))
              ).slice(0, 6)"
              :key="cap.name"
              class="tag mono"
              :class="{ 'tag--off': !cap.usable }"
              :title="cap.usable ? '已实现并登记' : '未接入'"
            >
              {{ cap.name }}
            </li>
            <li v-if="tpl.capabilities.length > 6" class="tag">
              +{{ tpl.capabilities.length - 6 }}
            </li>
          </ul>
        </article>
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

.search {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  height: 34px;
  padding: 0 var(--s-3);
  border-radius: var(--r-2);
  border: 1px solid var(--line-2);
  background: var(--bg-2);
  color: var(--ink-4);
  min-width: 240px;
}
.search:focus-within {
  border-color: var(--teal);
}
.search__input {
  flex: 1;
  background: none;
  border: 0;
  outline: none;
  font-size: var(--t-13);
  color: var(--ink-1);
}
.search__input::placeholder {
  color: var(--ink-4);
}

.table {
  display: flex;
  flex-direction: column;
}
.table__row {
  display: grid;
  grid-template-columns: 2.2fr 0.7fr 0.8fr 0.8fr 0.6fr 0.6fr 0.6fr;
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

.cell-name {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  color: var(--ink-1);
  font-weight: 550;
}
.cell-name__ico {
  color: var(--ink-4);
  flex: none;
}
.cell-name small {
  margin-left: 6px;
  font-size: var(--t-11);
  color: var(--ink-4);
  font-weight: 400;
}

.tabs {
  display: inline-flex;
  padding: 3px;
  border-radius: var(--r-2);
  background: var(--bg-1);
  border: 1px solid var(--line-1);
}
.tab {
  height: 26px;
  padding: 0 var(--s-3);
  border-radius: 6px;
  font-size: var(--t-12);
  font-weight: 550;
  color: var(--ink-3);
}
.tab--on {
  background: var(--bg-4);
  color: var(--ink-1);
}

.tpls {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
  gap: 1px;
  background: var(--line-1);
}
.tpl {
  padding: var(--s-5);
  background: var(--bg-2);
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
}
.tpl h3 {
  font-size: var(--t-14);
  font-weight: 620;
}
.tpl__id {
  font-size: var(--t-11);
  color: var(--ink-4);
}
.tpl__obj {
  font-size: var(--t-13);
  color: var(--ink-2);
  line-height: 1.6;
  margin-bottom: var(--s-1);
}
.tags {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: var(--s-1);
}
.tag {
  font-size: var(--t-11);
  padding: 3px 8px;
  border-radius: var(--r-1);
  background: var(--bg-3);
  border: 1px solid var(--line-1);
  color: var(--ink-3);
}
/* A declared capability this deployment cannot run. Dimmed and struck, so a region that looks
   fully equipped but is mostly declarations cannot be mistaken for a working one. */
.tag--off {
  color: var(--ink-4);
  background: transparent;
  border-style: dashed;
  text-decoration: line-through;
}

@media (max-width: 900px) {
  .page {
    padding: var(--s-4);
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
}
</style>
