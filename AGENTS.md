# paseo-llm-proxy — Agent Guide

## Stack
- Node 22 + TypeScript (`NodeNext`, strict) + Fastify 5 + `@getpaseo/client`
- Tests: Vitest (`npm test`)

## Commands
- `npm run typecheck` — TypeScript check
- `npm test` — Run unit & integration suite
- `npm run build` — Compile `src/` -> `dist/`
- `npm run dev` — Run with `tsx watch`

## Layout
- `src/config.ts` — Environment configuration & key/alias parsing
- `src/guardrails.ts` — Timing-safe auth (`Bearer` / `x-api-key`), sliding-window rate limiter, bounded concurrency semaphore
- `src/paseo.ts` — `@getpaseo/client` bridge (silent `background: true` agents in `/tmp` with guaranteed archive cleanup)
- `src/protocol.ts` — OpenAI & Anthropic request normalization, prompt assembly, and JSON tool-call envelope parser
- `src/server.ts` — Fastify routes (`/health`, `/v1/models`, `/v1/chat/completions`, `/v1/messages`)
- `src/index.ts` — Process entrypoint & graceful shutdown
- `tests/proxy.test.ts` — Mocked end-to-end tests
