import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { mock, test } from 'node:test';

// No network and no real settings: the price list comes from a fake OpenRouter.
process.env.CODEX_ROUTER_ENV_FILE = join(tmpdir(), 'openai-pricing-test-missing.env');
process.env.CODEX_ROUTER_TOKEN = 'c'.repeat(64);
process.env.CODEX_ROUTER_LOG_LEVEL = 'error';
const logged = [];
// Only the router's own log lines: Node 20 and 22 also print an experimental
// warning for MockTimers through console.error.
mock.method(console, 'error', line => {
  if (String(line).startsWith('{')) logged.push(JSON.parse(line));
});
const { costStream, openaiPrices, parsePrices, responseCost } = await import('../router/openai-pricing.mjs');

const luna = {
  id: 'openai/gpt-6-luna',
  pricing: {
    prompt: '0.0000001',
    completion: '0.0000005',
    input_cache_read: '0.00000001',
    input_cache_write: '0.000000125',
    web_search: '0.01',
    overrides: [{ min_prompt_tokens: 272000, prompt: '0.0000002', completion: '0.00000075' }],
  },
};
const usage = (input, output, details = {}) => ({
  input_tokens: input,
  output_tokens: output,
  input_tokens_details: details,
});

test("the price list keeps OpenAI's own entries, with each rate as a number and overrides in prompt order", () => {
  const prices = parsePrices({
    data: [
      luna,
      { id: 'openai/gpt-6-luna:batch', pricing: luna.pricing },
      { id: 'deepseek/deepseek-v4.1-flash-1017', pricing: luna.pricing },
      { id: 'openai/no-pricing' },
      { id: 'openai/no-completion', pricing: { prompt: '0.000001' } },
      { id: 'openai/negative', pricing: { prompt: '-1', completion: '0.000001' } },
      { id: 'openai/unreadable', pricing: { prompt: 'free', completion: '0.000001' } },
      {
        id: 'openai/tiers',
        pricing: {
          prompt: '0.000002',
          completion: '0.00001',
          overrides: [
            { min_prompt_tokens: 500000, prompt: '0.000006' },
            { min_prompt_tokens: 'soon', prompt: '1' },
            { min_prompt_tokens: 272000, prompt: '0.000004' },
            { min_prompt_tokens: 100, prompt: 'x' },
          ],
        },
      },
      { id: 'openai/flat', pricing: { prompt: '0.000002', completion: '0.00001', overrides: 'none' } },
      { id: 42 },
    ],
  });
  assert.deepEqual([...prices.keys()], ['openai/gpt-6-luna', 'openai/tiers', 'openai/flat']);
  assert.deepEqual(prices.get('openai/gpt-6-luna'), {
    prompt: 1e-7,
    completion: 5e-7,
    input_cache_read: 1e-8,
    input_cache_write: 1.25e-7,
    web_search: 0.01,
    overrides: [{ from: 272000, rates: { prompt: 2e-7, completion: 7.5e-7 } }],
  });
  assert.deepEqual(
    prices.get('openai/tiers').overrides.map(override => override.from),
    [272000, 500000],
  );
  assert.deepEqual(prices.get('openai/flat').overrides, []);
  assert.equal(parsePrices({}).size, 0);
  assert.equal(parsePrices(null).size, 0);
});

test('a response is priced from its usage: cached reads, cache writes, searches, and the long-prompt rates', () => {
  const model = parsePrices({ data: [luna] }).get('openai/gpt-6-luna');
  assert.equal(
    responseCost(model, { usage: usage(1000, 100, { cached_tokens: 200, cache_write_tokens: 100 }) }),
    0.0001345,
  );
  assert.equal(responseCost(model, { service_tier: 'default', usage: usage(1000, 100) }), 0.00015);
  assert.equal(
    responseCost(model, { service_tier: 'auto', usage: { input_tokens: 1000, output_tokens: 100 } }),
    0.00015,
  );
  // From 272,000 prompt tokens, the override's rates replace the base ones it names.
  assert.equal(responseCost(model, { usage: usage(272000, 1000, { cached_tokens: 1000 }) }), 0.05496);
  assert.equal(responseCost(model, { usage: usage(271999, 0) }), 0.0271999);
  // A search costs its rate on top of the tokens it brought.
  assert.equal(
    responseCost(model, { usage: usage(1000, 100), output: [{ type: 'web_search_call' }, { type: 'message' }] }),
    0.01015,
  );
  // Without cache rates, cached and written tokens cost the prompt rate; without a search rate, a response with no search still prices.
  const plain = parsePrices({
    data: [{ id: 'openai/plain', pricing: { prompt: '0.000001', completion: '0.000002' } }],
  }).get('openai/plain');
  assert.equal(responseCost(plain, { usage: usage(100, 10, { cached_tokens: 50, cache_write_tokens: 50 }) }), 0.00012);
  assert.equal(responseCost(plain, { usage: usage(100, 10), output: [{ type: 'web_search_call' }] }), null);
  // Nothing that could undercount gets a cost.
  assert.equal(responseCost(undefined, { usage: usage(1, 1) }), null);
  assert.equal(responseCost(model, {}), null);
  assert.equal(responseCost(model, { usage: { input_tokens: 1 } }), null);
  assert.equal(responseCost(model, { usage: { input_tokens: 'many', output_tokens: 1 } }), null);
  assert.equal(responseCost(model, { service_tier: 'flex', usage: usage(1, 1) }), null);
  assert.equal(responseCost(model, { usage: usage(1, 1), output: [{ type: 'code_interpreter_call' }] }), null);
  assert.equal(responseCost(model, { usage: usage(1, 1), output: 'none' }), 6e-7);
});

test('prices and token counts that are not plain numbers give no price and no cost', () => {
  const prices = parsePrices({
    data: [
      { id: 'openai/null-rate', pricing: { prompt: null, completion: '0.000001' } },
      { id: 'openai/blank-rate', pricing: { prompt: ' ', completion: '0.000001' } },
      { id: 'openai/true-rate', pricing: { prompt: true, completion: '0.000001' } },
      {
        id: 'openai/number-rate',
        pricing: {
          prompt: 0.000001,
          completion: 0.000002,
          overrides: [
            { min_prompt_tokens: 1.5, prompt: 1 },
            { min_prompt_tokens: null, prompt: 1 },
            { min_prompt_tokens: '1000', prompt: 0.000002, web_search: 0.02 },
          ],
        },
      },
    ],
  });
  assert.deepEqual([...prices.keys()], ['openai/number-rate']);
  const model = prices.get('openai/number-rate');
  assert.deepEqual(
    model.overrides.map(override => override.from),
    [1000],
  );
  // An override's search rate applies from its prompt size up.
  assert.equal(responseCost(model, { usage: usage(1000, 0), output: [{ type: 'web_search_call' }] }), 0.022);
  assert.equal(responseCost(model, { usage: usage(999, 0), output: [{ type: 'web_search_call' }] }), null);
  for (const counts of [
    usage(-1, 1),
    usage(1.5, 1),
    usage(10, -1),
    usage(10, 1, { cached_tokens: -1 }),
    usage(10, 1, { cache_write_tokens: 0.5 }),
    usage(10, 1, { cached_tokens: 6, cache_write_tokens: 5 }),
  ]) {
    assert.equal(responseCost(model, { usage: counts }), null, JSON.stringify(counts));
  }
  assert.equal(responseCost(model, { usage: usage(10, 1, { cached_tokens: null }) }), 0.000012);
});

function fakeOpenRouter(t, behaviors) {
  const requests = [];
  t.mock.method(https, 'request', (options, onResponse) => {
    const behavior = behaviors.shift();
    if (behavior === 'throw') throw new Error('bad options');
    const request = new EventEmitter();
    requests.push({ options, destroyed: false });
    const record = requests.at(-1);
    request.destroy = error => {
      record.destroyed = true;
      queueMicrotask(() => request.emit('error', error ?? new Error('destroyed')));
    };
    request.end = () => queueMicrotask(() => behavior(request, onResponse));
    return request;
  });
  return requests;
}
const respond = (status, body) => (_request, onResponse) => {
  const response = new PassThrough();
  response.statusCode = status;
  onResponse(response);
  response.end(body);
};
// A response that keeps a byte arriving every few seconds and never ends.
let trickling;
const trickle = (_request, onResponse) => {
  trickling = new PassThrough();
  trickling.statusCode = 200;
  onResponse(trickling);
};
const settled = async (done, ticks = 50) => {
  for (let tick = 0; tick < ticks && !done(); tick += 1) await new Promise(resolve => setImmediate(resolve));
  assert.ok(done());
};

test('the price list is fetched on first use, refreshed daily behind the held prices, and bounded in time and size', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-12-20T20:00:00Z') });
  const minutes = count => t.mock.timers.tick(count * 60 * 1000);
  const list = JSON.stringify({ data: [luna] });
  const requests = fakeOpenRouter(t, [
    respond(500, 'unavailable'),
    respond(200, list),
    trickle,
    (_request, onResponse) => {
      const response = new PassThrough();
      response.statusCode = 200;
      onResponse(response);
      for (let mib = 0; mib < 17; mib += 1) response.write(Buffer.alloc(1024 * 1024));
    },
    respond(200, '{"data":'),
    respond(200, JSON.stringify({ data: [] })),
    (_request, onResponse) => {
      const response = new PassThrough();
      response.statusCode = 200;
      onResponse(response);
      response.emit('error', new Error('reset'));
    },
    (_request, onResponse) => {
      const response = new PassThrough();
      response.statusCode = 200;
      onResponse(response);
      response.destroy();
    },
    request => request.emit('timeout'),
    request => request.emit('error', new Error('refused')),
    'throw',
  ]);
  const failures = () => logged.filter(entry => entry.event === 'openai.prices_unavailable').length;
  // The first use waits for its fetch; a failure answers null, and the next fetch waits ten minutes.
  assert.equal(await openaiPrices(), null);
  assert.deepEqual(requests[0].options, {
    hostname: 'openrouter.ai',
    path: '/api/v1/models',
    method: 'GET',
    headers: { accept: 'application/json' },
    timeout: 10000,
  });
  assert.equal(logged.at(-1).held, false);
  minutes(5);
  assert.equal(await openaiPrices(), null);
  assert.equal(requests.length, 1);
  minutes(6);
  const [first, second] = await Promise.all([openaiPrices(), openaiPrices()]);
  assert.equal(first, second);
  assert.equal(first.get('openai/gpt-6-luna').prompt, 1e-7);
  assert.equal(requests.length, 2);
  minutes(23 * 60);
  assert.equal(await openaiPrices(), first);
  assert.equal(requests.length, 2);
  // After a day, the held prices answer at once while one refresh runs, and
  // the deadline ends a refresh whose bytes keep arriving.
  minutes(61);
  const atOnce = () => Promise.race([openaiPrices(), new Promise(resolve => setImmediate(() => resolve('waiting')))]);
  assert.equal(await atOnce(), first);
  assert.equal(await atOnce(), first);
  assert.equal(requests.length, 3);
  for (let second = 0; second < 14; second += 1) {
    trickling.write('x');
    t.mock.timers.tick(1000);
  }
  assert.equal(requests[2].destroyed, false);
  t.mock.timers.tick(1000);
  assert.equal(requests[2].destroyed, true);
  await settled(() => failures() === 2);
  assert.equal(logged.at(-1).held, true);
  // A body past the size bound ends the fetch at once; so do the other failures. The held prices stay.
  for (let failure = 3; failure <= 10; failure += 1) {
    minutes(11);
    assert.equal(await openaiPrices(), first);
    await settled(() => failures() === failure);
  }
  assert.equal(requests[3].destroyed, true);
  assert.equal(requests.length, 10);
  assert.equal(await openaiPrices(), first);
});

async function streamed(stream, chunks) {
  const out = [];
  stream.on('data', chunk => out.push(chunk.toString()));
  const ended = new Promise((resolve, reject) => {
    stream.on('end', resolve);
    stream.on('error', reject);
  });
  for (const chunk of chunks) stream.write(chunk);
  stream.end();
  await ended;
  return out.join('');
}
const event = value => `event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`;

test('the cost step adds usage.cost to the final event and passes every other event through unchanged', async () => {
  const prices = async () => parsePrices({ data: [luna] });
  const delta = event({ type: 'response.output_text.delta', delta: 'ok' });
  const final = event({
    type: 'response.completed',
    response: { id: 'resp_1', status: 'completed', usage: usage(1000, 100) },
  });
  const output = await streamed(costStream('gpt-6-luna', prices), [delta, final.slice(0, 40), final.slice(40)]);
  const [first, last] = output.split('\n\n').filter(Boolean);
  assert.equal(`${first}\n\n`, delta);
  assert.match(last, /^event: response\.completed\ndata: /);
  assert.equal(JSON.parse(last.split('\ndata: ')[1]).response.usage.cost, 0.00015);
  // A model the list does not price, and a final event cut off at the end, go out as they came.
  assert.equal(await streamed(costStream('gpt-unlisted', prices), [delta, final]), delta + final);
  assert.equal(await streamed(costStream('gpt-6-luna', prices), [delta, final.trimEnd()]), delta + final.trimEnd());
  await assert.rejects(
    streamed(
      costStream('gpt-6-luna', async () => {
        throw new Error('broken');
      }),
      [final],
    ),
    /broken/,
  );
});

test('the cost step reads a large event that arrives in many chunks once, and passes one past the bound through', async () => {
  const prices = async () => parsePrices({ data: [luna] });
  const final = text =>
    event({
      type: 'response.completed',
      response: {
        id: 'resp_big',
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
        usage: usage(1000, 100),
      },
    });
  // Work counts, not times: characters of the strings sliced or split while the event streams in 1 KiB chunks.
  const work = async bytes => {
    const body = final('x'.repeat(bytes));
    const chunks = Array.from({ length: Math.ceil(body.length / 1024) }, (_, index) =>
      body.slice(index * 1024, (index + 1) * 1024),
    );
    const slice = String.prototype.slice;
    const split = String.prototype.split;
    let scanned = 0;
    String.prototype.slice = function counted(...args) {
      scanned += this.length;
      return slice.apply(this, args);
    };
    String.prototype.split = function counted(...args) {
      scanned += this.length;
      return split.apply(this, args);
    };
    try {
      const output = await streamed(costStream('gpt-6-luna', prices), chunks);
      assert.match(output, /"cost":0\.00015/);
    } finally {
      String.prototype.slice = slice;
      String.prototype.split = split;
    }
    return scanned;
  };
  const small = await work(128 * 1024);
  const large = await work(256 * 1024);
  assert.ok(large < small * 3, `doubling the event took ${small} to ${large} scanned characters`);
  // An unfinished event past the bound, and what follows it, pass through unchanged, without a cost.
  const { maxEventLineChars } = await import('../router/common.mjs');
  const oversized = `data: ${'x'.repeat(maxEventLineChars)}`;
  const after = final('ok');
  const stream = costStream('gpt-6-luna', prices);
  const out = [];
  stream.on('data', chunk => out.push(chunk.toString()));
  const ended = new Promise(resolve => stream.on('end', resolve));
  // The oversized event goes out as soon as it passes the bound, not held for its end.
  stream.write(oversized);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(out.join(''), oversized);
  stream.end(after);
  await ended;
  assert.equal(out.join(''), oversized + after);
});
