/**
 * Acceptance-matrix integrity (§44, §35.13 "所有全局验收用例通过").
 *
 * A matrix is only worth something if it is complete and its citations are real. This test:
 *
 *  1. requires every case id from the spec to appear exactly once;
 *  2. restricts the status vocabulary;
 *  3. requires the stated totals to match the rows;
 *  4. resolves every cited test file on disk, so a renamed or deleted test cannot leave a stale
 *     "verified" claim behind.
 *
 * It deliberately does not re-run the cited tests — the suite does that. It checks that the evidence
 * the matrix points at still exists.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

import { describe, expect, it } from 'vitest';

const MATRIX = join(process.cwd(), 'docs', 'acceptance-matrix.md');
const ROOT = process.cwd();
const SEARCH_ROOTS = ['packages', 'regions', 'apps', 'tests'];

/** Find a cited file: a path is checked as-is, a bare filename is looked up in the source trees. */
function citationExists(path: string): boolean {
  if (path.includes('/')) return existsSync(join(ROOT, path));
  const wanted = basename(path);
  const queue = SEARCH_ROOTS.map((root) => join(ROOT, root));
  while (queue.length > 0) {
    const directory = queue.pop()!;
    if (!existsSync(directory)) continue;
    for (const entry of readdirSync(directory)) {
      if (entry === 'node_modules' || entry === 'dist') continue;
      const full = join(directory, entry);
      const stats = statSync(full);
      if (stats.isDirectory()) queue.push(full);
      else if (entry === wanted) return true;
    }
  }
  return false;
}

/** The canonical case list from §44. */
const CASES: readonly string[] = [
  ...Array.from({ length: 8 }, (_, index) => `AG-${String(index + 1).padStart(2, '0')}`),
  ...Array.from({ length: 10 }, (_, index) => `RG-${String(index + 1).padStart(2, '0')}`),
  ...Array.from({ length: 10 }, (_, index) => `TK-${String(index + 1).padStart(2, '0')}`),
  ...Array.from({ length: 8 }, (_, index) => `DT-${String(index + 1).padStart(2, '0')}`),
  ...['ND-01', 'ND-02', 'ND-03'],
  ...Array.from({ length: 7 }, (_, index) => `UI-${String(index + 1).padStart(2, '0')}`),
  ...Array.from({ length: 8 }, (_, index) => `SC-${String(index + 1).padStart(2, '0')}`),
];

interface Row {
  readonly id: string;
  readonly status: string;
  readonly evidence: string;
}

function parseRows(markdown: string): readonly Row[] {
  const rows: Row[] = [];
  for (const line of markdown.split('\n')) {
    const cells = line.split('|').map((cell) => cell.trim());
    // | ID | scenario | status | evidence | → ['', id, scenario, status, evidence, '']
    if (cells.length < 5) continue;
    const id = cells[1] ?? '';
    if (!/^(AG|RG|TK|DT|ND|UI|SC)-\d{2}$/.test(id)) continue;
    rows.push({ id, status: cells[3] ?? '', evidence: cells[4] ?? '' });
  }
  return rows;
}

describe('acceptance matrix (§44)', () => {
  const markdown = readFileSync(MATRIX, 'utf8');
  const rows = parseRows(markdown);

  it('covers every case exactly once', () => {
    const seen = new Map<string, number>();
    for (const row of rows) seen.set(row.id, (seen.get(row.id) ?? 0) + 1);

    const missing = CASES.filter((id) => !seen.has(id));
    const extra = [...seen.keys()].filter((id) => !CASES.includes(id));
    const duplicated = [...seen.entries()].filter(([, count]) => count > 1).map(([id]) => id);

    expect({ missing, extra, duplicated }).toEqual({ missing: [], extra: [], duplicated: [] });
    expect(rows).toHaveLength(CASES.length);
  });

  it('uses only the declared status vocabulary', () => {
    const allowed = new Set(['verified', 'simulated', 'partial', 'external-unverified']);
    const bad = rows
      .filter((row) => !allowed.has(row.status))
      .map((row) => `${row.id}:${row.status}`);
    expect(bad).toEqual([]);
  });

  it('states totals that match its own rows', () => {
    const counts = { verified: 0, simulated: 0, partial: 0, 'external-unverified': 0 } as Record<
      string,
      number
    >;
    for (const row of rows) counts[row.status] = (counts[row.status] ?? 0) + 1;

    const totalLine = markdown.split('\n').find((line) => line.startsWith('Totals:')) ?? '';
    expect(totalLine).toContain(`${rows.length} cases`);
    for (const [status, count] of Object.entries(counts)) {
      if (count === 0) continue;
      expect(totalLine, status).toContain(`${count} \`${status}\``);
    }
  });

  it('cites only test files that exist', () => {
    const missing: string[] = [];
    for (const row of rows) {
      // Every backticked path that looks like a source file must resolve.
      for (const match of row.evidence.matchAll(/`([\w./-]+\.(?:ts|sh))`/g)) {
        const path = match[1]!;
        if (path.startsWith('/')) continue; // an absolute server path, not in this repo
        if (!citationExists(path)) missing.push(`${row.id}: ${path}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('requires current evidence paths instead of the superseded manual-score demo', () => {
    expect(markdown).toContain('Active public project discovery');
    expect(markdown).toContain('Evidence time and unknown semantics');
    expect(markdown).toContain('Central Pi operation persistence');
    expect(markdown).toContain('restricted Node processes');
    expect(markdown).not.toContain('score 79, four explicit unknowns');

    const workPanel = readFileSync(join(ROOT, 'apps/web/src/components/WorkPanel.vue'), 'utf8');
    expect(workPanel).not.toContain("'news'");
    expect(workPanel).not.toContain("'domains'");
    expect(workPanel).toContain('搜索并评估');
    expect(workPanel).toContain('proposal.coverage');

    const server = readFileSync(join(ROOT, 'apps/server/src/main.ts'), 'utf8');
    expect(server).not.toContain("}>('/api/v1/discovery/proposals', async");
    expect(server).toContain('/api/v1/discovery/queries/:id/search');
  });

  it('does not claim verification for the externally unverified items', () => {
    // The prose section must exist and mention the three genuinely external capabilities.
    const external = markdown.split('## External items that stay unverified')[1] ?? '';
    expect(external).toContain('payment');
    expect(external).toContain('Android');
    expect(external).toContain('VM');
  });
});
