import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { TEXT_SLUG_FIXTURES } from './text-slug.js';
import { executeGeneratedReplica, independentlyExecuteStoredReplica } from './sandbox.js';

describe('generated replica process isolation', () => {
  it('writes real code and tests and reproduces all fixture results in fresh processes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wh-replica-test-'));
    const sandbox = await executeGeneratedReplica({ root, timeoutMs: 5000 });
    expect(sandbox.testsPassed, `${sandbox.stderrTail}\n${sandbox.stdoutTail}`).toBe(true);
    expect(sandbox.processExitCode).toBe(0);
    expect(sandbox.fixtureResults).toHaveLength(TEXT_SLUG_FIXTURES.length);
    expect(sandbox.codeSha256).toHaveLength(64);
    const verification = await independentlyExecuteStoredReplica({
      workspace: sandbox.workspace,
      codePath: sandbox.codePath,
      testPath: sandbox.testPath,
      codeSha256: sandbox.codeSha256,
      testSha256: sandbox.testSha256,
      timeoutMs: 5000,
    });
    expect(verification.passed).toBe(true);
    expect(verification.fixtureResults).toEqual(sandbox.fixtureResults);
  }, 15_000);

  it('rejects tampering with the stored generated module', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wh-replica-tamper-'));
    const sandbox = await executeGeneratedReplica({ root, timeoutMs: 5000 });
    await writeFile(sandbox.codePath, 'export function slugify() { return "forged"; }\n');
    await expect(
      independentlyExecuteStoredReplica({
        workspace: sandbox.workspace,
        codePath: sandbox.codePath,
        testPath: sandbox.testPath,
        codeSha256: sandbox.codeSha256,
        testSha256: sandbox.testSha256,
        timeoutMs: 5000,
      }),
    ).rejects.toThrow(/do not match sandbox hashes/);
  }, 15_000);
});
