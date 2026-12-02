/**
 * Server-management region adapter (WH-SPEC-001 §21.5, §49.11, WP-06-04/06).
 *
 * The region observes one explicitly-bound server and may restart a named unit. Three properties
 * are enforced here rather than trusted to the model:
 *
 *  - **No arbitrary shell.** Every operation is a named capability with a closed argument shape;
 *    there is no `run_command` escape hatch (§45.2 last paragraph).
 *  - **Logs and config are bounded and allow-listed.** A log read has a maximum line count and a
 *    unit name pattern; a config preview only reads an allow-listed path.
 *  - **A restart is not the same as a healthy restart.** The adapter returns the provider receipt
 *    and an independent status check; if the check does not show the unit active, the caller must
 *    verify rather than report success (§49.11 "重启后必须独立健康核验").
 *
 * Credentials and transport live behind `ServerProbe`/`ServerControl`. The default implementations
 * are unconfigured and refuse, which is what makes "no SSH key on this deployment" a visible state
 * instead of a silent empty result.
 */

import { ProtocolError } from '@world-harness/protocol';
import type { CapabilityDefinition, RiskLevel } from '@world-harness/capabilities';

export interface ServerMetrics {
  readonly cpuPercent: number;
  readonly memoryUsedBytes: number;
  readonly diskUsedPercent: number;
  readonly loadAvg: readonly number[];
  readonly uptimeSeconds: number;
}

export interface ServiceStatus {
  readonly unit: string;
  readonly active: boolean;
  readonly state: string;
  readonly since: string;
}

export interface RestartReceipt {
  readonly providerReceipt: string;
  readonly externalOperationId: string;
}

/** Read-only transport. A real implementation runs `systemctl show`, `ps`, etc. over SSH. */
export interface ServerProbe {
  metrics(): Promise<ServerMetrics>;
  serviceStatus(unit: string): Promise<ServiceStatus>;
  logs(unit: string, lines: number): Promise<readonly string[]>;
  configPreview(path: string): Promise<Record<string, unknown>>;
}

/** The one write operation this region exposes. */
export interface ServerControl {
  restart(unit: string): Promise<RestartReceipt>;
}

export class UnconfiguredServerProbe implements ServerProbe {
  private refuse(): never {
    throw new ProtocolError(
      'NODE_OFFLINE',
      'no server probe is configured for this region; bind a node credential first',
      { safeToExpose: true },
    );
  }

  async metrics(): Promise<ServerMetrics> {
    return this.refuse();
  }

  async serviceStatus(_unit: string): Promise<ServiceStatus> {
    return this.refuse();
  }

  async logs(_unit: string, _lines: number): Promise<readonly string[]> {
    return this.refuse();
  }

  async configPreview(_path: string): Promise<Record<string, unknown>> {
    return this.refuse();
  }
}

export class UnconfiguredServerControl implements ServerControl {
  async restart(_unit: string): Promise<RestartReceipt> {
    throw new ProtocolError(
      'PERMISSION_DENIED',
      'this region may observe but not restart: no control transport is configured',
      { safeToExpose: true },
    );
  }
}

const UNIT = /^[a-z0-9@_.-]{1,64}\.service$/;
const CONFIG_PATH = /^\/(etc|opt)\/[a-zA-Z0-9/_.-]{1,120}$/;
const MAX_LOG_LINES = 500;

export const SERVER_CAPABILITIES = {
  metricsRead: 'server.metrics.read.v1',
  serviceStatusRead: 'server.service.status.read.v1',
  logsRead: 'server.logs.read.v1',
  configPreview: 'server.config.preview.v1',
  serviceRestart: 'server.service.restart.v1',
} as const;

export const SERVER_CAPABILITY_DEFINITIONS: readonly CapabilityDefinition[] = [
  {
    name: SERVER_CAPABILITIES.metricsRead,
    version: 1,
    description: 'Read CPU, memory, disk and load for the bound server.',
    input_schema_ref: 'schema:server-metrics-read-input:1',
    output_schema_ref: 'schema:server-metrics:1',
    side_effects: false,
    read_only: true,
    risk: 'R1',
    approval: 'none',
    lease_mode: 'shared',
    async: false,
    cancel_supported: false,
    supports_result_query: false,
    unknown_result_policy: 'fail',
    timeout_seconds: 15,
    max_sensitivity: 'internal',
  },
  {
    name: SERVER_CAPABILITIES.serviceStatusRead,
    version: 1,
    description: 'Read one systemd unit status without changing it.',
    input_schema_ref: 'schema:server-service-status-input:1',
    output_schema_ref: 'schema:server-service-status:1',
    side_effects: false,
    read_only: true,
    risk: 'R1',
    approval: 'none',
    lease_mode: 'shared',
    async: false,
    cancel_supported: false,
    supports_result_query: false,
    unknown_result_policy: 'fail',
    timeout_seconds: 15,
    max_sensitivity: 'internal',
  },
  {
    name: SERVER_CAPABILITIES.logsRead,
    version: 1,
    description: 'Read at most 500 journal lines for one unit.',
    input_schema_ref: 'schema:server-logs-read-input:1',
    output_schema_ref: 'schema:server-logs:1',
    side_effects: false,
    read_only: true,
    risk: 'R2',
    approval: 'none',
    lease_mode: 'shared',
    async: false,
    cancel_supported: false,
    supports_result_query: false,
    unknown_result_policy: 'fail',
    timeout_seconds: 30,
    max_sensitivity: 'private',
  },
  {
    name: SERVER_CAPABILITIES.configPreview,
    version: 1,
    description: 'Preview an allow-listed configuration file without editing it.',
    input_schema_ref: 'schema:server-config-preview-input:1',
    output_schema_ref: 'schema:server-config-preview:1',
    side_effects: false,
    read_only: true,
    risk: 'R2',
    approval: 'none',
    lease_mode: 'shared',
    async: false,
    cancel_supported: false,
    supports_result_query: false,
    unknown_result_policy: 'fail',
    timeout_seconds: 30,
    max_sensitivity: 'private',
  },
  {
    name: SERVER_CAPABILITIES.serviceRestart,
    version: 1,
    description: 'Restart one named unit; requires human approval and independent health evidence.',
    input_schema_ref: 'schema:server-service-restart-input:1',
    output_schema_ref: 'schema:operation:1',
    side_effects: true,
    read_only: false,
    risk: 'R3',
    approval: 'human_required',
    lease_mode: 'resource_exclusive',
    async: false,
    cancel_supported: false,
    supports_result_query: true,
    unknown_result_policy: 'reconcile_before_retry',
    timeout_seconds: 120,
    max_sensitivity: 'internal',
    resource_key_template: 'server:unit:{unit}',
    idempotency_key_fields: ['unit', 'approval_id'],
    required_evidence: ['E1', 'E2'],
  },
];

export interface AdapterOptions {
  readonly probe?: ServerProbe;
  readonly control?: ServerControl;
  readonly allowedConfigPaths?: readonly string[];
}

export class ServerManagementAdapter {
  private readonly probe: ServerProbe;
  private readonly control: ServerControl;
  private readonly allowedConfigPaths: readonly string[];

  constructor(options: AdapterOptions = {}) {
    this.probe = options.probe ?? new UnconfiguredServerProbe();
    this.control = options.control ?? new UnconfiguredServerControl();
    this.allowedConfigPaths = options.allowedConfigPaths ?? ['/etc/os-release', '/etc/hostname'];
  }

  async health(): Promise<{ readonly healthy: boolean; readonly reason: string | null }> {
    try {
      await this.probe.metrics();
      return { healthy: true, reason: null };
    } catch (err) {
      return { healthy: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  async invoke(
    capability: string,
    args: Record<string, unknown>,
  ): Promise<{ readonly output: unknown; readonly risk: RiskLevel }> {
    switch (capability) {
      case SERVER_CAPABILITIES.metricsRead: {
        const metrics = await this.probe.metrics();
        return {
          output: {
            cpu_percent: metrics.cpuPercent,
            memory_used_bytes: metrics.memoryUsedBytes,
            disk_used_percent: metrics.diskUsedPercent,
            load_avg: metrics.loadAvg,
            uptime_seconds: metrics.uptimeSeconds,
          },
          risk: 'R1',
        };
      }
      case SERVER_CAPABILITIES.serviceStatusRead: {
        const unit = requireUnit(args['unit']);
        return { output: await this.probe.serviceStatus(unit), risk: 'R1' };
      }
      case SERVER_CAPABILITIES.logsRead: {
        const unit = requireUnit(args['unit']);
        const lines = Number(args['lines'] ?? 100);
        if (!Number.isInteger(lines) || lines < 1 || lines > MAX_LOG_LINES) {
          throw new ProtocolError(
            'VALIDATION_FAILED',
            `lines must be an integer between 1 and ${MAX_LOG_LINES}`,
          );
        }
        const output = await this.probe.logs(unit, lines);
        return { output: { unit, lines: output.length, entries: output }, risk: 'R2' };
      }
      case SERVER_CAPABILITIES.configPreview: {
        const path = String(args['path'] ?? '');
        if (!CONFIG_PATH.test(path) || !this.allowedConfigPaths.includes(path)) {
          throw new ProtocolError(
            'PERMISSION_DENIED',
            'config path is not in the region allow-list',
            { details: { allowed: this.allowedConfigPaths } },
          );
        }
        return { output: await this.probe.configPreview(path), risk: 'R2' };
      }
      case SERVER_CAPABILITIES.serviceRestart: {
        const unit = requireUnit(args['unit']);
        const approvalId = String(args['approval_id'] ?? '');
        if (approvalId.trim().length === 0) {
          throw new ProtocolError(
            'APPROVAL_REQUIRED',
            'a restart must carry the id of a consumed human approval',
          );
        }
        const receipt = await this.control.restart(unit);
        // Independent check: the provider receipt is not proof the unit came back.
        const status = await this.probe.serviceStatus(unit);
        return {
          output: {
            unit,
            provider_receipt: receipt.providerReceipt,
            external_operation_id: receipt.externalOperationId,
            independently_verified: status.active,
            observed_state: status.state,
          },
          risk: 'R3',
        };
      }
      default:
        throw new ProtocolError('PERMISSION_DENIED', `capability ${capability} is not offered`, {
          details: { available: Object.values(SERVER_CAPABILITIES) },
        });
    }
  }
}

function requireUnit(value: unknown): string {
  if (typeof value !== 'string' || !UNIT.test(value)) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'unit must be a systemd .service name (lowercase letters, digits, @ _ . -)',
    );
  }
  return value;
}
