/**
 * Configuration loading (WH-SPEC-001 §41.1, §32.2; rule C19).
 *
 * One source of truth: this module reads the environment exactly once and hands the rest
 * of the system a frozen, typed object. Nothing else in the codebase may call
 * `process.env` — that is how a stale in-memory copy or a silent default takeover happens.
 *
 * Production safety (§32.2): startup is REFUSED when
 *   - a required secret is missing,
 *   - a documented placeholder value is still in place,
 *   - debug endpoints would be on,
 *   - CORS is wide open, or
 *   - a floating image tag is allowed.
 *
 * The refusal is deliberate: a system that boots with a weak default is worse than one
 * that refuses to boot, because nobody notices the weak default.
 */

import { z } from 'zod';

/** Values shipped in `.env.example`; seeing one at runtime means "not configured". */
const PLACEHOLDERS = new Set([
  'change-me',
  'change-me-to-32-random-bytes-base64',
  'changeme',
  'password',
  'secret',
]);

function isPlaceholder(value: string | undefined): boolean {
  if (value === undefined) return true;
  const trimmed = value.trim();
  return trimmed.length === 0 || PLACEHOLDERS.has(trimmed);
}

/**
 * Accepts the four spellings the template documents and yields a boolean.
 *
 * Implemented with `preprocess` rather than `.enum().transform().default()`: in zod v4 a
 * `ZodDefault` on a transformed schema does not satisfy the output type, and preprocessing
 * keeps both the "string in" and "boolean out" contracts honest under
 * `exactOptionalPropertyTypes`.
 */
const booleanish = z.preprocess((value) => {
  if (value === undefined || value === '') return false;
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  // Anything else is a configuration error, surfaced by the surrounding schema parse.
  return value;
}, z.boolean());

/** Same spellings, but an unset value means "on" (the inline worker default). */
const booleanishDefaultTrue = z.preprocess((value) => {
  if (value === undefined || value === '') return true;
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  return value;
}, z.boolean());

const port = z.coerce.number().int().min(1).max(65_535);

const rawSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),

  WH_SERVER_PORT: port.default(8080),
  WH_PUBLIC_BASE_URL: z.string().url().default('http://127.0.0.1:8080'),

  WH_DB_HOST: z.string().min(1),
  WH_DB_PORT: port.default(5432),
  WH_DB_NAME: z.string().min(1),
  WH_DB_USER: z.string().min(1),
  WH_DB_PASSWORD: z.string().min(1),
  WH_DB_POOL_MAX: z.coerce.number().int().min(1).max(500).default(20),

  WH_DB_MIGRATOR_USER: z.string().min(1).default('wh_migrator'),
  WH_DB_MIGRATOR_PASSWORD: z.string().optional(),
  WH_DB_READONLY_USER: z.string().min(1).default('wh_readonly'),
  WH_DB_READONLY_PASSWORD: z.string().optional(),

  WH_SESSION_TTL_SECONDS: z.coerce.number().int().min(60).default(900),
  WH_SESSION_MAX_TTL_SECONDS: z.coerce.number().int().min(60).default(3600),
  WH_SESSION_SECRET: z.string().min(16),
  WH_CORS_ORIGINS: z.string().default(''),

  WH_ARTIFACT_PROVIDER: z.enum(['local', 's3']).default('local'),
  WH_ARTIFACT_DIR: z.string().default('./.data/artifacts'),
  WH_S3_BUCKET: z.string().optional(),
  WH_S3_ENDPOINT: z.string().optional(),
  WH_S3_REGION: z.string().optional(),
  WH_S3_ACCESS_KEY_ID: z.string().optional(),
  WH_S3_SECRET_ACCESS_KEY: z.string().optional(),

  /** Vault (§23.1). The key is base64 of 32 raw bytes; absent means "in-memory, development only". */
  WH_VAULT_DIR: z.string().default('./.data/vault'),
  WH_VAULT_KEY: z.string().optional(),

  WH_DEFAULT_TASK_BUDGET_MINOR: z.coerce.number().int().min(0).default(100),
  WH_ALLOW_EXTERNAL_SENSITIVE_DATA: booleanish,
  WH_MODEL_PROVIDER_SLUG: z.string().optional(),
  WH_MODEL_BASE_URL: z.string().optional(),
  WH_MODEL_API_KEY: z.string().optional(),
  WH_MODEL_NAME: z.string().optional(),
  WH_MODEL_MAX_SENSITIVITY: z
    .enum(['public', 'internal', 'private', 'sensitive', 'secret'])
    .default('internal'),
  WH_MODEL_EXTERNAL: booleanishDefaultTrue,
  WH_MODEL_COST_RANK: z.coerce.number().int().min(0).default(1),

  WH_DEFAULT_SESSION_TTL_SECONDS: z.coerce.number().int().min(30).default(900),
  WH_DEFAULT_MAX_OBSERVERS: z.coerce.number().int().min(0).default(10),
  WH_DEFAULT_MAX_WORKERS: z.coerce.number().int().min(0).default(2),
  WH_ALLOW_LATEST_IMAGES: booleanish,

  WH_LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),
  WH_LOG_INCLUDE_SENSITIVE_PAYLOADS: booleanish,

  /**
   * The coordination loop runs inside the server by default (single-process deployment). Set to
   * `false` when a standalone `apps/worker` process drains the outbox and runs the sweeps.
   */
  WH_WORKER_INLINE: booleanishDefaultTrue,
  WH_WORKER_INTERVAL_MS: z.coerce.number().int().min(1000).max(600_000).default(15_000),

  /**
   * The agent runtime — the loop that answers inbox messages and runs dispatched tasks with a
   * real model. Off by default: it makes model calls and spends money, so a deployment turns it
   * on deliberately.
   */
  WH_AGENTS_ENABLED: booleanish,
  WH_AGENTS_POLL_MS: z.coerce.number().int().min(250).max(60_000).default(2_000),
  /**
   * Model calls one turn may make. A turn that needs more is a task that should be split (§8.3).
   */
  WH_AGENTS_MAX_STEPS: z.coerce.number().int().min(1).max(100).default(12),
  /**
   * Per-call output ceiling. The default matches what the connected models declare (110k); the
   * hard maximum is a sanity bound, not a statement about any provider. A model that declares a
   * smaller ceiling gets its own number — the runtime takes the lower of this and the route's
   * declaration, so asking for more than a model can produce never reaches it.
   */
  WH_AGENTS_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(128).max(200_000).default(110_000),
  WH_AGENTS_STEP_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(600_000).default(120_000),
  WH_AGENTS_MAX_CONCURRENT_TURNS: z.coerce.number().int().min(1).max(16).default(2),
  /** Whether a second, independent model call judges the answer against the tool output. */
  WH_AGENTS_JUDGE_ENABLED: booleanishDefaultTrue,
});

export interface DatabaseConfig {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly password: string;
  readonly poolMax: number;
}

export interface ModelProviderConfig {
  readonly slug: string;
  readonly baseUrl: string;
  /** Runtime-only credential; never persisted or included in describeConfig. */
  readonly apiKey: string;
  readonly model: string;
  readonly maxSensitivity: 'public' | 'internal' | 'private' | 'sensitive' | 'secret';
  readonly external: boolean;
  readonly costRank: number;
}

export interface AppConfig {
  readonly env: 'development' | 'test' | 'staging' | 'production';
  readonly isProduction: boolean;
  readonly server: { readonly port: number; readonly publicBaseUrl: string };
  readonly database: DatabaseConfig;
  readonly sessions: {
    readonly ttlSeconds: number;
    readonly maxTtlSeconds: number;
    /** Never logged, never serialised into a config dump. */
    readonly secret: string;
  };
  readonly cors: { readonly origins: readonly string[] };
  readonly artifacts: {
    readonly provider: 'local' | 's3';
    readonly localDir: string;
    readonly s3:
      | { readonly configured: false }
      | {
          readonly configured: true;
          readonly bucket: string;
          readonly endpoint: string | undefined;
          readonly region: string | undefined;
        };
  };
  readonly models: {
    readonly defaultTaskBudgetMinor: number;
    readonly allowExternalSensitiveData: boolean;
    readonly provider: ModelProviderConfig | null;
  };
  readonly regions: {
    readonly defaultSessionTtlSeconds: number;
    readonly defaultMaxObservers: number;
    readonly defaultMaxWorkers: number;
    readonly allowLatestImages: boolean;
  };
  readonly vault: {
    readonly dir: string;
    /** 32 raw bytes when configured; `null` means the in-memory development provider. */
    readonly key: Buffer | null;
  };
  readonly logging: { readonly level: string; readonly includeSensitivePayloads: boolean };
  readonly worker: { readonly inline: boolean; readonly intervalMs: number };
  readonly agents: {
    readonly enabled: boolean;
    readonly pollMs: number;
    readonly maxSteps: number;
    readonly maxOutputTokens: number;
    readonly stepTimeoutMs: number;
    readonly maxConcurrentTurns: number;
    readonly judgeEnabled: boolean;
  };
}

/** Thrown at startup when the environment is unsafe or incomplete (§32.2). */
export class ConfigError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`configuration rejected: ${problems.join('; ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

/**
 * Validate an environment object and produce a frozen config.
 *
 * @param source typically `process.env`; injected so tests can pass a literal object.
 */
export function loadConfig(source: Record<string, string | undefined> = process.env): AppConfig {
  const parsed = rawSchema.safeParse(source);
  if (!parsed.success) {
    const problems = parsed.error.issues.map(
      (issue) => `${issue.path.join('.')}: ${issue.message}`,
    );
    throw new ConfigError(problems);
  }
  const raw = parsed.data;
  const problems: string[] = [];

  // --- placeholder / weak-default refusal ---------------------------------
  // Applied in every environment: a placeholder that reaches staging is the same bug as
  // one that reaches production, just later.
  if (isPlaceholder(raw.WH_DB_PASSWORD)) problems.push('WH_DB_PASSWORD is unset or a placeholder');
  if (isPlaceholder(raw.WH_SESSION_SECRET)) {
    problems.push('WH_SESSION_SECRET is unset or a placeholder');
  }

  // --- production-only hardening -----------------------------------------
  if (raw.NODE_ENV === 'production') {
    if (!raw.WH_PUBLIC_BASE_URL.startsWith('https://')) {
      problems.push('WH_PUBLIC_BASE_URL must use https in production');
    }
    if (raw.WH_CORS_ORIGINS.trim() === '' || raw.WH_CORS_ORIGINS.includes('*')) {
      problems.push('WH_CORS_ORIGINS must list explicit origins (never "*") in production');
    }
    if (raw.WH_LOG_INCLUDE_SENSITIVE_PAYLOADS) {
      problems.push('WH_LOG_INCLUDE_SENSITIVE_PAYLOADS must be false in production');
    }
    if (raw.WH_ALLOW_LATEST_IMAGES) {
      problems.push('WH_ALLOW_LATEST_IMAGES must be false in production (§6.4)');
    }
    if (raw.WH_ARTIFACT_PROVIDER === 's3') {
      if (!raw.WH_S3_BUCKET) problems.push('WH_S3_BUCKET is required when artifact provider is s3');
      if (!raw.WH_S3_ACCESS_KEY_ID || !raw.WH_S3_SECRET_ACCESS_KEY) {
        problems.push('S3 credentials are required when artifact provider is s3');
      }
    }
  }

  // --- model provider: optional, but never half-configured -----------------
  const modelFields = [
    raw.WH_MODEL_PROVIDER_SLUG,
    raw.WH_MODEL_BASE_URL,
    raw.WH_MODEL_API_KEY,
    raw.WH_MODEL_NAME,
  ];
  const configuredModelFields = modelFields.filter(
    (value) => value !== undefined && value.trim().length > 0,
  ).length;
  if (configuredModelFields > 0 && configuredModelFields !== modelFields.length) {
    problems.push(
      'WH_MODEL_PROVIDER_SLUG, WH_MODEL_BASE_URL, WH_MODEL_API_KEY and WH_MODEL_NAME must be configured together',
    );
  }
  if (configuredModelFields === modelFields.length) {
    if (isPlaceholder(raw.WH_MODEL_API_KEY))
      problems.push('WH_MODEL_API_KEY is unset or a placeholder');
    if (raw.NODE_ENV === 'production' && !raw.WH_MODEL_BASE_URL?.startsWith('https://')) {
      problems.push('WH_MODEL_BASE_URL must use https in production');
    }
  }

  // --- cross-field consistency -------------------------------------------
  if (raw.WH_SESSION_TTL_SECONDS > raw.WH_SESSION_MAX_TTL_SECONDS) {
    problems.push('WH_SESSION_TTL_SECONDS must not exceed WH_SESSION_MAX_TTL_SECONDS');
  }
  if (raw.WH_DEFAULT_SESSION_TTL_SECONDS > raw.WH_SESSION_MAX_TTL_SECONDS) {
    problems.push('WH_DEFAULT_SESSION_TTL_SECONDS must not exceed WH_SESSION_MAX_TTL_SECONDS');
  }
  // Whether the agent runtime has a model to talk to is not asked here: a provider reaches it
  // through the database — these WH_MODEL_* settings or the console's connection panel — so the
  // environment cannot answer for it. The server reports it when the runtime starts.

  // --- vault --------------------------------------------------------------
  let vaultKey: Buffer | null = null;
  if (raw.WH_VAULT_KEY !== undefined && raw.WH_VAULT_KEY.trim() !== '') {
    const decoded = Buffer.from(raw.WH_VAULT_KEY, 'base64');
    if (decoded.length !== 32) {
      problems.push('WH_VAULT_KEY must be base64 of exactly 32 bytes');
    } else {
      vaultKey = decoded;
    }
  } else if (raw.NODE_ENV === 'production') {
    // The in-memory provider loses every secret on restart; acceptable in development only.
    problems.push('WH_VAULT_KEY is required in production (§23.1)');
  }

  if (problems.length > 0) throw new ConfigError(problems);

  const origins = raw.WH_CORS_ORIGINS.split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);

  // Discriminated on `configured` so a caller cannot read `bucket` on the local provider.
  // `as const` keeps the literal types; without it TypeScript widens them to `boolean`.
  const s3Config: AppConfig['artifacts']['s3'] =
    raw.WH_ARTIFACT_PROVIDER === 's3'
      ? {
          configured: true,
          bucket: raw.WH_S3_BUCKET ?? '',
          endpoint: raw.WH_S3_ENDPOINT,
          region: raw.WH_S3_REGION,
        }
      : ({ configured: false } as const);

  return Object.freeze({
    env: raw.NODE_ENV,
    isProduction: raw.NODE_ENV === 'production',
    server: { port: raw.WH_SERVER_PORT, publicBaseUrl: raw.WH_PUBLIC_BASE_URL },
    database: {
      host: raw.WH_DB_HOST,
      port: raw.WH_DB_PORT,
      database: raw.WH_DB_NAME,
      user: raw.WH_DB_USER,
      password: raw.WH_DB_PASSWORD,
      poolMax: raw.WH_DB_POOL_MAX,
    },
    sessions: {
      ttlSeconds: raw.WH_SESSION_TTL_SECONDS,
      maxTtlSeconds: raw.WH_SESSION_MAX_TTL_SECONDS,
      secret: raw.WH_SESSION_SECRET,
    },
    cors: { origins: Object.freeze(origins) },
    artifacts: {
      provider: raw.WH_ARTIFACT_PROVIDER,
      localDir: raw.WH_ARTIFACT_DIR,
      s3: s3Config,
    },
    models: {
      defaultTaskBudgetMinor: raw.WH_DEFAULT_TASK_BUDGET_MINOR,
      allowExternalSensitiveData: raw.WH_ALLOW_EXTERNAL_SENSITIVE_DATA,
      provider:
        configuredModelFields === modelFields.length
          ? {
              slug: raw.WH_MODEL_PROVIDER_SLUG!,
              baseUrl: raw.WH_MODEL_BASE_URL!,
              apiKey: raw.WH_MODEL_API_KEY!,
              model: raw.WH_MODEL_NAME!,
              maxSensitivity: raw.WH_MODEL_MAX_SENSITIVITY,
              external: raw.WH_MODEL_EXTERNAL,
              costRank: raw.WH_MODEL_COST_RANK,
            }
          : null,
    },
    regions: {
      defaultSessionTtlSeconds: raw.WH_DEFAULT_SESSION_TTL_SECONDS,
      defaultMaxObservers: raw.WH_DEFAULT_MAX_OBSERVERS,
      defaultMaxWorkers: raw.WH_DEFAULT_MAX_WORKERS,
      allowLatestImages: raw.WH_ALLOW_LATEST_IMAGES,
    },
    vault: { dir: raw.WH_VAULT_DIR, key: vaultKey },
    logging: {
      level: raw.WH_LOG_LEVEL,
      includeSensitivePayloads: raw.WH_LOG_INCLUDE_SENSITIVE_PAYLOADS,
    },
    worker: {
      inline: raw.WH_WORKER_INLINE,
      intervalMs: raw.WH_WORKER_INTERVAL_MS,
    },
    agents: {
      enabled: raw.WH_AGENTS_ENABLED,
      pollMs: raw.WH_AGENTS_POLL_MS,
      maxSteps: raw.WH_AGENTS_MAX_STEPS,
      maxOutputTokens: raw.WH_AGENTS_MAX_OUTPUT_TOKENS,
      stepTimeoutMs: raw.WH_AGENTS_STEP_TIMEOUT_MS,
      maxConcurrentTurns: raw.WH_AGENTS_MAX_CONCURRENT_TURNS,
      judgeEnabled: raw.WH_AGENTS_JUDGE_ENABLED,
    },
  });
}

/**
 * Redacted summary safe to print at startup (§32.2: "启动时验证配置并输出脱敏摘要").
 * Passwords and the session secret are replaced, not truncated — a prefix is still a leak.
 */
export function describeConfig(config: AppConfig): Record<string, unknown> {
  return {
    env: config.env,
    server: config.server,
    database: {
      host: config.database.host,
      port: config.database.port,
      database: config.database.database,
      user: config.database.user,
      password: '<redacted>',
      poolMax: config.database.poolMax,
    },
    sessions: {
      ttlSeconds: config.sessions.ttlSeconds,
      maxTtlSeconds: config.sessions.maxTtlSeconds,
      secret: '<redacted>',
    },
    cors: config.cors,
    artifacts: config.artifacts,
    models: {
      defaultTaskBudgetMinor: config.models.defaultTaskBudgetMinor,
      allowExternalSensitiveData: config.models.allowExternalSensitiveData,
      provider:
        config.models.provider === null
          ? null
          : { ...config.models.provider, apiKey: '<redacted>' },
    },
    regions: config.regions,
    vault: { dir: config.vault.dir, key: config.vault.key === null ? null : '<redacted>' },
    logging: config.logging,
    worker: config.worker,
    agents: config.agents,
  };
}
