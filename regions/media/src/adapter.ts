/**
 * Media region (§49.21).
 *
 * The gate: **renders happen in an isolated workspace**. The adapter takes a workspace root at
 * construction and refuses any output path that would escape it — no `..`, no absolute paths, no
 * symlinked shortcuts (the resolved path must still start with the root). Every render writes a
 * manifest inside the workspace, so a job can be audited and cleaned up.
 *
 * There is no real encoder in this build: the "render" is a deterministic manifest that describes
 * the requested output. That is stated plainly so it is not mistaken for media processing, and the
 * execution record lists real encoding as unverified.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

import type { SandboxAdapter, SandboxOutcome } from '@world-harness/capabilities';

export class WorkspaceEscape extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceEscape';
  }
}

/**
 * Resolve a path inside the workspace, or refuse.
 *
 * `resolve` normalises `..` before the check, and `realpathSync` on the parent catches a symlink
 * that points outside — the two ways a "relative" path stops being relative.
 */
export function resolveInsideWorkspace(root: string, relative: string): string {
  if (relative.includes('\0')) throw new WorkspaceEscape('path contains a NUL byte');
  const rootResolved = resolve(root);
  const candidate = resolve(rootResolved, relative);
  if (candidate !== rootResolved && !candidate.startsWith(rootResolved + sep)) {
    throw new WorkspaceEscape('output path escapes the workspace');
  }
  return candidate;
}

export class MediaWorkspaceAdapter implements SandboxAdapter {
  readonly name = 'media';
  private readonly resources: string[] = [];

  constructor(private readonly workspaceRoot: string) {
    mkdirSync(this.workspaceRoot, { recursive: true });
  }

  async invoke(input: {
    readonly capability: string;
    readonly parameters: Record<string, unknown>;
  }): Promise<SandboxOutcome> {
    const fault = input.parameters['__fault'];
    if (fault === 'throw') return { kind: 'failed', detail: 'simulated encoder crash' };
    if (fault === 'timeout') return { kind: 'unknown', detail: 'simulated render still running' };
    if (input.parameters['cancel'] === true) {
      return { kind: 'failed', detail: 'CANCELLED: the user cancelled the render' };
    }

    if (input.capability !== 'media.render.run.v1') {
      return { kind: 'failed', detail: `UNKNOWN_CAPABILITY:${input.capability}` };
    }

    const output = String(input.parameters['output'] ?? 'render/manifest.json');
    const spec = {
      width: Number(input.parameters['width'] ?? 1280),
      height: Number(input.parameters['height'] ?? 720),
      format: String(input.parameters['format'] ?? 'mp4'),
      source: String(input.parameters['source'] ?? 'synthetic'),
    };

    let path: string;
    try {
      path = resolveInsideWorkspace(this.workspaceRoot, output);
      mkdirSync(join(path, '..'), { recursive: true });
      // The parent must still be inside the workspace after symlinks are resolved.
      const parentReal = realpathSync(join(path, '..'));
      const rootReal = realpathSync(this.workspaceRoot);
      if (parentReal !== rootReal && !parentReal.startsWith(rootReal + sep)) {
        throw new WorkspaceEscape('output directory resolves outside the workspace');
      }
    } catch (err) {
      return {
        kind: 'failed',
        detail:
          err instanceof WorkspaceEscape ? `WORKSPACE_ESCAPE: ${err.message}` : 'INVALID_OUTPUT',
      };
    }

    const manifest = {
      ...spec,
      rendered: false,
      note: 'synthetic manifest — no encoder is wired in this build',
      producedAt: String(input.parameters['produced_at'] ?? 'deterministic'),
    };
    writeFileSync(path, JSON.stringify(manifest, null, 2), 'utf8');
    this.resources.push(path);

    const hash = createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
    return { kind: 'ok', detail: `sha256:${hash}` };
  }

  created(): readonly string[] {
    return [...this.resources];
  }

  async releaseAll(): Promise<number> {
    let released = 0;
    for (const path of this.resources) {
      try {
        rmSync(path, { force: true });
        released += 1;
      } catch {
        // A file that cannot be removed stays in `created()` so the sandbox reports a leak.
      }
    }
    this.resources.splice(0, released);
    return released;
  }
}
