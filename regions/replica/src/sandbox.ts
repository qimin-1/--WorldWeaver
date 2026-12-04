import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { ProtocolError } from '@world-harness/protocol';
import { TEXT_SLUG_FIXTURES } from './text-slug.js';

export interface ReplicaSandboxResult {
  readonly workspace: string;
  readonly codePath: string;
  readonly testPath: string;
  readonly codeSha256: string;
  readonly testSha256: string;
  readonly processExitCode: number;
  readonly testsPassed: boolean;
  readonly timedOut: boolean;
  readonly stdoutTail: string;
  readonly stderrTail: string;
  readonly networkAccesses: 0;
  readonly productionGrants: 0;
  readonly fixtureResults: readonly Record<string, unknown>[];
}

/** A separately written implementation, not an export of the reference or in-process replica. */
export const GENERATED_TEXT_SLUG_MODULE = `export class SlugError extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}
export function slugify(input) {
  if (!input || typeof input.text !== 'string') throw new SlugError('INPUT_TYPE');
  const limit = input.maxLength === undefined ? 64 : input.maxLength;
  if (!Number.isInteger(limit) || limit < 1 || limit > 64) throw new SlugError('INVALID_LENGTH');
  if (input.text.length > 4096) throw new SlugError('INPUT_TOO_LONG');
  let result = '';
  let pendingDash = false;
  for (const character of input.text.normalize('NFKC').toLowerCase()) {
    if (character >= 'a' && character <= 'z' || character >= '0' && character <= '9') {
      if (pendingDash && result.length > 0 && result.length < limit) result += '-';
      if (result.length >= limit) break;
      result += character;
      pendingDash = false;
    } else pendingDash = true;
  }
  if (result.length === 0) throw new SlugError('EMPTY_SLUG');
  return result;
}
`;

export function generatedTextSlugTests(): string {
  const fixtures = TEXT_SLUG_FIXTURES.map((fixture) => ({
    id: fixture.id,
    input: fixture.input,
    ...('expected' in fixture
      ? { expected: fixture.expected }
      : { expectedError: fixture.expectedError }),
  }));
  return `import test from 'node:test';
import assert from 'node:assert/strict';
import { slugify, SlugError } from './text-slug.v1.mjs';
const fixtures = ${JSON.stringify(fixtures)};
for (const fixture of fixtures) {
  test(fixture.id, () => {
    if ('expectedError' in fixture) {
      assert.throws(() => slugify(fixture.input), (error) => error instanceof SlugError && error.reason === fixture.expectedError);
    } else {
      assert.equal(slugify(fixture.input), fixture.expected);
      assert.equal(slugify({ ...fixture.input, text: fixture.expected }), fixture.expected);
    }
  });
}
const fixtureResults = fixtures.map((fixture) => {
  try { return { id: fixture.id, outcome: 'value', value: slugify(fixture.input) }; }
  catch (error) { return { id: fixture.id, outcome: 'error', value: error instanceof SlugError ? error.reason : 'error' }; }
});
console.log('REPLICA_RESULTS ' + JSON.stringify(fixtureResults));
`;
}

export async function executeGeneratedReplica(options: {
  readonly root?: string;
  readonly timeoutMs: number;
}): Promise<ReplicaSandboxResult> {
  const root = options.root ?? join(tmpdir(), 'world-harness-replica');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const workspace = await mkdtemp(join(root, 'run-'));
  const codePath = join(workspace, 'text-slug.v1.mjs');
  const testPath = join(workspace, 'text-slug.v1.test.mjs');
  await writeFile(codePath, GENERATED_TEXT_SLUG_MODULE, { mode: 0o600 });
  await writeFile(testPath, generatedTextSlugTests(), { mode: 0o600 });
  const execution = await runNodeTests(workspace, testPath, options.timeoutMs);
  return {
    workspace,
    codePath,
    testPath,
    codeSha256: hash(GENERATED_TEXT_SLUG_MODULE),
    testSha256: hash(generatedTextSlugTests()),
    processExitCode: execution.exitCode,
    testsPassed: execution.exitCode === 0 && !execution.timedOut,
    timedOut: execution.timedOut,
    stdoutTail: execution.stdoutTail,
    stderrTail: execution.stderrTail,
    networkAccesses: 0,
    productionGrants: 0,
    fixtureResults: parseFixtureResults(execution.stdoutTail),
  };
}

/** Re-read the exact stored code and tests and execute them in a fresh restricted process. */
export async function independentlyExecuteStoredReplica(input: {
  readonly workspace: string;
  readonly codePath: string;
  readonly testPath: string;
  readonly codeSha256: string;
  readonly testSha256: string;
  readonly timeoutMs: number;
}): Promise<{
  readonly passed: boolean;
  readonly exitCode: number;
  readonly stdoutTail: string;
  readonly stderrTail: string;
  readonly fixtureResults: readonly Record<string, unknown>[];
}> {
  const [code, tests] = await Promise.all([
    readFile(input.codePath, 'utf8'),
    readFile(input.testPath, 'utf8'),
  ]);
  if (hash(code) !== input.codeSha256 || hash(tests) !== input.testSha256) {
    throw new ProtocolError(
      'VERIFICATION_FAILED',
      'stored replica files do not match sandbox hashes',
    );
  }
  const execution = await runNodeTests(input.workspace, input.testPath, input.timeoutMs);
  return {
    passed: execution.exitCode === 0 && !execution.timedOut,
    exitCode: execution.exitCode,
    stdoutTail: execution.stdoutTail,
    stderrTail: execution.stderrTail,
    fixtureResults: parseFixtureResults(execution.stdoutTail),
  };
}

async function runNodeTests(
  workspace: string,
  testPath: string,
  timeoutMs: number,
): Promise<{
  exitCode: number;
  timedOut: boolean;
  stdoutTail: string;
  stderrTail: string;
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--permission', `--allow-fs-read=${workspace}`, basename(testPath)],
      {
        cwd: workspace,
        env: { NODE_ENV: 'test', NO_COLOR: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(
      () => {
        timedOut = true;
        child.kill('SIGKILL');
      },
      Math.max(100, Math.min(5000, timeoutMs)),
    );
    const collect = (target: 'stdout' | 'stderr') => (chunk: Buffer) => {
      if (target === 'stdout') stdout = `${stdout}${chunk.toString('utf8')}`.slice(-65_536);
      else stderr = `${stderr}${chunk.toString('utf8')}`.slice(-65_536);
    };
    child.stdout.on('data', collect('stdout'));
    child.stderr.on('data', collect('stderr'));
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? -1, timedOut, stdoutTail: stdout, stderrTail: stderr });
    });
  });
}

function parseFixtureResults(stdout: string): readonly Record<string, unknown>[] {
  const marker = stdout.lastIndexOf('REPLICA_RESULTS ');
  if (marker < 0) return [];
  const line =
    stdout
      .slice(marker + 'REPLICA_RESULTS '.length)
      .split('\n')[0]
      ?.trim() ?? '';
  try {
    const parsed: unknown = JSON.parse(line);
    return Array.isArray(parsed)
      ? parsed.filter(
          (item): item is Record<string, unknown> =>
            item !== null && typeof item === 'object' && !Array.isArray(item),
        )
      : [];
  } catch {
    return [];
  }
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
