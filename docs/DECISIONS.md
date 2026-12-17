# Decisions

## 2026-12-17 — Dual OpenAI + Anthropic endpoints with JSON tool-call emulation
- **Context**: Target apps (`pcwatch`, `unraidwatch`, `PCDoctor`) call a mix of OpenAI `/v1/chat/completions` and Anthropic `/v1/messages`, and `pcwatch` + `unraidwatch` detective + `PCDoctor` use tool calling (`run_command`, etc.).
- **Why**: Supporting both API shapes and emulating `tools` via a structured JSON output envelope lets existing apps point at the proxy with minimal or zero code changes, while keeping Paseo background agents strictly stateless (`Do NOT invoke local tools`).
- **Trade-offs / Gotchas**:
  - Vision/image attachments (used by `PCDoctor` screen frames) are currently replaced with a text placeholder because `@getpaseo/client` background prompts are text-only here.
  - Ephemeral Paseo agents have higher cold-start latency than raw HTTP APIs; the semaphore fails fast with `503` on queue timeout so Cloudflare Workers can fall back to paid API keys cleanly.
