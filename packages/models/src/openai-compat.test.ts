import { describe, expect, it } from 'vitest';

import { OpenAiCompatProvider, type OpenAiCompatProfile } from './openai-compat.js';
import type { GenerateRequest } from './provider.js';

const PROFILE: OpenAiCompatProfile = {
  models: ['chat-standard'],
  capabilities: {
    streaming: true,
    toolCalls: true,
    structuredOutput: true,
    vision: false,
    maxContextTokens: 64_000,
    maxOutputTokens: 4_096,
  },
  pricePer1kInput: 10,
  pricePer1kOutput: 20,
  supportsJsonMode: true,
};

function request(overrides: Partial<GenerateRequest> = {}): GenerateRequest {
  return {
    model: 'chat-standard',
    messages: [{ role: 'user', content: 'hello' }],
    sensitivity: 'internal',
    requestId: 'req-1',
    ...overrides,
  };
}

interface Captured {
  url: string;
  init: RequestInit;
}

function fakeFetch(responder: (url: string, init: RequestInit) => Response | Promise<Response>): {
  fetch: typeof fetch;
  captured: Captured[];
} {
  const captured: Captured[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    captured.push({ url, init: init ?? {} });
    return responder(url, init ?? {});
  }) as typeof fetch;
  return { fetch: fetchImpl, captured };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const OK_BODY = {
  id: 'chatcmpl-1',
  model: 'chat-standard-2026',
  choices: [{ message: { content: 'hi there' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 11, completion_tokens: 7 },
};

describe('OpenAiCompatProvider — request construction', () => {
  it('posts to /chat/completions with the bearer credential in a header', async () => {
    // Assembled to avoid a credential-shaped literal in source.
    const credential = ['test', 'only', 'value'].join('-');
    const { fetch, captured } = fakeFetch(() => jsonResponse(OK_BODY));
    const provider = new OpenAiCompatProvider({
      slug: 'test',
      baseUrl: 'https://api.example.invalid/v1',
      apiKey: credential,
      profile: PROFILE,
      fetchImpl: fetch,
    });

    await provider.generate(request(), new AbortController().signal);

    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe('https://api.example.invalid/v1/chat/completions');
    const headers = captured[0]!.init.headers as Record<string, string>;
    expect(headers['authorization']).toBe(`Bearer ${credential}`);
    // The credential must never be embedded in the URL.
    expect(captured[0]!.url).not.toContain(credential);
  });

  it('sends tools in the provider dialect', async () => {
    const { fetch, captured } = fakeFetch(() => jsonResponse(OK_BODY));
    const provider = new OpenAiCompatProvider({
      slug: 'test',
      baseUrl: 'https://api.example.invalid/v1',
      apiKey: 'x'.repeat(20),
      profile: PROFILE,
      fetchImpl: fetch,
    });

    await provider.generate(
      request({
        tools: [
          {
            name: 'code.task.execute',
            description: 'run a coding task',
            parameters: { type: 'object', properties: { goal: { type: 'string' } } },
          },
        ],
      }),
      new AbortController().signal,
    );

    const body = JSON.parse(String(captured[0]!.init.body)) as Record<string, unknown>;
    expect(body['tools']).toEqual([
      {
        type: 'function',
        function: {
          name: 'code.task.execute',
          description: 'run a coding task',
          parameters: { type: 'object', properties: { goal: { type: 'string' } } },
        },
      },
    ]);
  });

  it('requests strict JSON for structured output when the profile supports it', async () => {
    const { fetch, captured } = fakeFetch(() => jsonResponse(OK_BODY));
    const provider = new OpenAiCompatProvider({
      slug: 'test',
      baseUrl: 'https://api.example.invalid/v1',
      apiKey: 'x'.repeat(20),
      profile: PROFILE,
      fetchImpl: fetch,
    });

    await provider.generate(
      request({
        structuredOutput: { name: 'answer', schema: { type: 'object', required: ['ok'] } },
      }),
      new AbortController().signal,
    );

    const body = JSON.parse(String(captured[0]!.init.body)) as Record<string, unknown>;
    expect(body['response_format']).toEqual({
      type: 'json_schema',
      json_schema: { name: 'answer', schema: { type: 'object', required: ['ok'] }, strict: true },
    });
  });

  it('refuses structured output when the profile cannot support it', async () => {
    const { fetch } = fakeFetch(() => jsonResponse(OK_BODY));
    const provider = new OpenAiCompatProvider({
      slug: 'test',
      baseUrl: 'https://api.example.invalid/v1',
      apiKey: 'x'.repeat(20),
      profile: { ...PROFILE, supportsJsonMode: false },
      fetchImpl: fetch,
    });

    await expect(
      provider.generate(
        request({ structuredOutput: { name: 'x', schema: { type: 'object' } } }),
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'VERSION_INCOMPATIBLE' });
  });
});

describe('OpenAiCompatProvider — response normalisation', () => {
  it('normalises text, usage and resolved model', async () => {
    const { fetch } = fakeFetch(() => jsonResponse(OK_BODY));
    const provider = new OpenAiCompatProvider({
      slug: 'test',
      baseUrl: 'https://api.example.invalid/v1',
      apiKey: 'x'.repeat(20),
      profile: PROFILE,
      fetchImpl: fetch,
    });

    const result = await provider.generate(request(), new AbortController().signal);
    expect(result.content).toBe('hi there');
    expect(result.usage).toEqual({ inputTokens: 11, outputTokens: 7 });
    expect(result.finishReason).toBe('stop');
    expect(result.resolvedModel).toBe('chat-standard-2026');
  });

  it('parses tool calls with JSON arguments', async () => {
    const { fetch } = fakeFetch(() =>
      jsonResponse({
        model: 'chat-standard',
        choices: [
          {
            message: {
              content: '',
              tool_calls: [
                {
                  id: 'call-1',
                  function: { name: 'server.metrics.read', arguments: '{"node":"n1"}' },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: { prompt_tokens: 5, completion_tokens: 3 },
      }),
    );
    const provider = new OpenAiCompatProvider({
      slug: 'test',
      baseUrl: 'https://api.example.invalid/v1',
      apiKey: 'x'.repeat(20),
      profile: PROFILE,
      fetchImpl: fetch,
    });

    const result = await provider.generate(request(), new AbortController().signal);
    expect(result.toolCalls).toEqual([
      { id: 'call-1', name: 'server.metrics.read', arguments: { node: 'n1' } },
    ]);
    expect(result.finishReason).toBe('tool_calls');
  });

  it('rejects a tool call with unparseable arguments instead of guessing', async () => {
    const { fetch } = fakeFetch(() =>
      jsonResponse({
        choices: [
          {
            message: {
              tool_calls: [{ id: 'c', function: { name: 'x', arguments: '{not json' } }],
            },
            finish_reason: 'tool_calls',
          },
        ],
      }),
    );
    const provider = new OpenAiCompatProvider({
      slug: 'test',
      baseUrl: 'https://api.example.invalid/v1',
      apiKey: 'x'.repeat(20),
      profile: PROFILE,
      fetchImpl: fetch,
    });

    await expect(provider.generate(request(), new AbortController().signal)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
  });

  it('reports a truncated response as finishReason=length', async () => {
    const { fetch } = fakeFetch(() =>
      jsonResponse({
        choices: [{ message: { content: 'partial' }, finish_reason: 'length' }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }),
    );
    const provider = new OpenAiCompatProvider({
      slug: 'test',
      baseUrl: 'https://api.example.invalid/v1',
      apiKey: 'x'.repeat(20),
      profile: PROFILE,
      fetchImpl: fetch,
    });
    const result = await provider.generate(request(), new AbortController().signal);
    expect(result.finishReason).toBe('length');
  });

  it('treats a non-JSON 200 as a contract mismatch, not a transient error', async () => {
    const { fetch } = fakeFetch(() => new Response('<html>bad gateway</html>', { status: 200 }));
    const provider = new OpenAiCompatProvider({
      slug: 'test',
      baseUrl: 'https://api.example.invalid/v1',
      apiKey: 'x'.repeat(20),
      profile: PROFILE,
      fetchImpl: fetch,
    });
    await expect(provider.generate(request(), new AbortController().signal)).rejects.toMatchObject({
      code: 'CONTRACT_MISMATCH',
    });
  });
});

describe('OpenAiCompatProvider — error classification (§45.3)', () => {
  function providerFor(response: () => Response) {
    const { fetch } = fakeFetch(response);
    return new OpenAiCompatProvider({
      slug: 'test',
      baseUrl: 'https://api.example.invalid/v1',
      apiKey: 'x'.repeat(20),
      profile: PROFILE,
      fetchImpl: fetch,
    });
  }

  it('maps 401 to AUTHENTICATION_FAILED and never leaks the body', async () => {
    const provider = providerFor(() =>
      jsonResponse({ error: 'invalid key sk-should-not-appear' }, 401),
    );
    try {
      await provider.generate(request(), new AbortController().signal);
      expect.unreachable('should throw');
    } catch (err) {
      const error = err as { code: string; message: string };
      expect(error.code).toBe('AUTHENTICATION_FAILED');
      expect(error.message).not.toContain('sk-should-not-appear');
    }
  });

  it('maps 429 to MODEL_RATE_LIMITED with retry-after', async () => {
    const provider = providerFor(() => jsonResponse({}, 429, { 'retry-after': '2' }));
    await expect(provider.generate(request(), new AbortController().signal)).rejects.toMatchObject({
      code: 'MODEL_RATE_LIMITED',
      retryAfterMs: 2000,
    });
  });

  it('maps 400 to VALIDATION_FAILED', async () => {
    const provider = providerFor(() => jsonResponse({}, 400));
    await expect(provider.generate(request(), new AbortController().signal)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
  });

  it('maps 404 to VERSION_INCOMPATIBLE', async () => {
    const provider = providerFor(() => jsonResponse({}, 404));
    await expect(provider.generate(request(), new AbortController().signal)).rejects.toMatchObject({
      code: 'VERSION_INCOMPATIBLE',
    });
  });

  it('maps 503 to PROVIDER_UNHEALTHY', async () => {
    const provider = providerFor(() => jsonResponse({}, 503));
    await expect(provider.generate(request(), new AbortController().signal)).rejects.toMatchObject({
      code: 'PROVIDER_UNHEALTHY',
    });
  });

  it('maps an aborted request to EXECUTION_TIMEOUT', async () => {
    const controller = new AbortController();
    const { fetch } = fakeFetch(async () => {
      controller.abort();
      throw new DOMException('aborted', 'AbortError');
    });
    const provider = new OpenAiCompatProvider({
      slug: 'test',
      baseUrl: 'https://api.example.invalid/v1',
      apiKey: 'x'.repeat(20),
      profile: PROFILE,
      fetchImpl: fetch,
    });
    await expect(provider.generate(request(), controller.signal)).rejects.toMatchObject({
      code: 'EXECUTION_TIMEOUT',
    });
  });
});

describe('OpenAiCompatProvider — health and pricing', () => {
  it('reports healthy on a 200 from /models without spending tokens', async () => {
    const { fetch, captured } = fakeFetch(() => jsonResponse({ data: [] }));
    const provider = new OpenAiCompatProvider({
      slug: 'test',
      baseUrl: 'https://api.example.invalid/v1',
      apiKey: 'x'.repeat(20),
      profile: PROFILE,
      fetchImpl: fetch,
    });
    const health = await provider.health();
    expect(health.state).toBe('healthy');
    expect(captured[0]!.url).toBe('https://api.example.invalid/v1/models');
  });

  it('reports unhealthy when the credential is rejected', async () => {
    const { fetch } = fakeFetch(() => jsonResponse({}, 401));
    const provider = new OpenAiCompatProvider({
      slug: 'test',
      baseUrl: 'https://api.example.invalid/v1',
      apiKey: 'x'.repeat(20),
      profile: PROFILE,
      fetchImpl: fetch,
    });
    expect((await provider.health()).state).toBe('unhealthy');
  });

  it('computes actual cost from usage', () => {
    const provider = new OpenAiCompatProvider({
      slug: 'test',
      baseUrl: 'https://api.example.invalid/v1',
      apiKey: 'x'.repeat(20),
      profile: PROFILE,
      fetchImpl: fakeFetch(() => jsonResponse(OK_BODY)).fetch,
    });
    // 1000 input at 10/1k + 500 output at 20/1k = 10 + 10 = 20
    expect(provider.costFor({ inputTokens: 1000, outputTokens: 500 }, 'chat-standard')).toBe(20);
  });

  it('returns null cost when pricing is unknown', () => {
    const provider = new OpenAiCompatProvider({
      slug: 'test',
      baseUrl: 'https://api.example.invalid/v1',
      apiKey: 'x'.repeat(20),
      profile: { ...PROFILE, pricePer1kInput: null, pricePer1kOutput: null },
      fetchImpl: fakeFetch(() => jsonResponse(OK_BODY)).fetch,
    });
    expect(provider.costFor({ inputTokens: 10, outputTokens: 10 }, 'chat-standard')).toBeNull();
    expect(provider.estimateCost(request())).toBeNull();
  });

  it('refuses to construct without a credential (§32.2)', () => {
    expect(
      () =>
        new OpenAiCompatProvider({
          slug: 'test',
          baseUrl: 'https://api.example.invalid/v1',
          apiKey: '   ',
          profile: PROFILE,
        }),
    ).toThrow(/no credential/);
  });

  it('reports unknown capabilities for an unknown model', () => {
    const provider = new OpenAiCompatProvider({
      slug: 'test',
      baseUrl: 'https://api.example.invalid/v1',
      apiKey: 'x'.repeat(20),
      profile: PROFILE,
      fetchImpl: fakeFetch(() => jsonResponse(OK_BODY)).fetch,
    });
    expect(provider.getCapabilities('nonexistent').structuredOutput).toBe(false);
    expect(provider.getCapabilities('chat-standard').structuredOutput).toBe(true);
  });
});
