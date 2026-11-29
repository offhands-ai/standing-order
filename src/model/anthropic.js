// Anthropic Messages API over fetch. No SDK, so the request that leaves is exactly what is here.

export class AnthropicModel {
  constructor({ apiKey, model, baseUrl = 'https://api.anthropic.com' }) {
    Object.assign(this, { apiKey, model, baseUrl: baseUrl || 'https://api.anthropic.com' });
    this.name = `anthropic/${model}`;
    this.secrets = [apiKey];
  }

  async step({ system, messages, tools, signal }) {
    const body = {
      model: this.model,
      max_tokens: 1024,
      system,
      tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })),
      tool_choice: { type: 'any' },
      messages: toAnthropic(messages),
    };
    const data = await postJson(`${this.baseUrl}/v1/messages`, body, { 'x-api-key': this.apiKey, 'anthropic-version': '2023-06-01' }, signal);
    const use = (data.content || []).find((b) => b.type === 'tool_use');
    const text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
    return {
      toolCall: use ? { id: use.id, name: use.name, args: use.input || {} } : null,
      text,
      usage: { input: data.usage?.input_tokens || 0, output: data.usage?.output_tokens || 0 },
    };
  }
}

function toAnthropic(messages) {
  const out = [];
  const push = (role, block) => {
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(block);
    else out.push({ role, content: [block] });
  };
  for (const m of messages) {
    if (m.role === 'user') push('user', { type: 'text', text: m.content });
    else if (m.role === 'assistant') {
      if (m.text) push('assistant', { type: 'text', text: m.text });
      if (m.toolCall) push('assistant', { type: 'tool_use', id: m.toolCall.id, name: m.toolCall.name, input: m.toolCall.args });
    } else if (m.role === 'tool') push('user', { type: 'tool_result', tool_use_id: m.id, content: m.content });
  }
  return out;
}

/** POST with retries on rate limits and server errors. Model calls change nothing, so retrying them is safe. */
export async function postJson(url, body, headers, signal, { retries = 4 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal?.aborted) throw signal.reason;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(90_000)]) : AbortSignal.timeout(90_000),
      });
      if (res.ok) return await res.json();
      const text = (await res.text()).slice(0, 400);
      lastErr = new Error(`model API returned ${res.status}: ${text}`);
      if (res.status !== 429 && res.status < 500) throw Object.assign(lastErr, { fatal: true });
    } catch (err) {
      if (signal?.aborted) throw signal.reason;
      if (err.fatal) throw err;
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, Math.min(15000, 1000 * 2 ** attempt)));
  }
  throw lastErr;
}
