# paseo-llm-proxy

**paseo-llm-proxy** is a lightweight HTTP gateway that runs on Unraid alongside Paseo and exposes standard **OpenAI** (`/v1/chat/completions`, `/v1/models`) and **Anthropic** (`/v1/messages`) endpoints backed by your Paseo subscription pool.

It lets Cloudflare-hosted apps (like `pcwatch` and `unraidwatch`)—or desktop apps like `PCDoctor`—use your subscription-backed Paseo providers over a **Cloudflare Tunnel**, with automatic fallback to a paid API key whenever Unraid is unreachable.

## How the pieces fit together

```
Cloudflare Worker (pcwatch / unraidwatch)
  │  1. Try https://llm.yourdomain.com (CF Access Service Token + Bearer key)
  │     └─► Cloudflare Tunnel (cloudflared on Unraid)
  │            └─► paseo-llm-proxy (:8787)
  │                   └─► Paseo daemon (:6767, silent background agent + cleanup)
  │
  └─ 2. On network error / 5xx / 429 / timeout -> fall back to paid OpenAI/Anthropic key
```

### Key features
- **Drop-in OpenAI & Anthropic APIs**: `/v1/chat/completions` (JSON + SSE streaming), `/v1/models`, and `/v1/messages`.
- **Tool-calling emulation**: Translates OpenAI `tools` and Anthropic `tools` into a structured JSON envelope so multi-turn tool loops (e.g. `pcwatch`'s `run_command`) work transparently.
- **Silent ephemeral agents**: Spawns `background: true` Paseo agents in `/tmp` and archives both the agent and its workspace immediately after completion (same pattern as FlowTube).
- **Subscription guardrails**: Per-app API keys (`APP_API_KEYS`), sliding-window rate limiting (`RATE_LIMIT_RPM`), and a bounded concurrency semaphore (`MAX_CONCURRENT`) that fails fast with HTTP `503` so callers can trigger their backup API key instead of hanging.
- **Health probe**: `GET /health` returns `200` when Paseo is reachable and `503` when it isn't.

## Quick start (local or Unraid)

1. Copy `.env.example` to `.env` and set `PASEO_HOST`, `PASEO_PASSWORD` (if set), and `PROXY_API_KEY` (or per-app `APP_API_KEYS`).
2. Run locally:
   ```bash
   npm install
   npm run build
   npm start
   ```
   Or with Docker Compose on Unraid:
   ```bash
   docker compose up -d --build
   ```

## Exposing via Cloudflare Tunnel (Zero Trust)

1. In Cloudflare Zero Trust -> **Networks -> Tunnels**, open your existing Unraid `CloudflaredTunnel`.
2. Add a **Public Hostname**:
   - Subdomain/Domain: `llm.yourdomain.com`
   - Service: `http://<UNRAID_LAN_IP>:8787` (or `http://paseo-llm-proxy:8787` if on the same Docker network)
3. Lock it down with **Cloudflare Access** (recommended):
   - Create a **Service Token** (`CF-Access-Client-Id` + `CF-Access-Client-Secret`).
   - Create a Self-Hosted Application for `llm.yourdomain.com` with a **Service Auth** policy allowing only that Service Token.
4. Store `PASEO_PROXY_URL`, `PASEO_PROXY_KEY`, `CF_ACCESS_CLIENT_ID`, and `CF_ACCESS_CLIENT_SECRET` as Cloudflare Worker secrets in `pcwatch` / `unraidwatch`.

## Cloudflare Worker fallback snippet

```ts
export async function fetchWithPaseoFallback(
  path: '/v1/chat/completions' | '/v1/messages',
  body: unknown,
  env: {
    PASEO_PROXY_URL?: string;
    PASEO_PROXY_KEY?: string;
    CF_ACCESS_CLIENT_ID?: string;
    CF_ACCESS_CLIENT_SECRET?: string;
    FALLBACK_API_URL: string;
    FALLBACK_API_KEY: string;
  },
) {
  if (env.PASEO_PROXY_URL && env.PASEO_PROXY_KEY) {
    try {
      const res = await fetch(`${env.PASEO_PROXY_URL}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${env.PASEO_PROXY_KEY}`,
          'x-api-key': env.PASEO_PROXY_KEY,
          ...(env.CF_ACCESS_CLIENT_ID
            ? {
                'CF-Access-Client-Id': env.CF_ACCESS_CLIENT_ID,
                'CF-Access-Client-Secret': env.CF_ACCESS_CLIENT_SECRET ?? '',
              }
            : {}),
        },
        body: JSON.stringify(body),
      });
      if (res.ok) return res;
      // 429 / 502 / 503 -> fall through to paid backup key
    } catch {
      // Unraid unreachable -> fall through to paid backup key
    }
  }

  return fetch(`${env.FALLBACK_API_URL}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${env.FALLBACK_API_KEY}`,
      'x-api-key': env.FALLBACK_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(body),
  });
}
```
