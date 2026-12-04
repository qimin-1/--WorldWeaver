import type { RegionBundleManifest } from './bundle.js';

/** Verified against https://github.com/earendil-works/pi/releases/tag/v1.7.0. */
export const PI_BUNDLE: RegionBundleManifest = {
  api_version: 'world.harness/v1alpha1',
  bundle_version: '1.0.0',
  region: {
    kind: 'service',
    slug: 'pi-runtime-sample',
    display_name: 'Pi Runtime Sample',
    template: 'external-agent-runtime',
  },
  upstream: {
    name: '@earendil-works/pi-coding-agent',
    repository: 'https://github.com/earendil-works/pi',
    revision: 'fb0fe823539f6d04850f6e34748c01f01f212e1f',
    license: 'MIT',
  },
  runtime: {
    kind: 'process',
    required_os: ['linux'],
    required_arch: ['amd64'],
    network_policy_ref: 'dedicated-worker-minimal-env',
  },
  capabilities: [
    {
      name: 'code.task.execute.v1',
      version: 1,
      schema: 'schemas/code-task.json',
      risk: 'R2',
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
    persistent_paths: ['.world-harness/pi-sessions', '.world-harness/operations.json'],
    backup_plan_ref: 'backup-default',
    migration_plan_ref: 'migration-v1',
  },
  security: { untrusted_content: true, allow_production_secrets: false },
  tests: { contract_suite: 'regions/coding/src/pi-provider.test.ts', required_gate: true },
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
      'rollback',
      'uninstall',
    ],
    unsupported: ['upgrade'],
  },
};
