// OpenAI-compatible chat completions over fetch. Also works with other providers
// that speak this protocol (set OPENAI_BASE_URL), including local model servers.

import { postJson } from './anthropic.js';

export class OpenAIModel {
  constructor({ apiKey, model, baseUrl = 'https://api.openai.com/v1', effort }) {
    Object.assign(this, { apiKey, model, baseUrl: (baseUrl || 'https://api.openai.com/v1').replace(/\/$/, '') });
    // Each step is one small decision about one page, so reasoning models are asked to keep it short.
    this.effort = /^(gpt-5|o\d)/.test(model) ? effort || 'low' : effort;
    this.name = `openai/${model}`;
    this.secrets = [apiKey];
  }

  async step({ system, messages, tools, signal, maxOutputTokens }) {
    const body = {
      model: this.model,
      messages: [{ role: 'system', content: system }, ...toOpenAI(messages)],
      tools: tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })),
      tool_choice: 'required',
    };
    if (maxOutputTokens) body.max_completion_tokens = maxOutputTokens;
    if (this.effort) body.reasoning_effort = this.effort;
    const data = await postJson(`${this.baseUrl}/chat/completions`, body, { authorization: `Bearer ${this.apiKey}` }, signal);
    const msg = data.choices?.[0]?.message || {};
    const call = msg.tool_calls?.[0];
    let args = {};
    if (call) {
      try {
        args = JSON.parse(call.function.arguments || '{}');
      } catch {
        args = { _unparsed: String(call.function.arguments).slice(0, 200) };
      }
    }
    return {
      toolCall: call ? { id: call.id, name: call.function.name, args } : null,
      text: msg.content || '',
      usage: { input: data.usage?.prompt_tokens || 0, output: data.usage?.completion_tokens || 0 },
    };
  }
}

function toOpenAI(messages) {
  return messages.map((m) => {
    if (m.role === 'user') return { role: 'user', content: m.content };
    if (m.role === 'tool') return { role: 'tool', tool_call_id: m.id, content: m.content };
    return {
      role: 'assistant',
      content: m.text || null,
      tool_calls: m.toolCall ? [{ id: m.toolCall.id, type: 'function', function: { name: m.toolCall.name, arguments: JSON.stringify(m.toolCall.args) } }] : undefined,
    };
  });
}
