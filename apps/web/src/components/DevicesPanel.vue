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
import { computed, onMounted, ref, watch } from 'vue';

import { ApiFailure, api, type AuthorisationView, type DeviceView } from '../api.js';
import { humanError, label } from '../labels.js';
import { worldStore } from '../store.js';

const SOURCES = ['notifications', 'battery', 'app_list', 'location', 'files', 'clipboard'] as const;
const SOURCE_LABELS: Readonly<Record<string, string>> = {
  notifications: '通知',
  battery: '电池',
  app_list: '应用列表',
  location: '位置',
  files: '文件',
  clipboard: '剪贴板',
};

const state = worldStore.state;
const devices = ref<DeviceView[]>([]);
const grants = ref<Record<string, AuthorisationView[]>>({});
const busy = ref(false);
const error = ref<string | null>(null);
const notice = ref<string | null>(null);
const canOperate = computed(() => state.user?.role === 'owner' || state.user?.role === 'operator');
const canRevoke = computed(() => state.user?.role === 'owner');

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
    notice.value = '已注册演示手机（没有连接真实设备）。';
    await load();
  });
}

async function toggle(device: DeviceView, source: string, granted: boolean): Promise<void> {
  await guard(async () => {
    await api.setDeviceAuthorisation(device.device_id, source, granted);
    notice.value = `${device.name} 的「${SOURCE_LABELS[source] ?? source}」已${granted ? '授权' : '撤销'}。`;
    await load();
  });
}

async function setHealth(device: DeviceView, channel: 'app' | 'adb', state: string): Promise<void> {
  await guard(async () => {
    await api.reportDeviceHealth(device.device_id, channel, state);
    notice.value = `${device.name} 的 ${channel === 'app' ? '应用' : 'ADB'} 健康状态 → ${label(state)}。`;
    await load();
  });
}

async function collect(device: DeviceView, source: string): Promise<void> {
  await guard(async () => {
    const result = await api.collectDevice(device.device_id, source);
    notice.value = `${SOURCE_LABELS[source] ?? source}：${label(result.outcome)}${result.simulated ? '（模拟数据）' : ''}。`;
  });
}

async function revoke(device: DeviceView): Promise<void> {
  if (!window.confirm(`确认撤销 ${device.name}？新采集会立即停止，历史档案保留。`)) return;
  await guard(async () => {
    await api.revokeDevice(device.device_id);
    notice.value = `${device.name} 已撤销。`;
    await load();
    await worldStore.refresh();
  });
}

function grantedFor(deviceId: string, source: string): boolean {
  return (grants.value[deviceId] ?? []).some((grant) => grant.source === source && grant.granted);
}

onMounted(() => void guard(load));
watch(
  () => worldStore.state.view?.as_of_sequence,
  () => void guard(load),
);
</script>

<template>
  <div class="panel-body">
    <header class="head">
      <div>
        <h2>设备</h2>
        <p class="dim" style="font-size: 12px">
          每个数据源单独授权；应用通道和 ADB 通道分别上报健康状态。
        </p>
      </div>
      <button class="ghost" @click="worldStore.toggleDevices()">关闭</button>
    </header>

    <div class="actions">
      <button v-if="canOperate" class="primary" :disabled="busy" @click="register">
        注册演示手机
      </button>
    </div>

    <p v-if="devices.length === 0" class="dim empty">
      还没有设备。在这里注册是安全的：采集使用模拟连接器，不会联系任何手机，每份数据都会注明是模拟的。
    </p>

    <article v-for="device in devices" :key="device.device_id" class="card inner">
      <div class="line">
        <strong>{{ device.name }}</strong>
        <span class="chip mono">{{ label(device.platform) }} · {{ label(device.channel) }}</span>
        <span class="chip" :class="device.status === 'active' ? 'ok' : 'bad'">{{
          label(device.status)
        }}</span>
        <button
          v-if="canRevoke && device.status === 'active'"
          class="danger small"
          :disabled="busy || !canOperate || device.status !== 'active'"
          @click="revoke(device)"
        >
          撤销设备
        </button>
      </div>

      <div class="health">
        <span class="chip">应用：{{ label(device.app_health) }}</span>
        <span class="chip">ADB：{{ label(device.adb_health) }}</span>
        <button
          class="ghost small"
          :disabled="busy || !canOperate || device.status !== 'active'"
          @click="setHealth(device, 'app', 'healthy')"
        >
          应用健康
        </button>
        <button
          class="ghost small"
          :disabled="busy || !canOperate || device.status !== 'active'"
          @click="setHealth(device, 'adb', 'offline')"
        >
          ADB 离线
        </button>
      </div>

      <h4 class="section-title">数据源</h4>
      <div class="sources">
        <label v-for="source in SOURCES" :key="source" class="source">
          <input
            type="checkbox"
            :checked="grantedFor(device.device_id, source)"
            :disabled="busy || !canOperate || device.status !== 'active'"
            @change="toggle(device, source, ($event.target as HTMLInputElement).checked)"
          />
          <span>{{ SOURCE_LABELS[source] ?? source }}</span>
        </label>
      </div>

      <div class="actions">
        <button
          class="primary small"
          :disabled="
            busy ||
            !canOperate ||
            device.status !== 'active' ||
            !grantedFor(device.device_id, 'battery')
          "
          @click="collect(device, 'battery')"
        >
          采集电池
        </button>
        <button
          class="primary small"
          :disabled="
            busy ||
            !canOperate ||
            device.status !== 'active' ||
            !grantedFor(device.device_id, 'notifications')
          "
          @click="collect(device, 'notifications')"
        >
          采集通知
        </button>
      </div>
    </article>

    <p v-if="notice" class="notice-text" role="status">{{ notice }}</p>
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
