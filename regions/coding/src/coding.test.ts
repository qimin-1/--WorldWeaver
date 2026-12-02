import { describe, expect, it } from 'vitest';

import { CODING_BUNDLE, validateBundleManifest, type RegionBundleManifest } from './bundle.js';
import {
  FakeCodeProvider,
  touchesProtected,
  validateCodeTaskRequest,
  type CodeTaskRequest,
} from './code-task.js';
import { describeCodeProviderContract } from './contract.js';
import {
  CliCodeProvider,
  argsFor,
  buildTaskPacket,
  isCliBinary,
  parseCliOutput,
} from './cli-provider.js';

const ROOT = '/srv/world-workspace';

function request(overrides: Partial<CodeTaskRequest> = {}): CodeTaskRequest {
  return {
    taskId: 'task-1',
    goal: 'add a health endpoint and a test for it',
    repository: 'acme/service',
    branch: 'feat/health',
    workspacePath: `${ROOT}/task-1`,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// The same contract, run against BOTH providers (§35.7 gate)
// ---------------------------------------------------------------------------

describeCodeProviderContract('FakeCodeProvider', () => {
  // A fresh provider per case so script state cannot leak between contract cases.
  const provider = new FakeCodeProvider(ROOT);
  return {
    provider,
    makeRequest: (overrides = {}) => {
      // A fresh task id per case, so the idempotency test is the only one that reuses one.
      provider.setScript(
        { kind: 'progress', text: 'reading the tree' },
        {
          kind: 'change',
          change: { path: 'src/health.ts', kind: 'added', diff: '+export const ok = 1;' },
        },
        { kind: 'command', command: 'npm test', exitCode: 0, tail: '1 passing' },
        { kind: 'finish', status: 'succeeded' },
      );
      return request({ taskId: `task-${Math.random().toString(36).slice(2, 10)}`, ...overrides });
    },
    settle: async (operationId: string) => {
      // The fake advances one step per poll; drain until terminal.
      for (let i = 0; i < 10; i += 1) {
        const state = await provider.status(operationId);
        if (state.finishedAt !== null) return;
      }
    },
  };
});

describeCodeProviderContract('CliCodeProvider (fake launcher)', () => {
  const provider = new CliCodeProvider({
    binary: 'dsh',
    version: '0.2.3',
    allowedRoot: ROOT,
    launcher: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        status: 'succeeded',
        changes: [{ path: 'src/health.ts', kind: 'added', diff: '+export const ok = 1;' }],
        cost_minor: 42,
      }),
      stderr: '',
    }),
    writePacket: async () => {},
  });

  return {
    provider,
    makeRequest: (overrides = {}) =>
      request({ taskId: `task-${Math.random().toString(36).slice(2, 10)}`, ...overrides }),
    settle: async (operationId: string) => {
      // The launcher resolves immediately; poll until the record leaves queued/running.
      for (let i = 0; i < 20; i += 1) {
        const state = await provider.status(operationId);
        if (state.status !== 'queued' && state.status !== 'running') return;
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
    },
  };
});

// ---------------------------------------------------------------------------
// Request validation
// ---------------------------------------------------------------------------

describe('code task request validation (§45.2)', () => {
  it('accepts a well-formed request', () => {
    expect(() => validateCodeTaskRequest(request(), ROOT)).not.toThrow();
  });

  it('rejects a relative workspace path', () => {
    expect(() =>
      validateCodeTaskRequest(request({ workspacePath: 'relative/path' }), ROOT),
    ).toThrow(/absolute/);
  });

  it('rejects a workspace outside the root', () => {
    expect(() => validateCodeTaskRequest(request({ workspacePath: '/etc/cron.d' }), ROOT)).toThrow(
      /outside the workspace root/,
    );
  });

  it('rejects a protected path containing ..', () => {
    expect(() =>
      validateCodeTaskRequest(request({ protectedPaths: ['../secrets'] }), ROOT),
    ).toThrow(/must not contain/);
  });

  it('rejects a branch that could be a flag', () => {
    expect(() => validateCodeTaskRequest(request({ branch: '--upload-pack=evil' }), ROOT)).toThrow(
      /branch name/,
    );
  });

  it('rejects a deadline in the past', () => {
    expect(() => validateCodeTaskRequest(request({ deadlineMs: Date.now() - 1000 }), ROOT)).toThrow(
      /deadline/,
    );
  });
});

describe('protected paths are a verification failure, not a warning', () => {
  it('reports the paths a change touched', () => {
    const touched = touchesProtected(
      [
        { path: 'src/health.ts', kind: 'added', diff: '' },
        { path: 'package-lock.json', kind: 'modified', diff: '' },
      ],
      ['package-lock.json'],
    );
    expect(touched).toEqual(['package-lock.json']);
  });

  it('treats a protected prefix as protected', () => {
    expect(
      touchesProtected([{ path: 'migrations/001.sql', kind: 'added', diff: '' }], ['migrations/']),
    ).toEqual(['migrations/001.sql']);
  });
});

describe('fake provider can express the dangerous case (§13.2)', () => {
  it('can report success while its own test failed', async () => {
    const provider = new FakeCodeProvider(ROOT);
    provider.setScript(
      { kind: 'change', change: { path: 'src/x.ts', kind: 'modified', diff: '+1' } },
      // The agent ran the tests, they failed, and it still claimed success.
      { kind: 'command', command: 'npm test', exitCode: 1, tail: '1 failing' },
      { kind: 'finish', status: 'succeeded' },
    );

    const { operationId } = await provider.start(request({ taskId: 'liar' }));
    for (let i = 0; i < 6; i += 1) await provider.status(operationId);
    const state = await provider.status(operationId);

    expect(state.status).toBe('succeeded');
    expect(state.commandOutput?.[0]?.exitCode).toBe(1);
    // This is exactly why the system never treats provider success as business success: a
    // verifier reads the test exit code and fails the task.
  });

  it('reports unknown when the provider stops without a result', async () => {
    const provider = new FakeCodeProvider(ROOT);
    provider.setScript({ kind: 'progress', text: 'working' });

    const { operationId } = await provider.start(request({ taskId: 'crash' }));
    // First poll advances the one scripted step; the second finds the script exhausted while the
    // operation is still non-terminal, which must be reported as unknown.
    await provider.status(operationId);
    const state = await provider.status(operationId);
    expect(state.status).toBe('unknown');
  });
});

// ---------------------------------------------------------------------------
// CLI adapter specifics
// ---------------------------------------------------------------------------

describe('cli provider (§20.4)', () => {
  it('only accepts the three known binaries', () => {
    expect(isCliBinary('dsh')).toBe(true);
    expect(isCliBinary('bash')).toBe(false);
    expect(isCliBinary('sh -c')).toBe(false);
  });

  it('builds a literal argument list per binary', () => {
    expect(argsFor('dsh', '/w/task.json')).toEqual([
      'run',
      '--non-interactive',
      '--task',
      '/w/task.json',
      '--json',
    ]);
    expect(argsFor('pi', '/w/task.json')).toEqual([
      'task',
      'run',
      '--input',
      '/w/task.json',
      '--output-format',
      'json',
    ]);
    expect(argsFor('opencode', '/w/task.json')).toEqual([
      'run',
      '--task-file',
      '/w/task.json',
      '--json',
    ]);
  });

  it('puts the goal in a packet file rather than on the command line', () => {
    const packet = buildTaskPacket(
      request({ goal: 'do something with a "quote" and a ; semicolon' }),
    );
    expect(packet.goal).toContain('semicolon');
    // The goal never becomes an argument: the args reference the packet path only.
    const args = argsFor('dsh', '/w/task-packet.json');
    expect(args.some((arg) => arg.includes('semicolon'))).toBe(false);
    expect(args).toContain('/w/task-packet.json');
  });

  it('reports unknown when the launcher fails, so the caller reconciles', async () => {
    const provider = new CliCodeProvider({
      binary: 'dsh',
      version: '1',
      allowedRoot: ROOT,
      launcher: async () => {
        throw new Error('spawn failed');
      },
      writePacket: async () => {},
    });

    const { operationId } = await provider.start(request({ taskId: 'launch-fail' }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const state = await provider.status(operationId);
    expect(state.status).toBe('unknown');
  });

  it('parses a JSON envelope and rejects a non-object', () => {
    expect(parseCliOutput('{"status":"succeeded","changes":[]}').status).toBe('succeeded');
    expect(parseCliOutput('not json').status).toBe('unknown');
    expect(parseCliOutput('[1,2,3]').status).toBe('unknown');
  });

  it('drops a change whose path contains .. (defence in depth)', () => {
    const parsed = parseCliOutput(
      JSON.stringify({
        status: 'succeeded',
        changes: [{ path: '../etc/passwd', kind: 'modified', diff: '' }],
      }),
    );
    expect(parsed.changes).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Bundle manifest
// ---------------------------------------------------------------------------

describe('bundle manifest (§19.3, §19.4)', () => {
  it('accepts the coding bundle', () => {
    expect(() => validateBundleManifest(CODING_BUNDLE)).not.toThrow();
  });

  it('refuses a floating revision', () => {
    const bad: RegionBundleManifest = {
      ...CODING_BUNDLE,
      upstream: { ...CODING_BUNDLE.upstream, revision: 'latest' },
    };
    expect(() => validateBundleManifest(bad)).toThrow(/locked commit or release/);
  });

  it('refuses an OCI runtime without a digest', () => {
    const bad: RegionBundleManifest = {
      ...CODING_BUNDLE,
      runtime: { kind: 'oci' },
    };
    expect(() => validateBundleManifest(bad)).toThrow(/image digest/);
  });

  it('refuses a bundle that does not declare every lifecycle hook', () => {
    const bad: RegionBundleManifest = {
      ...CODING_BUNDLE,
      lifecycle: { implemented: ['validate', 'uninstall', 'health'], unsupported: [] },
    };
    expect(() => validateBundleManifest(bad)).toThrow(/every lifecycle hook/);
  });

  it('refuses a bundle that cannot be uninstalled', () => {
    const bad: RegionBundleManifest = {
      ...CODING_BUNDLE,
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
        ],
        unsupported: ['uninstall'],
      },
    };
    expect(() => validateBundleManifest(bad)).toThrow(/uninstall must be implemented/);
  });

  it('refuses a bundle that claims production secrets', () => {
    const bad: RegionBundleManifest = {
      ...CODING_BUNDLE,
      security: { untrusted_content: true, allow_production_secrets: true },
    };
    expect(() => validateBundleManifest(bad)).toThrow(/allow_production_secrets/);
  });

  it('refuses duplicate capability declarations', () => {
    const bad: RegionBundleManifest = {
      ...CODING_BUNDLE,
      capabilities: [
        ...CODING_BUNDLE.capabilities,
        { name: 'code.task.execute.v1', version: 1, schema: 's', risk: 'R1', lease: 'shared' },
      ],
    };
    expect(() => validateBundleManifest(bad)).toThrow(/duplicate capability/);
  });

  it('refuses a hook declared both implemented and unsupported', () => {
    const bad: RegionBundleManifest = {
      ...CODING_BUNDLE,
      lifecycle: {
        implemented: [...CODING_BUNDLE.lifecycle.implemented],
        unsupported: [...CODING_BUNDLE.lifecycle.unsupported, 'rollback'],
      },
    };
    expect(() => validateBundleManifest(bad)).toThrow(/both implemented and unsupported/);
  });
});
