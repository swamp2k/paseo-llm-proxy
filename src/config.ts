export interface ProxyConfig {
  host: string;
  port: number;
  paseoHost: string;
  paseoPassword: string;
  defaultPaseoModel: string;
  modelAliases: Record<string, string>;
  apiKeys: Map<string, string>; // key -> appName
  allowUnauthenticated: boolean;
  maxConcurrent: number;
  queueTimeoutMs: number;
  rateLimitRpm: number;
  requestTimeoutMs: number;
}

function parseIntEnv(raw: string | undefined, fallback: number, min = 1): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

function parseAliases(raw: string | undefined): Record<string, string> {
  if (!raw?.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string' && v.trim()) {
          out[k.trim()] = v.trim();
        }
      }
      return out;
    }
  } catch {
    // Ignore malformed JSON and fall back to empty alias map
  }
  return {};
}

function parseApiKeys(proxyKey: string | undefined, appKeysRaw: string | undefined): Map<string, string> {
  const keys = new Map<string, string>();
  if (proxyKey?.trim()) {
    keys.set(proxyKey.trim(), 'default');
  }
  if (appKeysRaw?.trim()) {
    for (const entry of appKeysRaw.split(',')) {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      const sep = trimmed.indexOf(':');
      if (sep > 0 && sep < trimmed.length - 1) {
        const appName = trimmed.slice(0, sep).trim();
        const secret = trimmed.slice(sep + 1).trim();
        if (appName && secret) {
          keys.set(secret, appName);
        }
      } else {
        keys.set(trimmed, 'app');
      }
    }
  }
  return keys;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ProxyConfig {
  return {
    host: env.HOST?.trim() || '0.0.0.0',
    port: parseIntEnv(env.PORT, 8787, 1),
    paseoHost: env.PASEO_HOST?.trim() || 'http://127.0.0.1:6767',
    paseoPassword: env.PASEO_PASSWORD?.trim() || '',
    defaultPaseoModel: env.DEFAULT_PASEO_MODEL?.trim() || 'antigravity',
    modelAliases: parseAliases(env.MODEL_ALIASES),
    apiKeys: parseApiKeys(env.PROXY_API_KEY, env.APP_API_KEYS),
    allowUnauthenticated: env.ALLOW_UNAUTHENTICATED === 'true',
    maxConcurrent: parseIntEnv(env.MAX_CONCURRENT, 3, 1),
    queueTimeoutMs: parseIntEnv(env.QUEUE_TIMEOUT_MS, 15_000, 100),
    rateLimitRpm: parseIntEnv(env.RATE_LIMIT_RPM, 30, 1),
    requestTimeoutMs: parseIntEnv(env.REQUEST_TIMEOUT_MS, 120_000, 5_000),
  };
}
