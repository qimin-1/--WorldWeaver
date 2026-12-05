/**
 * Argument validation for capability calls (WH-SPEC-001 §11.1, §11.2 step 1).
 *
 * A capability declaration names its input schema by reference (`schema:<name>:input:1`); the
 * schema itself lives with the code that executes the capability, because only that code knows
 * what its parameters mean. This module is the bridge the tool gateway uses: given a source of
 * schemas it produces the `validateArgs` port.
 *
 * The rule that matters is the last one: **a capability with no registered schema is refused**,
 * not accepted. A call whose arguments nobody can check is a call nobody can reason about, and
 * "no schema" is exactly the state an attacker would want a newly registered capability to be in.
 */

import { validateValue } from '@world-harness/schemas';

import type { CapabilityDefinition } from './capability.js';

export type ParameterSchema = Readonly<Record<string, unknown>>;

/** Where the argument schema of a capability comes from. */
export interface ParameterSchemas {
  /** The JSON Schema for the arguments object, or `undefined` when none is registered. */
  schemaFor(capabilityName: string): ParameterSchema | undefined;
}

export interface ArgumentValidator {
  /** Problems with the arguments; empty when they are valid. Never throws for bad input. */
  validateArgs(capability: CapabilityDefinition, args: Record<string, unknown>): readonly string[];
}

export function createArgumentValidator(schemas: ParameterSchemas): ArgumentValidator {
  return {
    validateArgs(capability, args) {
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        return ['/: arguments must be an object'];
      }
      const schema = schemas.schemaFor(capability.name);
      if (schema === undefined) {
        return [
          `/: no argument schema is registered for ${capability.name}; the call is refused until one is`,
        ];
      }
      const result = validateValue(schema, args);
      return result.problems;
    },
  };
}
