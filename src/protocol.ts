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

export interface NormalizedImage {
  data: string;
  mimeType: string;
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

const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const MAX_SINGLE_IMAGE_BYTES = 6 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_IMAGES = 4;

interface CollectedImageCandidate {
  token: string;
  data: string;
  mimeType: string;
  approxBytes: number;
}

function estimateBase64Bytes(b64: string): number {
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

class ImageCollector {
  private candidates: CollectedImageCandidate[] = [];

  addBase64(mimeTypeRaw: unknown, dataRaw: unknown): string {
    const mimeType = typeof mimeTypeRaw === 'string' ? mimeTypeRaw.trim().toLowerCase() : '';
    const data = typeof dataRaw === 'string' ? dataRaw.replace(/\s+/g, '') : '';
    if (!ALLOWED_IMAGE_MIMES.has(mimeType) || !data) {
      return '[Unsupported or empty image attachment omitted]';
    }
    const approxBytes = estimateBase64Bytes(data);
    if (approxBytes === 0 || approxBytes > MAX_SINGLE_IMAGE_BYTES) {
      return '[Image attachment omitted: exceeds 6 MB limit]';
    }
    const token = `[[__PASEO_IMG_${this.candidates.length}__]]`;
    this.candidates.push({ token, data, mimeType, approxBytes });
    return token;
  }

  addDataUrl(urlRaw: unknown): string {
    if (typeof urlRaw !== 'string') return '[Invalid image attachment omitted]';
    const trimmed = urlRaw.trim();
    const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(trimmed);
    if (match) {
      return this.addBase64(match[1], match[2]);
    }
    if (/^https?:\/\//i.test(trimmed)) {
      return `[Image URL: ${trimmed}]`;
    }
    return '[Unsupported image attachment omitted]';
  }

  finalize(system: string, messages: NormalizedMessage[]): {
    system: string;
    messages: NormalizedMessage[];
    images: NormalizedImage[];
  } {
    if (this.candidates.length === 0) {
      return { system, messages, images: [] };
    }

    // Keep the most recent images up to MAX_IMAGES and MAX_TOTAL_IMAGE_BYTES
    const keptSet = new Set<string>();
    const keptRev: CollectedImageCandidate[] = [];
    let totalBytes = 0;
    for (let i = this.candidates.length - 1; i >= 0; i -= 1) {
      const c = this.candidates[i]!;
      if (keptRev.length >= MAX_IMAGES) continue;
      if (totalBytes + c.approxBytes > MAX_TOTAL_IMAGE_BYTES) continue;
      totalBytes += c.approxBytes;
      keptSet.add(c.token);
      keptRev.push(c);
    }

    const kept = keptRev.reverse();
    const replacements = new Map<string, string>();
    kept.forEach((c, idx) => {
      replacements.set(c.token, `[Image #${idx + 1} attached below]`);
    });
    for (const c of this.candidates) {
      if (!keptSet.has(c.token)) {
        replacements.set(c.token, '[Earlier image omitted]');
      }
    }

    const replaceTokens = (str: string): string =>
      str.replace(/\[\[__PASEO_IMG_\d+__\]\]/g, (m) => replacements.get(m) ?? '[Earlier image omitted]');

    return {
      system: replaceTokens(system),
      messages: messages.map((m) => ({ ...m, text: replaceTokens(m.text) })),
      images: kept.map(({ data, mimeType }) => ({ data, mimeType })),
    };
  }
}

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function flattenContent(content: unknown, collector?: ImageCollector): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';

  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    if (b.type === 'text' && typeof b.text === 'string') {
      parts.push(b.text);
    } else if (b.type === 'image_url') {
      const imageUrl =
        typeof b.image_url === 'string'
          ? b.image_url
          : (b.image_url as Record<string, unknown> | undefined)?.url;
      parts.push(collector ? collector.addDataUrl(imageUrl) : '[Image attachment omitted]');
    } else if (b.type === 'image') {
      if (collector && b.source && typeof b.source === 'object') {
        const src = b.source as Record<string, unknown>;
        if (src.type === 'base64') {
          parts.push(collector.addBase64(src.media_type, src.data));
        } else if (src.type === 'url' && typeof src.url === 'string') {
          parts.push(collector.addDataUrl(src.url));
        } else {
          parts.push('[Unsupported image attachment omitted]');
        }
      } else if (collector && typeof b.image_url === 'string') {
        parts.push(collector.addDataUrl(b.image_url));
      } else if (collector && typeof b.data === 'string') {
        parts.push(collector.addBase64(b.mimeType ?? b.media_type, b.data));
      } else {
        parts.push('[Image attachment omitted]');
      }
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
  images: NormalizedImage[];
} {
  const rawMessages = Array.isArray(body.messages) ? body.messages : [];
  const systemParts: string[] = [];
  const messages: NormalizedMessage[] = [];
  const collector = new ImageCollector();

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
        text: flattenContent(m.content, collector),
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
      text: flattenContent(m.content, collector),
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
  const finalized = collector.finalize(systemParts.join('\n\n'), messages);

  return { system: finalized.system, messages: finalized.messages, tools, jsonMode, images: finalized.images };
}

/**
 * Normalize Anthropic `/v1/messages` request.
 */
export function normalizeAnthropicRequest(body: Record<string, unknown>): {
  system: string;
  messages: NormalizedMessage[];
  tools: NormalizedTool[];
  jsonMode: boolean;
  images: NormalizedImage[];
} {
  const system = flattenContent(body.system);
  const rawMessages = Array.isArray(body.messages) ? body.messages : [];
  const messages: NormalizedMessage[] = [];
  const collector = new ImageCollector();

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
            typeof b.content === 'string' ? b.content : flattenContent(b.content, collector);
          messages.push({
            role: 'tool',
            toolCallId: typeof b.tool_use_id === 'string' ? b.tool_use_id : 'tool_use',
            text: contentStr,
            isError: Boolean(b.is_error),
          });
        } else if (b.type === 'text' && typeof b.text === 'string') {
          textParts.push(b.text);
        } else if (b.type === 'image') {
          const src = b.source as Record<string, unknown> | undefined;
          if (src && src.type === 'base64') {
            textParts.push(collector.addBase64(src.media_type, src.data));
          } else if (src && src.type === 'url' && typeof src.url === 'string') {
            textParts.push(collector.addDataUrl(src.url));
          } else {
            textParts.push('[Unsupported image attachment omitted]');
          }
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

  const finalized = collector.finalize(system, messages);
  return { system: finalized.system, messages: finalized.messages, tools, jsonMode: false, images: finalized.images };
}

/**
 * Assemble a single stateless prompt for a Paseo background agent.
 */
export function buildPaseoPrompt(params: {
  system: string;
  messages: NormalizedMessage[];
  tools: NormalizedTool[];
  jsonMode: boolean;
  images?: NormalizedImage[];
}): string {
  const { system, messages, tools, jsonMode, images } = params;
  const sections: string[] = [];

  const guardrails = [
    'You are acting as a stateless LLM API backend.',
    'Do NOT invoke any local shell, file, browser, or coding-agent tools.',
    'Respond directly based ONLY on the instructions and conversation below.',
  ];
  if (images && images.length > 0) {
    guardrails.push(
      `Images [Image #1]..[Image #${images.length}] referenced in the conversation are attached directly to this prompt. Inspect them visually to answer or choose the next tool call.`,
    );
  }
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
