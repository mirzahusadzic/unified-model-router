import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { after, mock, test } from 'node:test';

// GET /v1/prices on a real server, with a price list that a fake OpenRouter gives.
const home = mkdtempSync(join(tmpdir(), 'codex-router-prices-'));
const catalog = join(home, 'models.json');
Object.assign(process.env, {
  CODEX_ROUTER_ENV_FILE: join(home, 'openrouter.env'),
  CODEX_MODEL_CATALOG: catalog,
  CODEX_ROUTER_PORT: '0',
  CODEX_ROUTER_LOG_LEVEL: 'error',
  CODEX_ROUTER_TOKEN: 'e'.repeat(64),
  OPENROUTER_API_KEY: 'test-openrouter-key',
  ANTHROPIC_API_KEY: 'test-anthropic-key',
  OPENAI_API_KEY: 'test-openai-key',
  CODEX_ROUTER_TRAINING_MODELS: '',
});
mock.method(console, 'error', () => {});

const luna = {
  prompt: '0.0000001',
  completion: '0.0000005',
  input_cache_read: '0.00000001',
  input_cache_write: '0.000000125',
  web_search: '0.01',
  overrides: [
    { min_prompt_tokens: 500000, prompt: '0.0000004' },
    { min_prompt_tokens: 272000, prompt: '0.0000002', completion: '0.00000075', input_cache_read: '0.00000002' },
  ],
};
const deepseek = { prompt: '0.00000002', completion: '0.0000001', input_cache_read: '0.0000000029' };
const opus = {
  prompt: '0.000004',
  completion: '0.00002',
  input_cache_read: '0.0000002',
  input_cache_write: '0.000005',
  input_cache_write_1h: '0.000008',
};
const listing = {
  data: [
    { id: 'openai/gpt-6-luna', pricing: luna },
    { id: 'deepseek/deepseek-v4.1-flash-1214', pricing: deepseek },
    { id: 'anthropic/claude-opus-5.6', pricing: opus },
    // Codex's own backend is billed by plan, so a price under its model's name says nothing of it.
    { id: 'gpt-6-astra', pricing: luna },
    null,
  ],
};
const asked = [];
let answer = () => ({ status: 503, body: '' });
mock.method(https, 'request', (options, onResponse) => {
  asked.push(options);
  const request = new Writable({ write: (_chunk, _encoding, callback) => callback() });
  const { status, body } = answer();
  setImmediate(() => {
    const response = Object.assign(new PassThrough(), { statusCode: status, headers: {} });
    onResponse(response);
    response.end(body);
  });
  return request;
});

let server;
const createServer = http.createServer;
mock.method(http, 'createServer', handler => {
  server = createServer(handler);
  return server;
});
await import('../router/unified-router.mjs');
const { testKeyOverrides } = await import('../router/upstream.mjs');
const { priceOf } = await import('../router/model-prices.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
after(() => {
  server.close();
  server.closeAllConnections();
  mock.restoreAll();
  for (const name of readdirSync(home)) rmSync(join(home, name));
  rmdirSync(home);
});

const token = { 'x-codex-router-token': process.env.CODEX_ROUTER_TOKEN };
const get = async (path, headers = token) => {
  const response = await fetch(`${base}${path}`, { headers });
  return { status: response.status, body: await response.json() };
};
const slugs = [
  'openrouter/openai/gpt-6-luna',
  'anthropic/claude-opus-5-6',
  'deepseek/deepseek-v4.1-flash-1214',
  'ultra-spark/deepseek-v4.1-flash-1214',
  'openrouter/vendor/not-listed',
  'gpt-6-astra',
];
writeFileSync(catalog, JSON.stringify({ models: slugs.map(slug => ({ slug })) }));

test('prices: without a list every price is unknown, never zero, and the model list asks for none', async () => {
  assert.equal((await get('/v1/prices', {})).status, 401);
  assert.deepEqual(
    (await get('/v1/models')).body.data.map(({ id }) => id),
    slugs,
  );
  assert.equal(asked.length, 0);
  const { status, body } = await get('/v1/prices');
  assert.equal(status, 200);
  assert.equal(body.readAt, null);
  assert.deepEqual(
    body.data.map(({ id, price }) => [id, price]),
    slugs.map(slug => [slug, 'unknown']),
  );
  // One request to the public list, without a key.
  assert.deepEqual(
    asked.map(({ hostname, path, method, headers }) => ({ hostname, path, method, headers })),
    [{ hostname: 'openrouter.ai', path: '/api/v1/models', method: 'GET', headers: { accept: 'application/json' } }],
  );
});

test('prices: each model has whole numbers, whose price it is, and what its output limit holds for', async t => {
  // The next fetch waits ten minutes after a failed one.
  const start = Date.now() + 11 * 60 * 1000;
  t.mock.timers.enable({ apis: ['Date'], now: start });
  answer = () => ({ status: 200, body: JSON.stringify(listing) });
  const { status, body } = await get('/v1/prices');
  assert.equal(status, 200);
  const { data, ...head } = body;
  assert.deepEqual(head, {
    object: 'list',
    currency: 'USD',
    unit: 'picodollar',
    source: 'openrouter-list',
    readAt: new Date(start).toISOString(),
  });
  const short = { input: 100000, output: 500000, cachedInput: 10000, cacheWrite: 125000 };
  const flash = { input: 20000, output: 100000, cachedInput: 2900 };
  const ownApi = { basis: 'own-api', outputLimit: 'includes-reasoning' };
  const endpoint = { basis: 'endpoint', outputLimit: 'most-providers' };
  assert.deepEqual(
    data,
    [
      {
        price: {
          ...short,
          longPrompts: [
            { fromInputTokens: 272000, ...short, input: 200000, output: 750000, cachedInput: 20000 },
            { fromInputTokens: 500000, ...short, input: 400000 },
          ],
        },
        ...ownApi,
      },
      { price: { input: 4000000, output: 20000000, cachedInput: 200000, cacheWrite: 5000000 }, ...ownApi },
      { price: flash, ...endpoint },
      { price: flash, ...endpoint },
      { price: 'unknown', ...endpoint },
      { price: 'unknown', basis: 'unknown', outputLimit: 'unknown' },
    ].map((entry, index) => ({ id: slugs[index], object: 'model.price', ...entry })),
  );
  // Held for a day: a second request asks for no second list.
  await get('/v1/prices');
  assert.equal(asked.length, 2);
  // Without their own keys, OpenAI's models and Claude run on OpenRouter's endpoints.
  Object.assign(testKeyOverrides, { openaiApiKey: '', anthropicApiKey: '' });
  t.after(() => {
    delete testKeyOverrides.openaiApiKey;
    delete testKeyOverrides.anthropicApiKey;
  });
  const { body: keyless } = await get('/v1/prices');
  assert.deepEqual(
    keyless.data.slice(0, 2).map(({ basis, outputLimit }) => ({ basis, outputLimit })),
    [endpoint, endpoint],
  );
});

test('prices: the API page shows the answer as it is, and names every field and value of it', async () => {
  const page = readFileSync(new URL('../docs/api.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const section = page.slice(page.indexOf('\n### Prices\n'), page.indexOf('\n### Responses\n'));
  const { data, ...head } = JSON.parse(/```json\n([^]*?)```/.exec(section)[1]);
  const { body } = await get('/v1/prices');
  const shape = value =>
    value && typeof value === 'object' ? Object.entries(value).map(([key, held]) => [key, shape(held)]) : typeof value;
  assert.deepEqual(shape(head), shape({ ...body, data: undefined }).slice(0, -1));
  // The fake list's second long-prompt price is not one of the page's.
  body.data[0].price.longPrompts.length = 1;
  assert.deepEqual(shape(data[0]), shape(body.data[0]));
  const names = body.data.flatMap(({ price, basis, outputLimit }) => [...Object.keys(price), basis, outputLimit]);
  for (const name of new Set(['readAt', 'request', 'unknown', ...names.filter(name => !/^\d+$/.test(name))]))
    assert.ok(section.includes(`\`${name}\``), name);
});

test('prices: a rate between two units goes up, and a request fee stands beside the tokens', () => {
  assert.deepEqual(
    priceOf({
      prompt: '0.0000005',
      completion: 0.000003,
      input_cache_write: '0.0000000416666666666667',
      internal_reasoning: '0.000003',
      request: '0.1',
      overrides: null,
    }),
    { input: 500000, output: 3000000, cacheWrite: 41667, request: 100000000000 },
  );
  // A price the list gives as zero is a price.
  assert.deepEqual(priceOf({ prompt: '0', completion: '0' }), { input: 0, output: 0 });
});

test('prices: what the answer cannot say in full is unknown, never a low price', () => {
  const plain = { prompt: '0.000001', completion: '0.000002' };
  for (const pricing of [
    undefined,
    'free',
    {},
    { prompt: '0.000001' },
    { completion: '0.000001' },
    { ...plain, prompt: '-1' },
    { ...plain, input_cache_write: 'soon' },
    { ...plain, internal_reasoning: '0.000004' },
    { ...plain, internal_reasoning: 'soon' },
    { ...plain, overrides: 7 },
    { ...plain, overrides: ['none'] },
    { ...plain, overrides: [{ min_prompt_tokens: 200000, prompt: 'more' }] },
    { ...plain, overrides: [{ prompt: '0.000004' }] },
    { ...plain, overrides: [{ min_prompt_tokens: 0.5, prompt: '0.000004' }] },
    { ...plain, overrides: [{ min_prompt_tokens: 200000, utc_start: 100, utc_end: 400, prompt: '0.000004' }] },
  ])
    assert.equal(priceOf(pricing), 'unknown', JSON.stringify(pricing));
});

test('prices: the health answer names them, and a catalog that cannot be read lists none', async () => {
  assert.equal((await get('/health', {})).body.capabilities.modelPrices, 'prices-v1');
  writeFileSync(catalog, '{');
  assert.deepEqual((await get('/v1/prices')).body.data, []);
  assert.deepEqual((await get('/v1/models')).body, { object: 'list', data: [] });
});
