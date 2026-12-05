/**
 * Public surface of @world-harness/schemas.
 *
 * JSON Schema is the contract; the interfaces in `types.ts` are the TypeScript mirror for
 * callers that want compile-time help. Both are exported so a route can validate an input and
 * a service can accept the parsed type without importing a second definition.
 */

export { SCHEMAS, MIGRATION_STAGES, MIGRATION_FAILURES } from './documents.js';
export type { JsonSchema, SchemaName } from './documents.js';
export {
  validateDocument,
  validateValue,
  assertDocument,
  schemaFor,
  schemaNames,
  type ValidationResult,
} from './validate.js';
export type * from './types.js';
