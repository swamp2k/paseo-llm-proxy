import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { PaseoBridge, type PaseoClientFactory, type PaseoClientLike } from '../src/paseo.js';
import { createProxyServer } from '../src/server.js';

function makeMockFactory(opts: {
  replyText?: string;
  available?: boolean;
  delayMs?: number;
  onCreate?: (createArgs: unknown) => void;
}) {
  const archiveAgent = vi.fn().mockResolvedValue(undefined);
  const archiveWorkspace = vi.fn().mockResolvedValue(undefined);
  const close = vi.fn().mockResolvedValue(undefined);

  const factory: PaseoClientFactory = (): PaseoClientLike => ({
    connect: vi.fn().mockImplementation(async () => {
      if (opts.available === false) throw new Error('ECONNREFUSED');
    }),
    close,
    providers: {
      listAvailable: vi.fn().mockResolvedValue({
        providers: [
          { provider: 'antigravity', available: true },
          { provider: 'claude', available: true },
        ],
      }),
      listModels: vi.fn().mockImplementation(async (provider: string) => ({
        models:
          provider === 'antigravity'
            ? [{ id: 'gemini-4-neon', isDefault: true, isSelectable: true }]
            : [{ id: 'sonnet', isDefault: true, isSelectable: true }],
      })),
    },
    agents: {
      create: vi.fn().mockImplementation(async (createArgs) => {
        opts.onCreate?.(createArgs);
        return {
          id: 'agent_test_1',
          workspaceId: 'wks_test_1',
          waitForFinish: vi.fn().mockImplementation(async () => {
            if (opts.delayMs) {
              await new Promise((r) => setTimeout(r, opts.delayMs));
            }
            return {
              status: 'idle' as const,
              lastMessage: opts.replyText ?? 'Hello from Paseo!',
            };
          }),
          archive: archiveAgent,
        };
      }),
    },
    workspaces: {
      archive: archiveWorkspace,
    },
  });

  return { factory, archiveAgent, archiveWorkspace, close };
}

function makeTestConfig(overrides: Partial<NodeJS.ProcessEnv> = {}) {
  return loadConfig({
    PASEO_HOST: 'http://192.168.50.50:6767',
    DEFAULT_PASEO_MODEL: 'antigravity',
    MODEL_ALIASES: JSON.stringify({ 'gpt-5': 'claude/sonnet' }),
    PROXY_API_KEY: 'super-secret',
    APP_API_KEYS: 'pcwatch:pcwatch-key,unraidwatch:unraid-key',
    MAX_CONCURRENT: '2',
    QUEUE_TIMEOUT_MS: '150',
    RATE_LIMIT_RPM: '5',
    ...overrides,
  });
}

describe('paseo-llm-proxy', () => {
  it('returns 200 on /health when Paseo is reachable and 503 when down', async () => {
    const config = makeTestConfig();
    const okApp = await createProxyServer({
      config,
      bridge: new PaseoBridge(config, makeMockFactory({ available: true }).factory),
      logger: false,
    });

    const okRes = await okApp.inject({ method: 'GET', url: '/health' });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json()).toMatchObject({
      ok: true,
      paseo: { ok: true, providers: ['antigravity', 'claude'] },
      capabilities: { vision: true },
    });
    await okApp.close();

    const downApp = await createProxyServer({
      config,
      bridge: new PaseoBridge(config, makeMockFactory({ available: false }).factory),
      logger: false,
    });
    const downRes = await downApp.inject({ method: 'GET', url: '/health' });
    expect(downRes.statusCode).toBe(503);
    expect(downRes.json()).toMatchObject({ ok: false, paseo: { ok: false } });
    await downApp.close();
  });

  it('rejects unauthenticated requests to /v1/* and accepts Bearer and x-api-key', async () => {
    const config = makeTestConfig();
    const app = await createProxyServer({
      config,
      bridge: new PaseoBridge(config, makeMockFactory({}).factory),
      logger: false,
    });

    const unauth = await app.inject({ method: 'GET', url: '/v1/models' });
    expect(unauth.statusCode).toBe(401);

    const bearer = await app.inject({
      method: 'GET',
      url: '/v1/models',
      headers: { authorization: 'Bearer pcwatch-key' },
    });
    expect(bearer.statusCode).toBe(200);
    expect(bearer.json().data.map((m: { id: string }) => m.id)).toContain('antigravity/gemini-4-neon');
    expect(bearer.json().data.map((m: { id: string }) => m.id)).toContain('gpt-5');

    const xKey = await app.inject({
      method: 'GET',
      url: '/v1/models',
      headers: { 'x-api-key': 'unraid-key' },
    });
    expect(xKey.statusCode).toBe(200);
    await app.close();
  });

  it('serves OpenAI /v1/chat/completions with model alias and cleans up ephemeral agent', async () => {
    const config = makeTestConfig();
    let capturedCreate: Record<string, unknown> | null = null;
    const mock = makeMockFactory({
      replyText: '{"severity":"ok","summary":"All good","findings":[]}',
      onCreate: (args) => {
        capturedCreate = args as Record<string, unknown>;
      },
    });
    const app = await createProxyServer({
      config,
      bridge: new PaseoBridge(config, mock.factory),
      logger: false,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer unraid-key' },
      payload: {
        model: 'gpt-5',
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: 'Analyze syslog' },
          { role: 'user', content: 'Everything nominal' },
        ],
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.object).toBe('chat.completion');
    expect(body.model).toBe('claude/sonnet');
    expect(body.choices[0].message.content).toBe('{"severity":"ok","summary":"All good","findings":[]}');
    expect(body.choices[0].finish_reason).toBe('stop');
    expect(capturedCreate).toMatchObject({
      background: true,
      cwd: '/tmp',
      labels: { 'paseo-llm-proxy.app': 'unraidwatch' },
    });
    expect(mock.archiveAgent).toHaveBeenCalledTimes(1);
    expect(mock.archiveWorkspace).toHaveBeenCalledWith('wks_test_1');
    await app.close();
  });

  it('emulates OpenAI tool_calls and Anthropic tool_use cleanly', async () => {
    const config = makeTestConfig();
    const mock = makeMockFactory({
      replyText: JSON.stringify({
        text: 'Let me check running processes.',
        tool_calls: [{ name: 'run_command', arguments: { command: 'Get-Process', reason: 'Inspect CPU' } }],
      }),
    });
    const app = await createProxyServer({
      config,
      bridge: new PaseoBridge(config, mock.factory),
      logger: false,
    });

    // OpenAI tool call
    const oaiRes = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer pcwatch-key' },
      payload: {
        model: 'antigravity/gemini-4-neon',
        messages: [{ role: 'user', content: 'Why is CPU at 100%?' }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'run_command',
              description: 'Run a diagnostic command',
              parameters: { type: 'object', properties: { command: { type: 'string' } } },
            },
          },
        ],
      },
    });

    expect(oaiRes.statusCode).toBe(200);
    const oaiBody = oaiRes.json();
    expect(oaiBody.choices[0].finish_reason).toBe('tool_calls');
    expect(oaiBody.choices[0].message.content).toBe('Let me check running processes.');
    expect(oaiBody.choices[0].message.tool_calls[0].function.name).toBe('run_command');
    expect(JSON.parse(oaiBody.choices[0].message.tool_calls[0].function.arguments)).toEqual({
      command: 'Get-Process',
      reason: 'Inspect CPU',
    });

    // Anthropic tool call
    const antRes = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { 'x-api-key': 'pcwatch-key' },
      payload: {
        model: 'claude-sonnet-4-20250514',
        max_tokens: 1024,
        system: 'You are a PC diagnostic assistant',
        messages: [{ role: 'user', content: 'Why is CPU at 100%?' }],
        tools: [
          {
            name: 'run_command',
            description: 'Run a diagnostic command',
            input_schema: { type: 'object', properties: { command: { type: 'string' } } },
          },
        ],
      },
    });

    expect(antRes.statusCode).toBe(200);
    const antBody = antRes.json();
    expect(antBody.type).toBe('message');
    expect(antBody.stop_reason).toBe('tool_use');
    expect(antBody.content).toEqual([
      { type: 'text', text: 'Let me check running processes.' },
      expect.objectContaining({
        type: 'tool_use',
        name: 'run_command',
        input: { command: 'Get-Process', reason: 'Inspect CPU' },
      }),
    ]);
    await app.close();
  });

  it('supports OpenAI SSE streaming mode', async () => {
    const config = makeTestConfig();
    const app = await createProxyServer({
      config,
      bridge: new PaseoBridge(config, makeMockFactory({ replyText: 'Streamed reply' }).factory),
      logger: false,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer super-secret' },
      payload: {
        model: 'antigravity',
        stream: true,
        messages: [{ role: 'user', content: 'Hi' }],
      },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(res.body).toContain('Streamed reply');
    expect(res.body).toContain('data: [DONE]');
    await app.close();
  });

  it('enforces per-app rate limits and concurrency queue timeout', async () => {
    const config = makeTestConfig({ RATE_LIMIT_RPM: '2', MAX_CONCURRENT: '1', QUEUE_TIMEOUT_MS: '100' });
    const app = await createProxyServer({
      config,
      bridge: new PaseoBridge(config, makeMockFactory({ delayMs: 250 }).factory),
      logger: false,
    });

    // Fire 2 concurrent requests with MAX_CONCURRENT=1 and QUEUE_TIMEOUT_MS=100
    const [r1, r2] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        headers: { authorization: 'Bearer pcwatch-key' },
        payload: { messages: [{ role: 'user', content: '1' }] },
      }),
      app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        headers: { authorization: 'Bearer pcwatch-key' },
        payload: { messages: [{ role: 'user', content: '2' }] },
      }),
    ]);
    const codes = [r1.statusCode, r2.statusCode].sort();
    expect(codes).toEqual([200, 503]);

    // 3rd request within the same minute hits RATE_LIMIT_RPM=2 -> 429
    const r3 = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer pcwatch-key' },
      payload: { messages: [{ role: 'user', content: '3' }] },
    });
    expect(r3.statusCode).toBe(429);
    expect(r3.headers['retry-after']).toBeDefined();
    await app.close();
  });

  it('passes Anthropic top-level and nested tool_result base64 images to Paseo and sets X-Paseo-Vision', async () => {
    const config = makeTestConfig();
    const captured: Array<{ prompt?: string; images?: Array<{ data: string; mimeType: string }> }> = [];
    const mock = makeMockFactory({
      replyText: 'I can see element [2] is the Search button.',
      onCreate: (args) => {
        captured.push(args as { prompt?: string; images?: Array<{ data: string; mimeType: string }> });
      },
    });
    const app = await createProxyServer({
      config,
      bridge: new PaseoBridge(config, mock.factory),
      logger: false,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { 'x-api-key': 'pcwatch-key' },
      payload: {
        model: 'antigravity/gemini-4-hydrogen',
        max_tokens: 512,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'UE5HMQ==' } },
              { type: 'text', text: 'Look at this first screenshot' },
            ],
          },
          {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'toolu_b1', name: 'browser_open', input: { url: 'https://example.com' } }],
          },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_b1',
                content: [
                  { type: 'text', text: 'Loaded Example Domain' },
                  { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'SlBFRzI=' } },
                ],
              },
            ],
          },
        ],
      },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['x-paseo-vision']).toBe('1');
    expect(captured[0]?.images).toEqual([
      { data: 'UE5HMQ==', mimeType: 'image/png' },
      { data: 'SlBFRzI=', mimeType: 'image/jpeg' },
    ]);
    expect(captured[0]?.prompt).toContain('[Image #1 attached below]');
    expect(captured[0]?.prompt).toContain('[Image #2 attached below]');
    expect(captured[0]?.prompt).toContain('Images [Image #1]..[Image #2]');
    await app.close();
  });

  it('passes OpenAI data-URL images and caps total attached images at the latest 4', async () => {
    const config = makeTestConfig();
    let captured: { prompt?: string; images?: Array<{ data: string; mimeType: string }> } | undefined;
    const mock = makeMockFactory({
      replyText: 'Saw latest images.',
      onCreate: (args) => {
        captured = args as { prompt?: string; images?: Array<{ data: string; mimeType: string }> };
      },
    });
    const app = await createProxyServer({
      config,
      bridge: new PaseoBridge(config, mock.factory),
      logger: false,
    });

    const parts = [1, 2, 3, 4, 5, 6].map((n) => ({
      type: 'image_url',
      image_url: { url: `data:image/jpeg;base64,${Buffer.from(`img${n}`).toString('base64')}` },
    }));

    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer super-secret' },
      payload: {
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Compare' }, ...parts] }],
      },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['x-paseo-vision']).toBe('1');
    expect(captured?.images).toHaveLength(4);
    expect(captured?.images?.[0]?.data).toBe(Buffer.from('img3').toString('base64'));
    expect(captured?.images?.[3]?.data).toBe(Buffer.from('img6').toString('base64'));
    expect(captured?.prompt).toContain('[Earlier image omitted]');
    expect(captured?.prompt).toContain('[Image #1 attached below]');
    expect(captured?.prompt).toContain('[Image #4 attached below]');
    await app.close();
  });
});
