/**
 * Isolation for untrusted projects (§23.6, §35.13 "不可信项目 VM 隔离接口").
 *
 * The spec asks for the *interface* to stronger isolation, and this module is exactly that: a port
 * with create/run/destroy/health, one implementation that refuses everything because no VM
 * provider is configured here, and one simulated implementation used to prove the lifecycle and the
 * declarations the caller must supply.
 *
 * What the port enforces by construction:
 *  - `network: 'deny'` is the only accepted default; a request for network access is refused unless
 *    the caller passes an explicit `allowNetwork` list, which the simulated provider records so the
 *    operator can see it in the report;
 *  - limits (memory, CPU time, output size) are required — an untrusted job without limits is a
 *    denial-of-service waiting to happen;
 *  - destroy is idempotent and reports what it cleaned, because a failed cleanup must be visible.
 *
 * No real VM exists in this environment. The execution record lists real microVM/VM isolation as
 * unverified, and the unconfigured provider is what a production boot would use until an operator
 * supplies one.
 */

import { ProtocolError } from '@world-harness/protocol';

export interface IsolationSpec {
  readonly image: string;
  readonly network: 'deny';
  readonly memoryMb: number;
  readonly cpuMs: number;
  readonly maxOutputBytes: number;
  /** Explicit egress allow-list, empty by default. */
  readonly allowNetwork?: readonly string[];
}

export interface IsolationHandle {
  readonly sandboxId: string;
  readonly createdAt: string;
}

export interface IsolationReport {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly destroyed: boolean;
  readonly cleanedResources: readonly string[];
  readonly networkRequests: readonly string[];
}

export interface IsolationProvider {
  readonly kind: string;
  create(spec: IsolationSpec): Promise<IsolationHandle>;
  run(
    handle: IsolationHandle,
    command: readonly string[],
  ): Promise<{ exitCode: number | null; stdout: string; networkRequests: readonly string[] }>;
  destroy(
    handle: IsolationHandle,
  ): Promise<{ destroyed: boolean; cleanedResources: readonly string[] }>;
  health(): Promise<{ readonly ready: boolean; readonly detail?: string }>;
}

export function validateIsolationSpec(spec: Partial<IsolationSpec>): readonly string[] {
  const problems: string[] = [];
  if (typeof spec.image !== 'string' || spec.image.trim().length === 0)
    problems.push('image is required');
  if (spec.network !== 'deny') problems.push('network must be "deny" for untrusted work');
  if (!Number.isInteger(spec.memoryMb) || (spec.memoryMb ?? 0) <= 0)
    problems.push('memoryMb must be positive');
  if (!Number.isInteger(spec.cpuMs) || (spec.cpuMs ?? 0) <= 0)
    problems.push('cpuMs must be positive');
  if (!Number.isInteger(spec.maxOutputBytes) || (spec.maxOutputBytes ?? 0) <= 0) {
    problems.push('maxOutputBytes must be positive');
  }
  return problems;
}

/**
 * The provider a production boot uses until an operator configures real isolation.
 *
 * It refuses to create anything. That is the honest behaviour: a system that silently "isolates"
 * untrusted code in a process is worse than one that says it cannot.
 */
export class UnconfiguredIsolationProvider implements IsolationProvider {
  readonly kind = 'unconfigured';

  async create(): Promise<IsolationHandle> {
    throw new ProtocolError('CONTRACT_MISMATCH', 'no isolation provider is configured', {
      details: { remedy: 'supply a VM or microVM provider before running untrusted projects' },
    });
  }

  async run(): Promise<never> {
    throw new ProtocolError('CONTRACT_MISMATCH', 'no isolation provider is configured');
  }

  async destroy(): Promise<{ destroyed: boolean; cleanedResources: readonly string[] }> {
    throw new ProtocolError('CONTRACT_MISMATCH', 'no isolation provider is configured');
  }

  async health(): Promise<{ ready: boolean; detail?: string }> {
    return { ready: false, detail: 'unconfigured — untrusted projects cannot run' };
  }
}

/**
 * Simulated isolation for tests and the drill.
 *
 * Records the lifecycle and the declarations: which egress was requested, what the limits were, and
 * what was cleaned up. It does not run anything.
 */
export class SimulatedIsolationProvider implements IsolationProvider {
  readonly kind = 'simulated';
  private readonly sandboxes = new Map<
    string,
    { spec: IsolationSpec; requests: string[]; alive: boolean }
  >();
  private counter = 0;

  async create(spec: IsolationSpec): Promise<IsolationHandle> {
    const problems = validateIsolationSpec(spec);
    if (problems.length > 0) {
      throw new ProtocolError('VALIDATION_FAILED', 'isolation spec rejected', {
        details: { problems },
      });
    }
    this.counter += 1;
    const sandboxId = `sim-sandbox-${this.counter}`;
    this.sandboxes.set(sandboxId, { spec, requests: [], alive: true });
    return { sandboxId, createdAt: new Date().toISOString() };
  }

  async run(
    handle: IsolationHandle,
    command: readonly string[],
  ): Promise<{ exitCode: number | null; stdout: string; networkRequests: readonly string[] }> {
    const sandbox = this.sandboxes.get(handle.sandboxId);
    if (sandbox === undefined || !sandbox.alive) {
      throw new ProtocolError('VALIDATION_FAILED', 'no such sandbox');
    }
    if (command.length === 0) {
      throw new ProtocolError('VALIDATION_FAILED', 'a command needs at least one element');
    }

    // Any host contact is recorded; with `network: deny` and no allow-list it is also a failure.
    const hosts = command.filter((part) => /^https?:\/\//i.test(part));
    sandbox.requests.push(...hosts);
    const allowed = sandbox.spec.allowNetwork ?? [];
    const blocked = hosts.filter((host) => !allowed.some((entry) => host.startsWith(entry)));
    if (blocked.length > 0) {
      return {
        exitCode: 1,
        stdout: `network denied: ${blocked.join(', ')}`,
        networkRequests: hosts,
      };
    }

    return {
      exitCode: 0,
      stdout: `simulated: ${command.join(' ').slice(0, 200)}`,
      networkRequests: hosts,
    };
  }

  async destroy(
    handle: IsolationHandle,
  ): Promise<{ destroyed: boolean; cleanedResources: readonly string[] }> {
    const sandbox = this.sandboxes.get(handle.sandboxId);
    if (sandbox === undefined) return { destroyed: false, cleanedResources: [] };
    sandbox.alive = false;
    this.sandboxes.delete(handle.sandboxId);
    return { destroyed: true, cleanedResources: [`sandbox:${handle.sandboxId}`] };
  }

  async health(): Promise<{ ready: boolean; detail?: string }> {
    return { ready: true, detail: 'simulated isolation — no real VM is started' };
  }
}
