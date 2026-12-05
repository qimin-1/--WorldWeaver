import { describe, expect, it } from 'vitest';

import type { CapabilityDefinition } from './capability.js';
import { createArgumentValidator } from './tool-parameters.js';

const METRICS: CapabilityDefinition = {
  name: 'server.metrics.read.v1',
  version: 1,
  description: 'Read server resource metrics',
  input_schema_ref: 'schema:server.metrics.read.v1:input:1',
  output_schema_ref: 'schema:server.metrics.read.v1:output:1',
  read_only: true,
  side_effects: false,
  risk: 'R1',
  approval: 'none',
  lease_mode: 'shared',
  async: false,
  cancel_supported: true,
  supports_result_query: true,
  unknown_result_policy: 'query_then_retry',
  timeout_seconds: 30,
  max_sensitivity: 'internal',
};

const SCHEMAS = new Map<string, Readonly<Record<string, unknown>>>([
  [
    METRICS.name,
    {
      type: 'object',
      properties: {
        node_id: { type: 'string', minLength: 1 },
        limit: { type: 'integer', minimum: 1 },
      },
      required: ['node_id'],
    },
  ],
]);

const validator = createArgumentValidator({ schemaFor: (name) => SCHEMAS.get(name) });

describe('createArgumentValidator', () => {
  it('accepts arguments that match the schema', () => {
    expect(validator.validateArgs(METRICS, { node_id: 'node-1' })).toEqual([]);
    expect(validator.validateArgs(METRICS, { node_id: 'node-1', limit: 3 })).toEqual([]);
  });

  it('names each violation with its path', () => {
    const problems = validator.validateArgs(METRICS, { limit: 0 });
    // A missing property is reported against the object itself, naming the property.
    expect(problems).toEqual(["/: must have required property 'node_id'", '/limit: must be >= 1']);
    expect(validator.validateArgs(METRICS, { node_id: 42 })).toEqual(['/node_id: must be string']);
  });

  it('refuses a capability that has no registered schema instead of accepting anything', () => {
    const unknown: CapabilityDefinition = { ...METRICS, name: 'server.logs.read.v1' };
    const [problem] = validator.validateArgs(unknown, {});
    expect(problem).toContain('no argument schema is registered for server.logs.read.v1');
  });

  it('refuses arguments that are not an object, whatever the schema says', () => {
    expect(validator.validateArgs(METRICS, [] as unknown as Record<string, unknown>)).toEqual([
      '/: arguments must be an object',
    ]);
    expect(validator.validateArgs(METRICS, null as unknown as Record<string, unknown>)).toEqual([
      '/: arguments must be an object',
    ]);
  });
});
