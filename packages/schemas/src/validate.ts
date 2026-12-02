/**
 * Runtime JSON Schema validation (WH-SPEC-001 §7.2, §28.2, §48.1 WP-00-04).
 *
 * One compiled Ajv instance for the whole process. Compiling per call would be correct but
 * wasteful; compiling once and reusing the validator is also what makes an invalid schema a
 * startup failure rather than a request-time surprise.
 */

import { Ajv, type AnySchemaObject, type ValidateFunction } from 'ajv';

import { ProtocolError } from '@world-harness/protocol';

import { SCHEMAS, type SchemaName } from './documents.js';

export interface ValidationResult {
  readonly valid: boolean;
  /** Human-readable `path: message` strings; empty when valid. */
  readonly problems: readonly string[];
}

const ajv = new Ajv({
  allErrors: true,
  // The documents are authored here, not by users: strict mode would reject legitimate
  // draft-07 constructs such as `type: ['string', 'null']` and `{}` (accept anything).
  strict: false,
  validateFormats: false,
});

const validators = new Map<SchemaName, ValidateFunction>();

for (const [name, schema] of Object.entries(SCHEMAS) as [SchemaName, AnySchemaObject][]) {
  validators.set(name, ajv.compile(schema));
}

export function validateDocument(name: SchemaName, value: unknown): ValidationResult {
  const validate = validators.get(name);
  if (validate === undefined) {
    throw new Error(`no schema registered for ${name}`);
  }
  if (validate(value)) return { valid: true, problems: [] };

  const problems = (validate.errors ?? []).map((error) => {
    const path = error.instancePath.length === 0 ? '/' : error.instancePath;
    return `${path}: ${error.message ?? 'is invalid'}`;
  });
  return { valid: false, problems };
}

/**
 * Assert a document conforms to its published schema.
 *
 * The thrown error is the system's standard `VALIDATION_FAILED` envelope, and the details name
 * every problem — a caller should be able to fix the document without reading the schema.
 */
export function assertDocument(name: SchemaName, value: unknown): void {
  const result = validateDocument(name, value);
  if (result.valid) return;
  throw new ProtocolError('VALIDATION_FAILED', `${name} does not match its published schema`, {
    details: { schema: name, problems: [...result.problems] },
  });
}

/** The schema itself, for `GET /schemas/:name` and contract tests. */
export function schemaFor(name: SchemaName): Readonly<Record<string, unknown>> {
  return SCHEMAS[name];
}

export function schemaNames(): readonly SchemaName[] {
  return Object.keys(SCHEMAS) as SchemaName[];
}
