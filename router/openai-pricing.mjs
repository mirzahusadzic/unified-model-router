// What a response from OpenAI's API cost, as `usage.cost` in US dollars, the
// field OpenRouter's responses carry. OpenRouter lists OpenAI's models at
// OpenAI's own prices, so the router reads them from OpenRouter's public model
// list, without a key, and keeps it in memory for a day. GET /v1/prices answers
// from the same list; see model-prices.mjs.
import https from 'node:https';
import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { isObject, maxEventLineChars, sseEvents } from './common.mjs';
import { logEvent } from './config.mjs';
import { finalEvent, withEventData } from './served-by.mjs';

// A socket idle for 10 seconds ends the fetch, and so does the deadline.
const listTimeoutMs = 10000;
const listDeadlineMs = 15000;
const maxListBytes = 16 * 1024 * 1024;
const refreshMs = 24 * 60 * 60 * 1000;
// After a failed fetch, the prices already held stay in use, and the list is
// asked for again ten minutes later.
const retryMs = 10 * 60 * 1000;
const rateNames = ['prompt', 'completion', 'input_cache_read', 'input_cache_write', 'web_search'];
// Hosted tools OpenAI bills beyond tokens, at prices the list does not give:
// a response that used one gets no cost rather than a low one.
const unpricedTools = new Set(['file_search_call', 'code_interpreter_call', 'image_generation_call', 'computer_call']);
const priced = { prices: null, listed: null, loadedAt: 0, failedAt: -Infinity, loading: null };

// A rate is a finite number from zero up, sent as a number or, as OpenRouter
// does, as a numeric string; anything else is not a price.
export function amount(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || value.trim() === '')) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function rates(value) {
  if (!isObject(value)) return null;
  const parsed = {};
  for (const name of rateNames) {
    if (value[name] === undefined) continue;
    const rate = amount(value[name]);
    if (rate === null) return null;
    parsed[name] = rate;
  }
  return parsed;
}

// A token count is a whole number from zero up; an absent detail counts none.
const tokens = value => (Number.isInteger(value) && value >= 0 ? value : null);

// OpenAI's entries, `openai/<model ID>`, with each rate as a number of dollars
// per token or per search. `overrides` hold the rates from a prompt size up.
export function parsePrices(list) {
  const prices = new Map();
  for (const model of Array.isArray(list?.data) ? list.data : []) {
    if (typeof model?.id !== 'string' || !/^openai\/[^:]+$/.test(model.id)) continue;
    const base = rates(model.pricing);
    if (!base || base.prompt === undefined || base.completion === undefined) continue;
    const overrides = (Array.isArray(model.pricing.overrides) ? model.pricing.overrides : [])
      .map(override => ({ from: amount(override?.min_prompt_tokens), rates: rates(override) }))
      .filter(override => Number.isInteger(override.from) && override.rates)
      .sort((a, b) => a.from - b.from);
    prices.set(model.id, { ...base, overrides });
  }
  return prices;
}

// One fetch, settled once: by the list, or by null on a failure, after the
// size bound, or at the deadline, which holds even while bytes keep arriving.
function fetchPrices() {
  return new Promise(resolve => {
    let request;
    let deadline;
    const settle = value => {
      clearTimeout(deadline);
      resolve(value);
    };
    try {
      request = https.request(
        {
          hostname: 'openrouter.ai',
          path: '/api/v1/models',
          method: 'GET',
          headers: { accept: 'application/json' },
          timeout: listTimeoutMs,
        },
        response => {
          const chunks = [];
          let bytes = 0;
          response.on('data', chunk => {
            const data = Buffer.from(chunk);
            bytes += data.length;
            if (bytes <= maxListBytes) {
              chunks.push(data);
              return;
            }
            request.destroy();
            settle(null);
          });
          response.on('end', () => {
            if (response.statusCode !== 200 || bytes > maxListBytes) {
              settle(null);
              return;
            }
            try {
              const list = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              const prices = parsePrices(list);
              const listed = () => new Map(list.data.map(model => [model?.id, model?.pricing]));
              settle(prices.size > 0 ? { prices, listed: listed() } : null);
            } catch {
              settle(null);
            }
          });
          response.on('error', () => settle(null));
          response.on('close', () => settle(null));
        },
      );
    } catch {
      settle(null);
      return;
    }
    deadline = setTimeout(() => request.destroy(new Error('Price list request timed out')), listDeadlineMs);
    request.on('timeout', () => request.destroy(new Error('Price list request timed out')));
    request.on('error', () => settle(null));
    request.end();
  });
}

// The prices: fetched on first use, which waits for them, and refreshed after
// a day in the background while the held prices keep answering; null until a
// fetch succeeds. Concurrent callers share one fetch.
export function openaiPrices() {
  const now = Date.now();
  const fresh = priced.prices && now - priced.loadedAt < refreshMs;
  if (!fresh && !priced.loading && now - priced.failedAt >= retryMs) {
    priced.loading = fetchPrices().then(read => {
      if (read) {
        Object.assign(priced, read, { loadedAt: Date.now() });
      } else {
        priced.failedAt = Date.now();
        logEvent('error', 'openai.prices_unavailable', { held: Boolean(priced.prices) });
      }
      priced.loading = null;
      return priced.prices;
    });
  }
  return priced.prices ? Promise.resolve(priced.prices) : (priced.loading ?? Promise.resolve(null));
}

// The whole list, as each model's `pricing` under its ID on OpenRouter, and when
// it was read. Both are null until a fetch succeeds.
export async function priceList() {
  await openaiPrices();
  return { listed: priced.listed, readAt: priced.listed && new Date(priced.loadedAt).toISOString() };
}

// The cost of a final response at the model's rates, or null when the
// response cannot be priced: no usage, another service tier, or a hosted tool
// the list does not price. Cached input reads and cache writes take their own
// rates, and the overrides apply from their prompt size up.
export function responseCost(model, response) {
  const usage = response?.usage;
  if (!model || !isObject(usage)) return null;
  const input = tokens(usage.input_tokens);
  const outputTokens = tokens(usage.output_tokens);
  const cached = tokens(usage.input_tokens_details?.cached_tokens ?? 0);
  const written = tokens(usage.input_tokens_details?.cache_write_tokens ?? 0);
  if ([input, outputTokens, cached, written].includes(null) || cached + written > input) return null;
  if (![undefined, null, 'default', 'auto'].includes(response.service_tier)) return null;
  const output = Array.isArray(response.output) ? response.output : [];
  if (output.some(item => unpricedTools.has(item?.type))) return null;
  const rate = { ...model, ...model.overrides.findLast(override => input >= override.from)?.rates };
  const searches = output.filter(item => item?.type === 'web_search_call').length;
  if (searches > 0 && rate.web_search === undefined) return null;
  const cost =
    (input - cached - written) * rate.prompt +
    cached * (rate.input_cache_read ?? rate.prompt) +
    written * (rate.input_cache_write ?? rate.prompt) +
    outputTokens * rate.completion +
    searches * (rate.web_search ?? 0);
  return Math.round(cost * 1e12) / 1e12;
}

// Passes a stream from OpenAI's API through as it arrives and adds
// `usage.cost` to its final event. Only the final event waits, for the price
// list on first use, and goes out without a cost when there is none.
export function costStream(upstreamModel, prices = openaiPrices) {
  const decoder = new StringDecoder('utf8');
  const buffered = { pending: '' };
  let passThrough = false;
  const pass = async (stream, text) => {
    // An event larger than the bound switches the stream to plain pass-through, without a cost.
    if (passThrough) {
      if (text) stream.push(text);
      return;
    }
    const blocks = sseEvents(buffered, text);
    passThrough = buffered.pending.length > maxEventLineChars;
    for (const block of blocks) {
      const event = finalEvent(block);
      const cost = event ? responseCost((await prices())?.get(`openai/${upstreamModel}`), event.response) : null;
      if (cost === null) {
        stream.push(`${block}\n\n`);
        continue;
      }
      event.response.usage.cost = cost;
      stream.push(withEventData(block, event));
    }
    if (passThrough) {
      stream.push(buffered.pending);
      buffered.pending = '';
    }
  };
  return new Transform({
    transform(chunk, _encoding, callback) {
      pass(this, decoder.write(chunk)).then(() => callback(), callback);
    },
    flush(callback) {
      pass(this, decoder.end()).then(() => {
        if (buffered.pending) this.push(buffered.pending);
        callback();
      }, callback);
    },
  });
}
