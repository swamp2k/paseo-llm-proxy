import { createPaseoClient, type PaseoClientConfig } from '@getpaseo/client';
import type { ProxyConfig } from './config.js';

export interface PaseoAgentHandleLike {
  readonly id: string;
  readonly workspaceId: string | null;
  waitForFinish(timeoutMs?: number): Promise<{
    status: 'idle' | 'permission' | 'error' | 'timeout';
    lastMessage?: string | null;
    error?: string | null;
  }>;
  timeline?: {
    refetch(options?: { direction?: 'tail' | 'before' | 'after'; limit?: number }): Promise<{
      entries?: Array<{ item?: { type?: string; text?: string } }>;
    }>;
  };
  archive(): Promise<unknown>;
}

export interface PaseoClientLike {
  connect(): Promise<void>;
  close(): Promise<void>;
  providers: {
    listAvailable(): Promise<{
      providers: Array<{ provider: string; available: boolean }>;
    }>;
    listModels(provider: string): Promise<{
      models?: Array<{ id: string; isDefault?: boolean; isSelectable?: boolean }>;
    }>;
  };
  agents: {
    create(options: {
      config: {
        provider: string;
        thinkingOptionId?: string;
      };
      cwd: string;
      title?: string;
      prompt?: string;
      images?: Array<{ data: string; mimeType: string }>;
      background?: boolean;
      labels?: Record<string, string>;
    }): Promise<PaseoAgentHandleLike>;
  };
  workspaces: {
    archive(workspaceId: string): Promise<unknown>;
  };
}

export type PaseoClientFactory = (config: PaseoClientConfig) => PaseoClientLike;

export const defaultPaseoClientFactory: PaseoClientFactory = (config) =>
  createPaseoClient(config) as unknown as PaseoClientLike;

const KNOWN_PASEO_PROVIDERS = new Set(['antigravity', 'claude', 'codex', 'opencode', 'gemini']);

/**
 * Normalize a Paseo daemon host/URL into a WebSocket endpoint ending with `/ws`.
 */
export function normalizePaseoWsUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';

  let url: string;
  if (/^wss?:\/\//i.test(trimmed)) {
    url = trimmed;
  } else if (/^https:\/\//i.test(trimmed)) {
    url = trimmed.replace(/^https:\/\//i, 'wss://');
  } else if (/^http:\/\//i.test(trimmed)) {
    url = trimmed.replace(/^http:\/\//i, 'ws://');
  } else {
    url = `ws://${trimmed}`;
  }

  return /\/ws$/i.test(url) ? url : `${url}/ws`;
}

/**
 * Map a requested OpenAI/Anthropic/Paseo model name to a Paseo `provider` or `provider/model`.
 */
export function mapRequestedModel(requested: string | undefined, config: ProxyConfig): string {
  const raw = requested?.trim() ?? '';
  if (!raw) return config.defaultPaseoModel;

  // Explicit alias in MODEL_ALIASES wins first
  if (config.modelAliases[raw]) {
    return config.modelAliases[raw]!;
  }

  // Direct Paseo syntax: "provider/model" (e.g. "claude/sonnet", "antigravity/gemini-4-neon")
  if (raw.includes('/')) {
    return raw;
  }

  // Bare Paseo provider name (e.g. "antigravity", "claude", "codex")
  if (KNOWN_PASEO_PROVIDERS.has(raw.toLowerCase())) {
    return raw.toLowerCase();
  }

  // Otherwise fall back to configured default Paseo model
  return config.defaultPaseoModel;
}

async function resolvePaseoProviderModel(client: PaseoClientLike, rawProviderModel: string): Promise<string> {
  const trimmed = rawProviderModel.trim();
  if (trimmed.includes('/')) return trimmed;

  const { models } = await client.providers.listModels(trimmed);
  const chosen =
    models?.find((m) => m.isDefault && m.isSelectable !== false) ??
    models?.find((m) => m.isSelectable !== false) ??
    models?.[0];

  if (!chosen?.id) {
    throw new Error(
      `Could not resolve a default model for Paseo provider "${trimmed}". Set DEFAULT_PASEO_MODEL to "provider/model".`,
    );
  }
  return `${trimmed}/${chosen.id}`;
}

export interface PaseoCompletionRequest {
  prompt: string;
  images?: Array<{ data: string; mimeType: string }>;
  requestedModel?: string;
  appName: string;
  timeoutMs?: number;
}

export interface PaseoCompletionResult {
  text: string;
  resolvedModel: string;
  durationMs: number;
}

export class PaseoBridge {
  private healthCache: { checkedAt: number; ok: boolean; providers: string[]; error?: string } | null = null;

  constructor(
    private readonly config: ProxyConfig,
    private readonly clientFactory: PaseoClientFactory = defaultPaseoClientFactory,
  ) {}

  private createClient(connectTimeoutMs = 10_000): PaseoClientLike {
    const wsUrl = normalizePaseoWsUrl(this.config.paseoHost);
    if (!wsUrl) {
      throw new Error('PASEO_HOST is not configured');
    }
    return this.clientFactory({
      url: wsUrl,
      ...(this.config.paseoPassword ? { password: this.config.paseoPassword } : {}),
      connectTimeoutMs,
      reconnect: { enabled: false },
    });
  }

  async checkHealth(force = false): Promise<{ ok: boolean; providers: string[]; error?: string }> {
    const now = Date.now();
    if (!force && this.healthCache && now - this.healthCache.checkedAt < 5_000) {
      return {
        ok: this.healthCache.ok,
        providers: this.healthCache.providers,
        error: this.healthCache.error,
      };
    }

    const client = this.createClient(4_000);
    try {
      await client.connect();
      const data = await client.providers.listAvailable();
      const providers = (data.providers ?? [])
        .filter((p) => p.available)
        .map((p) => p.provider);
      this.healthCache = { checkedAt: now, ok: true, providers };
      return { ok: true, providers };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.healthCache = { checkedAt: now, ok: false, providers: [], error };
      return { ok: false, providers: [], error };
    } finally {
      try {
        await client.close();
      } catch {
        // best-effort cleanup
      }
    }
  }

  async listModels(): Promise<Array<{ id: string; provider: string }>> {
    const client = this.createClient(6_000);
    try {
      await client.connect();
      const data = await client.providers.listAvailable();
      const available = (data.providers ?? []).filter((p) => p.available).map((p) => p.provider);
      const out: Array<{ id: string; provider: string }> = [];

      for (const provider of available) {
        out.push({ id: provider, provider });
        try {
          const { models } = await client.providers.listModels(provider);
          for (const m of models ?? []) {
            if (m.isSelectable !== false && m.id) {
              out.push({ id: `${provider}/${m.id}`, provider });
            }
          }
        } catch {
          // Some providers may not enumerate models
        }
      }

      // Include configured aliases so clients see them in /v1/models
      for (const alias of Object.keys(this.config.modelAliases)) {
        out.push({ id: alias, provider: 'alias' });
      }
      return out;
    } finally {
      try {
        await client.close();
      } catch {
        // best-effort cleanup
      }
    }
  }

  async complete(req: PaseoCompletionRequest): Promise<PaseoCompletionResult> {
    const startedAt = Date.now();
    const mappedModel = mapRequestedModel(req.requestedModel, this.config);
    const timeoutMs = req.timeoutMs ?? this.config.requestTimeoutMs;
    const client = this.createClient(10_000);
    let agent: PaseoAgentHandleLike | null = null;

    try {
      await client.connect();
      const resolvedModel = await resolvePaseoProviderModel(client, mappedModel);
      const useLowThinking = resolvedModel.startsWith('antigravity/');

      agent = await client.agents.create({
        config: {
          provider: resolvedModel,
          ...(useLowThinking ? { thinkingOptionId: 'low' } : {}),
        },
        cwd: '/tmp',
        title: `Proxy (${req.appName})`,
        prompt: req.prompt,
        ...(req.images && req.images.length > 0 ? { images: req.images } : {}),
        background: true,
        labels: { 'paseo-llm-proxy.app': req.appName },
      });

      const result = await agent.waitForFinish(timeoutMs);
      if (result.status !== 'idle') {
        throw new Error(
          `Paseo agent finished with status "${result.status}"${result.error ? `: ${result.error}` : ''}`,
        );
      }

      let lastText = result.lastMessage?.trim() ?? '';
      if (!lastText && agent.timeline) {
        const timeline = await agent.timeline.refetch({ direction: 'tail', limit: 50 });
        const entries = timeline.entries ?? [];
        for (let i = entries.length - 1; i >= 0; i -= 1) {
          const item = entries[i]?.item;
          if (item?.type === 'assistant_message' && typeof item.text === 'string' && item.text.trim()) {
            lastText = item.text.trim();
            break;
          }
        }
      }

      if (!lastText) {
        throw new Error('Paseo agent returned no assistant_message text');
      }

      return {
        text: lastText,
        resolvedModel,
        durationMs: Date.now() - startedAt,
      };
    } finally {
      if (agent) {
        try {
          await agent.archive();
        } catch {
          // best-effort cleanup
        }
        if (agent.workspaceId) {
          try {
            await client.workspaces.archive(agent.workspaceId);
          } catch {
            // best-effort cleanup
          }
        }
      }
      try {
        await client.close();
      } catch {
        // best-effort cleanup
      }
    }
  }
}
