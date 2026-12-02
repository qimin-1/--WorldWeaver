<script setup lang="ts">
/**
 * Safety panel: vault metadata and the simulated high-risk loop (§23, §35.9).
 *
 * Two rules shape this screen:
 *
 *  1. **The vault tab can never show a secret.** The API has no route that returns material, and
 *     this component has no field to render one in. What it shows is the shape of an authorisation:
 *     name, scopes, provider, dates.
 *  2. **The risk lab is explicitly a simulation.** Every receipt it displays carries
 *     `simulated: true`, and the panel says so in words. The parameters entered here live in the
 *     store while the proposal is open — the server stores only their hash, so the proposer is
 *     the only party that can supply them again, and switching to the approvals panel must not
 *     drop them.
 */
import { computed, onMounted, ref, watch } from 'vue';

import { ApiFailure, api, type SecretView } from '../api.js';
import { worldStore } from '../store.js';

type Tab = 'vault' | 'lab';

const state = worldStore.state;
const tab = ref<Tab>('vault');

const secrets = ref<SecretView[]>([]);
const vaultError = ref<string | null>(null);

const capability = ref<'payment.recharge.execute.v1' | 'server.service.restart.v1'>(
  'payment.recharge.execute.v1',
);
const amount = ref(50);
const target = ref('13800000000');
const unit = ref('nginx');

const busy = ref(false);
const labError = ref<string | null>(null);

const prepared = computed(() => state.lab.prepared);
const preparedParameters = computed(() => state.lab.parameters);
const preparedPreview = computed(() => state.lab.preview);
const result = computed(() => state.lab.result);
const reconcileNote = computed(() => state.lab.reconcileNote);

const isPayment = computed(() => capability.value === 'payment.recharge.execute.v1');

async function loadSecrets(): Promise<void> {
  vaultError.value = null;
  try {
    secrets.value = (await api.vaultSecrets()).secrets;
  } catch (err) {
    vaultError.value = err instanceof ApiFailure ? err.detail.message : 'could not load the vault';
  }
}

/** Build the masked preview and the real parameters for the chosen capability. */
function buildProposal(): {
  preview: Record<string, unknown>;
  parameters: Record<string, unknown>;
} {
  if (isPayment.value) {
    const masked = `${target.value.slice(0, 3)}****${target.value.slice(-4)}`;
    return {
      preview: { phone_masked: masked, amount: amount.value, currency: 'CNY' },
      parameters: {
        amount_minor: Math.round(amount.value * 100),
        currency: 'CNY',
        target: masked,
      },
    };
  }
  return {
    preview: { unit: unit.value, environment: 'simulation' },
    parameters: { unit: unit.value, environment: 'simulation' },
  };
}

async function prepare(): Promise<void> {
  busy.value = true;
  labError.value = null;
  try {
    const { preview, parameters } = buildProposal();
    const response = await api.prepareSimulation({
      capability: capability.value,
      preview,
      parameters,
    });
    worldStore.setLabPrepared({ prepared: response, parameters, preview });
    await worldStore.refresh();
  } catch (err) {
    labError.value =
      err instanceof ApiFailure ? err.detail.message : 'could not prepare the action';
  } finally {
    busy.value = false;
  }
}

async function execute(): Promise<void> {
  if (prepared.value === null || preparedParameters.value === null) return;
  busy.value = true;
  labError.value = null;
  try {
    const outcome = await api.executeSimulation({
      approvalId: prepared.value.approval_id,
      capability: capability.value,
      parameters: preparedParameters.value,
    });
    worldStore.setLabResult(outcome);
    await worldStore.refresh();
  } catch (err) {
    labError.value = err instanceof ApiFailure ? err.detail.message : 'execution was refused';
  } finally {
    busy.value = false;
  }
}

async function reconcile(): Promise<void> {
  if (prepared.value === null || result.value?.externalId == null) return;
  busy.value = true;
  try {
    const response = await api.reconcileSimulation({
      taskId: prepared.value.task_id,
      attemptId: prepared.value.attempt_id,
      externalId: result.value.externalId,
    });
    worldStore.setLabReconcile(`${response.status}: ${response.conclusion}`);
    await worldStore.refresh();
  } catch (err) {
    labError.value = err instanceof ApiFailure ? err.detail.message : 'reconciliation failed';
  } finally {
    busy.value = false;
  }
}

function reset(): void {
  worldStore.resetLab();
  labError.value = null;
}

onMounted(loadSecrets);
watch(
  () => state.view?.as_of_sequence,
  () => void loadSecrets(),
);
watch(capability, reset);
</script>

<template>
  <div class="panel-body">
    <header class="head">
      <div>
        <h2>Safety</h2>
        <p class="dim" style="font-size: 12px">
          References and authorisations. Secret material is deliberately not reachable from here.
        </p>
      </div>
      <button class="ghost" @click="worldStore.toggleSafety()">Close</button>
    </header>

    <div class="tabs" role="tablist">
      <button
        role="tab"
        :aria-selected="tab === 'vault'"
        :class="{ on: tab === 'vault' }"
        @click="tab = 'vault'"
      >
        Vault
      </button>
      <button
        role="tab"
        :aria-selected="tab === 'lab'"
        :class="{ on: tab === 'lab' }"
        @click="tab = 'lab'"
      >
        Risk lab (simulated)
      </button>
    </div>

    <section v-if="tab === 'vault'">
      <p v-if="secrets.length === 0 && vaultError === null" class="dim empty">
        No secrets are stored. A grant needs one; the risk lab creates its own on first use.
      </p>
      <ul class="rows">
        <li v-for="secret in secrets" :key="secret.secret_id" class="row">
          <div class="row-main">
            <span class="row-title">{{ secret.name }}</span>
            <span class="faint row-sub mono">
              {{ secret.provider_kind }} · {{ secret.scopes.join(', ') || 'no scopes' }}
            </span>
          </div>
          <span v-if="secret.revoked_at" class="chip bad">revoked</span>
          <span v-else class="chip ok">active</span>
        </li>
      </ul>
      <p class="faint note">
        Rotation and revocation are owner-only API calls; this build has no material in any
        response, so a stolen browser session cannot read a secret.
      </p>
      <p v-if="vaultError" class="err" role="alert">{{ vaultError }}</p>
    </section>

    <section v-else>
      <p class="notice" role="note">
        Everything below runs against a <strong>simulated</strong> provider. It cannot reach a real
        payment account or a real service manager, and every receipt says
        <span class="mono">simulated: true</span>.
      </p>

      <div class="form">
        <label class="field">
          <span class="k">Capability</span>
          <select v-model="capability">
            <option value="payment.recharge.execute.v1">Payment recharge (R3)</option>
            <option value="server.service.restart.v1">Service restart (R3)</option>
          </select>
        </label>

        <template v-if="isPayment">
          <label class="field">
            <span class="k">Amount (CNY)</span>
            <input v-model.number="amount" type="number" min="1" max="1000" />
          </label>
          <label class="field">
            <span class="k">Phone</span>
            <input v-model="target" type="text" />
          </label>
        </template>
        <label v-else class="field">
          <span class="k">Unit</span>
          <select v-model="unit">
            <option value="nginx">nginx</option>
            <option value="demo-api">demo-api</option>
          </select>
        </label>
      </div>

      <div class="actions">
        <button class="primary" :disabled="busy" @click="prepare">
          {{ busy ? 'Working…' : 'Prepare proposal' }}
        </button>
        <button
          v-if="prepared"
          class="primary"
          :disabled="busy || result !== null"
          @click="execute"
        >
          Execute approved action
        </button>
        <button v-if="prepared" class="ghost" :disabled="busy" @click="reset">Reset</button>
      </div>

      <div v-if="prepared" class="card inner">
        <div class="fact">
          <span class="k">Approval</span>
          <span class="v mono">{{ prepared.approval_id.slice(0, 8) }}…</span>
        </div>
        <div class="fact">
          <span class="k">Proposal hash</span>
          <span class="v mono">{{ prepared.proposal_hash.slice(0, 22) }}…</span>
        </div>
        <div class="fact">
          <span class="k">Task</span>
          <button class="link" @click="worldStore.selectTask(prepared.task_id)">
            {{ prepared.task_id.slice(0, 8) }}…
          </button>
        </div>
        <p class="faint">
          Approve it in the approvals list, then execute. Executing with different parameters than
          these will be refused — the approval is bound to the hash above.
        </p>
        <pre v-if="preparedPreview" class="payload mono">{{
          JSON.stringify(preparedPreview, null, 2)
        }}</pre>
      </div>

      <div v-if="result" class="card inner" :class="`res-${result.status}`">
        <div class="fact">
          <span class="k">Outcome</span>
          <span class="v">{{ result.status.replace('_', ' ') }}</span>
        </div>
        <div v-if="result.receipt" class="fact">
          <span class="k">Receipt (simulated)</span>
          <span class="v mono">{{ result.receipt.externalId }}</span>
        </div>
        <div v-if="result.verification" class="fact">
          <span class="k">Verification</span>
          <span class="v">
            {{ result.verification.conclusion }} ·
            {{ result.verification.highestGrade ?? 'no evidence' }} ·
            {{ result.verification.checksPassed }}/{{
              result.verification.checksPassed + result.verification.checksFailed
            }}
            checks
          </span>
        </div>
        <p v-if="result.reason" class="dim">refused: {{ result.reason }}</p>
        <p v-if="result.code" class="dim">provider: {{ result.code }}</p>
        <button
          v-if="result.status === 'result_unknown'"
          class="primary"
          :disabled="busy"
          @click="reconcile"
        >
          Reconcile by asking the provider
        </button>
        <p v-if="reconcileNote" class="ok-text">{{ reconcileNote }}</p>
        <ul v-if="result.verification" class="reasons">
          <li v-for="(reason, index) in result.verification.reasons" :key="index" class="faint">
            {{ reason }}
          </li>
        </ul>
      </div>

      <p v-if="labError" class="err" role="alert">{{ labError }}</p>
    </section>
  </div>
</template>

<style scoped>
.panel-body {
  padding: 16px;
  display: grid;
  gap: 16px;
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

.chip.ok {
  border-color: #24513c;
  color: var(--accent);
}

.chip.bad {
  border-color: #71222b;
  color: var(--danger);
}

.empty {
  font-size: 12.5px;
  padding: 8px 0;
}

.note {
  margin: 10px 0 0;
  font-size: 11.5px;
  line-height: 1.5;
}

.notice {
  margin: 0 0 12px;
  padding: 10px 12px;
  border-radius: var(--radius);
  border: 1px solid #6b5320;
  background: rgba(245, 181, 68, 0.08);
  color: var(--warn);
  font-size: 12px;
  line-height: 1.5;
}

.form {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
  gap: 10px;
  margin-bottom: 12px;
}

.field {
  display: grid;
  gap: 4px;
}

.k {
  font-size: 10.5px;
  text-transform: uppercase;
  letter-spacing: 0.07em;
  color: var(--text-faint);
}

.field input,
.field select {
  padding: 7px 9px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--bg-raised);
  color: var(--text);
}

.actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}

.inner {
  padding: 12px 14px;
  display: grid;
  gap: 8px;
  margin-top: 6px;
}

.fact {
  display: flex;
  gap: 10px;
  align-items: baseline;
}

.fact .k {
  min-width: 74px;
}

.v {
  font-size: 12.5px;
}

.link {
  border: none;
  background: none;
  padding: 0;
  color: var(--info);
  font-size: 12.5px;
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
}

.payload {
  margin: 4px 0 0;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  background: var(--bg-sunken);
  font-size: 11px;
  overflow: auto;
}

.res-succeeded {
  border-color: #24513c;
}
.res-failed {
  border-color: #71222b;
}
.res-result_unknown {
  border-color: #6b5320;
}

.ok-text {
  margin: 0;
  font-size: 12px;
  color: var(--accent);
}

.reasons {
  margin: 0;
  padding-left: 16px;
  font-size: 11.5px;
}

.err {
  margin: 8px 0 0;
  font-size: 12px;
  color: var(--danger);
}
</style>
