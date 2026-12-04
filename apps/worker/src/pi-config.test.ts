import { describe, expect, it } from 'vitest';
import { loadPiWorkerConfig, PiWorkerConfigError } from './pi-config.js';

const complete = {
  WH_PI_WORKER_ENABLED: 'true',
  WH_PI_WORKER_TENANT_ID: 'tenant-one',
  WH_PI_WORKER_ALLOWED_ROOT: '/srv/pi/workspaces',
  WH_PI_WORKER_CLI_PATH: '/opt/pi/cli.js',
  WH_PI_WORKER_AGENT_DIR: '/srv/pi/agent',
  WH_PI_WORKER_SESSION_DIR: '/srv/pi/sessions',
  WH_PI_WORKER_MODEL: 'synthetic/model',
};

describe('Pi worker configuration', () => {
  it('is disabled by default and loads a complete minimal configuration', () => {
    expect(loadPiWorkerConfig({})).toBeNull();
    expect(loadPiWorkerConfig(complete)).toMatchObject({
      tenantId: 'tenant-one',
      model: 'synthetic/model',
      pollIntervalMs: 1000,
    });
  });

  it('rejects incomplete or escaping paths before any process starts', () => {
    expect(() =>
      loadPiWorkerConfig({ ...complete, WH_PI_WORKER_ALLOWED_ROOT: 'relative' }),
    ).toThrow(PiWorkerConfigError);
    expect(() => loadPiWorkerConfig({ ...complete, WH_PI_WORKER_MODEL: '' })).toThrow(
      /WH_PI_WORKER_MODEL/,
    );
  });

  it('bounds the polling interval', () => {
    expect(() => loadPiWorkerConfig({ ...complete, WH_PI_WORKER_POLL_INTERVAL_MS: '10' })).toThrow(
      /POLL_INTERVAL/,
    );
  });
});
