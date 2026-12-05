/**
 * The node agent's complete set of operating-system operations (WH-SPEC-001 §11.4, §21.5).
 *
 * Shape of this module, and why:
 *
 *  - Each operation is its own exported function with a hard-coded binary and a literal argument
 *    list. There is no generic dispatcher and no way to pass a binary name or a flag set in from
 *    data, so "run an arbitrary command" is unrepresentable rather than merely discouraged.
 *  - `shell: false` is explicit, so no shell ever parses these arguments.
 *  - `/proc` reads execute nothing at all — they are plain file reads restricted to an exact
 *    allow-list of paths.
 *  - The exported surface is the audit surface: a reviewer sees every OS touch here.
 *
 * Tests substitute these functions with `vi.mock`, which is why the module has no injectable
 * runner parameter: an injectable runner is exactly the generic dispatch this design removes.
 */

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';

import { ProtocolError } from '@world-harness/protocol';

export interface CommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly truncated: boolean;
}

/** The exact `/proc` files this agent may read. All of them are counters and numbers. */
export const ALLOWED_PROC_FILES = [
  '/proc/loadavg',
  '/proc/meminfo',
  '/proc/stat',
  '/proc/uptime',
] as const;
export type AllowedProcFile = (typeof ALLOWED_PROC_FILES)[number];

export function isAllowedProcFile(value: string): value is AllowedProcFile {
  return (ALLOWED_PROC_FILES as readonly string[]).includes(value);
}

/**
 * systemd unit names: letters, digits, `@`, `.`, `_`, `-`, `:`.
 *
 * A leading `-` is rejected on purpose: `systemctl is-active --help` would be read as a flag, not a
 * unit. Argument injection is as dangerous as command injection even with `shell: false`, because
 * the binary itself interprets the leading dash.
 */
const UNIT_RE = /^[a-zA-Z0-9@._:][a-zA-Z0-9@._:-]{0,127}$/;

export function isUnitName(value: unknown): value is string {
  return typeof value === 'string' && UNIT_RE.test(value);
}

export function assertUnitName(value: unknown): string {
  if (!isUnitName(value)) {
    throw new ProtocolError('VALIDATION_FAILED', 'service name is not a valid systemd unit name', {
      details: { received: typeof value === 'string' ? value.slice(0, 64) : typeof value },
    });
  }
  return value;
}

/**
 * Run one binary with a literal argument list.
 *
 * Private to this module: callers use the named exports below, so no caller can supply a binary
 * name or an argument array of its choosing.
 */
function runBinary(
  binary: 'systemctl' | 'journalctl' | 'df' | 'nproc',
  args: readonly string[],
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    execFile(
      binary,
      [...args],
      {
        timeout: 15_000,
        maxBuffer: 256 * 1024,
        shell: false,
        windowsHide: true,
        // Minimal environment: no inherited credentials, no locale-dependent output.
        env: { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C' },
      },
      (error, stdout, stderr) => {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code === 'ENOENT') {
          reject(
            new ProtocolError('PROVIDER_UNHEALTHY', `binary not available: ${binary}`, {
              details: { binary },
            }),
          );
          return;
        }
        // A non-zero exit is a RESULT, not a failure: `systemctl is-active` exits 3 for an
        // inactive unit, which is exactly the information we want.
        const exitCode = typeof code === 'number' ? code : error !== null ? 1 : 0;
        resolve({
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
          exitCode,
          durationMs: Date.now() - started,
          truncated: code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
        });
      },
    );
  });
}

// ---------------------------------------------------------------------------
// Named operations — each with a literal command
// ---------------------------------------------------------------------------

/** Read one allow-listed `/proc` file. A path from data can never reach `readFile`. */
export async function readProcFile(file: AllowedProcFile): Promise<CommandResult> {
  if (!isAllowedProcFile(file)) {
    throw new ProtocolError('VALIDATION_FAILED', 'not an allowed /proc file');
  }
  const started = Date.now();
  const content = await readFile(file, 'utf8');
  return {
    stdout: content,
    stderr: '',
    exitCode: 0,
    durationMs: Date.now() - started,
    truncated: false,
  };
}

/** `systemctl is-active <unit>` — exits 3 for an inactive unit; that is a result. */
export function systemctlIsActive(unit: string): Promise<CommandResult> {
  const valid = assertUnitName(unit);
  return runBinary('systemctl', ['is-active', valid]);
}

/** `systemctl show <unit> --property=ActiveState,SubState --no-pager`. */
export function systemctlShow(unit: string): Promise<CommandResult> {
  const valid = assertUnitName(unit);
  return runBinary('systemctl', ['show', valid, '--property=ActiveState,SubState', '--no-pager']);
}

/**
 * `journalctl -u <unit> --no-pager -n <lines> --since <iso> -o short-iso`.
 *
 * `lines` is clamped to a positive integer, so it cannot become a flag; `since` is produced by
 * this function's caller from a computed date, never taken from raw input.
 */
export function journalctlUnitTail(
  unit: string,
  lines: number,
  since: string,
): Promise<CommandResult> {
  const valid = assertUnitName(unit);
  const count = Math.max(1, Math.min(500, Math.trunc(lines)));
  return runBinary('journalctl', [
    '-u',
    valid,
    '--no-pager',
    '-n',
    String(count),
    '--since',
    since,
    '-o',
    'short-iso',
  ]);
}

/** `df -P /` — root filesystem usage only. */
export function dfRoot(): Promise<CommandResult> {
  return runBinary('df', ['-P', '/']);
}

/** `df -P -x tmpfs` — per-filesystem usage, excluding in-memory filesystems. */
export function dfAll(): Promise<CommandResult> {
  return runBinary('df', ['-P', '-x', 'tmpfs']);
}

/** `nproc` — available processing units. */
export function cpuCount(): Promise<CommandResult> {
  return runBinary('nproc', []);
}
