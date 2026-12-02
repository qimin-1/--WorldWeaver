/**
 * Media region tests (§49.21).
 *
 * The gate: work happens in an isolated workspace. Paths that escape it are refused, renders leave
 * a manifest, cancellation is a declared failure, and cleanup removes what the run created.
 */

import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { MediaWorkspaceAdapter, WorkspaceEscape, resolveInsideWorkspace } from './adapter.js';

function workspace(): string {
  return mkdtempSync(join(tmpdir(), 'wh-media-'));
}

describe('workspace containment', () => {
  it('accepts a relative path and refuses traversal or an absolute escape', () => {
    const root = workspace();
    expect(resolveInsideWorkspace(root, 'render/manifest.json')).toContain('render');
    expect(() => resolveInsideWorkspace(root, '../outside.json')).toThrow(WorkspaceEscape);
    expect(() => resolveInsideWorkspace(root, '/etc/passwd')).toThrow(WorkspaceEscape);
    rmSync(root, { recursive: true, force: true });
  });
});

describe('media adapter', () => {
  it('writes a manifest inside the workspace and reports its hash', async () => {
    const root = workspace();
    const adapter = new MediaWorkspaceAdapter(root);
    const outcome = await adapter.invoke({
      capability: 'media.render.run.v1',
      parameters: { output: 'render/manifest.json', width: 640, height: 360 },
    });

    expect(outcome.kind).toBe('ok');
    expect(outcome.detail).toMatch(/^sha256:[0-9a-f]{64}$/);
    const path = join(root, 'render/manifest.json');
    expect(existsSync(path)).toBe(true);
    const manifest = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    expect(manifest['rendered']).toBe(false);
    expect(manifest['note']).toContain('synthetic');

    expect(await adapter.releaseAll()).toBe(1);
    expect(existsSync(path)).toBe(false);
    rmSync(root, { recursive: true, force: true });
  });

  it('refuses an output path that escapes the workspace', async () => {
    const root = workspace();
    const adapter = new MediaWorkspaceAdapter(root);
    const outcome = await adapter.invoke({
      capability: 'media.render.run.v1',
      parameters: { output: '../../evil.json' },
    });
    expect(outcome.kind).toBe('failed');
    expect(outcome.detail).toContain('WORKSPACE_ESCAPE');
    expect(adapter.created()).toHaveLength(0);
    rmSync(root, { recursive: true, force: true });
  });

  it('reports cancellation as a declared failure and maps faults', async () => {
    const root = workspace();
    const adapter = new MediaWorkspaceAdapter(root);

    await expect(
      adapter.invoke({ capability: 'media.render.run.v1', parameters: { cancel: true } }),
    ).resolves.toMatchObject({ kind: 'failed' });
    await expect(
      adapter.invoke({ capability: 'media.render.run.v1', parameters: { __fault: 'throw' } }),
    ).resolves.toMatchObject({ kind: 'failed' });
    await expect(
      adapter.invoke({ capability: 'media.render.run.v1', parameters: { __fault: 'timeout' } }),
    ).resolves.toMatchObject({ kind: 'unknown' });
    await expect(
      adapter.invoke({ capability: 'media.transcode.run.v1', parameters: {} }),
    ).resolves.toMatchObject({ kind: 'failed' });

    rmSync(root, { recursive: true, force: true });
  });
});
