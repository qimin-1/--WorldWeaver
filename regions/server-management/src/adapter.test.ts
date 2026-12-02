/**
 * Server-management adapter contract (WH-SPEC-001 §49.11, §45.11).
 *
 * The tests focus on the three refusals that matter: no arbitrary capability, no unbounded log
 * read, no unapproved restart, and no "restart succeeded" without an independent status check.
 */

import { describe, expect, it } from 'vitest';

import { validateCapability } from '@world-harness/capabilities';

import {
  SERVER_CAPABILITIES,
  SERVER_CAPABILITY_DEFINITIONS,
  ServerManagementAdapter,
  UnconfiguredServerControl,
  UnconfiguredServerProbe,
  type ServerProbe,
} from './index.js';

class FakeProbe implements ServerProbe {
  active = true;
  restarted = 0;

  async metrics() {
    return {
      cpuPercent: 12,
      memoryUsedBytes: 1024,
      diskUsedPercent: 40,
      loadAvg: [0.1, 0.2, 0.3],
      uptimeSeconds: 1000,
    };
  }

  async serviceStatus(unit: string) {
    return {
      unit,
      active: this.active,
      state: this.active ? 'active' : 'failed',
      since: '2026-12-02T00:00:00Z',
    };
  }

  async logs(_unit: string, lines: number) {
    return Array.from({ length: lines }, (_value, index) => `line ${index + 1}`);
  }

  async configPreview(path: string) {
    return { path, content: 'synthetic=true' };
  }
}

describe('server-management adapter (§49.11)', () => {
  it('declares valid capability definitions', () => {
    for (const definition of SERVER_CAPABILITY_DEFINITIONS) {
      expect(() => validateCapability(definition)).not.toThrow();
    }
    expect(SERVER_CAPABILITY_DEFINITIONS.map((definition) => definition.name)).toEqual(
      expect.arrayContaining([SERVER_CAPABILITIES.metricsRead, SERVER_CAPABILITIES.serviceRestart]),
    );
  });

  it('refuses every operation when no probe is configured', async () => {
    const adapter = new ServerManagementAdapter();
    expect(await adapter.health()).toMatchObject({ healthy: false });
    await expect(adapter.invoke(SERVER_CAPABILITIES.metricsRead, {})).rejects.toMatchObject({
      code: 'NODE_OFFLINE',
    });
    await expect(
      adapter.invoke(SERVER_CAPABILITIES.serviceRestart, {
        unit: 'nginx.service',
        approval_id: 'approval-1',
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(new UnconfiguredServerControl()).toBeDefined();
    expect(new UnconfiguredServerProbe()).toBeDefined();
  });

  it('rejects an arbitrary capability instead of falling through', async () => {
    const adapter = new ServerManagementAdapter({ probe: new FakeProbe() });
    await expect(adapter.invoke('server.shell.run.v1', { command: 'id' })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
  });

  it('bounds log reads and unit names', async () => {
    const adapter = new ServerManagementAdapter({ probe: new FakeProbe() });
    const logs = await adapter.invoke(SERVER_CAPABILITIES.logsRead, {
      unit: 'nginx.service',
      lines: 3,
    });
    expect(logs.output).toMatchObject({ unit: 'nginx.service', lines: 3 });

    await expect(
      adapter.invoke(SERVER_CAPABILITIES.logsRead, { unit: '../../etc/shadow', lines: 10 }),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(
      adapter.invoke(SERVER_CAPABILITIES.logsRead, { unit: 'nginx.service', lines: 5000 }),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('allow-lists config paths', async () => {
    const adapter = new ServerManagementAdapter({
      probe: new FakeProbe(),
      allowedConfigPaths: ['/etc/os-release'],
    });
    expect(
      (await adapter.invoke(SERVER_CAPABILITIES.configPreview, { path: '/etc/os-release' })).output,
    ).toMatchObject({ path: '/etc/os-release' });

    await expect(
      adapter.invoke(SERVER_CAPABILITIES.configPreview, { path: '/etc/shadow' }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it('requires an approval id for a restart', async () => {
    const adapter = new ServerManagementAdapter({ probe: new FakeProbe() });
    await expect(
      adapter.invoke(SERVER_CAPABILITIES.serviceRestart, { unit: 'nginx.service' }),
    ).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED' });
  });

  it('returns the independent status check, not just the provider receipt', async () => {
    const probe = new FakeProbe();
    const adapter = new ServerManagementAdapter({
      probe,
      control: {
        async restart() {
          probe.restarted += 1;
          probe.active = false;
          return { providerReceipt: 'simulated:restart-1', externalOperationId: 'op-1' };
        },
      },
    });

    const result = await adapter.invoke(SERVER_CAPABILITIES.serviceRestart, {
      unit: 'nginx.service',
      approval_id: 'approval-1',
    });
    expect(result.output).toMatchObject({
      unit: 'nginx.service',
      provider_receipt: 'simulated:restart-1',
      independently_verified: false,
      observed_state: 'failed',
    });
  });
});
