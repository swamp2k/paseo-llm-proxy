import { randomUUID } from 'node:crypto';

export interface NormalizedTool {
  name: string;
  description?: string;
  parameters?: unknown;
}

export interface NormalizedToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface NormalizedMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  text: string;
  toolCalls?: NormalizedToolCall[];
  toolCallId?: string;
  isError?: boolean;
}

export interface ParsedModelOutput {
  text: string;
  toolCalls: NormalizedToolCall[];
}

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function flattenContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';

  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    if (b.type === 'text' && typeof b.text === 'string') {
      parts.push(b.text);
    } else if (b.type === 'image_url' || b.type === 'image') {
      parts.push('[Image attachment omitted by text-only Paseo proxy]');
    }
  }
  return parts.join('\n').trim();
}

/**
 * Normalize OpenAI `/v1/chat/completions` messages + tools.
 */
export function normalizeOpenAiRequest(body: Record<string, unknown>): {
  system: string;
  messages: NormalizedMessage[];
  tools: NormalizedTool[];
  jsonMode: boolean;
} {
  const rawMessages = Array.isArray(body.messages) ? body.messages : [];
  const systemParts: string[] = [];
  const messages: NormalizedMessage[] = [];

  for (const raw of rawMessages) {
    if (!raw || typeof raw !== 'object') continue;
    const m = raw as Record<string, unknown>;
    const role = String(m.role ?? 'user');

    if (role === 'system' || role === 'developer') {
      const text = flattenContent(m.content);
      if (text) systemParts.push(text);
      continue;
    }

    if (role === 'tool') {
      messages.push({
        role: 'tool',
        toolCallId: typeof m.tool_call_id === 'string' ? m.tool_call_id : 'tool_call',
        text: flattenContent(m.content),
      });
      continue;
    }

    if (role === 'assistant') {
      const toolCalls: NormalizedToolCall[] = [];
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          if (!tc || typeof tc !== 'object') continue;
          const call = tc as Record<string, unknown>;
          const fn = (call.function ?? {}) as Record<string, unknown>;
          let parsedArgs: Record<string, unknown> = {};
          if (typeof fn.arguments === 'string') {
            try {
              parsedArgs = JSON.parse(fn.arguments) as Record<string, unknown>;
            } catch {
              parsedArgs = { raw: fn.arguments };
            }
          } else if (fn.arguments && typeof fn.arguments === 'object') {
            parsedArgs = fn.arguments as Record<string, unknown>;
          }
          if (typeof fn.name === 'string') {
            toolCalls.push({
              id: typeof call.id === 'string' ? call.id : `call_${randomUUID().slice(0, 12)}`,
              name: fn.name,
              arguments: parsedArgs,
            });
          }
        }
      }
      messages.push({
        role: 'assistant',
        text: flattenContent(m.content),
        ...(toolCalls.length ? { toolCalls } : {}),
      });
      continue;
    }

    messages.push({
      role: 'user',
      text: flattenContent(m.content),
    });
  }

  const tools: NormalizedTool[] = [];
  if (Array.isArray(body.tools)) {
    for (const rawTool of body.tools) {
      if (!rawTool || typeof rawTool !== 'object') continue;
      const t = rawTool as Record<string, unknown>;
      if (t.type === 'function' && t.function && typeof t.function === 'object') {
        const fn = t.function as Record<string, unknown>;
        if (typeof fn.name === 'string') {
          tools.push({
            name: fn.name,
            description: typeof fn.description === 'string' ? fn.description : undefined,
            parameters: fn.parameters,
          });
        }
      }
    }
  }

  const responseFormat = body.response_format as Record<string, unknown> | undefined;
  const jsonMode = responseFormat?.type === 'json_object' || responseFormat?.type === 'json_schema';

  return { system: systemParts.join('\n\n'), messages, tools, jsonMode };
}

/**
 * Normalize Anthropic `/v1/messages` request.
 */
export function normalizeAnthropicRequest(body: Record<string, unknown>): {
  system: string;
  messages: NormalizedMessage[];
  tools: NormalizedTool[];
  jsonMode: boolean;
} {
  const system = flattenContent(body.system);
  const rawMessages = Array.isArray(body.messages) ? body.messages : [];
  const messages: NormalizedMessage[] = [];

  for (const raw of rawMessages) {
    if (!raw || typeof raw !== 'object') continue;
    const m = raw as Record<string, unknown>;
    const role = m.role === 'assistant' ? 'assistant' : 'user';

    if (typeof m.content === 'string') {
      messages.push({ role, text: m.content });
      continue;
    }

    if (!Array.isArray(m.content)) continue;

    if (role === 'user') {
      const textParts: string[] = [];
      for (const block of m.content) {
        if (!block || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
        if (b.type === 'tool_result') {
          const contentStr =
            typeof b.content === 'string' ? b.content : flattenContent(b.content);
          messages.push({
            role: 'tool',
            toolCallId: typeof b.tool_use_id === 'string' ? b.tool_use_id : 'tool_use',
            text: contentStr,
            isError: Boolean(b.is_error),
          });
        } else if (b.type === 'text' && typeof b.text === 'string') {
          textParts.push(b.text);
        } else if (b.type === 'image') {
          textParts.push('[Image attachment omitted by text-only Paseo proxy]');
        }
      }
      if (textParts.length) {
        messages.push({ role: 'user', text: textParts.join('\n').trim() });
      }
    } else {
      const textParts: string[] = [];
      const toolCalls: NormalizedToolCall[] = [];
      for (const block of m.content) {
        if (!block || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
        if (b.type === 'text' && typeof b.text === 'string') {
          textParts.push(b.text);
        } else if (b.type === 'tool_use' && typeof b.name === 'string') {
          toolCalls.push({
            id: typeof b.id === 'string' ? b.id : `toolu_${randomUUID().slice(0, 12)}`,
            name: b.name,
            arguments: (b.input && typeof b.input === 'object' ? b.input : {}) as Record<string, unknown>,
          });
        }
      }
      messages.push({
        role: 'assistant',
        text: textParts.join('\n').trim(),
        ...(toolCalls.length ? { toolCalls } : {}),
      });
    }
  }

  const tools: NormalizedTool[] = [];
  if (Array.isArray(body.tools)) {
    for (const rawTool of body.tools) {
      if (!rawTool || typeof rawTool !== 'object') continue;
      const t = rawTool as Record<string, unknown>;
      if (typeof t.name === 'string') {
        tools.push({
          name: t.name,
          description: typeof t.description === 'string' ? t.description : undefined,
          parameters: t.input_schema,
        });
      }
    }
  }

  return { system, messages, tools, jsonMode: false };
}

/**
 * Assemble a single stateless prompt for a Paseo background agent.
 */
export function buildPaseoPrompt(params: {
  system: string;
  messages: NormalizedMessage[];
  tools: NormalizedTool[];
  jsonMode: boolean;
}): string {
  const { system, messages, tools, jsonMode } = params;
  const sections: string[] = [];

  const guardrails = [
    'You are acting as a stateless LLM API backend.',
    'Do NOT invoke any local shell, file, browser, or coding-agent tools.',
    'Respond directly based ONLY on the instructions and conversation below.',
  ];
  if (jsonMode && tools.length === 0) {
    guardrails.push('Reply ONLY with a valid JSON object (no markdown fences or surrounding commentary).');
  }

  sections.push(`RUNTIME RULES:\n${guardrails.join('\n')}`);

  if (system.trim()) {
    sections.push(`SYSTEM INSTRUCTIONS:\n${system.trim()}`);
  }

  if (tools.length > 0) {
    const toolSpecs = tools
      .map((t) =>
        JSON.stringify(
          {
            name: t.name,
            ...(t.description ? { description: t.description } : {}),
            ...(t.parameters ? { parameters: t.parameters } : {}),
          },
          null,
          2,
        ),
      )
      .join('\n\n');

    sections.push(
      [
        'AVAILABLE CLIENT TOOLS (do NOT execute these yourself; request them in your JSON reply when needed):',
        toolSpecs,
        '',
        'REQUIRED OUTPUT FORMAT:',
        'Reply ONLY with a single valid JSON object in this exact shape (no markdown fences):',
        '{"text": "<your message to the user, or empty string if only calling a tool>", "tool_calls": [{"name": "<tool_name>", "arguments": { ... }}]}',
        'If no tool is needed, set "tool_calls" to [].',
      ].join('\n'),
    );
  }

  const transcript = messages
    .map((m) => {
      if (m.role === 'user') return `USER:\n${m.text}`;
      if (m.role === 'tool') {
        const tag = m.isError ? 'TOOL_ERROR' : 'TOOL_RESULT';
        return `${tag} (${m.toolCallId ?? 'unknown'}):\n${m.text}`;
      }
      const parts: string[] = [];
      if (m.text) parts.push(m.text);
      if (m.toolCalls?.length) {
        parts.push(
          `Requested tools: ${JSON.stringify(
            m.toolCalls.map((tc) => ({ id: tc.id, name: tc.name, arguments: tc.arguments })),
          )}`,
        );
      }
      return `ASSISTANT:\n${parts.join('\n')}`;
    })
    .join('\n\n');

  sections.push(`CONVERSATION:\n${transcript}`);
  return sections.join('\n\n---\n\n');
}

/**
 * Extract `{ text, toolCalls }` when tool emulation was requested.
 * Gracefully falls back to plain text if the model didn't wrap its reply in JSON.
 */
export function parseToolEnvelope(rawText: string, hasTools: boolean): ParsedModelOutput {
  const trimmed = rawText.trim();
  if (!hasTools) {
    return { text: trimmed, toolCalls: [] };
  }

  const fenced = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(trimmed);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;

  const tryParse = (str: string): Record<string, unknown> | null => {
    try {
      const val = JSON.parse(str);
      return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };

  let obj = tryParse(candidate);
  if (!obj) {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start !== -1 && end > start) {
      obj = tryParse(candidate.slice(start, end + 1));
    }
  }

  if (!obj || (!('text' in obj) && !('tool_calls' in obj))) {
    return { text: trimmed, toolCalls: [] };
  }

  const text = typeof obj.text === 'string' ? obj.text : '';
  const toolCalls: NormalizedToolCall[] = [];

  if (Array.isArray(obj.tool_calls)) {
    for (const tc of obj.tool_calls) {
      if (!tc || typeof tc !== 'object') continue;
      const call = tc as Record<string, unknown>;
      if (typeof call.name !== 'string' || !call.name.trim()) continue;
      const args =
        call.arguments && typeof call.arguments === 'object' && !Array.isArray(call.arguments)
          ? (call.arguments as Record<string, unknown>)
          : {};
      toolCalls.push({
        id: `call_${randomUUID().slice(0, 12)}`,
        name: call.name.trim(),
        arguments: args,
      });
    }
  }

  return { text, toolCalls };
}
