/**
 * Region Bundle manifest (WH-SPEC-001 §19.2, §19.3, §19.4).
 *
 * A bundle is the unit of "deep management": the upstream project, its runtime, the adapter, the
 * capability schemas, policies, UI declaration, tests, provenance and lifecycle hooks all travel
 * together. This module defines the manifest as a validated type and checks the two properties that
 * are easy to get wrong and expensive to discover late:
 *
 *  - **No floating versions.** An OCI digest or a locked revision must be present; `latest` is
 *    rejected because a redeploy a week later would silently run different code (§6.4).
 *  - **A lifecycle that can be undone.** `uninstall` and `rollback` are required hooks, and an
 *    adapter that cannot support one must say so explicitly rather than omitting it (§19.4).
 */

import { ProtocolError } from '@world-harness/protocol';

/** The region kinds the spec defines. */
export const REGION_KINDS = ['device', 'service', 'virtual'] as const;
export type RegionKind = (typeof REGION_KINDS)[number];

/** Lifecycle hooks every bundle must address (§19.4). */
export const LIFECYCLE_HOOKS = [
  'validate',
  'provision',
  'start',
  'health',
  'stop',
  'drain',
  'snapshot',
  'restore',
  'upgrade',
  'rollback',
  'uninstall',
] as const;
export type LifecycleHook = (typeof LIFECYCLE_HOOKS)[number];

export interface CapabilityDeclaration {
  readonly name: string;
  readonly version: number;
  readonly schema: string;
  readonly risk: 'R0' | 'R1' | 'R2' | 'R3' | 'R4';
  readonly lease: 'shared' | 'limited' | 'exclusive' | 'resource_exclusive';
}

export interface RegionBundleManifest {
  readonly api_version: 'world.harness/v1alpha1';
  readonly bundle_version: string;
  readonly region: {
    readonly kind: RegionKind;
    readonly slug: string;
    readonly display_name: string;
    readonly template: string;
  };
  readonly upstream: {
    readonly name: string;
    readonly repository: string;
    /** A locked commit or release; `latest` is refused. */
    readonly revision: string;
    readonly license: string;
  };
  readonly runtime: {
    readonly kind: 'oci' | 'process' | 'vm' | 'remote';
    readonly image_digest?: string;
    readonly required_os?: readonly string[];
    readonly required_arch?: readonly string[];
    readonly network_policy_ref?: string;
  };
  readonly capabilities: readonly CapabilityDeclaration[];
  readonly bindings: {
    readonly event_protocol_version: number;
    readonly task_protocol_version: number;
    readonly ui_schema_version: number;
  };
  readonly data?: {
    readonly persistent_paths?: readonly string[];
    readonly backup_plan_ref?: string;
    readonly migration_plan_ref?: string;
  };
  readonly security: {
    readonly untrusted_content: boolean;
    /** Must be false for anything not reviewed; production secrets are not for new bundles. */
    readonly allow_production_secrets: boolean;
  };
  readonly tests: {
    readonly contract_suite: string;
    readonly required_gate: boolean;
  };
  readonly ui?: { readonly panel: string };
  /** Which hooks this bundle implements, and which it explicitly does not. */
  readonly lifecycle: {
    readonly implemented: readonly LifecycleHook[];
    readonly unsupported: readonly LifecycleHook[];
  };
}

/** Slugs and template names follow the protocol's slug rule. */
const SLUG_RE = /^[a-z0-9][a-z0-9.-]*$/;

/** A revision that is a real lock, not a moving target. */
function isLockedRevision(revision: string): boolean {
  if (revision.trim().length === 0) return false;
  const lowered = revision.toLowerCase();
  // Floating references are exactly what the spec forbids in production.
  if (lowered === 'latest' || lowered === 'main' || lowered === 'master' || lowered === 'head') {
    return false;
  }
  // A 7-40 char hex commit, or a version tag like v1.2.3.
  return /^[0-9a-f]{7,40}$/.test(revision) || /^v?\d+\.\d+\.\d+/.test(revision);
}

export function validateBundleManifest(manifest: RegionBundleManifest): void {
  if (manifest.api_version !== 'world.harness/v1alpha1') {
    throw new ProtocolError('VERSION_INCOMPATIBLE', 'unsupported bundle api_version', {
      details: { received: manifest.api_version },
    });
  }
  if (!SLUG_RE.test(manifest.region.slug)) {
    throw new ProtocolError('VALIDATION_FAILED', 'region.slug must be lower-case dotted');
  }
  if (!REGION_KINDS.includes(manifest.region.kind)) {
    throw new ProtocolError('VALIDATION_FAILED', 'region.kind is not supported');
  }
  if (!isLockedRevision(manifest.upstream.revision)) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'upstream.revision must be a locked commit or release; floating references are refused (§6.4)',
      { details: { revision: manifest.upstream.revision.slice(0, 64) } },
    );
  }
  if (manifest.runtime.kind === 'oci' && (manifest.runtime.image_digest ?? '').length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'an OCI runtime needs an image digest');
  }
  if (manifest.capabilities.length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'a bundle must declare at least one capability');
  }

  const duplicate = manifest.capabilities
    .map((capability) => `${capability.name}@${capability.version}`)
    .filter((key, index, all) => all.indexOf(key) !== index);
  if (duplicate.length > 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'duplicate capability declaration', {
      details: { duplicates: [...new Set(duplicate)] },
    });
  }

  // Every hook must be either implemented or explicitly unsupported — silence is not an answer.
  const covered = new Set([...manifest.lifecycle.implemented, ...manifest.lifecycle.unsupported]);
  const missing = LIFECYCLE_HOOKS.filter((hook) => !covered.has(hook));
  if (missing.length > 0) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'every lifecycle hook must be declared as implemented or unsupported (§19.4)',
      { details: { missing } },
    );
  }
  const both = manifest.lifecycle.implemented.filter((hook) =>
    manifest.lifecycle.unsupported.includes(hook),
  );
  if (both.length > 0) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'a hook cannot be both implemented and unsupported',
      {
        details: { conflicting: both },
      },
    );
  }

  // `uninstall` must be implemented: a bundle that cannot be removed cannot be adopted safely.
  if (!manifest.lifecycle.implemented.includes('uninstall')) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'uninstall must be implemented; a bundle that cannot be removed cannot be safely adopted (§19.4)',
    );
  }
  if (!manifest.lifecycle.implemented.includes('health')) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'health must be implemented; a bundle whose health cannot be queried is not a managed region (§19.4)',
    );
  }
  if (manifest.security.allow_production_secrets) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'a bundle may not declare allow_production_secrets: production credentials arrive through SecretGrant only (§23.2)',
    );
  }
}

/**
 * The coding bundle's own manifest.
 *
 * Kept in the region package so the declaration sits next to the adapter it describes; the
 * contract test suite below asserts the manifest and the code agree.
 */
export const CODING_BUNDLE: RegionBundleManifest = {
  api_version: 'world.harness/v1alpha1',
  bundle_version: '1.0.0',
  region: {
    kind: 'service',
    slug: 'coding-primary',
    display_name: 'Coding Workspace',
    template: 'coding-agent',
  },
  upstream: {
    // Deliberately provider-neutral: the first provider is recorded in the region version, not
    // here, because swapping it must not change the bundle's identity.
    name: 'coding-agent-runtime',
    repository: 'example/coding-agent-runtime',
    revision: 'v1.0.0',
    license: 'Apache-2.0',
  },
  runtime: {
    kind: 'process',
    required_os: ['linux'],
    required_arch: ['amd64', 'arm64'],
    network_policy_ref: 'default-deny',
  },
  capabilities: [
    {
      name: 'code.task.execute.v1',
      version: 1,
      schema: 'schemas/code-task.json',
      risk: 'R1',
      lease: 'resource_exclusive',
    },
    {
      name: 'code.repository.inspect.v1',
      version: 1,
      schema: 'schemas/repo-inspect.json',
      risk: 'R0',
      lease: 'shared',
    },
  ],
  bindings: { event_protocol_version: 1, task_protocol_version: 1, ui_schema_version: 1 },
  data: {
    persistent_paths: ['/workspace'],
    backup_plan_ref: 'backup-default',
    migration_plan_ref: 'migration-v1',
  },
  security: { untrusted_content: true, allow_production_secrets: false },
  tests: { contract_suite: 'tests/contract', required_gate: true },
  ui: { panel: 'ui/region-panel.yaml' },
  lifecycle: {
    implemented: [
      'validate',
      'provision',
      'start',
      'health',
      'stop',
      'drain',
      'snapshot',
      'restore',
      'upgrade',
      'rollback',
      'uninstall',
    ],
    unsupported: [],
  },
};
