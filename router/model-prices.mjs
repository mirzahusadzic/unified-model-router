// What a model costs before it is called, `GET /v1/prices`. The prices are those
// of OpenRouter's public list, which openai-pricing.mjs reads. A price the list
// lacks, or that has no place in the answer, is `unknown`, and never a low one.
import { isObject } from './common.mjs';
import { amount, priceList } from './openai-pricing.mjs';
import {
  effectiveAnthropicKey,
  effectiveOpenaiKey,
  openaiOnOpenrouter,
  routeFor,
  upstreamModelFor,
} from './upstream.mjs';

// The version of the answer's meaning; values are added, never renamed or reused.
export const modelPrices = 'prices-v1';

// The list's names for the rates a text request pays, and the answer's.
const rateNames = {
  prompt: 'input',
  completion: 'output',
  input_cache_read: 'cachedInput',
  input_cache_write: 'cacheWrite',
  request: 'request',
};

// Dollars as whole picodollars, a millionth of a millionth of a dollar. A rate
// between two goes up; the rounding before it takes away what a product of
// floats adds.
const picodollars = dollars => Math.ceil(Number((dollars * 1e12).toFixed(3)));

// The rates of an entry in picodollars, or null when one is not a price.
function ratesIn(pricing) {
  const rates = {};
  for (const [listed, name] of Object.entries(rateNames)) {
    if (pricing[listed] === undefined) continue;
    const rate = amount(pricing[listed]);
    if (rate === null) return null;
    rates[name] = picodollars(rate);
  }
  return rates;
}

// The price of a listed model: its rates, and under `longPrompts` the whole set
// of them again for each prompt size from which others apply.
export function priceOf(pricing) {
  if (!isObject(pricing)) return 'unknown';
  const base = ratesIn(pricing);
  if (base?.input === undefined || base.output === undefined) return 'unknown';
  // Thinking at a price of its own has no place in the answer.
  const thinking = pricing.internal_reasoning;
  if (thinking !== undefined && ratesIn({ completion: thinking })?.output !== base.output) return 'unknown';
  const overrides = pricing.overrides ?? [];
  if (!Array.isArray(overrides)) return 'unknown';
  const longPrompts = [];
  for (const override of overrides) {
    const rates = isObject(override) ? ratesIn(override) : null;
    const fromInputTokens = amount(override?.min_prompt_tokens);
    // Nor has a price that changes with the hour.
    const timed = rates && Object.keys(override).some(name => name.startsWith('utc_'));
    if (!rates || timed || !Number.isInteger(fromInputTokens)) return 'unknown';
    longPrompts.push({ fromInputTokens, ...base, ...rates });
  }
  if (longPrompts.length === 0) return base;
  return { ...base, longPrompts: longPrompts.sort((a, b) => a.fromInputTokens - b.fromInputTokens) };
}

// Whose price it is. On `own-api`, one provider's, as long as the request stays
// on that provider's own API, where X-Codex-Router-Fallback: none keeps it. On
// `endpoint`, OpenRouter picks one of several, each with a price of its own.
// Codex's own backend bills no tokens to a key, so there both are unknown.
function basisOf(model) {
  const { provider } = routeFor(model);
  if (provider === 'openai') return 'unknown';
  const key = provider === 'anthropic' ? effectiveAnthropicKey() : openaiOnOpenrouter(model) && effectiveOpenaiKey();
  return key ? 'own-api' : 'endpoint';
}

// Whether `max_output_tokens`, which every route is sent, holds for thinking
// too. OpenAI and Anthropic say so of their own APIs; OpenRouter says it of most
// of its providers, and does not name the others.
const outputLimits = { 'own-api': 'includes-reasoning', endpoint: 'most-providers', unknown: 'unknown' };

export async function pricesFor(models) {
  const { listed, readAt } = await priceList();
  return {
    object: 'list',
    currency: 'USD',
    unit: 'picodollar',
    source: 'openrouter-list',
    readAt,
    data: models.map(id => {
      const basis = basisOf(id);
      return {
        id,
        object: 'model.price',
        price: basis === 'unknown' ? 'unknown' : priceOf(listed?.get(upstreamModelFor(id, 'openrouter'))),
        basis,
        outputLimit: outputLimits[basis],
      };
    }),
  };
}
