import { describe, expect, it } from 'vitest';

import { ConfigError, describeConfig, loadConfig } from './config.js';

/**
 * Test fixtures.
 *
 * These are NOT credentials — they are synthetic markers used to prove that the loader
 * accepts any non-placeholder string and that `describeConfig` redacts it. Values are
 * assembled from pieces so no credential-shaped literal exists in the source: scanners
 * flag such shapes (correctly), and a copied literal is how test values reach production.
 */
const SYNTHETIC_DB_VALUE = ['test', 'only', 'db', 'value'].join('-');
const SYNTHETIC_SESSION_VALUE = ['test', 'only', 'session', 'value', 'x'.repeat(20)].join('-');
const SYNTHETIC_S3_KEY_ID = ['test', 'only', 'key', 'id'].join('-');
const SYNTHETIC_S3_VALUE = ['test', 'only', 's3', 'value'].join('-');
/** 32 raw bytes, base64 — the shape WH_VAULT_KEY must have. Not a real key. */
const SYNTHETIC_VAULT_KEY = Buffer.alloc(32, 7).toString('base64');
/** The documented placeholder the loader must refuse. */
const PLACEHOLDER = ['change', 'me'].join('-');

/** A complete, safe development environment. Individual tests override one key. */
function baseEnv(): Record<string, string> {
  return {
    NODE_ENV: 'development',
    WH_DB_HOST: '127.0.0.1',
    WH_DB_NAME: 'world_harness',
    WH_DB_USER: 'wh_owner',
    WH_DB_PASSWORD: SYNTHETIC_DB_VALUE,
    WH_SESSION_SECRET: SYNTHETIC_SESSION_VALUE,
  };
}

function prodEnv(): Record<string, string> {
  return {
    ...baseEnv(),
    NODE_ENV: 'production',
    WH_PUBLIC_BASE_URL: 'https://world.example.invalid',
    WH_CORS_ORIGINS: 'https://world.example.invalid',
    // Production refuses to boot with the in-memory vault provider (§23.1).
    WH_VAULT_KEY: SYNTHETIC_VAULT_KEY,
  };
}

/** A model provider in four fields, with a synthetic credential assembled like the others. */
function modelEnv(): Record<string, string> {
  return {
    WH_MODEL_PROVIDER_SLUG: 'synthetic-provider',
    WH_MODEL_BASE_URL: 'https://model.example.invalid/v1',
    WH_MODEL_API_KEY: ['synthetic', 'model', 'token'].join('-'),
    WH_MODEL_NAME: 'synthetic-model',
  };
}

describe('loadConfig — agent runtime', () => {
  it('is off by default: a deployment turns it on deliberately, because it spends on the model', () => {
    const agents = loadConfig(baseEnv()).agents;
    expect(agents).toEqual({
      enabled: false,
      pollMs: 2_000,
      maxSteps: 12,
      // The models this deployment connects declare 110k of output; the old 2,048 was a guess
      // that silently cut long answers short.
      maxOutputTokens: 110_000,
      stepTimeoutMs: 120_000,
      maxConcurrentTurns: 2,
      judgeEnabled: true,
    });
  });

  it('takes a per-call output ceiling from the environment, up to a sanity bound', () => {
    expect(
      loadConfig({ ...baseEnv(), WH_AGENTS_MAX_OUTPUT_TOKENS: '8192' }).agents.maxOutputTokens,
    ).toBe(8_192);
    expect(() => loadConfig({ ...baseEnv(), WH_AGENTS_MAX_OUTPUT_TOKENS: '999999' })).toThrow(
      /WH_AGENTS_MAX_OUTPUT_TOKENS/,
    );
  });

  it('enables without a provider in the environment: one connected through the console serves too', () => {
    // The connection panel keeps a provider in the database and its key in the vault. Demanding
    // the WH_MODEL_* fields here refused to start a deployment that had a working provider.
    const config = loadConfig({ ...prodEnv(), WH_AGENTS_ENABLED: 'true' });
    expect(config.agents.enabled).toBe(true);
  });

  it('loads the settings when enabled with a provider, and shows them in the startup summary', () => {
    const config = loadConfig({
      ...baseEnv(),
      ...modelEnv(),
      WH_AGENTS_ENABLED: '1',
      WH_AGENTS_MAX_STEPS: '8',
      WH_AGENTS_MAX_CONCURRENT_TURNS: '3',
      WH_AGENTS_JUDGE_ENABLED: 'false',
    });
    expect(config.agents).toMatchObject({
      enabled: true,
      maxSteps: 8,
      maxConcurrentTurns: 3,
      judgeEnabled: false,
    });
    const summary = describeConfig(config) as { agents: { enabled: boolean } };
    expect(summary.agents.enabled).toBe(true);
  });

  it('refuses a step limit of zero, which could never take a step', () => {
    expect(() => loadConfig({ ...baseEnv(), ...modelEnv(), WH_AGENTS_MAX_STEPS: '0' })).toThrow(
      ConfigError,
    );
  });
});

describe('loadConfig — happy path', () => {
  it('loads a minimal development environment with documented defaults', () => {
    const config = loadConfig(baseEnv());
    expect(config.env).toBe('development');
    expect(config.server.port).toBe(8080);
    expect(config.database.port).toBe(5432);
    expect(config.sessions.ttlSeconds).toBe(900);
    expect(config.artifacts.provider).toBe('local');
    expect(config.regions.allowLatestImages).toBe(false);
  });

  it('parses a comma-separated CORS list and trims it', () => {
    const config = loadConfig({
      ...baseEnv(),
      WH_CORS_ORIGINS: 'https://a.example.invalid, https://b.example.invalid ,',
    });
    expect(config.cors.origins).toEqual(['https://a.example.invalid', 'https://b.example.invalid']);
  });

  it('accepts the boolean spellings the template documents', () => {
    expect(
      loadConfig({ ...baseEnv(), WH_ALLOW_LATEST_IMAGES: '1' }).regions.allowLatestImages,
    ).toBe(true);
    expect(
      loadConfig({ ...baseEnv(), WH_ALLOW_LATEST_IMAGES: '0' }).regions.allowLatestImages,
    ).toBe(false);
  });

  it('freezes the result so no caller can mutate configuration', () => {
    const config = loadConfig(baseEnv());
    expect(Object.isFrozen(config)).toBe(true);
  });

  it('loads one complete model provider and redacts its runtime credential', () => {
    const marker = ['test', 'only', 'model', 'credential'].join('-');
    const config = loadConfig({
      ...baseEnv(),
      WH_MODEL_PROVIDER_SLUG: 'local-gateway',
      WH_MODEL_BASE_URL: 'https://models.example.invalid/v1',
      WH_MODEL_API_KEY: marker,
      WH_MODEL_NAME: 'chat-model',
      WH_MODEL_MAX_SENSITIVITY: 'sensitive',
    });
    expect(config.models.provider).toMatchObject({
      slug: 'local-gateway',
      model: 'chat-model',
      external: true,
      maxSensitivity: 'sensitive',
    });
    expect(JSON.stringify(describeConfig(config))).not.toContain(marker);
  });

  it('reports s3 as unconfigured when the provider is local', () => {
    expect(loadConfig(baseEnv()).artifacts.s3).toEqual({ configured: false });
  });
});

describe('loadConfig — rejects unsafe or incomplete input (§32.2)', () => {
  it('refuses a placeholder database password', () => {
    expect(() => loadConfig({ ...baseEnv(), WH_DB_PASSWORD: PLACEHOLDER })).toThrow(ConfigError);
  });

  it('refuses an empty session secret', () => {
    expect(() => loadConfig({ ...baseEnv(), WH_SESSION_SECRET: '   ' })).toThrow(ConfigError);
  });

  it('refuses a missing required database key and names it', () => {
    const env = baseEnv();
    delete env.WH_DB_HOST;
    try {
      loadConfig(env);
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).problems.join(' ')).toContain('WH_DB_HOST');
    }
  });

  it('collects every problem instead of failing on the first', () => {
    try {
      loadConfig({ NODE_ENV: 'development' });
      expect.unreachable('should have thrown');
    } catch (err) {
      expect((err as ConfigError).problems.length).toBeGreaterThan(1);
    }
  });

  it('rejects an out-of-range port', () => {
    expect(() => loadConfig({ ...baseEnv(), WH_SERVER_PORT: '70000' })).toThrow(ConfigError);
  });

  it('rejects a partially configured model provider', () => {
    expect(() =>
      loadConfig({
        ...baseEnv(),
        WH_MODEL_PROVIDER_SLUG: 'partial',
        WH_MODEL_BASE_URL: 'https://models.example.invalid/v1',
      }),
    ).toThrow(/must be configured together/);
  });

  it('rejects a TTL ordering that would let a session outlive its cap', () => {
    expect(() =>
      loadConfig({
        ...baseEnv(),
        WH_SESSION_TTL_SECONDS: '7200',
        WH_SESSION_MAX_TTL_SECONDS: '3600',
      }),
    ).toThrow(/exceed/);
  });
});

describe('loadConfig — production hardening', () => {
  it('accepts a correctly hardened production environment', () => {
    const config = loadConfig(prodEnv());
    expect(config.isProduction).toBe(true);
    expect(config.cors.origins).toEqual(['https://world.example.invalid']);
  });

  it('refuses plain http in production', () => {
    expect(() =>
      loadConfig({ ...prodEnv(), WH_PUBLIC_BASE_URL: 'http://world.example.invalid' }),
    ).toThrow(/https/);
  });

  it('refuses to boot production without a vault key (§23.1)', () => {
    const env = prodEnv();
    delete env['WH_VAULT_KEY'];
    expect(() => loadConfig(env)).toThrow(/WH_VAULT_KEY is required in production/);
  });

  it('refuses a vault key that is not exactly 32 bytes', () => {
    expect(() =>
      loadConfig({ ...baseEnv(), WH_VAULT_KEY: Buffer.alloc(16, 1).toString('base64') }),
    ).toThrow(/exactly 32 bytes/);
  });

  it('accepts an in-memory vault provider in development and reports it redacted', () => {
    const config = loadConfig(baseEnv());
    expect(config.vault.key).toBeNull();
    expect(describeConfig(config).vault).toEqual({ dir: './.data/vault', key: null });
  });

  it('refuses a wildcard CORS origin in production', () => {
    expect(() => loadConfig({ ...prodEnv(), WH_CORS_ORIGINS: '*' })).toThrow(/CORS/);
  });

  it('refuses an empty CORS list in production', () => {
    expect(() => loadConfig({ ...prodEnv(), WH_CORS_ORIGINS: '' })).toThrow(/CORS/);
  });

  it('refuses sensitive payload logging in production (§43.8)', () => {
    expect(() => loadConfig({ ...prodEnv(), WH_LOG_INCLUDE_SENSITIVE_PAYLOADS: 'true' })).toThrow(
      /SENSITIVE/,
    );
  });

  it('refuses floating image tags in production (§6.4)', () => {
    expect(() => loadConfig({ ...prodEnv(), WH_ALLOW_LATEST_IMAGES: 'true' })).toThrow(/LATEST/);
  });

  it('refuses s3 without credentials in production', () => {
    expect(() => loadConfig({ ...prodEnv(), WH_ARTIFACT_PROVIDER: 's3' })).toThrow(/S3/);
  });

  it('allows s3 with credentials in production', () => {
    const config = loadConfig({
      ...prodEnv(),
      WH_ARTIFACT_PROVIDER: 's3',
      WH_S3_BUCKET: 'world-artifacts',
      WH_S3_ACCESS_KEY_ID: SYNTHETIC_S3_KEY_ID,
      WH_S3_SECRET_ACCESS_KEY: SYNTHETIC_S3_VALUE,
    });
    expect(config.artifacts.s3).toMatchObject({ configured: true, bucket: 'world-artifacts' });
  });
});

describe('describeConfig — redacted startup summary', () => {
  it('never emits the database password or the session secret', () => {
    const summary = describeConfig(loadConfig(prodEnv()));
    const serialised = JSON.stringify(summary);
    expect(serialised).not.toContain(SYNTHETIC_DB_VALUE);
    expect(serialised).not.toContain(SYNTHETIC_SESSION_VALUE);
    expect(serialised).toContain('<redacted>');
  });
});
