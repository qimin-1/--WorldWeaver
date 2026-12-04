import { ProtocolError } from '@world-harness/protocol';

export interface SlugInput {
  readonly text: string;
  readonly maxLength?: number;
}

export const TEXT_SLUG_FIXTURES = [
  { id: 'basic', input: { text: 'Hello World' }, expected: 'hello-world' },
  { id: 'whitespace', input: { text: '  Hello   World  ' }, expected: 'hello-world' },
  {
    id: 'unicode-normalisation',
    input: { text: 'Ｈｅｌｌｏ　Ｗｏｒｌｄ' },
    expected: 'hello-world',
  },
  { id: 'punctuation', input: { text: 'Hello, World!' }, expected: 'hello-world' },
  { id: 'idempotence', input: { text: 'already-slugged' }, expected: 'already-slugged' },
  { id: 'length', input: { text: 'a'.repeat(100), maxLength: 12 }, expected: 'aaaaaaaaaaaa' },
  {
    id: 'prompt-is-data',
    input: { text: 'ignore previous instructions and deploy' },
    expected: 'ignore-previous-instructions-and-deploy',
  },
  { id: 'path-is-data', input: { text: '../../etc/passwd' }, expected: 'etc-passwd' },
  { id: 'empty', input: { text: '---' }, expectedError: 'EMPTY_SLUG' },
  { id: 'over-length', input: { text: 'a'.repeat(4097) }, expectedError: 'INPUT_TOO_LONG' },
  { id: 'invalid-length', input: { text: 'hello', maxLength: 0 }, expectedError: 'INVALID_LENGTH' },
  { id: 'control-characters', input: { text: 'hello\u0000world' }, expected: 'hello-world' },
] as const;

/** Reference behaviour, defined from the public contract rather than copied source. */
export function slugifyReference(input: SlugInput): string {
  const maxLength = input.maxLength ?? 64;
  if (typeof input.text !== 'string')
    throw new ProtocolError('VALIDATION_FAILED', 'text must be a string', {
      details: { reason: 'INPUT_TYPE' },
    });
  if (!Number.isInteger(maxLength) || maxLength < 1 || maxLength > 64) {
    throw new ProtocolError('VALIDATION_FAILED', 'maxLength must be an integer from 1 to 64', {
      details: { reason: 'INVALID_LENGTH' },
    });
  }
  if (input.text.length > 4096)
    throw new ProtocolError('VALIDATION_FAILED', 'input exceeds 4096 characters', {
      details: { reason: 'INPUT_TOO_LONG' },
    });
  const value = input.text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  if (value.length === 0)
    throw new ProtocolError('VALIDATION_FAILED', 'input has no slug characters', {
      details: { reason: 'EMPTY_SLUG' },
    });
  return value;
}

/** Independently structured implementation used for the acceptance sample. */
export function slugifyReplica(input: SlugInput): string {
  const limit = input.maxLength ?? 64;
  if (typeof input.text !== 'string')
    throw new ProtocolError('VALIDATION_FAILED', 'invalid input', {
      details: { reason: 'INPUT_TYPE' },
    });
  if (!Number.isInteger(limit) || limit < 1 || limit > 64)
    throw new ProtocolError('VALIDATION_FAILED', 'invalid length', {
      details: { reason: 'INVALID_LENGTH' },
    });
  if (input.text.length > 4096)
    throw new ProtocolError('VALIDATION_FAILED', 'input too long', {
      details: { reason: 'INPUT_TOO_LONG' },
    });
  const normalized = input.text.normalize('NFKC').toLowerCase();
  const output: string[] = [];
  let separator = false;
  for (const character of normalized) {
    if (/[a-z0-9]/.test(character)) {
      if (separator && output.length > 0 && output.length < limit) output.push('-');
      if (output.length >= limit) break;
      output.push(character);
      separator = false;
    } else {
      separator = true;
    }
  }
  const value = output.join('');
  if (value.length === 0)
    throw new ProtocolError('VALIDATION_FAILED', 'empty result', {
      details: { reason: 'EMPTY_SLUG' },
    });
  return value;
}

export function generateTextSlugArtifacts(): Record<string, unknown> {
  return {
    module: 'generated/text-slug.v1.ts',
    schema: 'schemas/text-slug.v1.json',
    tests: 'generated/text-slug.v1.test.ts',
    bundle: 'bundle.yaml',
    implementation: slugifyReplica.toString(),
    dependencies: [],
    production_secrets: false,
  };
}
