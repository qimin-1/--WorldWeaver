/**
 * In-memory secret provider — for tests and the simulated providers only.
 *
 * It exists so the approval/execution loop can be tested without touching a filesystem, and so
 * the "simulated payment provider" has somewhere to hold its token. It is never wired into a
 * running centre: `provider.kind` is recorded in metadata so an operator can see that a secret
 * lives in memory and is lost on restart.
 */

import type { SecretProvider } from './types.js';

export class InMemorySecretProvider implements SecretProvider {
  readonly kind = 'memory';

  private readonly store = new Map<string, string>();

  async create(reference: string, material: string): Promise<void> {
    if (this.store.has(reference)) throw new Error('a secret already exists at this reference');
    this.store.set(reference, material);
  }

  async read(reference: string): Promise<string> {
    const value = this.store.get(reference);
    if (value === undefined) throw new Error('secret material is not present');
    return value;
  }

  async rotate(reference: string, material: string): Promise<void> {
    if (!this.store.has(reference)) throw new Error('no secret at this reference');
    this.store.set(reference, material);
  }

  async remove(reference: string): Promise<void> {
    this.store.delete(reference);
  }

  async healthCheck(): Promise<{ ok: boolean }> {
    return { ok: true };
  }

  /** Test helper: how many references are held. Never exposes material. */
  size(): number {
    return this.store.size;
  }
}
