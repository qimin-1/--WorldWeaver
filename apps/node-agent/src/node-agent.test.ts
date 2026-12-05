import { describe, expect, it, vi, beforeEach } from 'vitest';

// The OS module is replaced entirely: these tests assert the agent's logic, never executing a
// command on the host.
vi.mock('./os-commands.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('./os-commands.js');
  return {
    ...actual,
    readProcFile: vi.fn(),
    systemctlIsActive: vi.fn(),
    systemctlShow: vi.fn(),
    journalctlUnitTail: vi.fn(),
    dfRoot: vi.fn(),
    dfAll: vi.fn(),
    cpuCount: vi.fn(),
  };
});

import * as os from './os-commands.js';
import {
  READ_ONLY_CAPABILITIES,
  invokeReadOnly,
  readMetrics,
  readServiceLog,
  readServiceStatus,
} from './linux-readonly.js';
import {
  EventBuffer,
  assessCommand,
  buildHeartbeat,
  buildReconnectPayload,
  executeCommand,
  runAgentLoop,
} from './main.js';

const ok = (stdout: string): os.CommandResult => ({
  stdout,
  stderr: '',
  exitCode: 0,
  durationMs: 1,
  truncated: false,
});

beforeEach(() => {
  let statCalls = 0;
  vi.mocked(os.readProcFile).mockImplementation(async (file) => {
    switch (file) {
      case '/proc/loadavg':
        return ok('0.50 0.40 0.30 1/200 12345\n');
      case '/proc/meminfo':
        return ok('MemTotal:       16000000 kB\nMemFree: 1000 kB\nMemAvailable:    8000000 kB\n');
      case '/proc/stat':
        // Two samples 250 ms apart: 1000 → 1200 total ticks, 800 → 900 idle ticks, i.e. 50% busy.
        statCalls += 1;
        return statCalls === 1
          ? ok('cpu  100 0 100 800 0 0 0 0 0 0\ncpu0 50 0 50 400 0 0 0 0 0 0\n')
          : ok('cpu  150 0 150 900 0 0 0 0 0 0\ncpu0 75 0 75 450 0 0 0 0 0 0\n');
      case '/proc/uptime':
        return ok('12345.67 98765.43\n');
    }
  });
  vi.mocked(os.dfRoot).mockResolvedValue(
    ok(
      'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 100000 40000 60000 40% /\n',
    ),
  );
  vi.mocked(os.dfAll).mockResolvedValue(ok('Filesystem Used Use% Mounted on\n/dev/sda1 40% /\n'));
  vi.mocked(os.cpuCount).mockResolvedValue(ok('8\n'));
});

describe('unit-name validation (§21.5, §11.4)', () => {
  it('accepts ordinary systemd unit names', () => {
    expect(os.isUnitName('nginx')).toBe(true);
    expect(os.isUnitName('nginx.service')).toBe(true);
    expect(os.isUnitName('user@1000.service')).toBe(true);
    expect(os.isUnitName('docker-1.2_x')).toBe(true);
  });

  it('rejects anything that could be read as a shell construct', () => {
    for (const bad of [
      'nginx; rm -rf /',
      'nginx && id',
      '$(whoami)',
      'nginx | cat',
      'a b',
      '--help',
    ]) {
      expect(os.isUnitName(bad)).toBe(false);
    }
  });

  it('throws a validation error for an invalid name', () => {
    expect(() => os.assertUnitName('nginx; reboot')).toThrow(/not a valid systemd unit name/);
  });

  it('only allows the exact /proc files it declares', () => {
    expect(os.isAllowedProcFile('/proc/meminfo')).toBe(true);
    // A path from data can never reach readFile.
    expect(os.isAllowedProcFile('/etc/shadow')).toBe(false);
    expect(os.isAllowedProcFile('/proc/1/environ')).toBe(false);
  });
});

describe('readMetrics parsing (§21.5)', () => {
  it('parses load, memory, uptime, disks and cpu count', async () => {
    const metrics = await readMetrics();
    expect(metrics.cpuCount).toBe(8);
    expect(metrics.loadAvg).toEqual([0.5, 0.4, 0.3]);
    expect(metrics.cpuUsedPercent).toBe(50);
    expect(metrics.memoryTotalBytes).toBe(16_000_000 * 1024);
    expect(metrics.memoryAvailableBytes).toBe(8_000_000 * 1024);
    expect(metrics.uptimeSeconds).toBeCloseTo(12345.67);
    expect(metrics.diskUsedPercent).toBe(40);
    expect(metrics.diskTotalBytes).toBe(100_000 * 1024);
    expect(metrics.diskAvailableBytes).toBe(60_000 * 1024);
  });

  it('returns null cpu usage when the two /proc/stat samples do not advance', async () => {
    vi.mocked(os.readProcFile).mockImplementation(async (file) =>
      file === '/proc/stat' ? ok('cpu  100 0 100 800 0 0 0 0 0 0\n') : ok(''),
    );
    const metrics = await readMetrics();
    expect(metrics.cpuUsedPercent).toBeNull();
  });

  it('survives a missing MemAvailable by reporting zero', async () => {
    vi.mocked(os.readProcFile).mockResolvedValue(ok('MemTotal: 1000 kB\n'));
    const metrics = await readMetrics();
    expect(metrics.memoryAvailableBytes).toBe(0);
  });

  it('returns null disk usage when df output is unparseable', async () => {
    vi.mocked(os.dfRoot).mockResolvedValue(ok('garbage\n'));
    const metrics = await readMetrics();
    expect(metrics.diskUsedPercent).toBeNull();
  });
});

describe('readServiceStatus (§49.11)', () => {
  it('reports active with its sub-state', async () => {
    vi.mocked(os.systemctlIsActive).mockResolvedValue(ok('active\n'));
    vi.mocked(os.systemctlShow).mockResolvedValue(ok('ActiveState=active\nSubState=running\n'));

    const status = await readServiceStatus('nginx');
    expect(status).toMatchObject({
      unit: 'nginx',
      activeState: 'active',
      subState: 'running',
      active: true,
    });
  });

  it('treats a non-active exit as a result, not an error', async () => {
    vi.mocked(os.systemctlIsActive).mockResolvedValue({
      stdout: 'inactive\n',
      stderr: '',
      exitCode: 3,
      durationMs: 1,
      truncated: false,
    });
    vi.mocked(os.systemctlShow).mockResolvedValue(ok('ActiveState=inactive\nSubState=dead\n'));

    const status = await readServiceStatus('nginx');
    expect(status.active).toBe(false);
    expect(status.activeState).toBe('inactive');
  });

  it('validates the unit name before touching the OS', async () => {
    await expect(readServiceStatus('nginx; reboot')).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    expect(os.systemctlIsActive).not.toHaveBeenCalledWith('nginx; reboot');
  });
});

describe('readServiceLog bounds (§51.2)', () => {
  it('caps the line count and computes a since window', async () => {
    vi.mocked(os.journalctlUnitTail).mockResolvedValue(ok('2026-12-02T00:00:00Z line one\n'));

    const slice = await readServiceLog(
      { unit: 'nginx', lines: 25, sinceMinutes: 10 },
      1_800_000_000_000,
    );
    expect(slice.lines).toHaveLength(1);
    expect(os.journalctlUnitTail).toHaveBeenCalledWith('nginx', 25, expect.any(String));
  });

  it('refuses a line count beyond the cap instead of trusting it', async () => {
    await expect(readServiceLog({ unit: 'nginx', lines: 100_000 })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
  });

  it('refuses a non-integer window', async () => {
    await expect(readServiceLog({ unit: 'nginx', lines: 1.5 })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
  });
});

describe('capability dispatch (§21.5)', () => {
  it('refuses a capability it does not implement, listing what it does', async () => {
    try {
      await invokeReadOnly('server.service.restart.v1', { unit: 'nginx' });
      expect.unreachable('should have refused');
    } catch (err) {
      expect(err).toMatchObject({ code: 'PERMISSION_DENIED' });
      expect((err as { details?: { implemented?: string[] } }).details?.implemented).toEqual([
        ...READ_ONLY_CAPABILITIES,
      ]);
    }
  });

  it('declares no restart capability at all', () => {
    expect(READ_ONLY_CAPABILITIES.some((name) => name.includes('restart'))).toBe(false);
  });
});

describe('command assessment (§21.4)', () => {
  const base = {
    commandId: 'c1',
    capability: 'server.metrics.read.v1',
    parameters: {},
  };

  it('runs a fresh, implemented command', () => {
    expect(
      assessCommand({ ...base, expiresAt: new Date(Date.now() + 60_000).toISOString() }),
    ).toEqual({
      run: true,
    });
  });

  it('refuses an expired command rather than executing late work', () => {
    const verdict = assessCommand({
      ...base,
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    expect(verdict).toMatchObject({ run: false, status: 'expired' });
  });

  it('refuses an unimplemented capability', () => {
    const verdict = assessCommand({
      ...base,
      capability: 'server.service.restart.v1',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(verdict).toMatchObject({ run: false, status: 'refused' });
  });

  it('refuses a command with no usable expiry', () => {
    expect(assessCommand({ ...base, expiresAt: 'not-a-date' })).toMatchObject({
      run: false,
      status: 'refused',
    });
  });
});

describe('executeCommand outcome mapping', () => {
  it('reports success with the output', async () => {
    const outcome = await executeCommand({
      commandId: 'c1',
      capability: 'server.metrics.read.v1',
      parameters: {},
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(outcome.status).toBe('succeeded');
    expect(outcome.output).toBeTruthy();
  });

  it('reports an expired command without running it', async () => {
    vi.mocked(os.readProcFile).mockClear();
    const outcome = await executeCommand({
      commandId: 'c2',
      capability: 'server.metrics.read.v1',
      parameters: {},
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    expect(outcome.status).toBe('expired');
    expect(os.readProcFile).not.toHaveBeenCalled();
  });

  it('reports a provider failure as failed with the protocol code', async () => {
    vi.mocked(os.readProcFile).mockRejectedValue(new Error('boom'));
    const outcome = await executeCommand({
      commandId: 'c3',
      capability: 'server.metrics.read.v1',
      parameters: {},
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(outcome.status).toBe('failed');
  });
});

describe('event buffer (§21.4)', () => {
  it('drops telemetry before audit and counts the loss', () => {
    const buffer = new EventBuffer(2);
    buffer.push('audit', { a: 1 });
    buffer.push('telemetry', { t: 1 });
    buffer.push('audit', { a: 2 });

    expect(buffer.size).toBe(2);
    expect(buffer.dropped).toBe(1);
    const drained = buffer.drain();
    // The telemetry was the one dropped; both audit facts survive.
    expect(drained.map((item) => item.kind)).toEqual(['audit', 'audit']);
  });

  it('counts a gap even when nothing droppable remains', () => {
    const buffer = new EventBuffer(1);
    buffer.push('audit', { a: 1 });
    buffer.push('audit', { a: 2 });
    expect(buffer.dropped).toBe(1);
    expect(buffer.size).toBe(1);
  });

  it('numbers facts so a replay is dedupable and a drop is a visible hole', () => {
    const buffer = new EventBuffer(3);

    const first = buffer.push('audit', { a: 1 }, { eventType: 'node.audit_fact' });
    const second = buffer.push('telemetry', { t: 1 });
    const third = buffer.push('audit', { a: 2 });
    expect([first, second, third]).toEqual([1, 2, 3]);

    const replay = buffer.drainSince(0);
    expect(replay.events.map((item) => item.sequence)).toEqual([1, 2, 3]);
    expect(buffer.size).toBe(0);

    // Once the centre acks 3, only later facts are replayed.
    buffer.push('audit', { a: 3 });
    buffer.push('audit', { a: 4 });
    const afterAck = buffer.drainSince(3);
    expect(afterAck.events.map((item) => item.sequence)).toEqual([4, 5]);
  });

  it('builds a reconnect payload from lastAcked + 1', () => {
    const buffer = new EventBuffer(10);
    buffer.push('audit', { a: 1 });
    buffer.push('telemetry', { t: 1 });
    buffer.push(
      'audit',
      { a: 2 },
      { eventType: 'node.audit_fact', occurredAt: '2026-01-01T00:00:00Z' },
    );

    const payload = buildReconnectPayload(
      {
        centreUrl: 'https://centre.example.invalid',
        nodeId: 'node-1',
        credential: 'credential-value',
      },
      2,
      buffer,
    );

    expect(payload).toMatchObject({ nodeId: 'node-1', resumeFrom: 3, dropped: 0 });
    expect(payload.events).toHaveLength(1);
    expect(payload.events[0]).toMatchObject({
      sequence: 3,
      kind: 'audit',
      eventType: 'node.audit_fact',
      occurredAt: '2026-01-01T00:00:00Z',
      payload: { a: 2 },
    });
  });
});

describe('heartbeat contents (§21.4)', () => {
  it('carries numbers only — no log text, no file content', async () => {
    const heartbeat = await buildHeartbeat({
      centreUrl: 'https://centre.example.invalid',
      nodeId: 'node-1',
      credential: 'credential-value',
    });

    const summary = JSON.stringify(heartbeat.summary);
    expect(summary).not.toMatch(/nginx|error|password/i);
    expect(heartbeat.summary.memoryUsedBytes).toBeGreaterThan(0);
    expect(heartbeat.summary.memoryTotalBytes).toBeGreaterThan(heartbeat.summary.memoryUsedBytes);
    expect(heartbeat.summary.diskTotalBytes).toBeGreaterThan(0);
    expect(heartbeat.summary.diskAvailableBytes).toBeGreaterThan(0);
    expect(heartbeat.summary.cpuPercent).toBe(50);
  });
});

describe('agent loop sequencing', () => {
  it('executes returned commands, sends outcomes, and stops on request', async () => {
    let rounds = 0;
    const outcomes: string[] = [];

    const result = await runAgentLoop({
      config: {
        centreUrl: 'https://centre.example.invalid',
        nodeId: 'node-1',
        credential: 'credential-value',
        heartbeatIntervalMs: 0,
      },
      fetchFn: async () => {
        rounds += 1;
        return rounds === 1
          ? [
              {
                commandId: 'c1',
                capability: 'server.metrics.read.v1',
                parameters: {},
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
              },
            ]
          : [];
      },
      sendOutcome: async (outcome) => {
        outcomes.push(outcome.status);
      },
      sleep: async () => {},
      shouldStop: () => rounds >= 2,
    });

    expect(result.iterations).toBe(2);
    expect(result.executed).toBe(1);
    expect(outcomes).toEqual(['succeeded']);
  });

  it('keeps going when the centre is unreachable', async () => {
    let rounds = 0;
    const result = await runAgentLoop({
      config: {
        centreUrl: 'https://centre.example.invalid',
        nodeId: 'node-1',
        credential: 'credential-value',
        heartbeatIntervalMs: 0,
      },
      fetchFn: async () => {
        rounds += 1;
        throw new Error('ECONNREFUSED');
      },
      sendOutcome: async () => {},
      sleep: async () => {},
      shouldStop: () => rounds >= 3,
    });

    expect(result.iterations).toBe(3);
    expect(result.executed).toBe(0);
  });
});
