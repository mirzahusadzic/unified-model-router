import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { setTimeout as pause } from 'node:timers/promises';
import { after, beforeEach, mock, test } from 'node:test';

// One plain call to a decision model, on a real server and a scripted upstream.
const home = mkdtempSync(join(tmpdir(), 'codex-router-decisions-'));
Object.assign(process.env, {
  CODEX_ROUTER_ENV_FILE: join(home, 'openrouter.env'),
  CODEX_MODEL_CATALOG: join(home, 'models.json'),
  CODEX_ROUTER_PORT: '0',
  CODEX_ROUTER_LOG_LEVEL: 'debug',
  CODEX_ROUTER_TOKEN: 'd'.repeat(64),
  OPENROUTER_API_KEY: 'test-openrouter-key',
  ANTHROPIC_API_KEY: 'test-anthropic-key',
  OPENAI_API_KEY: 'test-openai-key',
  CODEX_ROUTER_TRAINING_MODELS: '',
  CODEX_ROUTER_PROVIDER_ORDER: 'openai/gpt-6-luna-decisions=openai',
});
const logs = [];
mock.method(console, 'log', line => logs.push(String(line)));
mock.method(console, 'error', line => logs.push(String(line)));
const logged = event => logs.map(line => JSON.parse(line)).filter(entry => entry.event === event);

// The upstream: `answer` scripts each call, and `calls` holds what was asked.
const calls = [];
let answer;
mock.method(https, 'request', (options, onResponse) => {
  const chunks = [];
  const response = new PassThrough();
  const request = new Writable({
    autoDestroy: false,
    write(chunk, _encoding, callback) {
      chunks.push(chunk);
      callback();
    },
    final(callback) {
      callback();
      const text = Buffer.concat(chunks).toString('utf8');
      const call = {
        ...options,
        text,
        body: JSON.parse(text),
        request,
        response,
        reply: (status, body, headers = {}, { open = false } = {}) => {
          Object.assign(response, { statusCode: status, headers: { 'content-type': 'application/json', ...headers } });
          onResponse(response);
          response.write(body);
          if (!open) response.end();
        },
      };
      calls.push(call);
      answer(call);
    },
  });
  request.on('close', () => response.destroy());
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
if (!server.listening) await once(server, 'listening');
const { port } = server.address();
after(() => {
  server.close();
  server.closeAllConnections();
  mock.restoreAll();
  for (const name of readdirSync(home)) rmSync(join(home, name));
  rmdirSync(home);
});

const gemini = 'openrouter/google/gemini-decision-2';
const luna = 'openrouter/openai/gpt-6-luna-decisions';
const question = {
  model: gemini,
  state: ['The parcel left on Monday.', 'It has not arrived.'],
  questions: {
    parcel: { type: 'choice', instructions: 'Where is the parcel?', criteria: { travelling: null, delivered: null } },
  },
};
// Spaces, a trailing newline and a number written long: what a reader that wrote it again would lose.
const reply = `{ "id": "gen-dec-1",  "model": "google/gemini-decision-2-20261215", "provider": "Google",
  "answers": { "parcel": { "type": "choice", "choice": "travelling", "probabilities": { "travelling": 0.970, "delivered": 3e-2 } } },
  "usage": { "input_tokens": 41, "output_tokens": 0, "cost": 0.00000410 } }
`;
beforeEach(() => {
  calls.length = 0;
  logs.length = 0;
  answer = call => call.reply(200, reply);
});

const options = headers => ({
  host: '127.0.0.1',
  port,
  path: '/v1/decisions',
  method: 'POST',
  agent: false,
  headers: {
    'content-type': 'application/json',
    'x-codex-router-token': process.env.CODEX_ROUTER_TOKEN,
    ...headers,
  },
});
// A request the caller drops before its reply.
function hangingUp() {
  const request = http.request(options());
  request.on('error', () => {});
  request.end(JSON.stringify(question));
  return request;
}
async function ask(body, headers) {
  const request = http.request(options(headers));
  request.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  const [response] = await once(request, 'response');
  let text = '';
  for await (const chunk of response) text += chunk;
  return { status: response.statusCode, headers: response.headers, text, error: JSON.parse(text).error };
}
async function until(holds) {
  for (let tries = 0; !holds(); tries += 1) {
    assert.ok(tries < 500, 'it never came to be');
    await pause(2);
  }
}

test('decisions: one question makes one call, and the reply comes back to the byte', async () => {
  answer = call =>
    call.reply(200, reply, { 'x-generation-id': 'gen-dec-1', connection: 'keep-alive', 'set-cookie': ['a=b'] });
  const { status, headers, text } = await ask(question, { 'user-agent': 'a-program/1.0', 'session-id': 'a-session' });
  assert.equal(status, 200);
  assert.equal(text, reply);
  assert.deepEqual(
    [headers['content-type'], headers['x-generation-id'], headers['set-cookie']],
    ['application/json', 'gen-dec-1', undefined],
  );
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.deepEqual([call.hostname, call.path, call.method], ['openrouter.ai', '/api/v1/decisions', 'POST']);
  assert.equal(
    call.text,
    JSON.stringify({ ...question, model: 'google/gemini-decision-2', provider: { data_collection: 'deny' } }),
  );
  assert.deepEqual(call.headers, {
    accept: 'application/json',
    'content-length': String(call.text.length),
    'accept-encoding': 'identity',
    'content-type': 'application/json',
    authorization: 'Bearer test-openrouter-key',
  });
  // It belongs to no session, so none is recorded.
  assert.equal(existsSync(join(home, 'session-sides.json')), false);
});

test('decisions: the health answer names the models, and the example in the docs is a request they take', async () => {
  const health = await fetch(`http://127.0.0.1:${port}/health`).then(answered => answered.json());
  assert.deepEqual(health.capabilities.decisionModels, [gemini, luna]);
  const page = readFileSync(new URL('../docs/api.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const [, example] = /\/v1\/decisions \\\n(?:.*\\\n)*\s+-d '([^']*)'/.exec(page);
  assert.equal((await ask(example)).status, 200);
  assert.equal(calls.length, 1);
});

test('decisions: every field OpenRouter has goes on, descriptions of the options included', async () => {
  const whole = {
    model: luna,
    state: { ticket: 'It has not arrived.', picture: 'receipt' },
    assets: { receipt: { type: 'image', format: 'png', data_base64: 'aGk=' } },
    questions: {
      sure: { type: 'noul', instructions: 'Is it lost?' },
      parcel: { type: 'choice', criteria: { travelling: 'On its way.', delivered: { any: ['shape'] } } },
    },
    session_id: 'a-group',
    trace: { trace_id: 'one' },
    provider: { zdr: true, sort: 'price', data_collection: 'deny' },
  };
  await ask(whole);
  await ask({ ...question, provider: null });
  assert.deepEqual(calls[0].body, { ...whole, model: 'openai/gpt-6-luna-decisions' });
  assert.deepEqual(calls[1].body.provider, { data_collection: 'deny' });
});

test('decisions: the Luna model stays on OpenRouter with an OpenAI key', async () => {
  const { status } = await ask({ ...question, model: luna });
  assert.equal(status, 200);
  assert.deepEqual(
    calls.map(({ hostname, path, headers, body }) => [hostname, path, headers.authorization, body.model]),
    [['openrouter.ai', '/api/v1/decisions', 'Bearer test-openrouter-key', 'openai/gpt-6-luna-decisions']],
  );
});

test('decisions: an endpoint can be named, and does not have to be', async () => {
  const pins = { 'x-codex-router-endpoints': 'google-vertex/global,google-ai-studio' };
  const own = { order: ['google-vertex'], allow_fallbacks: true };
  await ask(question);
  await ask(question, pins);
  await ask({ ...question, provider: { zdr: true } }, pins);
  await ask({ ...question, provider: own });
  // The operator's own order holds where the request says nothing of a provider.
  await ask({ ...question, model: luna });
  await ask({ ...question, model: luna, provider: { zdr: true } });
  const pinned = { order: ['google-vertex/global', 'google-ai-studio'], allow_fallbacks: false };
  assert.deepEqual(
    calls.map(({ body }) => body.provider),
    [
      { data_collection: 'deny' },
      { ...pinned, data_collection: 'deny' },
      { zdr: true, ...pinned, data_collection: 'deny' },
      { ...own, data_collection: 'deny' },
      { order: ['openai'], data_collection: 'deny' },
      { zdr: true, data_collection: 'deny' },
    ],
  );
});

test('decisions: any other model is refused by name before a call', async () => {
  for (const model of [
    'openrouter/openai/gpt-6-luna',
    'openrouter/typesafe/jev-1.14',
    'google/gemini-decision-2',
    'gpt-6-luna-decisions',
    'anthropic/claude-sonnet-5-5',
    '',
  ]) {
    const { status, error } = await ask({ ...question, model });
    assert.deepEqual([status, error.code], [400, 'decisions_model'], model);
    assert.ok([JSON.stringify(model), gemini, luna, '/v1/responses'].every(part => error.message.includes(part)));
  }
  assert.equal(calls.length, 0);
});

test('decisions: a list of other models to fall back to is refused before a call', async () => {
  for (const models of [[luna], ['openai/gpt-6-luna'], [], null]) {
    const { status, error } = await ask({ ...question, models });
    assert.deepEqual([status, error.code], [400, 'decisions_request']);
    assert.match(error.message, /models could let another model answer/);
  }
  assert.equal(calls.length, 0);
});

test('decisions: any data rule but deny is refused before a call', async () => {
  for (const rule of ['allow', null, 'Deny', true]) {
    const { status, error } = await ask({ ...question, provider: { data_collection: rule } });
    assert.deepEqual([status, error.code], [400, 'decisions_request']);
    assert.match(error.message, /provider\.data_collection is "deny" or left out/);
  }
  assert.equal((await ask(question, { 'x-codex-router-data-policy': 'allow' })).error.code, 'decisions_request');
  assert.equal(calls.length, 0);
  assert.equal((await ask(question, { 'x-codex-router-data-policy': 'deny' })).status, 200);
});

test('decisions: what is not a request, or asks for what cannot be done here, is refused before a call', async () => {
  for (const [body, headers, message] of [
    ['{"model":', {}, /Invalid JSON request/],
    ['[]', {}, /a JSON object with a model/],
    ['null', {}, /a JSON object with a model/],
    [{ ...question, model: 2 }, {}, /a JSON object with a model/],
    [{ ...question, provider: ['google-vertex'] }, {}, /provider is an object/],
    [{ ...question, provider: 'google-vertex' }, {}, /provider is an object/],
    [question, { 'x-codex-router-prompt-cache': 'none' }, /x-codex-router-prompt-cache changes nothing/],
    [question, { 'x-codex-router-report': 'provider' }, /x-codex-router-report changes nothing/],
    [question, { 'x-codex-router-thinking-budget': '2048' }, /applies only to anthropic\/ models/],
    [question, { 'x-codex-router-endpoints': 'two words' }, /OpenRouter endpoint tags/],
    [{ ...question, provider: { order: ['a'] } }, { 'x-codex-router-endpoints': 'b' }, /not both/],
  ]) {
    const { status, error } = await ask(body, headers);
    assert.deepEqual([status, error.code], [400, 'decisions_request'], String(message));
    assert.match(error.message, message);
  }
  assert.equal(calls.length, 0);
});

// Node before 26 cannot write a state nested some thousands deep that it could read.
test('decisions: a body the router cannot write again is refused before a call', async t => {
  const { stringify } = JSON;
  t.mock.method(JSON, 'stringify', (value, ...rest) => {
    if (value?.state === 'too deep') throw new RangeError('Maximum call stack size exceeded');
    return stringify(value, ...rest);
  });
  const { status, error } = await ask(stringify({ ...question, state: 'too deep' }));
  assert.deepEqual([status, error.code], [400, 'decisions_request']);
  assert.match(error.message, /Unable to encode request/);
  assert.equal(calls.length, 0);
});

test('decisions: a body over 64 MiB is refused as JSON, not as a stream', async () => {
  const { status, error } = await ask(Buffer.alloc(64 * 1024 * 1024 + 1, 32));
  assert.deepEqual([status, error.code], [413, 'decisions_request']);
  assert.equal(calls.length, 0);
});

test('decisions: a refusal no retry fixes comes back as HTTP 502 with its reason', async () => {
  const noEndpoint = { error: { code: 404, message: 'No endpoints found matching your data policy' } };
  const blocked = {
    error: {
      code: 404,
      message: 'No endpoints available',
      metadata: {
        input_endpoint_count: 2,
        ineligibility_reasons: [{ reason: 'model-ignored-by-guardrail', endpoint_count: 2 }],
      },
    },
  };
  for (const [status, body, reason, said] of [
    [401, { error: { code: 401, message: 'User not found.' } }, 'http_401', 'User not found.'],
    [402, { error: { code: 402, message: 'Insufficient credits' } }, 'http_402', 'Insufficient credits'],
    [403, { error: { code: 'key_limit', message: 'Key limit exceeded' } }, 'key_limit', 'Key limit exceeded'],
    [404, noEndpoint, 'data_policy', 'No endpoints found matching your data policy'],
    [404, blocked, 'guardrail', 'No endpoints available'],
    [404, 'not JSON', 'http_404', null],
  ]) {
    calls.length = 0;
    answer = call => call.reply(status, typeof body === 'string' ? body : JSON.stringify(body));
    const refused = await ask(question);
    assert.equal(refused.status, 502);
    assert.deepEqual(refused.error, {
      code: 'openrouter_refused',
      reason,
      status,
      message: `OpenRouter refused this request, and asking again would not change that${said ? `: ${said}` : ''}`,
    });
    assert.equal(calls.length, 1);
  }
  assert.equal(logged('openrouter.refused').length, 6);
});

test('decisions: without an OpenRouter key nothing is asked', async t => {
  t.after(() => delete testKeyOverrides.openrouterApiKey);
  testKeyOverrides.openrouterApiKey = '';
  const { status, error } = await ask({ ...question, model: luna });
  assert.deepEqual([status, error.code], [503, 'decisions_model']);
  assert.match(error.message, /^OPENROUTER_API_KEY is not configured/);
  assert.equal(calls.length, 0);
});

test('decisions: any other error passes as sent, and is never asked again', async () => {
  for (const [status, headers] of [
    [400, {}],
    [413, {}],
    [429, { 'retry-after': '7' }],
    [500, {}],
    [529, {}],
  ]) {
    calls.length = 0;
    const text = `{ "error": { "code": ${status}, "message": "as sent" } }\n`;
    answer = call => call.reply(status, text, headers);
    const passed = await ask(question);
    assert.deepEqual([passed.status, passed.text], [status, text]);
    assert.equal(passed.headers['retry-after'], headers['retry-after']);
    assert.equal(calls.length, 1);
  }
});

test('decisions: a call that fails or breaks off is an error, never half a reply', async t => {
  const failures = [
    call => call.request.destroy(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })),
    call => {
      call.reply(200, reply.slice(0, 90), {}, { open: true });
      setImmediate(() => call.response.destroy());
    },
    call => call.reply(200, Buffer.alloc(16 * 1024 * 1024 + 1, 32)),
  ];
  for (const fails of failures) {
    logs.length = 0;
    calls.length = 0;
    answer = fails;
    const { status, error } = await ask(question);
    assert.deepEqual([status, error], [502, { message: 'Unified Model Router upstream request failed' }]);
    assert.equal(calls.length, 1);
    assert.equal(logged('upstream.error').length, 1);
  }
  t.mock.method(https, 'request', () => {
    throw new TypeError('Invalid character in header content');
  });
  assert.equal((await ask(question)).status, 502);
});

test('decisions: hanging up ends the call, before the reply and in the middle of it', async () => {
  for (const begins of [() => {}, call => call.reply(200, reply.slice(0, 90), {}, { open: true })]) {
    logs.length = 0;
    calls.length = 0;
    answer = begins;
    const request = hangingUp();
    await until(() => calls.length === 1);
    request.destroy();
    await until(() => calls[0].request.destroyed && logged('request.aborted').length === 1);
    await pause(5);
    assert.equal(logged('upstream.error').length, 0);
  }
});

test('decisions: a reply that ends as the caller hangs up is not sent', async t => {
  const written = t.mock.method(http.ServerResponse.prototype, 'writeHead');
  let call;
  answer = asked => {
    asked.reply(200, reply, {}, { open: true });
    // Its last byte comes in just as the caller's connection goes.
    asked.request.destroy = () => asked.response.end();
    call = asked;
  };
  const request = hangingUp();
  await until(() => call);
  request.destroy();
  await until(() => logged('request.aborted').length === 1);
  await until(() => call.response.closed);
  await pause(5);
  assert.equal(written.mock.callCount(), 0);
  assert.equal(logged('upstream.error').length, 0);
});

test('decisions: the log holds no text of a question or an answer', async () => {
  const secret = 'velvet-harbour';
  const hidden = {
    ...question,
    state: `state ${secret}`,
    questions: { [secret]: { type: 'choice', instructions: secret, criteria: { [secret]: secret } } },
  };
  const spoken = JSON.stringify({
    answers: { [secret]: { choice: secret } },
    error: { code: secret, message: secret },
  });
  for (const status of [200, 400, 401, 402, 404, 429, 500]) {
    answer = call => call.reply(status, spoken);
    await ask(hidden);
  }
  answer = call => call.request.destroy(new Error(secret));
  await ask(hidden);
  await ask(`{"model":"${gemini}","state":${secret}}`);
  await ask({ ...hidden, model: secret });
  await ask({ ...hidden, provider: { data_collection: secret } });
  await ask(hidden, { 'x-codex-router-endpoints': `${secret} ` });
  assert.ok(logs.length > 20);
  assert.deepEqual(
    logs.filter(line => line.includes(secret)),
    [],
  );
  const [started] = logged('upstream.response_started');
  assert.deepEqual([started.model, started.provider, started.status], [gemini, 'openrouter', 200]);
});
