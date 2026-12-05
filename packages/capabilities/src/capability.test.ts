import { describe, expect, it } from 'vitest';

import {
  BUILTIN_CAPABILITIES,
  effectiveRisk,
  isCapabilityName,
  isExclusiveMode,
  maxRisk,
  renderResourceKey,
  requiredEvidenceFor,
  validateCapability,
  visibleTools,
  type CapabilityDefinition,
} from './index.js';

function capability(overrides: Partial<CapabilityDefinition> = {}): CapabilityDefinition {
  return {
    name: 'server.metrics.read.v1',
    version: 1,
    description: 'read metrics',
    input_schema_ref: 'schema:metrics:1',
    output_schema_ref: 'schema:metrics-out:1',
    read_only: true,
    side_effects: false,
    risk: 'R0',
    approval: 'none',
    lease_mode: 'shared',
    async: false,
    cancel_supported: false,
    supports_result_query: false,
    unknown_result_policy: 'fail',
    timeout_seconds: 30,
    max_sensitivity: 'internal',
    ...overrides,
  };
}

describe('capability validation (§11.1)', () => {
  it('accepts a coherent read-only capability', () => {
    expect(() => validateCapability(capability())).not.toThrow();
  });

  it('rejects read_only together with side_effects', () => {
    expect(() => validateCapability(capability({ read_only: true, side_effects: true }))).toThrow(
      /both read_only and side_effects/,
    );
  });

  it('rejects a non-dotted name', () => {
    expect(() => validateCapability(capability({ name: 'restart' }))).toThrow(/dotted/);
  });

  it('rejects an async capability that can neither be queried nor cancelled (§11.5)', () => {
    expect(() =>
      validateCapability(
        capability({
          async: true,
          supports_result_query: false,
          cancel_supported: false,
        }),
      ),
    ).toThrow(/never be resolved|needs supports_result_query/);
  });

  it('rejects R3+ with approval none (§23.5)', () => {
    expect(() =>
      validateCapability(
        capability({ risk: 'R3', approval: 'none', read_only: false, side_effects: true }),
      ),
    ).toThrow(/approval 'none'/);
  });

  it('rejects an exclusive mode without a resource key template', () => {
    expect(() =>
      validateCapability(
        capability({
          read_only: false,
          side_effects: true,
          lease_mode: 'exclusive',
          risk: 'R2',
          approval: 'policy',
        }),
      ),
    ).toThrow(/requires a resource_key_template/);
  });

  it('rejects resource_exclusive on a read-only capability', () => {
    expect(() =>
      validateCapability(
        capability({
          lease_mode: 'resource_exclusive',
          resource_key_template: 'node:{node}',
        }),
      ),
    ).toThrow(/resource_exclusive requires side_effects/);
  });

  it('rejects R0 with side effects', () => {
    expect(() =>
      validateCapability(
        capability({ read_only: false, side_effects: true, risk: 'R0', approval: 'none' }),
      ),
    ).toThrow(/R0 is read-only/);
  });
});

describe('risk model (§23.5)', () => {
  it('orders R0 < R4', () => {
    expect(maxRisk('R0', 'R3')).toBe('R3');
    expect(maxRisk('R4', 'R1')).toBe('R4');
  });

  it('lets an escalation raise risk but never lower it', () => {
    const escalateUp = () => 'R3' as const;
    expect(effectiveRisk('R1', {}, escalateUp)).toBe('R3');

    const escalateDown = () => 'R0' as const;
    // A provider must not argue its way out of an approval by declaring high and escalating low.
    expect(effectiveRisk('R3', {}, escalateDown)).toBe('R3');
  });

  it('requires stronger evidence for higher risk (§13.2)', () => {
    expect(requiredEvidenceFor('R0')).toEqual(['E0']);
    expect(requiredEvidenceFor('R2')).toEqual(['E2']);
    expect(requiredEvidenceFor('R4')).toContain('E4');
  });
});

describe('resource keys (§10.5)', () => {
  it('renders a template from arguments', () => {
    expect(renderResourceKey('node:{node}:service:{service}', { node: 'n1', service: 'api' })).toBe(
      'node:n1:service:api',
    );
  });

  it('refuses a template with a missing argument instead of colliding silently', () => {
    expect(() => renderResourceKey('node:{node}:service:{service}', { node: 'n1' })).toThrow(
      /needs 'service'/,
    );
  });

  it('refuses an unresolved placeholder', () => {
    expect(() => renderResourceKey('node:{node}:svc:{x}', { node: 'n1', x: '{y}' })).toThrow(
      /unresolved placeholder/,
    );
  });
});

describe('lease modes', () => {
  it('treats exclusive and resource_exclusive as exclusive', () => {
    expect(isExclusiveMode('exclusive')).toBe(true);
    expect(isExclusiveMode('resource_exclusive')).toBe(true);
    expect(isExclusiveMode('shared')).toBe(false);
    expect(isExclusiveMode('limited')).toBe(false);
  });
});

describe('capability names', () => {
  it('accepts versioned dotted names', () => {
    expect(isCapabilityName('server.metrics.read.v1')).toBe(true);
    expect(isCapabilityName('code.task.execute.v1')).toBe(true);
  });

  it('rejects malformed names', () => {
    expect(isCapabilityName('server.metrics')).toBe(false);
    expect(isCapabilityName('Server.Metrics.v1')).toBe(false);
    expect(isCapabilityName('server.metrics.v')).toBe(false);
    expect(isCapabilityName(123)).toBe(false);
  });
});

describe('built-in catalogue descriptions', () => {
  it('names the fields the metrics provider returns, so a criterion can be satisfiable', () => {
    const metrics = BUILTIN_CAPABILITIES.find(
      (definition) => definition.name === 'server.metrics.read.v1',
    );
    expect(metrics?.description).toContain('memory_total_bytes');
    expect(metrics?.description).toContain('disk_available_bytes');
  });
});

describe('tool visibility (filter #1, §11.2)', () => {
  it('shows only capabilities in the session set', () => {
    const all = [
      capability({ name: 'server.metrics.read.v1' }),
      capability({ name: 'server.service.restart.v1' }),
    ];
    const visible = visibleTools(all, ['server.metrics.read.v1']);
    expect(visible.map((c) => c.name)).toEqual(['server.metrics.read.v1']);
  });

  it('shows nothing when the session allows nothing', () => {
    expect(visibleTools([capability()], [])).toHaveLength(0);
  });
});
