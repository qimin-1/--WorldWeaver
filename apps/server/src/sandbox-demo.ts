/**
 * Demo region adapter for the sandbox (development).
 *
 * The creator's sandbox needs *an* adapter to exercise contract, fault and cleanup checks. This one
 * is a stub that says so: it serves no real data, but it implements the port faithfully — declared
 * outcomes, mapped faults, and resources it can list and release. A real region ships its own
 * adapter; the pipeline does not change.
 *
 * It is named after the first segment of the capability it implements, which is the convention the
 * manifest builder enforces.
 */

import type { SandboxAdapter, SandboxOutcome } from '@world-harness/region-creator';

export class DemoRegionAdapter implements SandboxAdapter {
  private resources: string[] = [];
  private readonly released: string[] = [];

  constructor(readonly name: string) {}

  async invoke(input: {
    readonly capability: string;
    readonly parameters: Record<string, unknown>;
  }): Promise<SandboxOutcome> {
    const fault = input.parameters['__fault'];

    if (fault === 'throw') {
      // A simulated provider error, mapped to a declared failure — never thrown.
      return { kind: 'failed', detail: 'simulated provider error' };
    }
    if (fault === 'timeout') {
      return { kind: 'unknown', detail: 'simulated timeout; reconciliation required' };
    }

    // Every normal call creates one simulated resource, so the cleanup check has something to see.
    const resource = `${this.name}:${input.capability}:${this.resources.length + this.released.length}`;
    this.resources.push(resource);
    return { kind: 'ok', detail: `served simulated payload for ${input.capability}` };
  }

  created(): readonly string[] {
    return [...this.resources];
  }

  async releaseAll(): Promise<number> {
    const count = this.resources.length;
    this.released.push(...this.resources);
    this.resources = [];
    return count;
  }
}
