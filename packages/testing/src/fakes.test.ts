/**
 * Tests for the test facilities.
 *
 * A broken fake is worse than no fake: every suite that trusts it silently stops testing the thing
 * it claims to test. These assertions cover the scripting, call recording and fault queue.
 */

import { describe, expect, it } from 'vitest';

import {
  FakeNodeTransport,
  FakeRegionAdapter,
  FaultInjector,
  clockFrom,
  fixedClock,
  syntheticObservation,
} from './index.js';

describe('deterministic test facilities (WP-00-05)', () => {
  it('advances a fixed clock only when asked', () => {
    const clock = fixedClock('2026-12-02T00:00:00.000Z');
    expect(clock.now().toISOString()).toBe('2026-12-02T00:00:00.000Z');
    clock.advance(1_500);
    expect(clock.now().toISOString()).toBe('2026-12-02T00:00:01.500Z');
  });

  it('builds a clock from a counter', () => {
    let now = 0;
    const clock = clockFrom(() => now);
    now = 42;
    expect(clock.now().getTime()).toBe(42);
  });

  it('scripts success, failure and timeout in order', () => {
    const faults = new FaultInjector();
    faults.succeedNext({ value: 1 });
    faults.failNext('CONTRACT_MISMATCH');
    faults.timeoutNext();

    expect(faults.take()).toMatchObject({ kind: 'succeeded', output: { value: 1 } });
    expect(faults.take()).toMatchObject({ kind: 'failed', errorCode: 'CONTRACT_MISMATCH' });
    expect(faults.take()).toMatchObject({ kind: 'timeout' });
    expect(faults.pending).toBe(0);
    expect(faults.take()).toMatchObject({ kind: 'succeeded' });
  });

  it('records adapter calls and refuses an undeclared capability', async () => {
    const adapter = new FakeRegionAdapter({ capabilities: ['fake.items.read.v1'] });
    adapter.faults.succeedNext({ items: [] });

    expect(await adapter.health()).toEqual({ healthy: true, reason: null });
    expect(await adapter.invoke('fake.items.read.v1', { page: 1 })).toMatchObject({
      kind: 'succeeded',
    });
    expect(await adapter.invoke('fake.items.write.v1', {})).toMatchObject({
      kind: 'failed',
      errorCode: 'PERMISSION_DENIED',
    });
    expect(adapter.calls).toHaveLength(2);
  });

  it('returns queued node commands once', async () => {
    const transport = new FakeNodeTransport();
    transport.enqueueCommand({ message_id: 'm1', kind: 'probe', payload: {} });

    const first = await transport.send('heartbeat', { node_id: 'n1' });
    expect(first.map((command) => command.message_id)).toEqual(['m1']);
    expect(await transport.send('heartbeat', { node_id: 'n1' })).toEqual([]);
    expect(transport.sent).toHaveLength(2);
  });

  it('creates synthetic data with no real personal identifiers', () => {
    const observation = syntheticObservation();
    expect(observation).toMatchObject({
      connector_id: 'connector-fixture',
      normalized_data: { percent: 42 },
    });
    expect(JSON.stringify(observation)).not.toMatch(/1[3-9]\d{9}/);
  });
});
