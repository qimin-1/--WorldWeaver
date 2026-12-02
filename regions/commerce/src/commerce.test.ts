/**
 * Commerce region tests (§49.20).
 *
 * The gate: reads are open, writes are refused unless the call carries both an explicit
 * authorisation and a held lease. A read-only default that depends on the caller remembering to
 * check is not a default.
 */

import { describe, expect, it } from 'vitest';

import {
  COMMERCE_READ_CAPABILITIES,
  COMMERCE_WRITE_CAPABILITY,
  CommerceAdapter,
} from './adapter.js';

describe('commerce adapter', () => {
  it('serves every declared read capability', async () => {
    const adapter = new CommerceAdapter();
    for (const capability of COMMERCE_READ_CAPABILITIES) {
      const outcome = await adapter.invoke({ capability, parameters: {} });
      expect(outcome.kind, capability).toBe('ok');
    }
  });

  it('refuses a write by default', async () => {
    const adapter = new CommerceAdapter();
    const outcome = await adapter.invoke({
      capability: COMMERCE_WRITE_CAPABILITY,
      parameters: { order_id: 'o-1' },
    });
    expect(outcome.kind).toBe('failed');
    expect(outcome.detail).toContain('READ_ONLY_BY_DEFAULT');
    expect(adapter.created()).toHaveLength(0);
  });

  it('refuses a write with authorisation but no lease', async () => {
    const adapter = new CommerceAdapter();
    const outcome = await adapter.invoke({
      capability: COMMERCE_WRITE_CAPABILITY,
      parameters: { order_id: 'o-1', authorised_write: true },
    });
    expect(outcome.kind).toBe('failed');
    expect(outcome.detail).toContain('no lease');
  });

  it('accepts a write only with both authorisation and a held lease', async () => {
    const adapter = new CommerceAdapter();
    const outcome = await adapter.invoke({
      capability: COMMERCE_WRITE_CAPABILITY,
      parameters: { order_id: 'o-1', authorised_write: true, lease: 'held' },
    });
    expect(outcome.kind).toBe('ok');
    expect(adapter.created()).toEqual(['write:o-1']);
    expect(await adapter.releaseAll()).toBe(1);
  });

  it('maps faults and refuses unknown capabilities', async () => {
    const adapter = new CommerceAdapter();
    await expect(
      adapter.invoke({ capability: COMMERCE_WRITE_CAPABILITY, parameters: { __fault: 'throw' } }),
    ).resolves.toMatchObject({ kind: 'failed' });
    await expect(
      adapter.invoke({
        capability: COMMERCE_READ_CAPABILITIES[0],
        parameters: { __fault: 'timeout' },
      }),
    ).resolves.toMatchObject({ kind: 'unknown' });
    await expect(
      adapter.invoke({ capability: 'commerce.payout.send.v1', parameters: {} }),
    ).resolves.toMatchObject({ kind: 'failed' });
  });
});
