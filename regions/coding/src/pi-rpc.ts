/** Pi's line-delimited RPC boundary, verified against v1.7.0 official docs. */

export interface PiRpcCommand {
  readonly id?: string;
  readonly type: string;
  readonly [key: string]: unknown;
}

export interface PiRpcResponse {
  readonly id?: string;
  readonly type: 'response';
  readonly command: string;
  readonly success: boolean;
  readonly data?: unknown;
  readonly error?: string;
}

export interface PiRpcEvent {
  readonly type: string;
  readonly [key: string]: unknown;
}

export type PiRpcRecord = PiRpcResponse | PiRpcEvent;

export interface PiTransportOptions {
  readonly cwd: string;
  readonly sessionId: string;
  readonly sessionDir: string;
}

/** Process transport. Implementations must subscribe readers before sending prompts. */
export interface PiRpcTransport {
  readonly processId: number | null;
  request(command: PiRpcCommand): Promise<PiRpcResponse>;
  subscribe(listener: (record: PiRpcRecord) => void): () => void;
  close(): Promise<void>;
}

export type PiTransportFactory = (options: PiTransportOptions) => Promise<PiRpcTransport>;

export function isPiRpcResponse(record: PiRpcRecord): record is PiRpcResponse {
  return record.type === 'response' && typeof record.command === 'string';
}

export function responseData(response: PiRpcResponse): Record<string, unknown> {
  return response.data !== null && typeof response.data === 'object'
    ? (response.data as Record<string, unknown>)
    : {};
}

/** Fixed flags: no discovered code, MCP, context files or startup network activity. */
export function piRpcArgs(input: {
  readonly sessionId: string;
  readonly sessionDir: string;
  readonly agentDir: string;
  readonly model?: string;
  readonly readOnly?: boolean;
}): readonly string[] {
  const args = [
    '--mode',
    'rpc',
    '--session-id',
    input.sessionId,
    '--session-dir',
    input.sessionDir,
    '--agent-dir',
    input.agentDir,
    '--no-extensions',
    '--no-mcp',
    '--no-skills',
    '--no-prompt-templates',
    '--no-themes',
    '--no-context-files',
    '--no-approve',
    '--offline',
  ];
  if (input.model !== undefined) args.push('--model', input.model);
  args.push(
    '--tools',
    input.readOnly === true ? 'read,grep,find,ls' : 'read,bash,edit,write,grep,find,ls',
  );
  return args;
}

/** Split only on LF. U+2028/U+2029 are legal JSON string content, not RPC framing. */
export class JsonlFrameParser {
  private buffer = '';

  push(chunk: string): readonly PiRpcRecord[] {
    this.buffer += chunk;
    const records: PiRpcRecord[] = [];
    for (;;) {
      const newline = this.buffer.indexOf('\n');
      if (newline < 0) break;
      const line = this.buffer.slice(0, newline).replace(/\r$/, '');
      this.buffer = this.buffer.slice(newline + 1);
      if (line.trim().length === 0) continue;
      const parsed: unknown = JSON.parse(line);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Pi RPC record is not an object');
      }
      const type = (parsed as Record<string, unknown>)['type'];
      if (typeof type !== 'string') throw new Error('Pi RPC record has no type');
      records.push(parsed as PiRpcRecord);
    }
    return records;
  }

  get pendingBytes(): number {
    return this.buffer.length;
  }
}
