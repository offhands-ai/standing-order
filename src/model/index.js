// Model adapters share one small interface:
//   step({ system, messages, tools, signal, hint }) -> { toolCall: {name, args} | null, text, usage: {input, output} }
// `messages` is a neutral transcript:
//   { role: 'user', content }
//   { role: 'assistant', toolCall: { id, name, args }, text }
//   { role: 'tool', id, content }

import { AnthropicModel } from './anthropic.js';
import { OpenAIModel } from './openai.js';
import { RulesModel } from './rules.js';

/** Rough list prices in USD per million tokens, only used for the running cost display. */
const PRICES = [
  [/haiku/i, 1, 5],
  [/sonnet/i, 3, 15],
  [/opus|fable/i, 5, 25],
  [/gpt-.*mini|flash/i, 0.3, 1.5],
  [/gpt|gemini.*pro/i, 2.5, 10],
];

export function priceFor(modelName, env = process.env) {
  if (env.MODEL_PRICE_IN && env.MODEL_PRICE_OUT) return { input: Number(env.MODEL_PRICE_IN), output: Number(env.MODEL_PRICE_OUT) };
  for (const [re, input, output] of PRICES) if (re.test(modelName)) return { input, output };
  return { input: 0, output: 0 };
}

export function createModel(env = process.env) {
  const provider = (env.MODEL_PROVIDER || (env.ANTHROPIC_API_KEY ? 'anthropic' : env.OPENAI_API_KEY ? 'openai' : 'rules')).toLowerCase();
  if (provider === 'anthropic') {
    if (!env.ANTHROPIC_API_KEY) throw new Error('MODEL_PROVIDER=anthropic needs ANTHROPIC_API_KEY in .env');
    return new AnthropicModel({ apiKey: env.ANTHROPIC_API_KEY, model: env.MODEL_NAME || 'claude-haiku-4-5-20251001', baseUrl: env.ANTHROPIC_BASE_URL });
  }
  if (provider === 'openai') {
    if (!env.OPENAI_API_KEY) throw new Error('MODEL_PROVIDER=openai needs OPENAI_API_KEY in .env');
    return new OpenAIModel({ apiKey: env.OPENAI_API_KEY, model: env.MODEL_NAME || 'gpt-5-mini', baseUrl: env.OPENAI_BASE_URL, effort: env.MODEL_REASONING_EFFORT });
  }
  if (provider === 'rules') return new RulesModel();
  throw new Error(`unknown MODEL_PROVIDER "${provider}" (use anthropic, openai or rules)`);
}

export class CostMeter {
  constructor(modelName, env = process.env) {
    this.price = priceFor(modelName, env);
    this.input = 0;
    this.output = 0;
    this.calls = 0;
  }
  add(usage = {}) {
    this.calls++;
    this.input += usage.input || 0;
    this.output += usage.output || 0;
  }
  get usd() {
    return (this.input * this.price.input + this.output * this.price.output) / 1e6;
  }
  summary() {
    return { calls: this.calls, input_tokens: this.input, output_tokens: this.output, usd: Number(this.usd.toFixed(4)) };
  }
}
