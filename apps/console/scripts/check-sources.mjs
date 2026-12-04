/**
 * Guard against emitted files sitting next to the sources.
 *
 * Vite resolves `import './store.js'` to a literal `store.js` before it tries `store.ts`, so a
 * stale compiler output in `src/` silently shadows the real source: the page keeps running old
 * code no matter how often the `.ts` is edited. That cost an hour of debugging once, so the build
 * refuses to start while such a file exists.
 *
 * Run automatically as `prebuild`; exits 0 when `src/` is clean.
 */
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../src/', import.meta.url));
const offenders = [];

function walk(directory) {
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) {
      walk(path);
      continue;
    }
    if (path.endsWith('.js') || path.endsWith('.js.map') || path.endsWith('.d.ts')) {
      offenders.push(path);
    }
  }
}

walk(root);

if (offenders.length > 0) {
  process.stderr.write(
    'Refusing to build: compiled files found next to the sources.\n' +
      offenders.map((path) => `  ${path}\n`).join('') +
      'These shadow the .ts files at resolve time. Delete them (the tsconfig sets noEmit).\n',
  );
  process.exit(1);
}
