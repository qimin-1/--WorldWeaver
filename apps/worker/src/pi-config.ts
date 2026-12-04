/**
 * Pi code-task configuration (WH-SPEC-001 §28.3, §35.7, §41.1).
 *
 * The dedicated Pi worker reads its own environment once. It needs only the database path, the
 * tenant it serves, Pi runtime paths and the workspace root: never centre session keys, vault
 * material or unrelated model credentials.
 */

export interface PiWorkerDatabaseConfig {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly password: string;
  readonly poolMax: number;
}

export function loadPiWorkerDatabaseConfig(
  source: Record<string, string | undefined> = process.env,
): PiWorkerDatabaseConfig {
  const host = required(source, 'WH_DB_HOST');
  const database = required(source, 'WH_DB_NAME');
  const user = required(source, 'WH_DB_USER');
  const password = required(source, 'WH_DB_PASSWORD');
  const port = Number(source.WH_DB_PORT ?? '5432');
  const poolMax = Number(source.WH_DB_POOL_MAX ?? '4');
  const problems = [
    host === null ? 'WH_DB_HOST is required' : null,
    database === null ? 'WH_DB_NAME is required' : null,
    user === null ? 'WH_DB_USER is required' : null,
    password === null ? 'WH_DB_PASSWORD is required' : null,
    !Number.isInteger(port) || port < 1 || port > 65_535 ? 'WH_DB_PORT is invalid' : null,
    !Number.isInteger(poolMax) || poolMax < 1 || poolMax > 20
      ? 'WH_DB_POOL_MAX must be 1..20'
      : null,
  ].filter((problem): problem is string => problem !== null);
  if (problems.length > 0) throw new PiWorkerConfigError(problems);
  return { host: host!, database: database!, user: user!, password: password!, port, poolMax };
}

export interface PiWorkerConfig {
  readonly tenantId: string;
  readonly allowedRoot: string;
  readonly cliPath: string;
  readonly agentDir: string;
  readonly sessionDir: string;
  readonly model: string;
  readonly pollIntervalMs: number;
}

export class PiWorkerConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Pi worker configuration rejected: ${problems.join('; ')}`);
    this.name = 'PiWorkerConfigError';
  }
}

function required(source: Record<string, string | undefined>, key: string): string | null {
  const value = source[key];
  return value !== undefined && value.trim().length > 0 ? value.trim() : null;
}

export function loadPiWorkerConfig(
  source: Record<string, string | undefined> = process.env,
): PiWorkerConfig | null {
  const enabled = required(source, 'WH_PI_WORKER_ENABLED') === 'true';
  if (!enabled) return null;
  const problems: string[] = [];
  const tenantId = required(source, 'WH_PI_WORKER_TENANT_ID');
  const allowedRoot = required(source, 'WH_PI_WORKER_ALLOWED_ROOT');
  const cliPath = required(source, 'WH_PI_WORKER_CLI_PATH');
  const agentDir = required(source, 'WH_PI_WORKER_AGENT_DIR');
  const sessionDir = required(source, 'WH_PI_WORKER_SESSION_DIR');
  const model = required(source, 'WH_PI_WORKER_MODEL');
  const intervalText = required(source, 'WH_PI_WORKER_POLL_INTERVAL_MS') ?? '1000';
  const pollIntervalMs = Number(intervalText);
  if (tenantId === null) problems.push('WH_PI_WORKER_TENANT_ID is required');
  if (allowedRoot === null || !isAbsolute(allowedRoot))
    problems.push('WH_PI_WORKER_ALLOWED_ROOT must be an absolute path');
  if (cliPath === null) problems.push('WH_PI_WORKER_CLI_PATH is required');
  if (agentDir === null || !isAbsolute(agentDir))
    problems.push('WH_PI_WORKER_AGENT_DIR must be an absolute path');
  if (sessionDir === null || !isAbsolute(sessionDir))
    problems.push('WH_PI_WORKER_SESSION_DIR must be an absolute path');
  if (model === null) problems.push('WH_PI_WORKER_MODEL is required');
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 250 || pollIntervalMs > 600_000) {
    problems.push('WH_PI_WORKER_POLL_INTERVAL_MS must be 250..600000');
  }
  if (problems.length > 0) throw new PiWorkerConfigError(problems);
  return {
    tenantId: tenantId!,
    allowedRoot: allowedRoot!,
    cliPath: cliPath!,
    agentDir: agentDir!,
    sessionDir: sessionDir!,
    model: model!,
    pollIntervalMs,
  };
}

function isAbsolute(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value);
}
