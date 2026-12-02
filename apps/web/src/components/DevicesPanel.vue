<script setup lang="ts">
/**
 * Devices panel (§35.12).
 *
 * What this screen has to make obvious:
 *
 *  - **each source is a separate consent** — six checkboxes, not one "device access" switch;
 *  - **app health and ADB health are separate** — two chips per device, updated by different calls;
 *  - **collection is labelled** — every payload in this build comes from the simulated connector and
 *    says so, because no phone is attached to this server.
 */
import { onMounted, ref } from 'vue';

import { ApiFailure, api, type AuthorisationView, type DeviceView } from '../api.js';
import { worldStore } from '../store.js';

const SOURCES = ['notifications', 'battery', 'app_list', 'location', 'files', 'clipboard'] as const;

const devices = ref<DeviceView[]>([]);
const grants = ref<Record<string, AuthorisationView[]>>({});
const busy = ref(false);
const error = ref<string | null>(null);
const notice = ref<string | null>(null);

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
  devices.value = (await api.devices()).devices;
  for (const device of devices.value) {
    grants.value[device.device_id] = (
      await api.deviceAuthorisations(device.device_id)
    ).authorisations;
  }
}

async function register(): Promise<void> {
  await guard(async () => {
    await api.registerDevice({
      name: 'demo-phone',
      platform: 'android',
      channel: 'app',
      appVersion: '0.3.2',
    });
    notice.value = 'Registered demo-phone (no physical device is attached).';
    await load();
  });
}

async function toggle(device: DeviceView, source: string, granted: boolean): Promise<void> {
  await guard(async () => {
    await api.setDeviceAuthorisation(device.device_id, source, granted);
    notice.value = `${source} ${granted ? 'granted' : 'revoked'} for ${device.name}.`;
    await load();
  });
}

async function setHealth(device: DeviceView, channel: 'app' | 'adb', state: string): Promise<void> {
  await guard(async () => {
    await api.reportDeviceHealth(device.device_id, channel, state);
    notice.value = `${device.name} ${channel} health → ${state}.`;
    await load();
  });
}

async function collect(device: DeviceView, source: string): Promise<void> {
  await guard(async () => {
    const result = await api.collectDevice(device.device_id, source);
    notice.value = `${source}: ${result.outcome}${result.simulated ? ' (simulated payload)' : ''}.`;
  });
}

function grantedFor(deviceId: string, source: string): boolean {
  return (grants.value[deviceId] ?? []).some((grant) => grant.source === source && grant.granted);
}

onMounted(() => void guard(load));
</script>

<template>
  <div class="panel-body">
    <header class="head">
      <div>
        <h2>Devices</h2>
        <p class="dim" style="font-size: 12px">
          Each source is authorised on its own, and the app and ADB channels report health
          separately.
        </p>
      </div>
      <button class="ghost" @click="worldStore.toggleDevices()">Close</button>
    </header>

    <div class="actions">
      <button class="primary" :disabled="busy" @click="register">Register demo phone</button>
    </div>

    <p v-if="devices.length === 0" class="dim empty">
      No devices. Registration is safe here: collection uses the simulated connector, so no phone is
      contacted and every payload says so.
    </p>

    <article v-for="device in devices" :key="device.device_id" class="card inner">
      <div class="line">
        <strong>{{ device.name }}</strong>
        <span class="chip mono">{{ device.platform }} · {{ device.channel }}</span>
        <span class="chip" :class="device.status === 'active' ? 'ok' : 'bad'">{{
          device.status
        }}</span>
      </div>

      <div class="health">
        <span class="chip">app: {{ device.app_health }}</span>
        <span class="chip">adb: {{ device.adb_health }}</span>
        <button class="ghost small" :disabled="busy" @click="setHealth(device, 'app', 'healthy')">
          app healthy
        </button>
        <button class="ghost small" :disabled="busy" @click="setHealth(device, 'adb', 'offline')">
          adb offline
        </button>
      </div>

      <h4 class="section-title">Data sources</h4>
      <div class="sources">
        <label v-for="source in SOURCES" :key="source" class="source">
          <input
            type="checkbox"
            :checked="grantedFor(device.device_id, source)"
            :disabled="busy"
            @change="toggle(device, source, ($event.target as HTMLInputElement).checked)"
          />
          <span>{{ source }}</span>
        </label>
      </div>

      <div class="actions">
        <button
          class="primary small"
          :disabled="busy || !grantedFor(device.device_id, 'battery')"
          @click="collect(device, 'battery')"
        >
          Collect battery
        </button>
        <button
          class="primary small"
          :disabled="busy || !grantedFor(device.device_id, 'notifications')"
          @click="collect(device, 'notifications')"
        >
          Collect notifications
        </button>
      </div>
    </article>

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

.inner {
  padding: 12px 14px;
  display: grid;
  gap: 10px;
}

.line {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.health {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.section-title {
  margin: 4px 0 0;
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--text-faint);
}

.sources {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px 12px;
}

.source {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
}

.actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.small {
  font-size: 11.5px;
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
  padding: 6px 0;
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
