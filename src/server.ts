import { randomUUID } from 'node:crypto';
import cors from '@fastify/cors';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { ProxyConfig } from './config.js';
import {
  authenticateRequest,
  ConcurrencySemaphore,
  SlidingWindowRateLimiter,
} from './guardrails.js';
import { PaseoBridge } from './paseo.js';
import {
  buildPaseoPrompt,
  estimateTokens,
  normalizeAnthropicRequest,
  normalizeOpenAiRequest,
  parseToolEnvelope,
} from './protocol.js';

declare module 'fastify' {
  interface FastifyRequest {
    appName?: string;
  }
}

export interface ProxyServerOptions {
  config: ProxyConfig;
  bridge?: PaseoBridge;
  logger?: boolean;
}

export async function createProxyServer(options: ProxyServerOptions): Promise<FastifyInstance> {
  const { config } = options;
  const bridge = options.bridge ?? new PaseoBridge(config);
  const semaphore = new ConcurrencySemaphore(config.maxConcurrent, config.queueTimeoutMs);
  const rateLimiter = new SlidingWindowRateLimiter(config.rateLimitRpm);

  const app = Fastify({
    logger: options.logger ?? true,
    bodyLimit: 20 * 1024 * 1024, // 20 MB for large log dumps & inline base64 screenshots
  });

  await app.register(cors, { origin: true });

  // Unauthenticated health probe (used by Docker HEALTHCHECK & Cloudflare fallback checks)
  app.get('/health', async (_req, reply) => {
    const health = await bridge.checkHealth();
    const status = health.ok ? 200 : 503;
    return reply.code(status).send({
      ok: health.ok,
      paseo: health,
      defaultModel: config.defaultPaseoModel,
      capabilities: { vision: true },
      concurrency: semaphore.stats,
    });
  });

  // Auth + rate-limit hook for all /v1/* routes
  const requireAuthAndLimit = async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = authenticateRequest(
      req.headers as Record<string, string | string[] | undefined>,
      config.apiKeys,
      config.allowUnauthenticated,
    );
    if (!auth.ok) {
      return reply.code(401).send({
        error: { message: 'Invalid or missing API key', type: 'authentication_error' },
      });
    }
    req.appName = auth.appName ?? 'default';

    const limit = rateLimiter.check(req.appName);
    if (!limit.allowed) {
      return reply
        .code(429)
        .header('Retry-After', String(limit.retryAfterSeconds))
        .send({
          error: {
            message: `Rate limit exceeded (${config.rateLimitRpm} req/min for "${req.appName}")`,
            type: 'rate_limit_error',
          },
        });
    }
  };

  // OpenAI-compatible GET /v1/models
  app.get('/v1/models', { preHandler: requireAuthAndLimit }, async (_req, reply) => {
    try {
      const models = await bridge.listModels();
      const now = Math.floor(Date.now() / 1000);
      return reply.send({
        object: 'list',
        data: models.map((m) => ({
          id: m.id,
          object: 'model',
          created: now,
          owned_by: `paseo:${m.provider}`,
        })),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.code(503).send({
        error: { message: `Paseo daemon unreachable: ${message}`, type: 'service_unavailable' },
      });
    }
  });

  // OpenAI-compatible POST /v1/chat/completions
  app.post('/v1/chat/completions', { preHandler: requireAuthAndLimit }, async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const requestedModel = typeof body.model === 'string' ? body.model : undefined;
    const stream = body.stream === true;
    const appName = req.appName ?? 'default';

    const normalized = normalizeOpenAiRequest(body);
    if (normalized.messages.length === 0) {
      return reply.code(400).send({
        error: { message: 'messages array is required and must not be empty', type: 'invalid_request_error' },
      });
    }

    const prompt = buildPaseoPrompt(normalized);

    let release: (() => void) | null = null;
    try {
      release = await semaphore.acquire();
    } catch (err) {
      return reply.code(503).send({
        error: {
          message: err instanceof Error ? err.message : 'Proxy busy',
          type: 'service_unavailable',
        },
      });
    }

    try {
      const result = await bridge.complete({
        prompt,
        images: normalized.images,
        requestedModel,
        appName,
      });

      const parsed = parseToolEnvelope(result.text, normalized.tools.length > 0);
      const id = `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 24)}`;
      const created = Math.floor(Date.now() / 1000);
      const promptTokens = estimateTokens(prompt);
      const completionTokens = estimateTokens(result.text);
      const finishReason = parsed.toolCalls.length > 0 ? 'tool_calls' : 'stop';

      const openAiToolCalls = parsed.toolCalls.map((tc) => ({
        id: tc.id,
        type: 'function' as const,
        function: {
          name: tc.name,
          arguments: JSON.stringify(tc.arguments),
        },
      }));

      reply
        .header('X-Paseo-Resolved-Model', result.resolvedModel)
        .header('X-Paseo-Duration-Ms', String(result.durationMs));
      if (normalized.images.length > 0) {
        reply.header('X-Paseo-Vision', '1');
      }

      if (stream) {
        reply
          .header('Content-Type', 'text/event-stream; charset=utf-8')
          .header('Cache-Control', 'no-cache')
          .header('Connection', 'keep-alive');

        const chunks: string[] = [];
        const firstDelta: Record<string, unknown> = { role: 'assistant' };
        if (parsed.text) firstDelta.content = parsed.text;
        if (openAiToolCalls.length > 0) {
          firstDelta.tool_calls = openAiToolCalls.map((tc, index) => ({ index, ...tc }));
        }

        chunks.push(
          `data: ${JSON.stringify({
            id,
            object: 'chat.completion.chunk',
            created,
            model: result.resolvedModel,
            choices: [{ index: 0, delta: firstDelta, finish_reason: null }],
          })}\n\n`,
        );
        chunks.push(
          `data: ${JSON.stringify({
            id,
            object: 'chat.completion.chunk',
            created,
            model: result.resolvedModel,
            choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
          })}\n\n`,
        );
        chunks.push('data: [DONE]\n\n');
        return reply.send(chunks.join(''));
      }

      return reply.send({
        id,
        object: 'chat.completion',
        created,
        model: result.resolvedModel,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: parsed.text || (openAiToolCalls.length > 0 ? null : ''),
              ...(openAiToolCalls.length > 0 ? { tool_calls: openAiToolCalls } : {}),
            },
            finish_reason: finishReason,
          },
        ],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      req.log.error({ err, appName }, 'Paseo completion failed');
      return reply.code(502).send({
        error: { message: `Paseo upstream error: ${message}`, type: 'upstream_error' },
      });
    } finally {
      release?.();
    }
  });

  // Anthropic-compatible POST /v1/messages
  app.post('/v1/messages', { preHandler: requireAuthAndLimit }, async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const requestedModel = typeof body.model === 'string' ? body.model : undefined;
    const appName = req.appName ?? 'default';

    const normalized = normalizeAnthropicRequest(body);
    if (normalized.messages.length === 0) {
      return reply.code(400).send({
        type: 'error',
        error: { type: 'invalid_request_error', message: 'messages array is required and must not be empty' },
      });
    }

    const prompt = buildPaseoPrompt(normalized);

    let release: (() => void) | null = null;
    try {
      release = await semaphore.acquire();
    } catch (err) {
      return reply.code(503).send({
        type: 'error',
        error: {
          type: 'overloaded_error',
          message: err instanceof Error ? err.message : 'Proxy busy',
        },
      });
    }

    try {
      const result = await bridge.complete({
        prompt,
        images: normalized.images,
        requestedModel,
        appName,
      });

      const parsed = parseToolEnvelope(result.text, normalized.tools.length > 0);
      const content: Array<Record<string, unknown>> = [];
      if (parsed.text) {
        content.push({ type: 'text', text: parsed.text });
      }
      for (const tc of parsed.toolCalls) {
        content.push({
          type: 'tool_use',
          id: tc.id.replace(/^call_/, 'toolu_'),
          name: tc.name,
          input: tc.arguments,
        });
      }
      if (content.length === 0) {
        content.push({ type: 'text', text: '' });
      }

      const stopReason = parsed.toolCalls.length > 0 ? 'tool_use' : 'end_turn';

      reply
        .header('X-Paseo-Resolved-Model', result.resolvedModel)
        .header('X-Paseo-Duration-Ms', String(result.durationMs));
      if (normalized.images.length > 0) {
        reply.header('X-Paseo-Vision', '1');
      }

      return reply.send({
        id: `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
        type: 'message',
        role: 'assistant',
        model: result.resolvedModel,
        content,
        stop_reason: stopReason,
        stop_sequence: null,
        usage: {
          input_tokens: estimateTokens(prompt),
          output_tokens: estimateTokens(result.text),
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      req.log.error({ err, appName }, 'Paseo Anthropic completion failed');
      return reply.code(502).send({
        type: 'error',
        error: { type: 'api_error', message: `Paseo upstream error: ${message}` },
      });
    } finally {
      release?.();
    }
  });

  return app;
}
