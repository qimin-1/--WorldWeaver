/**
 * Commerce region (§49.20).
 *
 * The gate: **read-only by default**. Reads are declared capabilities; the write capability exists
 * in the manifest but the adapter refuses it unless the call carries both an explicit
 * `authorised_write` flag *and* a held lease token — which the gateway only gives after approval and
 * a lease. That means the default posture is safe even if a caller forgets to check, and enabling a
 * write is a deliberate, audited act.
 *
 * Fixture data is synthetic. No shop credentials exist in this region.
 */

import type { SandboxAdapter, SandboxOutcome } from '@world-harness/capabilities';

export const COMMERCE_READ_CAPABILITIES = [
  'commerce.orders.read.v1',
  'commerce.products.read.v1',
  'commerce.inventory.read.v1',
] as const;

export const COMMERCE_WRITE_CAPABILITY = 'commerce.orders.update.v1';

export interface CommerceFixture {
  readonly shop: string;
  readonly orders: number;
  readonly products: number;
  readonly inventoryItems: number;
}

const DEFAULT_FIXTURE: CommerceFixture = {
  shop: 'demo-shop',
  orders: 12,
  products: 34,
  inventoryItems: 34,
};

export class CommerceAdapter implements SandboxAdapter {
  readonly name = 'commerce';
  private readonly createdResources: string[] = [];

  constructor(private readonly fixture: CommerceFixture = DEFAULT_FIXTURE) {}

  async invoke(input: {
    readonly capability: string;
    readonly parameters: Record<string, unknown>;
  }): Promise<SandboxOutcome> {
    const fault = input.parameters['__fault'];
    if (fault === 'throw') return { kind: 'failed', detail: 'simulated upstream shop error' };
    if (fault === 'timeout') return { kind: 'unknown', detail: 'simulated shop API timeout' };

    if ((COMMERCE_READ_CAPABILITIES as readonly string[]).includes(input.capability)) {
      return { kind: 'ok', detail: `${this.fixture.shop}: served ${input.capability}` };
    }

    if (input.capability === COMMERCE_WRITE_CAPABILITY) {
      // Read-only is the default; both an explicit authorisation and a held lease are required.
      if (input.parameters['authorised_write'] !== true) {
        return {
          kind: 'failed',
          detail: 'READ_ONLY_BY_DEFAULT: writes need explicit authorisation',
        };
      }
      if (input.parameters['lease'] !== 'held') {
        return { kind: 'failed', detail: 'READ_ONLY_BY_DEFAULT: no lease was held for this shop' };
      }
      this.createdResources.push(`write:${String(input.parameters['order_id'] ?? 'unknown')}`);
      return { kind: 'ok', detail: 'write accepted under authorisation and lease' };
    }

    return { kind: 'failed', detail: `UNKNOWN_CAPABILITY:${input.capability}` };
  }

  created(): readonly string[] {
    return [...this.createdResources];
  }

  async releaseAll(): Promise<number> {
    const count = this.createdResources.length;
    this.createdResources.length = 0;
    return count;
  }
}
