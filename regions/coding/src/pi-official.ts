import { RpcClient } from '@earendil-works/pi-coding-agent';

import type { PiClient, PiEvent, PiSessionState } from './pi-provider.js';
import { piRpcArgs } from './pi-rpc.js';

export interface OfficialPiClientOptions {
  readonly cliPath: string;
  readonly cwd: string;
  readonly agentDir: string;
  readonly sessionDir: string;
  readonly sessionId: string;
  readonly model?: string;
}

/**
 * Composition adapter for the official client. Run this only in a dedicated worker whose process
 * environment is already minimised: upstream RpcClient intentionally inherits its parent env.
 */
export class OfficialPiClient implements PiClient {
  private readonly client: RpcClient;

  constructor(options: OfficialPiClientOptions) {
    const args = piRpcArgs({
      sessionId: options.sessionId,
      sessionDir: options.sessionDir,
      agentDir: options.agentDir,
    }).filter((item, index, all) => item !== '--mode' && all[index - 1] !== '--mode');
    this.client = new RpcClient({
      cliPath: options.cliPath,
      cwd: options.cwd,
      args: [...args],
      ...(options.model === undefined ? {} : { model: options.model }),
    });
  }

  start(): Promise<void> {
    return this.client.start();
  }

  stop(): Promise<void> {
    return this.client.stop();
  }

  onEvent(listener: (event: PiEvent) => void): () => void {
    return this.client.onEvent(listener);
  }

  async prompt(message: string): Promise<string> {
    return this.client.prompt(message);
  }

  waitForIdle(timeoutMs?: number): Promise<void> {
    return this.client.waitForIdle(timeoutMs);
  }

  async getState(): Promise<PiSessionState> {
    return this.client.getState();
  }

  async getSessionStats(): Promise<{ cost: number }> {
    const stats = await this.client.getSessionStats();
    return { cost: stats.cost };
  }

  abort(): Promise<void> {
    return this.client.abort();
  }
}
