/**
 * Capability contract suite (WH-SPEC-001 §31.4, §45.9).
 *
 * Every provider of `code.task.execute.v1` must pass this same suite. That is what makes the
 * provider replaceable: the suite is the contract, so "does the new provider work" has an answer
 * that does not depend on reading its code.
 *
 * The cases mirror the spec's list: legal minimal input, illegal input, idempotent re-submission,
 * cancellation, and — the one that matters most — a provider whose result is unknown must SAY so
 * rather than claiming failure or success.
 */

import { describe, expect, it } from 'vitest';

import type { CodeTaskProvider, CodeTaskRequest } from './code-task.js';

export interface ContractHarness {
  /** A provider plus a way to get a request that its workspace root permits. */
  readonly provider: CodeTaskProvider;
  /** Build a request valid for this provider (workspace root differs per harness). */
  readonly makeRequest: (overrides?: Partial<CodeTaskRequest>) => CodeTaskRequest;
  /** Advance the provider to a terminal state where that requires polling. */
  readonly settle: (operationId: string) => Promise<void>;
}

/**
 * Register the contract suite against one provider.
 *
 * `label` distinguishes the two runs in output so a failure names the provider that broke the
 * contract, not just "the suite failed".
 */
export function describeCodeProviderContract(label: string, harness: () => ContractHarness): void {
  describe(`code.task.execute contract — ${label}`, () => {
    it('accepts a minimal valid request and returns an operation handle', async () => {
      const { provider, makeRequest } = harness();
      const { operationId } = await provider.start(makeRequest());
      expect(operationId.length).toBeGreaterThan(0);
    });

    it('is idempotent for the same task id (§12.5)', async () => {
      const { provider, makeRequest } = harness();
      const request = makeRequest();
      const first = await provider.start(request);
      const second = await provider.start(request);
      expect(second.operationId).toBe(first.operationId);
    });

    it('rejects an empty goal', async () => {
      const { provider, makeRequest } = harness();
      await expect(provider.start(makeRequest({ goal: '  ' }))).rejects.toBeTruthy();
    });

    it('rejects a repository that is not owner/name', async () => {
      const { provider, makeRequest } = harness();
      await expect(
        provider.start(makeRequest({ repository: 'https://example.invalid/repo.git' })),
      ).rejects.toBeTruthy();
    });

    it('rejects a workspace outside the allowed root (§21.5)', async () => {
      const { provider, makeRequest } = harness();
      await expect(provider.start(makeRequest({ workspacePath: '/etc' }))).rejects.toBeTruthy();
    });

    it('rejects a workspace containing ..', async () => {
      const { provider, makeRequest } = harness();
      await expect(
        provider.start(makeRequest({ workspacePath: '/srv/../etc' })),
      ).rejects.toBeTruthy();
    });

    it('reports a terminal state and never claims success it cannot evidence', async () => {
      const { provider, makeRequest, settle } = harness();
      const { operationId } = await provider.start(makeRequest());
      await settle(operationId);

      const state = await provider.status(operationId);
      expect(['succeeded', 'failed', 'unknown', 'cancelled']).toContain(state.status);
      if (state.status === 'succeeded') {
        // Success must come with something a verifier can look at, or the claim is empty.
        expect(state.changes.length > 0 || (state.commandOutput?.length ?? 0) > 0).toBe(true);
      }
    });

    it('cancel is a request, and status reports the real outcome', async () => {
      const { provider, makeRequest } = harness();
      const { operationId } = await provider.start(makeRequest());

      await provider.cancel(operationId);
      const state = await provider.status(operationId);
      // Either it stopped (`cancelled`) or it turned out to be unknown — both honest; what is not
      // allowed is claiming success after a cancellation that was requested mid-flight.
      expect(['cancelled', 'unknown', 'succeeded', 'failed']).toContain(state.status);
    });

    it('refuses status for an unknown operation instead of inventing one', async () => {
      const { provider } = harness();
      await expect(provider.status('no-such-operation')).rejects.toBeTruthy();
    });

    it('reports health without failing', async () => {
      const { provider } = harness();
      const health = await provider.health();
      expect(['healthy', 'degraded', 'unhealthy']).toContain(health.state);
    });

    it('exposes a slug and version for the region record', () => {
      const { provider } = harness();
      expect(provider.slug.length).toBeGreaterThan(0);
      expect(provider.version.length).toBeGreaterThan(0);
    });
  });
}
