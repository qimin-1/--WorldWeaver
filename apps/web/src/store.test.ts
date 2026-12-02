/**
 * Store reconnection behaviour (WH-SPEC-001 §24.2, §30.6; acceptance UI-02).
 *
 * The acceptance case is "the WebSocket drops events, the client reconnects". The browser run
 * proved it once; this test pins the state machine down without a server:
 *
 *  - a close moves to `reconnecting` and schedules a retry with exponential backoff;
 *  - a delivered projection is the only thing that marks the feed `live`, and it resets the
 *    backoff (an accept-then-close server must not become a one-second loop);
 *  - a stale snapshot (lower `as_of_sequence`) is ignored;
 *  - a 4401 close means the session is gone: no retry, identity cleared.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = (event: { code?: number; data?: string }) => void;

class FakeSocket {
  static instances: FakeSocket[] = [];

  private readonly listeners = new Map<string, Listener[]>();

  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
  }

  addEventListener(type: string, listener: Listener): void {
    const existing = this.listeners.get(type) ?? [];
    existing.push(listener);
    this.listeners.set(type, existing);
  }

  removeEventListener(): void {
    // The store never removes listeners; kept for interface completeness.
  }

  close(): void {
    this.emitClose(1000);
  }

  emitClose(code: number): void {
    for (const listener of this.listeners.get('close') ?? []) listener({ code });
  }

  emitMessage(payload: unknown): void {
    this.emitRaw(JSON.stringify(payload));
  }

  emitRaw(data: string): void {
    for (const listener of this.listeners.get('message') ?? []) {
      listener({ data });
    }
  }
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function view(asOfSequence: number) {
  return {
    as_of_sequence: asOfSequence,
    generated_at: new Date().toISOString(),
    projection_version: 1,
    permissions: { is_stopped: false },
    world: { counts: {}, regions: [], agents: [], tasks: [], links: [] },
  };
}

describe('world store reconnection (UI-02)', () => {
  let projectionSequence: number;

  beforeEach(() => {
    vi.useFakeTimers();
    FakeSocket.instances = [];
    projectionSequence = 1;

    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('window', {
      location: { protocol: 'http:', host: '127.0.0.1:8080' },
      matchMedia: () => ({ matches: false, addEventListener: () => undefined }),
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/v1/auth/me')) {
          return jsonResponse({ user: { username: 'operator', role: 'operator' } });
        }
        if (url.endsWith('/api/v1/world/projection')) {
          return jsonResponse(view(projectionSequence));
        }
        return jsonResponse({});
      }),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  async function boot() {
    const { worldStore } = await import('./store.js');
    await worldStore.bootstrap();
    return worldStore;
  }

  it('reconnects with exponential backoff after a close', async () => {
    const store = await boot();
    expect(FakeSocket.instances).toHaveLength(1);
    expect(store.state.connection).toBe('live');

    FakeSocket.instances[0]!.emitClose(1001);
    expect(store.state.connection).toBe('reconnecting');

    await vi.advanceTimersByTimeAsync(999);
    expect(FakeSocket.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeSocket.instances).toHaveLength(2);

    // Second failure waits twice as long.
    FakeSocket.instances[1]!.emitClose(1001);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(FakeSocket.instances).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeSocket.instances).toHaveLength(3);
  });

  it('marks the feed live only when a projection arrives, and resets the backoff', async () => {
    const store = await boot();
    FakeSocket.instances[0]!.emitClose(1001);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeSocket.instances).toHaveLength(2);

    // Socket open alone is not "live": no message yet.
    expect(store.state.connection).toBe('reconnecting');

    FakeSocket.instances[1]!.emitMessage({ type: 'projection', view: view(7) });
    expect(store.state.connection).toBe('live');
    expect(store.state.view?.as_of_sequence).toBe(7);

    // A delivered projection reset the delay to 1s.
    FakeSocket.instances[1]!.emitClose(1001);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeSocket.instances).toHaveLength(3);
  });

  it('ignores a stale snapshot and a malformed frame', async () => {
    const store = await boot();
    const socket = FakeSocket.instances[0]!;

    socket.emitMessage({ type: 'projection', view: view(9) });
    socket.emitMessage({ type: 'projection', view: view(4) });
    expect(store.state.view?.as_of_sequence).toBe(9);

    // Not JSON: ignored without tearing the socket down.
    socket.emitRaw('{not json');
    expect(store.state.connection).toBe('live');
  });

  it('stops retrying when the session was revoked (4401)', async () => {
    const store = await boot();
    FakeSocket.instances[0]!.emitClose(4401);

    expect(store.state.connection).toBe('offline');
    expect(store.state.user).toBeNull();
    expect(store.state.view).toBeNull();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.instances).toHaveLength(1);
  });
});
