import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import fs, { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { after, mock, test } from 'node:test';

// Exercise the router's request handler without network access or real credentials.
// Captures go into the env file's directory, the only location Windows allows.
const routerHome = mkdtempSync(join(tmpdir(), 'codex-router-home-'));
const rejectedRequestDir = routerHome;
process.env.CODEX_ROUTER_ENV_FILE = join(routerHome, 'openrouter.env');
// Isolation records from an earlier run: one inside the retention window, one past it.
const dayMs = 24 * 60 * 60 * 1000;
writeFileSync(
  join(routerHome, 'session-sides.json'),
  JSON.stringify({
    'isolation-stale': { side: 'openai', at: Date.now() - 25 * dayMs },
    'isolation-expired': { side: 'training', at: Date.now() - 31 * dayMs },
  }),
);
process.env.OPENROUTER_API_KEY = 'test-openrouter-key';
process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
// OpenAI's API is off unless a test sets the key through testKeyOverrides.
process.env.OPENAI_API_KEY = '';
process.env.CODEX_ROUTER_REJECTED_REQUEST_DIR = rejectedRequestDir;
process.env.CODEX_ROUTER_TOKEN = 'a'.repeat(64);
process.env.CODEX_ROUTER_PORT = '18766';
process.env.CODEX_ROUTER_LOG_LEVEL = 'info';
// OpenAI and Claude models listed here keep their protected side.
process.env.CODEX_ROUTER_TRAINING_MODELS =
  'vendor/trains,openai/gpt-6.2-sol,anthropic/claude-sonnet-5.5,gpt-6-astra,google/gemini-decision-2';
// Absent until a test writes it, so no test reads a real Codex catalog.
const modelCatalog = join(routerHome, 'models.json');
process.env.CODEX_MODEL_CATALOG = modelCatalog;
process.env.CODEX_ROUTER_PROVIDER_ORDER =
  'vendor/pinned = google-vertex/us, google-ai-studio; vendor/other=other-endpoint';
const clientHeaders = {
  host: '127.0.0.1:18766',
  'content-type': 'application/json',
  'x-codex-router-token': process.env.CODEX_ROUTER_TOKEN,
  authorization: 'Bearer test-codex-token',
  'chatgpt-account-id': 'test-account',
};
let handleRequest;
const forwarded = [];
const logEntries = [];
mock.method(console, 'log', line => logEntries.push(String(line)));
mock.method(console, 'error', line => logEntries.push(String(line)));
mock.method(http, 'createServer', handler => {
  handleRequest = handler;
  return { on() {}, listen: (_port, _host, ready) => ready() };
});
mock.method(https, 'request', (options, onResponse) => {
  const chunks = [];
  return new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk);
      callback();
    },
    final(callback) {
      const rawBody = Buffer.concat(chunks);
      const body = JSON.parse(rawBody.toString('utf8'));
      forwarded.push({ ...options, body, byteLength: rawBody.length });
      // Reproduce the Codex backend's rejection of plaintext reasoning input.
      const invalidIndex =
        options.hostname === 'chatgpt.com' && Array.isArray(body.input)
          ? body.input.findIndex(item => item?.type === 'reasoning' && item.content?.length > 0)
          : -1;
      const payload =
        invalidIndex >= 0
          ? { error: { code: 'array_above_max_length', param: `input[${invalidIndex}].content` } }
          : { id: 'resp_test', output: [] };
      const response = Readable.from([JSON.stringify(payload)]);
      response.statusCode = invalidIndex >= 0 ? 400 : 200;
      response.headers = {
        'content-type': 'application/json',
        'x-generation-id': 'gen_test',
        'x-provider-name': 'TestProvider',
        'x-request-id': 'req_test',
        'cf-ray': 'cf_test',
      };
      queueMicrotask(() => onResponse(response));
      callback();
    },
  });
});
const { captureDirectoryAllowed } = await import('../router/unified-router.mjs');
after(() => {
  mock.restoreAll();
  rmSync(routerHome, { recursive: true, force: true });
});

async function exchangeRaw(
  rawBody,
  headers = {},
  { method = 'POST', url = '/v1/responses', socket, recordStatus = true } = {},
) {
  const request = new PassThrough();
  Object.assign(request, {
    method,
    url,
    ...(socket ? { socket } : {}),
    headers: {
      ...clientHeaders,
      'content-length': '1',
      ...headers,
    },
  });
  const response = new PassThrough();
  response.headersSent = false;
  response.responseHeaders = {};
  response.writeHead = (status, responseHeaders = {}) => {
    if (recordStatus) response.statusCode = status;
    response.responseHeaders = responseHeaders;
    response.headersSent = true;
  };
  const chunks = [];
  response.on('data', chunk => chunks.push(chunk));
  const done = once(response, 'end');
  handleRequest(request, response);
  request.end(rawBody);
  await done;
  return {
    status: response.statusCode,
    headers: response.responseHeaders,
    rawBody: Buffer.concat(chunks).toString('utf8'),
  };
}

async function exchange(rawBody, headers = {}, options) {
  const result = await exchangeRaw(rawBody, headers, options);
  return { ...result, body: JSON.parse(result.rawBody) };
}

async function send(body, headers) {
  const result = await exchange(JSON.stringify(body), headers);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const upstream = forwarded.at(-1);
  assert.equal(Number(upstream.headers['content-length']), upstream.byteLength);
  return upstream;
}

function parsedLogEntries() {
  return logEntries.flatMap(line => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

function parseSse(rawBody) {
  return rawBody
    .split(/\r?\n/)
    .filter(line => line.startsWith('data: '))
    .map(line => JSON.parse(line.slice('data: '.length)));
}

function mockUpstreamSequence(t, responses) {
  let index = 0;
  t.mock.method(https, 'request', (options, onResponse) => {
    const chunks = [];
    return new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk);
        callback();
      },
      final(callback) {
        const rawBody = Buffer.concat(chunks);
        // A lookup such as the served-by report's GET sends no body.
        const body = rawBody.length > 0 ? JSON.parse(rawBody.toString('utf8')) : null;
        forwarded.push({ ...options, body, byteLength: rawBody.length });
        const spec = responses[index];
        index += 1;
        if (!spec) {
          callback(new Error(`Unexpected upstream request ${index}`));
          return;
        }
        const response = Readable.from(spec.chunks ?? [spec.body]);
        response.statusCode = spec.status;
        response.headers = {
          'content-type': spec.contentType || 'application/json',
          'x-generation-id': spec.generationId || `gen_reject_${index}`,
          'x-provider-name': '',
          'x-request-id': `req_${index}`,
          'cf-ray': `cf_${index}`,
          ...spec.headers,
        };
        queueMicrotask(() => onResponse(response));
        callback();
      },
    });
  });
}

const nativeReasoning = {
  type: 'reasoning',
  id: 'rs_native',
  summary: [{ type: 'summary_text', text: 'A native reasoning summary.' }],
  encrypted_content: 'test-native-ciphertext',
};
const deepseekReasoning = {
  type: 'reasoning',
  id: 'rs_tmp_example',
  summary: [],
  content: [{ type: 'reasoning_text', text: 'Synthetic provider reasoning.' }],
  encrypted_content: null,
};
const mixedHistory = [
  { role: 'user', content: 'howdy' },
  nativeReasoning,
  { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Howdy!' }] },
  { role: 'user', content: 'all good?' },
  deepseekReasoning,
  { type: 'message', id: 'msg_tmp_example', role: 'assistant', content: [{ type: 'output_text', text: 'All good.' }] },
  { role: 'user', content: 'not bad ha? this project?' },
];
const recoveryHistory = [
  {
    type: 'message',
    id: 'msg_current_developer',
    role: 'developer',
    content: [{ type: 'input_text', text: 'Current development instructions.' }],
  },
  ...Array.from({ length: 100 }, (_, index) => ({
    type: 'message',
    id: `msg_old_${index}`,
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: [{ type: index % 2 === 0 ? 'input_text' : 'output_text', text: `Old turn ${index}` }],
  })),
  {
    type: 'message',
    id: 'msg_current_user',
    role: 'user',
    content: [{ type: 'input_text', text: 'Continue the current task.' }],
  },
  {
    type: 'function_call',
    id: 'fc_current',
    call_id: 'call_current',
    name: 'exec_command',
    arguments: '{"cmd":"printf current"}',
  },
  {
    type: 'function_call_output',
    id: 'fco_current',
    call_id: 'call_current',
    output: 'current',
  },
];

test('OpenAI can continue mixed history after a DeepSeek turn', async () => {
  const upstream = await send({ model: 'gpt-6-astra', input: mixedHistory, reasoning: { effort: 'max' } });
  assert.equal(upstream.hostname, 'chatgpt.com');
  assert.equal(upstream.path, '/backend-api/codex/responses');
  assert.deepEqual(
    upstream.body.input,
    mixedHistory.filter(item => item !== deepseekReasoning),
  );
  assert.deepEqual(upstream.body.reasoning, { effort: 'max' });
  assert.equal(upstream.headers.authorization, 'Bearer test-codex-token');
  assert.equal(upstream.headers['chatgpt-account-id'], 'test-account');
});

test('DeepSeek structured output stays on DeepSeek as JSON mode with the schema appended last', async () => {
  const schema = { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] };
  const format = { type: 'json_schema', name: 'observation', strict: true, schema };
  for (const model of [
    'deepseek/deepseek-v4.1-flash-1017',
    'openrouter/deepseek/deepseek-v4.1-flash-1017',
    'ultra-spark/deepseek-v4.1-flash-1017',
  ]) {
    for (const headers of [{}, { 'x-codex-routing-policy': 'preserve-model-v1' }]) {
      const upstream = await send({ model, input: mixedHistory, text: { format, verbosity: 'low' } }, headers);
      assert.equal(upstream.hostname, 'openrouter.ai');
      assert.equal(upstream.body.model, 'deepseek/deepseek-v4.1-flash-1017');
      assert.deepEqual(upstream.body.text, { format: { type: 'json_object' }, verbosity: 'low' });
      // The original history is an unchanged prefix, so cached tokens still apply.
      assert.deepEqual(upstream.body.input.slice(0, mixedHistory.length), mixedHistory);
      const instruction = upstream.body.input.at(-1);
      assert.equal(instruction.role, 'developer');
      // The format's name is no key to wrap the answer in: told of "a JSON object
      // named observation", DeepSeek wrapped 18 of 60 answers in that key.
      assert.doesNotMatch(instruction.content[0].text, /named|observation/);
      assert.match(instruction.content[0].text, /at the top level, not wrapped/);
      assert.ok(instruction.content[0].text.includes(JSON.stringify(schema)));
      const forwardedLog = parsedLogEntries()
        .filter(entry => entry.event === 'request.forwarded')
        .at(-1);
      assert.equal(forwardedLog.structuredOutputAdapted, true);
    }
  }
  const stringInput = await send({ model: 'deepseek/deepseek-v4.1-flash-1017', input: 'Paris?', text: { format } });
  assert.deepEqual(stringInput.body.input[0], { role: 'user', content: 'Paris?' });
});

test('structured output on other OpenRouter models and DeepSeek JSON mode pass through unchanged', async () => {
  const schemaFormat = { type: 'json_schema', name: 'result', schema: { type: 'object' } };
  for (const [model, format] of [
    ['openrouter/vendor/model', schemaFormat],
    ['openrouter/meta/muse-ember-1.1', schemaFormat],
    ['deepseek/deepseek-v4.1-flash-1017', { type: 'json_object' }],
  ]) {
    for (const headers of [{}, { 'x-codex-routing-policy': 'preserve-model-v1' }]) {
      const upstream = await send({ model, input: 'Synthetic request', text: { format } }, headers);
      assert.equal(upstream.hostname, 'openrouter.ai');
      assert.equal(upstream.body.model, model.replace(/^openrouter\//, ''));
      assert.deepEqual(upstream.body.text.format, format);
      assert.equal(upstream.body.input, 'Synthetic request');
    }
  }
});

test('preserve-model text requests keep OpenRouter model selection without requiring OpenAI login', async () => {
  for (const model of ['deepseek/deepseek-v4.1-flash-1017', 'openrouter/vendor/model']) {
    const upstream = await send(
      { model, input: 'Synthetic request', text: { format: { type: 'text' } } },
      {
        'x-codex-routing-policy': 'preserve-model-v1',
        authorization: undefined,
      },
    );
    assert.equal(upstream.body.model, model.replace(/^openrouter\//, ''));
    assert.equal(upstream.hostname, 'openrouter.ai');
    assert.equal(upstream.headers['x-codex-routing-policy'], undefined);
    assert.equal(upstream.headers['chatgpt-account-id'], undefined);
  }
});

test('preserve-model policy leaves native structured output on the requested native model', async () => {
  const format = { type: 'json_schema', name: 'result', schema: { type: 'object' } };
  const upstream = await send(
    { model: 'gpt-6-astra', input: 'Synthetic request', text: { format } },
    { 'x-codex-routing-policy': 'preserve-model-v1' },
  );
  assert.equal(upstream.hostname, 'chatgpt.com');
  assert.equal(upstream.body.model, 'gpt-6-astra');
  assert.deepEqual(upstream.body.text.format, format);
  assert.equal(upstream.headers['x-codex-routing-policy'], undefined);
});

test('the API page names every key of /health, and every value a caller may send', async () => {
  const page = readFileSync(new URL('../docs/api.md', import.meta.url), 'utf8');
  const { body } = await exchange('', {}, { method: 'GET', url: '/health' });
  const { thinkingOff, ...capabilities } = body.capabilities;
  const names = [
    ...Object.keys(body),
    ...Object.keys(body.capabilities),
    ...Object.keys(thinkingOff),
    ...Object.values(capabilities)
      .flat()
      .filter(value => typeof value === 'string'),
  ];
  assert.ok(['isolationRecords', 'evidenceModes', 'session-v3', 'judge'].every(name => names.includes(name)));
  assert.deepEqual(
    names.filter(name => !page.includes(`\`${name}\``)),
    [],
  );
});

test('routing capabilities and implementation revision are discoverable; unknown policies fail closed', async () => {
  const health = await exchange('', {}, { method: 'GET', url: '/health' });
  assert.deepEqual(health.body.capabilities.routingPolicies, ['preserve-model-v1']);
  assert.equal(health.body.capabilities.openrouterRejectionRecovery, 'completed-diagnostic-v1');
  assert.equal(health.body.capabilities.providerIsolation, 'session-v3');
  assert.equal(health.body.isolationRecords, 'ok');
  assert.match(health.body.revision, /^[a-f0-9]{64}$/);
  assert.equal(health.body.capabilities.revisionPrecondition, true);
  // The verifier matches it against the service's own process.
  assert.equal(health.body.pid, process.pid);
  const count = forwarded.length;
  const result = await exchange(JSON.stringify({ model: 'deepseek/example' }), { 'x-codex-routing-policy': 'typo' });
  assert.equal(result.status, 400);
  assert.equal(forwarded.length, count);
});

test('a decision model the operator lists as training on its inputs is refused at its own address', async () => {
  const count = forwarded.length;
  const url = '/v1/decisions';
  const question = { state: 'Synthetic', questions: { sure: { type: 'noul' } } };
  const gemini = JSON.stringify({ model: 'openrouter/google/gemini-decision-2', ...question });
  const refused = await exchange(gemini, {}, { url });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, 'data_policy');
  assert.equal(forwarded.length, count);
  const luna = JSON.stringify({ model: 'openrouter/openai/gpt-6-luna-decisions', ...question });
  assert.equal((await exchange(luna, {}, { url })).status, 200);
  assert.equal(forwarded.length, count + 1);
});

test('revision preconditions reject stale or malformed revisions before either upstream', async () => {
  const health = await exchange('', {}, { method: 'GET', url: '/health' });
  for (const model of ['gpt-6-astra', 'deepseek/example', 'openrouter/vendor/model']) {
    const count = forwarded.length;
    for (const [revision, status, code] of [
      ['0'.repeat(64), 409, 'router_revision_mismatch'],
      ['invalid', 400, 'invalid_router_revision'],
      ['', 400, 'invalid_router_revision'],
      [['a'.repeat(64), 'b'.repeat(64)], 400, 'invalid_router_revision'],
    ]) {
      const result = await exchange(JSON.stringify({ model }), { 'x-codex-router-revision': revision });
      assert.equal(result.status, status);
      assert.equal(result.body.error.code, code);
      assert.equal(forwarded.length, count);
    }
    const upstream = await send(
      { model, input: 'Synthetic revision check' },
      {
        'x-codex-router-revision': health.body.revision,
        'x-codex-routing-policy': 'preserve-model-v1',
      },
    );
    assert.equal(forwarded.length, count + 1);
    assert.equal(upstream.headers['x-codex-router-revision'], undefined);
    assert.equal(upstream.body.model, model.replace(/^openrouter\//, ''));
  }
  assert.equal(
    (
      await exchange('{}', {
        'x-codex-router-token': undefined,
        'x-codex-router-revision': 'invalid',
      })
    ).status,
    401,
  );
});

test('native reasoning, messages, tool calls, and tool results survive unchanged', async () => {
  const input = [
    nativeReasoning,
    { ...nativeReasoning, id: 'rs_empty', content: [] },
    { type: 'reasoning', id: 'rs_reference', summary: [] },
    { type: 'reasoning', id: 'rs_summary', summary: [{ type: 'summary_text', text: 'Summary only.' }] },
    { type: 'function_call', call_id: 'call_test', name: 'lookup', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call_test', output: 'found' },
    { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'Found it.' }] },
    { role: 'user', content: [{ type: 'input_text', text: 'Continue.' }] },
  ];
  const upstream = await send({ model: 'gpt-6-astra', input });
  assert.deepEqual(upstream.body.input, input);
});

test('reasoning with encrypted content retains it while omitting plaintext content', async () => {
  const input = [{ ...nativeReasoning, content: deepseekReasoning.content }];
  const upstream = await send({ model: 'gpt-6-astra', input });
  assert.deepEqual(upstream.body.input, [nativeReasoning]);
});

test('DeepSeek and other OpenRouter routes retain their reasoning history', async () => {
  for (const model of ['deepseek/deepseek-v4.1-flash-1017', 'openrouter/vendor/model']) {
    const upstream = await send({ model, input: mixedHistory, reasoning: { effort: 'xhigh' } });
    assert.equal(upstream.hostname, 'openrouter.ai');
    assert.equal(upstream.path, '/api/v1/responses');
    assert.equal(upstream.body.model, model.replace(/^openrouter\//, ''));
    assert.deepEqual(upstream.body.input, mixedHistory);
    assert.deepEqual(upstream.body.reasoning, { effort: model.startsWith('deepseek/') ? 'max' : 'xhigh' });
    assert.equal(upstream.headers.authorization, 'Bearer test-openrouter-key');
    assert.equal(upstream.headers['chatgpt-account-id'], undefined);
  }
});

test('only DeepSeek reasoning efforts are remapped; other OpenRouter models keep standard efforts', async () => {
  for (const [requested, deepseek] of [
    ['minimal', 'low'],
    ['low', 'low'],
    ['medium', 'high'],
    ['high', 'high'],
    ['xhigh', 'max'],
    ['max', 'max'],
    ['none', 'none'],
  ]) {
    for (const model of [
      'deepseek/deepseek-v4.1-flash-1017',
      'openrouter/deepseek/deepseek-v4.1-flash-1017',
      'ultra-spark/deepseek-v4.1-flash-1017',
    ]) {
      const upstream = await send({ model, input: 'Hello', reasoning: { effort: requested } });
      assert.deepEqual(upstream.body.reasoning, { effort: deepseek });
    }
    const muse = await send({
      model: 'openrouter/meta/muse-ember-1.1',
      input: 'Hello',
      reasoning: { effort: requested },
    });
    assert.equal(muse.body.model, 'meta/muse-ember-1.1');
    assert.deepEqual(muse.body.reasoning, { effort: requested });
  }
});

test('Claude requests through OpenRouter get automatic prompt caching; other models do not', async () => {
  for (const model of ['openrouter/anthropic/claude-sonnet-5.5', 'openrouter/anthropic/claude-opus-5.5']) {
    const logsBefore = parsedLogEntries().length;
    const upstream = await send({ model, input: 'Hello', reasoning: { effort: 'xhigh', summary: 'auto' } });
    assert.equal(upstream.hostname, 'openrouter.ai');
    assert.equal(upstream.body.model, model.slice('openrouter/'.length));
    assert.deepEqual(upstream.body.cache_control, { type: 'ephemeral' });
    assert.deepEqual(upstream.body.reasoning, { effort: 'xhigh', summary: 'auto' });
    const forwardedLog = parsedLogEntries()
      .slice(logsBefore)
      .find(entry => entry.event === 'request.forwarded');
    assert.equal(forwardedLog.promptCachingAdded, true);
  }
  // A caller's own cache setting is kept as sent.
  const explicit = await send({
    model: 'openrouter/anthropic/claude-sonnet-5.5',
    input: 'Hello',
    cache_control: { type: 'ephemeral', ttl: '1h' },
  });
  assert.deepEqual(explicit.body.cache_control, { type: 'ephemeral', ttl: '1h' });
  for (const model of ['deepseek/deepseek-v4.1-flash-1017', 'openrouter/meta/muse-ember-1.1']) {
    const upstream = await send({ model, input: 'Hello' });
    assert.equal(upstream.body.cache_control, undefined, model);
  }
});

test('configured OpenRouter endpoint preferences apply only to their model', async () => {
  const logsBefore = parsedLogEntries().length;
  const pinned = await send({ model: 'openrouter/vendor/pinned', input: 'Hello' });
  assert.deepEqual(pinned.body.provider, { order: ['google-vertex/us', 'google-ai-studio'] });
  const forwardedLog = parsedLogEntries()
    .slice(logsBefore)
    .find(entry => entry.event === 'request.forwarded');
  assert.deepEqual(forwardedLog.providerOrder, ['google-vertex/us', 'google-ai-studio']);

  const unpinned = await send({ model: 'openrouter/vendor/model', input: 'Hello' });
  assert.equal(unpinned.body.provider, undefined);
  const explicit = await send({ model: 'openrouter/vendor/pinned', input: 'Hello', provider: { only: ['custom'] } });
  assert.deepEqual(explicit.body.provider, { only: ['custom'] });
  const native = await send({ model: 'vendor/pinned', input: 'Hello' });
  assert.equal(native.hostname, 'chatgpt.com');
  assert.equal(native.body.provider, undefined);
});

test('native OpenAI and training-tier models never share a session, including its spawned agents', async () => {
  const inSession = id => ({ 'session-id': id });
  const refused = async (model, id) => {
    const count = forwarded.length;
    const result = await exchange(JSON.stringify({ model, input: 'Hello' }), inSession(id));
    assert.equal(result.status, 409, model);
    assert.equal(result.body.error.code, 'provider_isolation');
    assert.equal(forwarded.length, count);
  };
  await send({ model: 'gpt-6-astra', input: 'Hello' }, inSession('isolation-openai'));
  await refused('openrouter/vendor/trains', 'isolation-openai');
  await send({ model: 'deepseek/deepseek-v4.1-flash-1017', input: 'Hello' }, inSession('isolation-openai'));

  // A listed training model and its spawned agents share one session and one side.
  await send({ model: 'openrouter/vendor/trains', input: 'Hello' }, inSession('isolation-training'));
  await send(
    { model: 'openrouter/vendor/trains', input: 'Hello' },
    { 'session-id': 'isolation-training', 'thread-id': 'isolation-worker' },
  );
  await refused('gpt-6-astra', 'isolation-training');

  // Earlier Codex versions sent session_id; it identifies the same session.
  await refused('gpt-6-astra', 'isolation-training');
  const legacy = await exchange(JSON.stringify({ model: 'gpt-6-astra', input: 'Hello' }), {
    session_id: 'isolation-training',
  });
  assert.equal(legacy.status, 409);

  // Without a session ID there is nothing to isolate.
  await send({ model: 'gpt-6-astra', input: 'Hello' });
  await send({ model: 'openrouter/vendor/trains', input: 'Hello' });

  const sidesFile = join(routerHome, 'session-sides.json');
  const sides = JSON.parse(readFileSync(sidesFile, 'utf8'));
  assert.equal(sides['isolation-openai'].side, 'openai');
  assert.equal(sides['isolation-training'].side, 'training');
  assert.doesNotMatch(readFileSync(sidesFile, 'utf8'), /Hello/);
  if (process.platform !== 'win32') assert.equal(statSync(sidesFile).mode & 0o777, 0o600);
});

test('Claude and training-tier models never share a session; Claude may share one with OpenAI and DeepSeek', async () => {
  const inSession = id => ({ 'session-id': id });
  const claude = 'openrouter/anthropic/claude-sonnet-5.5';
  const refused = async (model, id, message) => {
    const count = forwarded.length;
    const result = await exchange(JSON.stringify({ model, input: 'Hello' }), inSession(id));
    assert.equal(result.status, 409, model);
    assert.equal(result.body.error.code, 'provider_isolation');
    assert.match(result.body.error.message, message);
    assert.equal(forwarded.length, count);
  };
  await send({ model: claude, input: 'Hello' }, inSession('isolation-claude'));
  await refused('openrouter/vendor/trains', 'isolation-claude', /already used a Claude model/);
  await send({ model: 'deepseek/deepseek-v4.1-flash-1017', input: 'Hello' }, inSession('isolation-claude'));
  // Muse Spark 1.3 is not a training-tier model.
  const museStandard = await send(
    { model: 'openrouter/meta/muse-spark-1.3', input: 'Hello' },
    inSession('isolation-claude'),
  );
  assert.equal(museStandard.body.model, 'meta/muse-spark-1.3');
  assert.equal(museStandard.body.provider.data_collection, 'deny');
  await send({ model: 'gpt-6-astra', input: 'Hello' }, inSession('isolation-claude'));
  await send({ model: 'openrouter/anthropic/claude-opus-5.5', input: 'Hello' }, inSession('isolation-claude'));

  await send({ model: 'openrouter/vendor/trains', input: 'Hello' }, inSession('isolation-trains'));
  await refused(claude, 'isolation-trains', /Start a new thread to use a Claude model/);

  // A session that began on OpenAI may add Claude and still refuses the training tier.
  await send({ model: 'gpt-6-astra', input: 'Hello' }, inSession('isolation-openai-claude'));
  await send({ model: claude, input: 'Hello' }, inSession('isolation-openai-claude'));
  await refused('openrouter/vendor/trains', 'isolation-openai-claude', /an OpenAI model/);

  const sides = JSON.parse(readFileSync(join(routerHome, 'session-sides.json'), 'utf8'));
  assert.equal(sides['isolation-claude'].side, 'anthropic');
  assert.equal(sides['isolation-openai-claude'].side, 'openai');
});

test('OpenAI models on OpenRouter stay apart from the training tier, as the native ones do', async () => {
  const inSession = id => ({ 'session-id': id });
  const refused = async (model, id, message) => {
    const count = forwarded.length;
    const result = await exchange(JSON.stringify({ model, input: 'Hello' }), inSession(id));
    assert.equal(result.status, 409, model);
    assert.equal(result.body.error.code, 'provider_isolation');
    assert.match(result.body.error.message, message);
    assert.equal(forwarded.length, count);
  };
  for (const name of ['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6.1-terra', 'gpt-6-luna']) {
    const model = `openrouter/openai/${name}`;
    const session = `isolation-${name}`;
    // The prefix decides the route, so the native model of the same name is untouched.
    const onOpenRouter = await send({ model, input: 'Hello' }, inSession(session));
    assert.equal(onOpenRouter.hostname, 'openrouter.ai');
    assert.equal(onOpenRouter.body.model, `openai/${name}`);
    assert.equal(onOpenRouter.body.provider.data_collection, 'deny');
    const native = await send({ model: name, input: 'Hello' }, inSession(session));
    assert.equal(native.hostname, 'chatgpt.com');
    assert.equal(native.body.model, name);
    await refused('openrouter/vendor/trains', session, /already used an OpenAI model/);
    await send({ model: 'openrouter/vendor/trains', input: 'Hello' }, inSession(`${session}-training`));
    await refused(model, `${session}-training`, /Start a new thread to use an OpenAI model/);
  }
});

test('non-training Ultra Spark keeps its whole session off collecting endpoints and away from the training tier', async () => {
  const inSession = id => ({ 'session-id': id });
  const lead = 'ultra-spark-private/deepseek-v4.1-flash-1017';
  // Even without a session ID, the lead reaches only endpoints that do not collect data.
  const bare = await send({ model: lead, input: 'Hello' });
  assert.equal(bare.hostname, 'openrouter.ai');
  assert.equal(bare.body.model, 'deepseek/deepseek-v4.1-flash-1017');
  assert.equal(bare.body.provider.data_collection, 'deny');
  await send({ model: lead, input: 'Hello' }, inSession('private-lead'));
  for (const model of ['openrouter/meta/muse-spark-1.3', 'deepseek/deepseek-v4.1-flash-1017']) {
    const upstream = await send({ model, input: 'Hello' }, inSession('private-lead'));
    assert.equal(upstream.body.provider.data_collection, 'deny', model);
  }
  await send({ model: 'anthropic/claude-sonnet-5-5', input: 'Hello' }, inSession('private-lead'));
  const count = forwarded.length;
  const training = await exchange(
    JSON.stringify({ model: 'openrouter/vendor/trains', input: 'Hello' }),
    inSession('private-lead'),
  );
  assert.equal(training.status, 409);
  assert.match(training.body.error.message, /already used the non-training tier/);
  assert.equal(forwarded.length, count);
  // A training-tier session cannot switch to it either.
  await send({ model: 'openrouter/vendor/trains', input: 'Hello' }, inSession('training-lead'));
  const refused = await exchange(JSON.stringify({ model: lead, input: 'Hello' }), inSession('training-lead'));
  assert.equal(refused.status, 409);
  assert.match(refused.body.error.message, /Start a new thread to use the non-training tier/);
  const sides = JSON.parse(readFileSync(join(routerHome, 'session-sides.json'), 'utf8'));
  assert.equal(sides['private-lead'].side, 'private');
});

test('the deny data policy keeps a request off collecting endpoints and the training tier, with or without a session', async () => {
  const deny = { 'x-codex-router-data-policy': 'deny' };
  // Without a session: the deny, merged with the router's own endpoint order; the header goes nowhere.
  const before = parsedLogEntries().length;
  const pinned = await send({ model: 'openrouter/vendor/pinned', input: 'Hello' }, deny);
  assert.deepEqual(pinned.body.provider, { order: ['google-vertex/us', 'google-ai-studio'], data_collection: 'deny' });
  assert.equal(pinned.headers['x-codex-router-data-policy'], undefined);
  assert.equal(
    parsedLogEntries()
      .slice(before)
      .find(entry => entry.event === 'request.forwarded').requestDataPolicy,
    'deny',
  );
  const claude = await send({ model: 'openrouter/anthropic/claude-sonnet-5.5', input: 'Hello' }, deny);
  assert.equal(claude.body.provider.data_collection, 'deny');
  const count = forwarded.length;
  const training = await exchange(JSON.stringify({ model: 'openrouter/vendor/trains', input: 'Hello' }), deny);
  assert.equal(training.status, 409);
  assert.equal(training.body.error.code, 'data_policy');
  assert.equal(forwarded.length, count);
  // A session with no side yet becomes non-training, for its later requests too.
  await send({ model: 'deepseek/deepseek-v4.1-flash-1017', input: 'Hello' }, { ...deny, 'session-id': 'deny-policy' });
  const later = await exchange(JSON.stringify({ model: 'openrouter/vendor/trains', input: 'Hello' }), {
    'session-id': 'deny-policy',
  });
  assert.equal(later.status, 409);
  assert.equal(later.body.error.code, 'provider_isolation');
  const health = await exchange('', {}, { method: 'GET', url: '/health' });
  assert.deepEqual(health.body.capabilities.dataPolicies, ['deny']);
  const unknown = await exchange(JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', input: 'Hello' }), {
    'x-codex-router-data-policy': 'allow',
  });
  assert.equal(unknown.status, 400);
  // Without the header nothing changes.
  const plain = await send({ model: 'openrouter/vendor/pinned', input: 'Hello' });
  assert.deepEqual(plain.body.provider, { order: ['google-vertex/us', 'google-ai-studio'] });
});

test('X-Codex-Router-Endpoints pins OpenRouter endpoints in its order, with no fallbacks', async () => {
  const pin = { 'x-codex-router-endpoints': 'deepinfra/fp8, fireworks' };
  const pinned = await send({ model: 'deepseek/deepseek-v4.1-flash-1017', input: 'Hello' }, pin);
  assert.deepEqual(pinned.body.provider, { order: ['deepinfra/fp8', 'fireworks'], allow_fallbacks: false });
  assert.equal(pinned.headers['x-codex-router-endpoints'], undefined);
  // It replaces the router's configured order, and the deny policy joins it.
  const both = await send(
    { model: 'openrouter/vendor/pinned', input: 'Hello' },
    { ...pin, 'x-codex-router-data-policy': 'deny' },
  );
  assert.deepEqual(both.body.provider, {
    order: ['deepinfra/fp8', 'fireworks'],
    allow_fallbacks: false,
    data_collection: 'deny',
  });
  const tooMany = Array.from({ length: 17 }, (_, index) => `endpoint-${index}`).join(',');
  for (const value of ['', 'fire works', 'deepinfra,,fireworks', '/fireworks', tooMany]) {
    const count = forwarded.length;
    const result = await exchange(JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', input: 'Hello' }), {
      'x-codex-router-endpoints': value,
    });
    assert.equal(result.status, 400, value);
    assert.equal(forwarded.length, count);
  }
  const conflict = await exchange(
    JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', input: 'Hello', provider: { order: ['deepseek'] } }),
    pin,
  );
  assert.equal(conflict.status, 400);
  // OpenRouter's provider settings, when sent, must be an object.
  for (const provider of ['x', null, ['fireworks']]) {
    const count = forwarded.length;
    const result = await exchange(
      JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', input: 'Hello', provider }),
      pin,
    );
    assert.equal(result.status, 400, JSON.stringify(provider));
    assert.equal(forwarded.length, count);
  }
  const health = await exchange('', {}, { method: 'GET', url: '/health' });
  assert.equal(health.body.capabilities.endpointPins, true);
});

test('Ultra Spark Ember pins its workers to Muse Ember 1.1, and non-training Ultra Spark to Muse Spark 1.3', async () => {
  const lead = id => ({ 'session-id': id, 'thread-id': id });
  const worker = (id, thread) => ({ 'session-id': id, 'thread-id': thread });
  const ember = 'openrouter/meta/muse-ember-1.1';
  const standard = 'openrouter/meta/muse-spark-1.3';
  for (const version of ['1017', '1214']) {
    const emberLead = `policy-ember-${version}`;
    const privateLead = `policy-private-${version}`;
    await send({ model: `ultra-spark/deepseek-v4.1-flash-${version}`, input: 'Lead Ember.' }, lead(emberLead));
    const emberWorker = await send({ model: ember, input: 'Ember worker.' }, worker(emberLead, `${emberLead}-worker`));
    assert.equal(emberWorker.body.model, 'meta/muse-ember-1.1');
    const wrongEmber = await exchange(
      JSON.stringify({ model: standard, input: 'Wrong worker.' }),
      worker(emberLead, `${emberLead}-wrong`),
    );
    assert.equal(wrongEmber.status, 409);
    assert.equal(wrongEmber.body.error.code, 'subagent_model_mismatch');
    assert.match(wrongEmber.body.error.message, /muse-ember-1\.1/);

    await send(
      { model: `ultra-spark-private/deepseek-v4.1-flash-${version}`, input: 'Lead private.' },
      lead(privateLead),
    );
    await send({ model: standard, input: 'Private worker.' }, worker(privateLead, `${privateLead}-worker`));
    const wrongPrivate = await exchange(
      JSON.stringify({ model: ember, input: 'Wrong worker.' }),
      worker(privateLead, `${privateLead}-wrong`),
    );
    assert.equal(wrongPrivate.status, 409);
    assert.equal(wrongPrivate.body.error.code, 'subagent_model_mismatch');
    assert.match(wrongPrivate.body.error.message, /muse-spark-1\.3 workers/);

    const sides = JSON.parse(readFileSync(join(routerHome, 'session-sides.json'), 'utf8'));
    assert.equal(sides[emberLead].workerModel, ember);
    assert.equal(sides[privateLead].workerModel, standard);
  }

  // A normal Muse thread outside Ultra Spark is not pinned by this policy.
  const direct = await send({ model: standard, input: 'Direct thread.' }, { 'session-id': 'policy-direct' });
  assert.equal(direct.body.model, 'meta/muse-spark-1.3');
});

test("Ultra Spark Ember sessions carry the deny on the lead's and the workers' requests, and refuse the training tier", async () => {
  for (const version of ['1017', '1214']) {
    const leadModel = `ultra-spark/deepseek-v4.1-flash-${version}`;
    const session = `ember-deny-${version}`;
    // Even without a session ID, the lead reaches only endpoints that do not collect data.
    const bare = await send({ model: leadModel, input: 'Hello' });
    assert.equal(bare.body.model, `deepseek/deepseek-v4.1-flash-${version}`);
    assert.equal(bare.body.provider.data_collection, 'deny');
    const lead = await send({ model: leadModel, input: 'Hello' }, { 'session-id': session, 'thread-id': session });
    assert.equal(lead.body.provider.data_collection, 'deny');
    const worker = await send(
      { model: 'openrouter/meta/muse-ember-1.1', input: 'Chore.' },
      { 'session-id': session, 'thread-id': `${session}-worker` },
    );
    assert.equal(worker.body.provider.data_collection, 'deny');
    const count = forwarded.length;
    const training = await exchange(JSON.stringify({ model: 'openrouter/vendor/trains', input: 'Hello' }), {
      'session-id': session,
    });
    assert.equal(training.status, 409);
    assert.equal(training.body.error.code, 'provider_isolation');
    assert.equal(forwarded.length, count);
    assert.equal(JSON.parse(readFileSync(join(routerHome, 'session-sides.json'), 'utf8'))[session].side, 'private');
  }
});

test('Ultra Spark Ember shares a session with OpenAI and Claude models', async () => {
  const session = { 'session-id': 'ember-shared' };
  await send({ model: 'gpt-6-astra', input: 'Hello' }, session);
  await send({ model: 'ultra-spark/deepseek-v4.1-flash-1214', input: 'Hello' }, session);
  await send({ model: 'openrouter/anthropic/claude-sonnet-5.5', input: 'Hello' }, session);
  const native = await send({ model: 'gpt-6-astra', input: 'Hello' }, session);
  assert.equal(native.hostname, 'chatgpt.com');
  // Ultra Spark makes the shared session private for good.
  assert.equal(
    JSON.parse(readFileSync(join(routerHome, 'session-sides.json'), 'utf8'))['ember-shared'].side,
    'private',
  );
});

test('the 1214 Ultra Spark leads route and pin like the 1017 ones, also when a lead switches between them', async () => {
  const session = 'mixed-leads';
  const lead = { 'session-id': session, 'thread-id': session };
  const worker = thread => ({ 'session-id': session, 'thread-id': thread });
  const upstream = await send({ model: 'ultra-spark/deepseek-v4.1-flash-1214', input: 'Lead on 1214.' }, lead);
  assert.equal(upstream.body.model, 'deepseek/deepseek-v4.1-flash-1214');
  assert.match(upstream.body.instructions ?? JSON.stringify(upstream.body.input), /./);
  await send({ model: 'openrouter/meta/muse-ember-1.1', input: 'Ember worker.' }, worker('mixed-ember'));
  // The main thread moves to non-training Ultra Spark on 1017: its pin follows.
  await send({ model: 'ultra-spark-private/deepseek-v4.1-flash-1017', input: 'Lead on 1017.' }, lead);
  const stale = await exchange(
    JSON.stringify({ model: 'openrouter/meta/muse-ember-1.1', input: 'Ember worker.' }),
    worker('mixed-ember-again'),
  );
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, 'subagent_model_mismatch');
  await send({ model: 'openrouter/meta/muse-spark-1.3', input: 'Standard worker.' }, worker('mixed-standard'));
  // A worker on the lead model itself is not the pinned worker model.
  const asLead = await exchange(
    JSON.stringify({ model: 'ultra-spark/deepseek-v4.1-flash-1214', input: 'Inherited.' }),
    worker('mixed-inherited'),
  );
  assert.equal(asLead.status, 409);
  const sides = JSON.parse(readFileSync(join(routerHome, 'session-sides.json'), 'utf8'));
  assert.equal(sides[session].leadModel, 'ultra-spark-private/deepseek-v4.1-flash-1017');
  assert.equal(sides[session].workerModel, 'openrouter/meta/muse-spark-1.3');
});

test('a retired Contributor model gets a diagnostic naming Muse Ember 1.1, and nothing is forwarded', async () => {
  for (const model of ['openrouter/meta/muse-spark-1.3-contributor']) {
    const count = forwarded.length;
    const result = await exchangeRaw(JSON.stringify({ model, input: 'Hello', stream: true }), {
      'session-id': 'retired',
    });
    assert.equal(result.status, 200, model);
    assert.equal(result.headers['x-codex-router-diagnostic'], 'model-retired');
    assert.match(
      result.rawBody,
      /\[router diagnostic\] openrouter\/meta\/muse-spark-1\.3-contributor was retired by its provider/,
    );
    assert.match(result.rawBody, /openrouter\/meta\/muse-ember-1\.1/);
    assert.match(result.rawBody, /response\.completed/);
    assert.equal(forwarded.length, count, model);
  }
  assert.equal(
    parsedLogEntries().findLast(entry => entry.event === 'model.retired').model,
    'openrouter/meta/muse-spark-1.3-contributor',
  );
  // The retired slug claims no side, so the session stays open to every model.
  assert.equal(JSON.parse(readFileSync(join(routerHome, 'session-sides.json'), 'utf8')).retired, undefined);
  await send({ model: 'gpt-6-astra', input: 'Hello' }, { 'session-id': 'retired' });
});

test("the worker pin follows the main thread's model when it leaves Ultra Spark and returns", async () => {
  const session = 'policy-switch';
  const lead = { 'session-id': session, 'thread-id': session };
  const worker = thread => ({ 'session-id': session, 'thread-id': thread });
  const luna = 'openrouter/openai/gpt-6-luna';
  await send({ model: 'ultra-spark-private/deepseek-v4.1-flash-1017', input: 'Lead private.' }, lead);
  await send({ model: luna, input: 'Main thread on Luna.' }, lead);
  const lunaWorker = await send({ model: luna, input: 'Luna worker.' }, worker('policy-switch-luna'));
  assert.equal(lunaWorker.body.model, 'openai/gpt-6-luna');
  assert.equal(lunaWorker.body.provider.data_collection, 'deny');
  assert.equal(
    JSON.parse(readFileSync(join(routerHome, 'session-sides.json'), 'utf8'))[session].workerModel,
    undefined,
  );

  await send({ model: 'ultra-spark-private/deepseek-v4.1-flash-1017', input: 'Back to Ultra Spark.' }, lead);
  const pinned = await exchange(
    JSON.stringify({ model: luna, input: 'Luna worker again.' }),
    worker('policy-switch-again'),
  );
  assert.equal(pinned.status, 409);
  assert.equal(pinned.body.error.code, 'subagent_model_mismatch');
});

test('isolation records survive restarts and refresh on use, and a training side expires after 30 idle days', async () => {
  const muse = { model: 'openrouter/vendor/trains', input: 'Hello' };
  // A record loaded from disk is enforced, and a neutral request refreshes it.
  await send({ model: 'deepseek/deepseek-v4.1-flash-1017', input: 'Hello' }, { 'session-id': 'isolation-stale' });
  const refreshed = JSON.parse(readFileSync(join(routerHome, 'session-sides.json'), 'utf8'))['isolation-stale'];
  assert.equal(refreshed.side, 'openai');
  assert.ok(Date.now() - refreshed.at < 60000);
  const blocked = await exchange(JSON.stringify(muse), { 'session-id': 'isolation-stale' });
  assert.equal(blocked.status, 409);
  // A training side past the retention window was dropped when the router started.
  await send({ model: 'openrouter/openai/gpt-6-luna', input: 'Hello' }, { 'session-id': 'isolation-expired' });
});

test('OpenRouter continuation is stateless without forwarding the native session ID', async () => {
  const upstream = await send(
    {
      model: 'deepseek/deepseek-v4.1-flash-1017',
      input: 'Continue after a tool call',
      previous_response_id: 'resp_upstream_state',
      store: true,
    },
    { 'session-id': 'codex-thread-session' },
  );
  assert.equal(upstream.headers['session-id'], undefined);
  assert.equal(upstream.body.previous_response_id, undefined);
  assert.equal(upstream.body.store, false);
  const forwardedLog = parsedLogEntries()
    .filter(entry => entry.event === 'request.forwarded')
    .at(-1);
  assert.equal(forwardedLog.stateReset, true);

  const native = await send(
    { model: 'gpt-6-astra', input: 'Native continuation', store: true },
    { 'session-id': 'native-session', 'thread-id': 'native-thread', 'x-codex-window-id': 'native-window' },
  );
  assert.equal(native.headers['session-id'], 'native-session');
  assert.equal(native.headers['thread-id'], 'native-thread');
  assert.equal(native.headers['x-codex-window-id'], 'native-window');
  assert.equal(native.body.store, true);
});

test('OpenRouter tool history drops invalid records and keeps one ordered output per call', async () => {
  const firstCall = { type: 'function_call', call_id: 'call_first', name: 'lookup', arguments: '{}' };
  const secondCall = { type: 'function_call', call_id: 'call_second', name: 'lookup', arguments: '{}' };
  const firstOutput = { type: 'function_call_output', call_id: 'call_first', output: 'old result' };
  const latestFirstOutput = { type: 'function_call_output', call_id: 'call_first', output: 'latest result' };
  const secondOutput = { type: 'function_call_output', call_id: 'call_second', output: 'second result' };
  const input = [
    deepseekReasoning,
    firstCall,
    secondCall,
    secondOutput,
    firstOutput,
    firstCall,
    latestFirstOutput,
    { type: 'function_call_output', call_id: 'call_orphan', output: 'orphan result' },
    { type: 'function_call', name: 'lookup', arguments: '{}' },
    { type: 'function_call', call_id: 'call_pending', name: 'lookup', arguments: '{}' },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Continue.' }] },
  ];

  const upstream = await send({ model: 'deepseek/deepseek-v4.1-flash-1017', input });
  // The repeated call survives where its latest output answers it.
  assert.deepEqual(upstream.body.input, [
    deepseekReasoning,
    secondCall,
    secondOutput,
    firstCall,
    latestFirstOutput,
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Continue.' }] },
  ]);

  const forwardedLog = parsedLogEntries()
    .filter(entry => entry.event === 'request.forwarded')
    .at(-1);
  assert.deepEqual(forwardedLog.historyRepairs, {
    changed: true,
    droppedInvalidCalls: 1,
    droppedDuplicateCalls: 1,
    droppedUnansweredCalls: 1,
    droppedOrphanOutputs: 1,
    droppedDuplicateOutputs: 1,
    droppedToolDeclarations: 0,
  });
});

test('OpenRouter drops native tool declarations after a switch from a Responses Lite model', async () => {
  const declarations = {
    type: 'additional_tools',
    id: 'at_native',
    role: 'developer',
    tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }],
  };
  const developer = { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Be brief.' }] };
  const user = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Continue.' }] };
  const tools = [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }];

  const upstream = await send({
    model: 'deepseek/deepseek-v4.1-flash-1017',
    input: [declarations, developer, user],
    tools,
  });
  assert.deepEqual(upstream.body.input, [developer, user]);
  assert.deepEqual(upstream.body.tools, tools);
  const repaired = parsedLogEntries()
    .filter(entry => entry.event === 'history.repaired')
    .at(-1);
  assert.equal(repaired.droppedToolDeclarations, 1);

  // Native requests keep them: the Codex backend accepts its own declarations.
  const native = await send({ model: 'gpt-6-sol', input: [declarations, developer, user] });
  assert.deepEqual(native.body.input, [declarations, developer, user]);
});

test("untrusted context sent as a named output without a call ID reaches OpenRouter and Claude as Codex's message form", async () => {
  const user = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Count them.' }] };
  // Codex 0.176 groups the goal tools, and dispatches their calls by namespace.
  const goalCall = {
    type: 'function_call',
    call_id: 'call_goal',
    name: 'create_goal',
    namespace: 'goals',
    arguments: '{"objective":"Count the lines"}',
  };
  const goalResult = { type: 'function_call_output', call_id: 'call_goal', output: '{"goal":{"status":"active"}}' };
  // Codex 0.170 sends a thread goal's objective this way.
  const objective = {
    type: 'function_call_output',
    name: 'goal_objective',
    namespace: 'agent',
    output: 'Count the lines',
  };
  const asMessage = {
    type: 'message',
    role: 'user',
    content: [{ type: 'input_text', text: '<external_goal_objective>Count the lines</external_goal_objective>' }],
  };
  const input = [user, goalCall, goalResult, objective];

  const openrouter = await send({ model: 'deepseek/deepseek-v4.1-flash-1017', input });
  assert.deepEqual(openrouter.body.input, [user, goalCall, goalResult, asMessage]);
  const forwarded = parsedLogEntries()
    .filter(entry => entry.event === 'request.forwarded')
    .at(-1);
  assert.equal(forwarded.historyRepairs, null);
  assert.equal(forwarded.untrustedContext, 1);

  const claude = await send(JSON.parse(claudeRequest(input)));
  assert.deepEqual(claude.body.messages.at(-1).content.at(-1), {
    type: 'text',
    text: '<external_goal_objective>Count the lines</external_goal_objective>',
  });

  // Native requests keep it: OpenAI's API reads the tool-output form.
  const native = await send({ model: 'gpt-6-sol', input });
  assert.deepEqual(native.body.input, input);
  assert.equal(
    parsedLogEntries()
      .filter(entry => entry.event === 'request.forwarded')
      .at(-1).untrustedContext,
    0,
  );
});

test("only Codex's exact untrusted form is rewritten: no call ID at all, and a string value, empty included", async () => {
  const user = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Go on.' }] };
  const nulled = {
    type: 'function_call_output',
    call_id: null,
    name: 'goal_objective',
    namespace: 'agent',
    output: 'Count the lines',
  };
  const empty = { type: 'function_call_output', name: 'goal_objective', namespace: 'agent', output: '' };
  const upstream = await send({ model: 'deepseek/deepseek-v4.1-flash-1017', input: [user, nulled, empty] });
  // A null call ID is a broken tool record, dropped as an orphan; an empty value keeps its marker.
  assert.deepEqual(upstream.body.input, [
    user,
    {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: '<external_goal_objective></external_goal_objective>' }],
    },
  ]);
});

test("a recovery that trims a goal thread keeps the user's task ahead of the goal's objective on both routes", async t => {
  const text = value => [{ type: 'input_text', text: value }];
  const task = 'Count the non-blank lines and keep the file mode.';
  const objective = '<external_goal_objective>Count lines</external_goal_objective>';
  const history = [
    { type: 'message', role: 'developer', content: text('Rules.') },
    { type: 'message', role: 'user', content: text('Earlier task.') },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] },
    { type: 'message', role: 'user', content: text(task) },
    {
      type: 'function_call',
      call_id: 'call_goal',
      name: 'create_goal',
      namespace: 'goals',
      arguments: '{"objective":"Count lines"}',
    },
    { type: 'function_call_output', call_id: 'call_goal', output: '{"goal":{"status":"active"}}' },
    // Codex 0.170 records the objective here, ahead of the turn's later steps.
    { type: 'function_call_output', name: 'goal_objective', namespace: 'agent', output: 'Count lines' },
    ...Array.from({ length: 45 }, (_, index) => [
      { type: 'function_call', call_id: `call_step_${index}`, name: 'exec_command', arguments: '{}' },
      { type: 'function_call_output', call_id: `call_step_${index}`, output: `result ${index}` },
    ]).flat(),
    { type: 'function_call', call_id: 'call_goal_check', name: 'get_goal', namespace: 'goals', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call_goal_check', output: '{"goal":{"status":"active"}}' },
  ];
  mockUpstreamSequence(t, [
    { status: 400, body: JSON.stringify({ error: { message: 'invalid request', code: 400 } }) },
    {
      status: 200,
      contentType: 'text/event-stream',
      body: 'data: {"type":"response.completed","response":{"id":"resp_goal_recovery","end_turn":true}}\n\n',
    },
    {
      status: 400,
      body: JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'invalid request' } }),
    },
    { status: 200, contentType: 'text/event-stream', body: claudeStream([]) },
  ]);
  const before = forwarded.length;
  await exchangeRaw(JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', input: history }));
  const openrouter = JSON.stringify(forwarded.at(-1).body.input);
  // A grouped call the retry keeps keeps its namespace.
  assert.equal(
    forwarded.at(-1).body.input.find(item => item.type === 'function_call' && item.call_id === 'call_goal_check')
      ?.namespace,
    'goals',
  );
  // The retry's log counts the messages it carries.
  const attempts = parsedLogEntries()
    .filter(entry => entry.event === 'request.forwarded')
    .slice(-2);
  assert.deepEqual(
    attempts.map(entry => [entry.attempt, entry.untrustedContext]),
    [
      [1, 1],
      [2, 1],
    ],
  );
  await exchangeRaw(claudeRequest(history));
  const claude = JSON.stringify(forwarded.at(-1).body.messages);
  assert.equal(forwarded.length, before + 4);
  for (const retry of [openrouter, claude]) {
    assert.ok(retry.includes(objective), 'the objective survives');
    assert.ok(retry.includes(task), 'the task survives');
    assert.ok(retry.indexOf(task) < retry.indexOf(objective));
    assert.ok(!retry.includes('"result 0"'), 'the retry is trimmed');
  }
});

test('OpenRouter keeps sequential tool rounds separate and orders parallel outputs by call', async () => {
  const firstCall = { type: 'function_call', call_id: 'call_first', name: 'lookup', arguments: '{}' };
  const secondCall = { type: 'function_call', call_id: 'call_second', name: 'lookup', arguments: '{}' };
  const firstOutput = { type: 'function_call_output', call_id: 'call_first', output: 'first' };
  const secondOutput = { type: 'function_call_output', call_id: 'call_second', output: 'second' };

  const sequential = await send({
    model: 'openrouter/vendor/model',
    input: [firstCall, firstOutput, secondCall, secondOutput],
  });
  assert.deepEqual(sequential.body.input, [firstCall, firstOutput, secondCall, secondOutput]);

  const parallel = await send({
    model: 'openrouter/vendor/model',
    input: [firstCall, secondCall, secondOutput, firstOutput],
  });
  assert.deepEqual(parallel.body.input, [firstCall, secondCall, firstOutput, secondOutput]);
});

test('OpenRouter retries one compacted history after a pre-stream 400', async t => {
  mockUpstreamSequence(t, [
    {
      status: 400,
      generationId: 'gen_reject_recovery',
      body: JSON.stringify({
        error: { message: 'invalid request', code: 400, metadata: { provider_name: null } },
      }),
    },
    {
      status: 200,
      contentType: 'text/event-stream',
      generationId: 'gen_recovered',
      body: 'data: {"type":"response.completed","response":{"id":"resp_recovered","end_turn":true}}\n\n',
    },
  ]);
  const before = forwarded.length;
  const logsBefore = parsedLogEntries().length;
  const result = await exchangeRaw(
    JSON.stringify({
      model: 'deepseek/deepseek-v4.1-flash-1017',
      input: recoveryHistory,
    }),
    { 'x-codex-routing-policy': 'preserve-model-v1' },
  );

  assert.equal(result.status, 200);
  assert.match(result.rawBody, /resp_recovered/);
  assert.equal(forwarded.length, before + 2);
  const [primary, recovery] = forwarded.slice(before);
  assert.deepEqual(primary.body.input, recoveryHistory);
  assert.ok(recovery.body.input.length < primary.body.input.length);
  const [notice] = recovery.body.input.splice(2, 1);
  assert.deepEqual(recovery.body.input, [
    recoveryHistory[0],
    recoveryHistory[1],
    recoveryHistory[101],
    recoveryHistory[102],
    recoveryHistory[103],
  ]);
  assert.equal(notice.role, 'developer');
  assert.match(notice.content[0].text, /^\[router note\] .*omits earlier conversation items/);

  const entries = parsedLogEntries().slice(logsBefore);
  const rejected = entries.find(entry => entry.event === 'openrouter.request_rejected');
  assert.equal(rejected.status, 400);
  assert.equal(rejected.attempt, 1);
  assert.equal(rejected.inputItems, recoveryHistory.length);
  assert.equal(rejected.generationId, 'gen_reject_recovery');
  assert.match(rejected.payloadSha256, /^[a-f0-9]{64}$/);
  const retry = entries.find(entry => entry.event === 'openrouter.recovery_attempt');
  assert.equal(retry.attempt, 2);
  assert.equal(retry.compactionStrategy, 'latest-user-turn');
  assert.equal(retry.inputItems, 6);
  assert.ok(retry.droppedItems > 0);
  assert.equal(retry.omissionNotice, true);
  assert.match(retry.payloadSha256, /^[a-f0-9]{64}$/);
});

test('DeepSeek structured-output recovery keeps the real developer instructions before the schema', async t => {
  mockUpstreamSequence(t, [
    { status: 400, body: JSON.stringify({ error: { message: 'invalid request', code: 400 } }) },
    {
      status: 200,
      contentType: 'text/event-stream',
      body: 'data: {"type":"response.completed","response":{"id":"resp_structured_recovery","end_turn":true}}\n\n',
    },
  ]);
  const before = forwarded.length;
  const format = {
    type: 'json_schema',
    name: 'result',
    schema: { type: 'object', properties: { value: { type: 'string' } } },
  };
  const result = await exchangeRaw(
    JSON.stringify({
      model: 'deepseek/deepseek-v4.1-flash-1017',
      input: recoveryHistory,
      text: { format },
    }),
  );

  assert.equal(result.status, 200);
  assert.equal(forwarded.length, before + 2);
  const recovery = forwarded.at(-1).body.input;
  assert.equal(recovery[0].id, 'msg_current_developer');
  assert.equal(recovery.at(-1).role, 'developer');
  assert.match(recovery.at(-1).content[0].text, /conforms to this JSON schema/);
  assert.equal(recovery.filter(item => item.id === 'msg_current_developer').length, 1);
});

test('OpenRouter recovery keeps a tool call paired with an output selected at the tail boundary', async t => {
  const call = {
    type: 'function_call',
    id: 'fc_boundary',
    call_id: 'call_boundary',
    name: 'exec_command',
    arguments: '{}',
  };
  const output = {
    type: 'function_call_output',
    id: 'fco_boundary',
    call_id: 'call_boundary',
    output: 'boundary result',
  };
  // Four pinned items (the opening developer and user messages, the current
  // user message, and room for the omission notice) leave a 76-item tail: the
  // output and 75 newer items, so the tail begins between the call and its output.
  const history = [
    recoveryHistory[0],
    ...recoveryHistory.slice(1, 50),
    recoveryHistory.at(-3),
    call,
    output,
    ...Array.from({ length: 75 }, (_, index) => ({
      type: 'message',
      id: `msg_after_output_${index}`,
      role: 'assistant',
      content: [{ type: 'output_text', text: `After output ${index}` }],
    })),
  ];
  mockUpstreamSequence(t, [
    { status: 400, body: JSON.stringify({ error: { message: 'invalid request', code: 400 } }) },
    {
      status: 200,
      contentType: 'text/event-stream',
      body: 'data: {"type":"response.completed","response":{"id":"resp_boundary","end_turn":true}}\n\n',
    },
  ]);
  const before = forwarded.length;
  const result = await exchangeRaw(
    JSON.stringify({
      model: 'deepseek/deepseek-v4.1-flash-1017',
      input: history,
    }),
  );

  assert.equal(result.status, 200);
  assert.equal(forwarded.length, before + 2);
  const recovery = forwarded.at(-1).body.input;
  const callIndex = recovery.findIndex(item => item.call_id === 'call_boundary' && item.type === 'function_call');
  const outputIndex = recovery.findIndex(
    item => item.call_id === 'call_boundary' && item.type === 'function_call_output',
  );
  assert.ok(callIndex >= 0, 'recovery retained the tool call');
  assert.equal(outputIndex, callIndex + 1, 'the tool output immediately follows its call after normalization');
});

test('OpenRouter recovery keeps a bounded recent tail for a long single-turn history', async t => {
  const singleTurnHistory = [
    {
      type: 'message',
      id: 'msg_long_user',
      role: 'user',
      content: [{ type: 'input_text', text: 'Perform a long task.' }],
    },
    ...Array.from({ length: 100 }, (_, index) => ({
      type: 'message',
      id: `msg_long_assistant_${index}`,
      role: 'assistant',
      content: [{ type: 'output_text', text: `Progress ${index}` }],
    })),
  ];
  mockUpstreamSequence(t, [
    {
      status: 400,
      body: JSON.stringify({ error: { message: 'invalid request', code: 400 } }),
    },
    {
      status: 200,
      contentType: 'text/event-stream',
      body: 'data: {"type":"response.completed","response":{"id":"resp_tail","end_turn":true}}\n\n',
    },
  ]);
  const before = forwarded.length;
  const logsBefore = parsedLogEntries().length;
  const result = await exchangeRaw(
    JSON.stringify({
      model: 'deepseek/deepseek-v4.1-flash-1017',
      input: singleTurnHistory,
    }),
    { 'x-codex-routing-policy': 'preserve-model-v1' },
  );

  assert.equal(result.status, 200);
  assert.equal(forwarded.length, before + 2);
  const recovery = forwarded.at(-1);
  assert.ok(recovery.body.input.length <= 80);
  assert.equal(recovery.body.input[0].id, 'msg_long_user');
  assert.equal(recovery.body.input.at(-1).id, 'msg_long_assistant_99');
  const retry = parsedLogEntries()
    .slice(logsBefore)
    .find(entry => entry.event === 'openrouter.recovery_attempt');
  assert.equal(retry.compactionStrategy, 'recent-tail');
});

test('OpenRouter recovery bounds a long latest turn that follows earlier turns', async t => {
  const longTurnHistory = [
    recoveryHistory[0],
    { type: 'message', id: 'msg_earlier_user', role: 'user', content: [{ type: 'input_text', text: 'Earlier task.' }] },
    { type: 'message', id: 'msg_earlier_reply', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] },
    { type: 'message', id: 'msg_task', role: 'user', content: [{ type: 'input_text', text: 'Refactor everything.' }] },
    ...Array.from({ length: 120 }, (_, index) => [
      { type: 'function_call', call_id: `call_long_${index}`, name: 'exec_command', arguments: '{}' },
      { type: 'function_call_output', call_id: `call_long_${index}`, output: 'x'.repeat(20000) },
    ]).flat(),
  ];
  mockUpstreamSequence(t, [
    { status: 400, body: JSON.stringify({ error: { message: 'invalid request', code: 400 } }) },
    {
      status: 200,
      contentType: 'text/event-stream',
      body: 'data: {"type":"response.completed","response":{"id":"resp_long_turn","end_turn":true}}\n\n',
    },
  ]);
  const before = forwarded.length;
  const result = await exchangeRaw(
    JSON.stringify({
      model: 'deepseek/deepseek-v4.1-flash-1017',
      input: longTurnHistory,
    }),
  );

  assert.equal(result.status, 200);
  assert.equal(forwarded.length, before + 2);
  const [primary, recovery] = forwarded.slice(before);
  const input = recovery.body.input;
  assert.ok(recovery.byteLength < primary.byteLength / 2);
  assert.ok(Buffer.byteLength(JSON.stringify(input)) <= 1024 * 1024);
  assert.deepEqual(
    input.slice(0, 2).map(item => item.id),
    ['msg_current_developer', 'msg_earlier_user'],
  );
  assert.match(input[2].content[0].text, /^\[router note\]/);
  assert.equal(input[3].id, 'msg_task');
  assert.equal(
    input.some(item => item.id === 'msg_earlier_reply'),
    false,
  );
  assert.equal(input.at(-1).call_id, 'call_long_119');
  const callIds = new Set(input.filter(item => item.type === 'function_call').map(item => item.call_id));
  const outputIds = input.filter(item => item.type === 'function_call_output').map(item => item.call_id);
  assert.deepEqual(outputIds, [...callIds]);
});

test('OpenRouter recovery keeps the thread opening, including injected AGENTS.md, and says what it omitted', async t => {
  const message = (id, role, text) => ({
    type: 'message',
    id,
    role,
    content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }],
  });
  const opening = [
    message('msg_permissions', 'developer', 'Sandbox and approval policy.'),
    message(
      'msg_agents',
      'user',
      "# AGENTS.md instructions\n\nNever start a paid run without the operator's go-ahead.",
    ),
    message('msg_environment', 'user', '<environment_context><cwd>/work</cwd></environment_context>'),
    message('msg_first_task', 'user', 'Review the study.'),
  ];
  const history = [
    ...opening,
    ...Array.from({ length: 60 }, (_, index) => message(`msg_early_${index}`, 'assistant', `Early ${index}`)),
    message('msg_mid_developer', 'developer', 'Collaboration mode changed.'),
    ...Array.from({ length: 60 }, (_, index) => message(`msg_late_${index}`, 'assistant', `Late ${index}`)),
  ];
  mockUpstreamSequence(t, [
    { status: 400, body: JSON.stringify({ error: { message: 'invalid request', code: 400 } }) },
    {
      status: 200,
      contentType: 'text/event-stream',
      body: 'data: {"type":"response.completed","response":{"id":"resp_opening","end_turn":true}}\n\n',
    },
  ]);
  const before = forwarded.length;
  const logsBefore = parsedLogEntries().length;
  const result = await exchangeRaw(
    JSON.stringify({
      model: 'deepseek/deepseek-v4.1-flash-1017',
      input: history,
    }),
  );

  assert.equal(result.status, 200);
  assert.equal(forwarded.length, before + 2);
  const input = forwarded.at(-1).body.input;
  assert.deepEqual(input.slice(0, opening.length), opening);
  assert.equal(input[opening.length].role, 'developer');
  assert.match(input[opening.length].content[0].text, /^\[router note\]/);
  assert.equal(input.filter(item => item.content?.[0]?.text?.startsWith('[router note]')).length, 1);
  assert.ok(input.some(item => item.id === 'msg_mid_developer'));
  assert.equal(input.at(-1).id, 'msg_late_59');
  // A pinned item inside the tail is counted once, so the tail fills the item limit.
  assert.equal(input.length, 80);
  const retry = parsedLogEntries()
    .slice(logsBefore)
    .find(entry => entry.event === 'openrouter.recovery_attempt');
  assert.equal(retry.omissionNotice, true);
  assert.equal(retry.inputItems, 80);
});

test("OpenRouter recovery keeps the context and summary that follow a compacted thread's retained user messages", async t => {
  const message = (id, role, text) => ({ type: 'message', id, role, content: [{ type: 'input_text', text }] });
  // After a compaction, Codex lists the retained user messages first, then its
  // context, then the summary; the next turn follows.
  const context = [
    message('msg_permissions', 'developer', 'Sandbox and approval policy.'),
    message(
      'msg_agents',
      'user',
      "# AGENTS.md instructions\n\nNever start a paid run without the operator's go-ahead.",
    ),
    message('msg_summary', 'user', 'Summary of the conversation so far.'),
    message('msg_task', 'user', 'Continue the refactor.'),
  ];
  const history = [
    ...Array.from({ length: 30 }, (_, index) => message(`msg_retained_${index}`, 'user', `Earlier request ${index}`)),
    ...context,
    ...Array.from({ length: 60 }, (_, index) => [
      { type: 'function_call', call_id: `call_compacted_${index}`, name: 'exec_command', arguments: '{}' },
      { type: 'function_call_output', call_id: `call_compacted_${index}`, output: 'ok' },
    ]).flat(),
  ];
  mockUpstreamSequence(t, [
    { status: 400, body: JSON.stringify({ error: { message: 'invalid request', code: 400 } }) },
    {
      status: 200,
      contentType: 'text/event-stream',
      body: 'data: {"type":"response.completed","response":{"id":"resp_compacted","end_turn":true}}\n\n',
    },
  ]);
  const before = forwarded.length;
  const result = await exchangeRaw(
    JSON.stringify({
      model: 'deepseek/deepseek-v4.1-flash-1017',
      input: history,
    }),
  );

  assert.equal(result.status, 200);
  assert.equal(forwarded.length, before + 2);
  const input = forwarded.at(-1).body.input;
  assert.deepEqual(input.slice(0, context.length), context);
  assert.match(input[context.length].content[0].text, /^\[router note\]/);
  assert.equal(
    input.some(item => item.id?.startsWith('msg_retained_')),
    false,
  );
  assert.equal(input.at(-1).call_id, 'call_compacted_59');
});

test("the omission notice follows Codex's context even when an earlier item is kept", async t => {
  const message = (id, role) => ({
    type: 'message',
    id,
    role,
    content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text: id }],
  });
  // The latest user message precedes the developer message, so it is kept
  // ahead of Codex's context.
  const history = [
    message('msg_older_user', 'user'),
    message('msg_latest_user', 'user'),
    message('msg_developer', 'developer'),
    ...Array.from({ length: 100 }, (_, index) => message(`msg_reply_${index}`, 'assistant')),
  ];
  mockUpstreamSequence(t, [
    { status: 400, body: JSON.stringify({ error: { message: 'invalid request', code: 400 } }) },
    {
      status: 200,
      contentType: 'text/event-stream',
      body: 'data: {"type":"response.completed","response":{"id":"resp_notice_position","end_turn":true}}\n\n',
    },
  ]);
  const before = forwarded.length;
  const result = await exchangeRaw(
    JSON.stringify({
      model: 'deepseek/deepseek-v4.1-flash-1017',
      input: history,
    }),
  );

  assert.equal(result.status, 200);
  assert.equal(forwarded.length, before + 2);
  const input = forwarded.at(-1).body.input;
  assert.deepEqual(
    input.slice(0, 2).map(item => item.id),
    ['msg_latest_user', 'msg_developer'],
  );
  assert.match(input[2].content[0].text, /^\[router note\]/);
  assert.equal(
    input.some(item => item.id === 'msg_older_user'),
    false,
  );
});

test('OpenRouter recovery pins a bounded opening when a thread has no model output yet', async t => {
  const history = Array.from({ length: 100 }, (_, index) => ({
    type: 'message',
    id: `msg_user_${index}`,
    role: 'user',
    content: [{ type: 'input_text', text: `User note ${index}` }],
  }));
  mockUpstreamSequence(t, [
    { status: 400, body: JSON.stringify({ error: { message: 'invalid request', code: 400 } }) },
    {
      status: 200,
      contentType: 'text/event-stream',
      body: 'data: {"type":"response.completed","response":{"id":"resp_user_only","end_turn":true}}\n\n',
    },
  ]);
  const before = forwarded.length;
  const result = await exchangeRaw(
    JSON.stringify({
      model: 'deepseek/deepseek-v4.1-flash-1017',
      input: history,
    }),
  );

  assert.equal(result.status, 200);
  assert.equal(forwarded.length, before + 2);
  const input = forwarded.at(-1).body.input;
  assert.ok(input.length <= 80);
  assert.deepEqual(
    input.slice(0, 16).map(item => item.id),
    history.slice(0, 16).map(item => item.id),
  );
  assert.match(input[16].content[0].text, /^\[router note\]/);
  assert.equal(input.at(-1).id, 'msg_user_99');
});

test('OpenRouter recovery drops encrypted reasoning from a short history', async t => {
  mockUpstreamSequence(t, [
    { status: 400, body: JSON.stringify({ error: { message: 'invalid request', code: 400 } }) },
    {
      status: 200,
      contentType: 'text/event-stream',
      body: 'data: {"type":"response.completed","response":{"id":"resp_no_reasoning","end_turn":true}}\n\n',
    },
  ]);
  const before = forwarded.length;
  const result = await exchangeRaw(
    JSON.stringify({
      model: 'deepseek/deepseek-v4.1-flash-1017',
      input: mixedHistory,
    }),
  );

  assert.equal(result.status, 200);
  assert.match(result.rawBody, /resp_no_reasoning/);
  assert.equal(forwarded.length, before + 2);
  assert.deepEqual(
    forwarded.at(-1).body.input,
    mixedHistory.filter(item => item !== nativeReasoning),
  );
});

test('an OpenRouter context-window rejection fails the response so Codex can compact', async t => {
  mockUpstreamSequence(t, [
    {
      status: 400,
      body: JSON.stringify({
        error: {
          message:
            "This endpoint's maximum context length is 163840 tokens. However, you requested about 200000 tokens.",
          code: 400,
        },
      }),
    },
  ]);
  const before = forwarded.length;
  const logsBefore = parsedLogEntries().length;
  const result = await exchangeRaw(
    JSON.stringify({
      model: 'deepseek/deepseek-v4.1-flash-1017',
      input: recoveryHistory,
    }),
  );

  assert.equal(result.status, 200);
  assert.equal(result.headers['x-codex-router-diagnostic'], 'openrouter-context-overflow');
  assert.equal(forwarded.length, before + 1);
  const events = parseSse(result.rawBody);
  assert.deepEqual(
    events.map(event => event.type),
    ['response.created', 'response.failed'],
  );
  assert.equal(events[1].response.error.code, 'context_length_exceeded');
  assert.doesNotMatch(result.rawBody, /163840/);
  const rejected = parsedLogEntries()
    .slice(logsBefore)
    .find(entry => entry.event === 'openrouter.request_rejected');
  assert.equal(rejected.contextOverflow, true);
});

test('a context overflow reported only through error_type also fails the response', async t => {
  mockUpstreamSequence(t, [
    {
      status: 400,
      body: JSON.stringify({
        error_type: 'context_length_exceeded',
        error: { code: 'invalid_prompt', message: 'Request rejected' },
      }),
    },
  ]);
  const before = forwarded.length;
  const result = await exchangeRaw(JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', input: 'Hello' }));
  assert.equal(result.headers['x-codex-router-diagnostic'], 'openrouter-context-overflow');
  assert.equal(parseSse(result.rawBody)[1].response.error.code, 'context_length_exceeded');
  assert.equal(forwarded.length, before + 1);
});

test('OpenRouter rejection capture stops reading an error body at the 256 KiB limit', async t => {
  const body = JSON.stringify({ error: { message: 'x'.repeat(300 * 1024), code: 400 } });
  mockUpstreamSequence(t, [{ status: 400, body }]);
  const before = forwarded.length;
  const logsBefore = parsedLogEntries().length;
  const result = await exchangeRaw(JSON.stringify({ model: 'openrouter/vendor/model', input: 'Hello' }));

  assert.equal(result.status, 200);
  assert.equal(result.headers['x-codex-router-diagnostic'], 'openrouter-request-rejected');
  assert.equal(forwarded.length, before + 1);
  const rejected = parsedLogEntries()
    .slice(logsBefore)
    .find(entry => entry.event === 'openrouter.request_rejected');
  assert.equal(rejected.upstreamErrorBytes, 256 * 1024);
  assert.equal(rejected.upstreamErrorTruncated, true);
});

test('an endless OpenRouter 400 body is closed at the capture limit instead of drained', { timeout: 5000 }, async t => {
  let upstreamResponse;
  t.mock.method(
    https,
    'request',
    (options, onResponse) =>
      new Writable({
        write(_chunk, _encoding, callback) {
          callback();
        },
        final(callback) {
          upstreamResponse = new PassThrough();
          upstreamResponse.statusCode = 400;
          upstreamResponse.headers = { 'content-type': 'application/json' };
          queueMicrotask(() => {
            onResponse(upstreamResponse);
            // More than the 256 KiB limit, and the body never ends.
            for (let chunk = 0; chunk < 5; chunk += 1) upstreamResponse.write('x'.repeat(64 * 1024));
          });
          callback();
        },
      }),
  );
  const result = await exchangeRaw(JSON.stringify({ model: 'openrouter/vendor/model', input: 'Hello' }));
  assert.equal(result.status, 200);
  assert.equal(result.headers['x-codex-router-diagnostic'], 'openrouter-request-rejected');
  assert.equal(upstreamResponse.destroyed, true);
});

test('Windows rejection captures are limited to the private router directory itself', () => {
  const routerDir = join(tmpdir(), 'codex-home', 'unified-router');
  assert.equal(captureDirectoryAllowed(routerDir, routerDir, 'win32'), true);
  assert.equal(captureDirectoryAllowed(routerDir.toUpperCase(), routerDir, 'win32'), true);
  assert.equal(captureDirectoryAllowed(join(routerDir, 'rejections'), routerDir, 'win32'), false);
  assert.equal(captureDirectoryAllowed(join(tmpdir(), 'shared'), routerDir, 'win32'), false);
  assert.equal(captureDirectoryAllowed(join(tmpdir(), 'shared'), routerDir, 'darwin'), true);
});

test('an OpenRouter 400 that closes before ending returns 502 instead of hanging', async t => {
  t.mock.method(
    https,
    'request',
    (options, onResponse) =>
      new Writable({
        write(_chunk, _encoding, callback) {
          callback();
        },
        final(callback) {
          const response = new PassThrough();
          response.statusCode = 400;
          response.headers = { 'content-type': 'application/json' };
          queueMicrotask(() => {
            onResponse(response);
            response.write('{"error":');
            response.destroy();
          });
          callback();
        },
      }),
  );
  const result = await exchangeRaw(JSON.stringify({ model: 'openrouter/vendor/model', input: 'Hello' }));
  assert.equal(result.status, 502);
});

test('tool-history repair keeps the answered retry, not the unanswered call that shares its ID', async () => {
  const call = args => ({ type: 'function_call', call_id: 'call_retry', name: 'exec_command', arguments: args });
  const output = { type: 'function_call_output', call_id: 'call_retry', output: 'done' };
  const message = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Retrying.' }] };
  const upstream = await send({
    model: 'openrouter/vendor/model',
    input: [{ role: 'user', content: 'go' }, call('{"cmd":"first"}'), message, call('{"cmd":"second"}'), output],
  });
  // The output answers the second call, and the message keeps its place.
  assert.deepEqual(upstream.body.input, [{ role: 'user', content: 'go' }, message, call('{"cmd":"second"}'), output]);
});

test('a repeated OpenRouter 400 completes with a router diagnostic instead of breaking Codex', async t => {
  mockUpstreamSequence(t, [
    {
      status: 400,
      generationId: 'gen_reject_primary',
      body: JSON.stringify({
        error: { message: 'invalid request', code: 400, metadata: { provider_name: null } },
      }),
    },
    {
      status: 400,
      generationId: 'gen_reject_recovery',
      body: JSON.stringify({
        error: { message: 'invalid request', code: 400, metadata: { provider_name: null } },
      }),
    },
  ]);
  const before = forwarded.length;
  const captureBefore = readdirSync(rejectedRequestDir).sort();
  const logsBefore = parsedLogEntries().length;
  const result = await exchangeRaw(
    JSON.stringify({
      model: 'openrouter/vendor/model',
      input: recoveryHistory,
    }),
    { 'x-codex-routing-policy': 'preserve-model-v1' },
  );

  assert.equal(result.status, 200);
  assert.equal(result.headers['content-type'], 'text/event-stream');
  assert.equal(result.headers['x-codex-router-diagnostic'], 'openrouter-request-rejected');
  assert.doesNotMatch(result.rawBody, /"error"/);
  const events = parseSse(result.rawBody);
  assert.deepEqual(
    events.map(event => event.type),
    ['response.created', 'response.output_item.done', 'response.completed'],
  );
  assert.equal(events[1].item.role, 'assistant');
  assert.equal(
    events[1].item.content[0].text,
    '[router diagnostic] OpenRouter rejected this step. The thread is intact; retry or start a new thread.',
  );
  assert.equal(events[2].response.end_turn, true);
  assert.equal(events[2].response.usage, undefined);
  assert.equal(forwarded.length, before + 2);

  const entries = parsedLogEntries().slice(logsBefore);
  const rejected = entries.filter(entry => entry.event === 'openrouter.request_rejected');
  assert.equal(rejected.length, 2);
  assert.deepEqual(
    rejected.map(entry => entry.attempt),
    [1, 2],
  );
  assert.deepEqual(
    rejected.map(entry => entry.generationId),
    ['gen_reject_primary', 'gen_reject_recovery'],
  );
  for (const entry of rejected) {
    assert.match(entry.payloadSha256, /^[a-f0-9]{64}$/);
    assert.equal(entry.status, 400);
    assert.equal(entry.bytes > 0, true);
    assert.equal(entry.inputItems > 0, true);
    assert.equal(entry.upstreamErrorCode, 400);
    assert.equal(entry.upstreamErrorBytes > 0, true);
  }
  assert.equal(
    entries.some(entry => entry.event === 'openrouter.fallback_completion'),
    true,
  );
  const serializedLogs = JSON.stringify(entries);
  assert.doesNotMatch(serializedLogs, /Continue the current task|Old turn 0|printf current/);

  const captureAfter = readdirSync(rejectedRequestDir).sort();
  const created = captureAfter.filter(name => !captureBefore.includes(name));
  assert.equal(created.length, 4);
  for (const name of created) {
    // Windows has no file modes; the router directory's access list protects captures there.
    if (process.platform !== 'win32') assert.equal(statSync(join(rejectedRequestDir, name)).mode & 0o777, 0o600);
    assert.doesNotThrow(() => JSON.parse(readFileSync(join(rejectedRequestDir, name), 'utf8')));
  }
});

test('native OpenAI 400 responses remain errors and are never replaced by router diagnostics', async t => {
  mockUpstreamSequence(t, [
    {
      status: 400,
      generationId: 'gen_native_reject',
      body: JSON.stringify({ error: { message: 'native rejected this request', code: 400 } }),
    },
  ]);
  const result = await exchangeRaw('{"model":"gpt-6-astra","input":"Hello"}');
  assert.equal(result.status, 400);
  assert.deepEqual(JSON.parse(result.rawBody), {
    error: { message: 'native rejected this request', code: 400 },
  });
});

test('structured router logs correlate requests without recording bodies or credentials', async () => {
  const ready = parsedLogEntries().find(entry => entry.event === 'router.ready');
  assert.match(ready.revision, /^[a-f0-9]{64}$/);
  const before = logEntries.length;
  const sensitiveBody = 'ROUTER_PRIVATE_BODY_VALUE';
  await send(
    { model: 'openrouter/vendor/model', input: sensitiveBody },
    {
      'x-private-header': 'ROUTER_PRIVATE_HEADER_VALUE',
      'session-id': 'session-log-test',
    },
  );
  const rejected = await exchange(JSON.stringify({ model: 'openrouter/vendor/model', input: 'Hello' }), {
    'x-codex-routing-policy': 'unknown-policy',
  });
  assert.equal(rejected.status, 400);
  await new Promise(resolve => setImmediate(resolve));

  const entries = parsedLogEntries().slice(before);
  const forwarded = entries.filter(entry => entry.event === 'request.forwarded').at(-1);
  assert.match(forwarded.requestId, /^[0-9a-f-]{36}$/);
  assert.equal(forwarded.sessionId, 'session-log-test');
  const started = entries.find(
    entry => entry.event === 'upstream.response_started' && entry.requestId === forwarded.requestId,
  );
  const finished = entries.find(
    entry => entry.event === 'upstream.response_finished' && entry.requestId === forwarded.requestId,
  );
  const completed = entries.find(
    entry => entry.event === 'request.finished' && entry.requestId === forwarded.requestId,
  );
  assert.equal(completed.sessionId, 'session-log-test');
  assert.equal(completed.level, 'info');
  assert.equal(completed.status, 200);
  const rejectedFinished = entries.filter(entry => entry.event === 'request.finished').at(-1);
  assert.equal(rejectedFinished.level, 'error');
  assert.equal(rejectedFinished.status, 400);
  for (const entry of [started, finished]) {
    assert.equal(entry.generationId, 'gen_test');
    assert.equal(entry.providerName, 'TestProvider');
    assert.equal(entry.upstreamRequestId, 'req_test');
    assert.equal(entry.cloudflareRayId, 'cf_test');
  }
  const serialized = JSON.stringify(entries);
  assert.doesNotMatch(serialized, new RegExp(sensitiveBody));
  assert.doesNotMatch(serialized, /ROUTER_PRIVATE_HEADER_VALUE|test-openrouter-key|a{64}/);
});

test('token usage is logged from the final stream event while every byte passes through unchanged', async t => {
  const events = [
    { type: 'response.created', response: { id: 'resp_usage', status: 'in_progress', output: [] } },
    { type: 'response.output_text.delta', delta: 'Grüße PRIVATE_STREAM_TEXT' },
    {
      type: 'response.completed',
      response: {
        id: 'resp_usage',
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'Grüße PRIVATE_STREAM_TEXT' }] }],
        usage: {
          input_tokens: 8208,
          input_tokens_details: { cached_tokens: 8204, cache_write_tokens: 0 },
          output_tokens: 4,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 8212,
          cost: 0.0008684,
          is_byok: false,
          note: 'PRIVATE_USAGE_TEXT',
        },
      },
    },
  ];
  const stream = Buffer.from(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
  // Split inside the multibyte ü and at several other points.
  const split = stream.indexOf(Buffer.from('ü')) + 1;
  const chunks = [
    stream.subarray(0, split),
    stream.subarray(split, split + 7),
    stream.subarray(split + 7, -40),
    stream.subarray(-40),
  ];
  mockUpstreamSequence(t, [{ status: 200, contentType: 'text/event-stream', chunks, generationId: 'gen_usage' }]);
  const logsBefore = parsedLogEntries().length;
  const result = await exchangeRaw(
    JSON.stringify({ model: 'openrouter/anthropic/claude-sonnet-5.5', input: 'Hello' }),
    { 'session-id': 'usage-session' },
  );
  assert.equal(result.status, 200);
  assert.equal(result.rawBody, stream.toString('utf8'));

  const logs = parsedLogEntries().slice(logsBefore);
  const usage = logs.filter(entry => entry.event === 'upstream.usage');
  assert.equal(usage.length, 1);
  assert.equal(usage[0].sessionId, 'usage-session');
  assert.equal(usage[0].upstreamModel, 'anthropic/claude-sonnet-5.5');
  assert.equal(usage[0].responseStatus, 'completed');
  assert.equal(usage[0].generationId, 'gen_usage');
  assert.deepEqual(usage[0].usage, {
    input_tokens: 8208,
    input_tokens_details: { cached_tokens: 8204, cache_write_tokens: 0 },
    output_tokens: 4,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 8212,
    cost: 0.0008684,
  });
  assert.doesNotMatch(JSON.stringify(logs), /PRIVATE_STREAM_TEXT|PRIVATE_USAGE_TEXT/);
});

test('usage is found whatever the property order of the final event', async t => {
  // `type` follows a long response object, far past the start of the line.
  const finalEvent = `{"response":{"id":"resp_order","status":"incomplete","output":[{"type":"message","content":[{"type":"output_text","text":"${'x'.repeat(4096)}"}]}],"usage":{"input_tokens":12,"output_tokens":3}},"type":"response.incomplete"}`;
  // A delta that quotes a final event type in its text is not a final event.
  const delta = JSON.stringify({
    type: 'response.output_text.delta',
    delta: '"type":"response.completed"',
    response: { usage: { input_tokens: 99 } },
  });
  const body = `data: ${delta}\n\ndata: ${finalEvent}\n\n`;
  mockUpstreamSequence(t, [{ status: 200, contentType: 'text/event-stream', body }]);
  const logsBefore = parsedLogEntries().length;
  const result = await exchangeRaw(JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', input: 'Hello' }));
  assert.equal(result.rawBody, body);
  const usage = parsedLogEntries()
    .slice(logsBefore)
    .filter(entry => entry.event === 'upstream.usage');
  assert.equal(usage.length, 1);
  assert.equal(usage[0].responseStatus, 'incomplete');
  assert.deepEqual(usage[0].usage, { input_tokens: 12, output_tokens: 3 });
});

test('streams without a final usage event log no usage', async t => {
  const body = 'data: {"type":"response.created","response":{"id":"resp_none"}}\n\ndata: [DONE]\n\n';
  mockUpstreamSequence(t, [{ status: 200, contentType: 'text/event-stream', body }]);
  const logsBefore = parsedLogEntries().length;
  const result = await exchangeRaw(JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', input: 'Hello' }));
  assert.equal(result.rawBody, body);
  assert.equal(
    parsedLogEntries()
      .slice(logsBefore)
      .some(entry => entry.event === 'upstream.usage'),
    false,
  );
});

test('string, empty, and absent inputs still pass through', async () => {
  for (const body of [{ input: 'Hello' }, { input: [] }, {}]) {
    const upstream = await send({ model: 'gpt-6-astra', ...body });
    assert.deepEqual(upstream.body, { model: 'gpt-6-astra', ...body });
  }
});

for (const phase of ['before headers', 'after headers', 'during streaming', 'after completion']) {
  test(`upstream cleanup when the client closes ${phase}`, async t => {
    const upstream = new Writable({
      autoDestroy: false,
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    const upstreamResponse = new PassThrough();
    upstreamResponse.statusCode = 200;
    upstreamResponse.headers = { 'content-type': 'text/event-stream' };
    let deliverHeaders;
    t.mock.method(https, 'request', (_options, onResponse) => {
      deliverHeaders = () => onResponse(upstreamResponse);
      return upstream;
    });
    t.after(() => {
      upstream.destroy();
      upstreamResponse.destroy();
    });

    const request = new PassThrough();
    Object.assign(request, {
      method: 'POST',
      url: '/v1/responses',
      headers: { ...clientHeaders },
    });
    const response = new PassThrough();
    response.headersSent = false;
    response.writeHead = status => {
      response.statusCode = status;
      response.headersSent = true;
    };
    const received = [];
    response.on('data', chunk => received.push(chunk.toString()));
    t.after(() => response.destroy());
    const sent = once(upstream, 'finish');
    handleRequest(request, response);
    request.end(JSON.stringify({ model: 'gpt-6-astra', input: 'Hello' }));
    await sent;
    assert.equal(upstream.destroyed, false);

    if (phase !== 'before headers') deliverHeaders();
    if (phase === 'during streaming' || phase === 'after completion') {
      upstreamResponse.write('data: first chunk\n\n');
      assert.deepEqual(received, ['data: first chunk\n\n']);
      assert.equal(upstream.destroyed, false);
    }
    const before = logEntries.length;
    const closed = once(response, 'close');
    if (phase === 'after completion') upstreamResponse.end();
    else response.destroy();
    await closed;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(upstream.destroyed, phase !== 'after completion');
    const events = parsedLogEntries()
      .slice(before)
      .map(entry => entry.event);
    assert.equal(events.includes('request.aborted'), phase !== 'after completion');
    assert.equal(events.includes('upstream.error'), false);
  });
}

test('the training list never moves an OpenAI or Claude model into the training tier', async () => {
  const muse = 'openrouter/vendor/trains';
  for (const model of ['openrouter/openai/gpt-6.2-sol', 'openrouter/anthropic/claude-sonnet-5.5', 'gpt-6-astra']) {
    const session = { 'session-id': `listed-${model}`, 'thread-id': `listed-${model}` };
    await send({ model, input: 'Hello' }, session);
    // The session stays protected: its OpenRouter requests carry the deny, and the training tier is refused.
    assert.equal(
      (await send({ model: 'deepseek/deepseek-v4.1-flash-1017', input: 'Hello' }, session)).body.provider
        ?.data_collection,
      'deny',
      model,
    );
    const before = forwarded.length;
    const result = await exchange(JSON.stringify({ model: muse, input: 'Hello' }), session);
    assert.equal(result.status, 409, model);
    assert.equal(result.body.error.code, 'provider_isolation', model);
    assert.equal(forwarded.length, before, model);
  }
});

test("the model list declares each model's training by its weakest route, and health names the values", async () => {
  const expected = {
    'openrouter/vendor/trains': 'declared-training',
    'ultra-spark/deepseek-v4.1-flash-1017': 'provider-terms',
    'ultra-spark-private/deepseek-v4.1-flash-1017': 'provider-terms',
    'ultra-spark/deepseek-v4.1-flash-1214': 'provider-terms',
    'ultra-spark-private/deepseek-v4.1-flash-1214': 'provider-terms',
    'gpt-6-astra': 'provider-terms',
    'deepseek/deepseek-v4.1-flash-1017': 'endpoint',
    'deepseek/deepseek-v4.1-flash-1214': 'endpoint',
    'openrouter/meta/muse-spark-1.3': 'endpoint',
    'openrouter/meta/muse-ember-1.1': 'endpoint',
    'openrouter/anthropic/claude-sonnet-5.5': 'endpoint',
    'openrouter/openai/gpt-6.2-sol': 'endpoint',
    'openrouter/openai/gpt-6.3-astra': 'endpoint',
    'openrouter/openai/gpt-6.1-terra': 'endpoint',
    'openrouter/openai/gpt-6-luna': 'endpoint',
    // With an OpenRouter key, a refusal can move Claude there.
    'anthropic/claude-sonnet-5-5': 'endpoint',
  };
  writeFileSync(
    modelCatalog,
    JSON.stringify({ models: [...Object.keys(expected).map(slug => ({ slug })), { slug: 42 }] }),
  );
  const models = await exchange('', {}, { method: 'GET', url: '/v1/models' });
  assert.equal(models.status, 200);
  assert.equal(models.body.object, 'list');
  // Existing callers read `id` and `object`, which keep their values and order.
  assert.deepEqual(
    models.body.data,
    [...Object.entries(expected), [42, 'unknown']].map(([id, training]) => ({ id, object: 'model', training })),
  );
  for (const entry of models.body.data) assert.deepEqual(Object.keys(entry), ['id', 'object', 'training']);
  const { trainingDeclaration } = await import('../router/sessions.mjs');
  assert.equal(
    trainingDeclaration('anthropic/claude-sonnet-5-5', 'anthropic', 'claude-sonnet-5-5', { openrouterFallback: false }),
    'provider-terms',
  );
  assert.equal(trainingDeclaration('example/model', 'other', 'example/model'), 'unknown');
  const health = await exchange('', {}, { method: 'GET', url: '/health' });
  assert.deepEqual(health.body.capabilities.trainingDeclarations, [
    'declared-training',
    'endpoint',
    'provider-terms',
    'unknown',
  ]);
  assert.equal(health.body.capabilities.modelTraining, 'training-v1');
  writeFileSync(modelCatalog, '{}');
  assert.deepEqual((await exchange('', {}, { method: 'GET', url: '/v1/models' })).body, { object: 'list', data: [] });
});

test('router authentication is required even with a Codex bearer token', async () => {
  const count = forwarded.length;
  for (const token of [undefined, '', 'wrong', 'b'.repeat(64), 'é'.repeat(64)]) {
    for (const model of ['gpt-6-astra', 'deepseek/example']) {
      const result = await exchange(JSON.stringify({ model }), { 'x-codex-router-token': token });
      assert.equal(result.status, 401);
    }
  }
  const models = await exchange('', { 'x-codex-router-token': undefined }, { method: 'GET', url: '/v1/models' });
  assert.equal(models.status, 401);
  const health = await exchange('', { 'x-codex-router-token': undefined }, { method: 'GET', url: '/health' });
  assert.equal(health.status, 200);
  assert.equal(health.body.clientAuth, true);
  assert.equal(forwarded.length, count);
});

test('rejects browser origins, foreign hosts, and non-JSON content before forwarding', async () => {
  const count = forwarded.length;
  for (const headers of [
    { host: 'evil.example:18766' },
    { host: undefined },
    { host: '127.0.0.1:1234' },
    { origin: 'https://evil.example' },
    { origin: 'null' },
    { 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-site': 'same-origin' },
  ]) {
    assert.equal((await exchange('{"model":"deepseek/example"}', headers)).status, 403);
  }
  for (const contentType of [undefined, 'text/plain', 'application/jsonp']) {
    assert.equal((await exchange('{"model":"deepseek/example"}', { 'content-type': contentType })).status, 415);
  }
  assert.equal(forwarded.length, count);
});

test('malformed JSON and invalid body shapes return 400 and subsequent requests work', async () => {
  const count = forwarded.length;
  const invalid = [
    null,
    [],
    1,
    true,
    'hello',
    {},
    { model: 1 },
    { model: ' ' },
    { model: 'deepseek/example', input: {} },
    { model: 'deepseek/example', reasoning: [] },
    { model: 'deepseek/example', reasoning: { effort: { toString: null } } },
    { model: 'deepseek/example', text: { format: 'json' } },
  ];
  for (const body of ['{broken', ...invalid.map(value => JSON.stringify(value))]) {
    assert.equal((await exchange(body)).status, 400);
  }
  assert.equal(forwarded.length, count);
  await send({ model: 'gpt-6-astra' });
});

test('a model name over 256 characters gets 400 before anything is recorded or forwarded', async () => {
  const lead = id => ({ 'session-id': id, 'thread-id': id });
  const count = forwarded.length;
  const long = await exchange(
    JSON.stringify({ model: `ultra-spark-private/${'x'.repeat(237)}`, input: 'Hello' }),
    lead('long-model'),
  );
  assert.equal(long.status, 400);
  assert.equal(forwarded.length, count);
  assert.equal(JSON.parse(readFileSync(join(routerHome, 'session-sides.json'), 'utf8'))['long-model'], undefined);
  await send({ model: `ultra-spark-private/${'x'.repeat(236)}`, input: 'Hello' }, lead('longest-model'));
});

test('only provider-specific headers go upstream; local and unrelated credentials stay local', async () => {
  for (const model of ['gpt-6-astra', 'openrouter/vendor/model']) {
    const upstream = await send(
      { model },
      {
        cookie: 'private-cookie',
        'proxy-authorization': 'private-proxy-token',
        'x-private-header': 'private-value',
        'openai-beta': 'responses=experimental',
        'session-id': 'native-session',
        'x-codex-turn-state': 'native-state',
        'content-type': 'application/json; charset=utf-8',
      },
    );
    for (const name of ['cookie', 'proxy-authorization', 'x-private-header', 'x-codex-router-token', 'host']) {
      assert.equal(upstream.headers[name], undefined);
    }
    assert.equal(upstream.headers['session-id'], model.startsWith('gpt') ? 'native-session' : undefined);
    assert.equal(upstream.headers['x-codex-turn-state'], model.startsWith('gpt') ? 'native-state' : undefined);
  }
});

test('synchronous upstream failures return 502 without exposing error details', async t => {
  t.mock.method(https, 'request', () => {
    throw new Error('private error details');
  });
  const result = await exchange('{"model":"gpt-6-astra"}');
  assert.equal(result.status, 502);
  assert.doesNotMatch(JSON.stringify(result.body), /private error details/);
});

for (const failure of ['error', 'premature close']) {
  test(`upstream ${failure} closes the downstream stream`, async t => {
    const upstream = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    const upstreamResponse = new PassThrough();
    upstreamResponse.statusCode = 200;
    upstreamResponse.headers = { 'content-type': 'text/event-stream' };
    t.mock.method(https, 'request', (_options, onResponse) => {
      queueMicrotask(() => onResponse(upstreamResponse));
      return upstream;
    });
    const request = new PassThrough();
    Object.assign(request, { method: 'POST', url: '/v1/responses', headers: { ...clientHeaders } });
    const response = new PassThrough();
    response.writeHead = () => {
      response.headersSent = true;
    };
    response.resume();
    const closed = new Promise(resolve => response.once('close', resolve));
    t.after(() => {
      request.destroy();
      response.destroy();
      upstream.destroy();
      upstreamResponse.destroy();
    });
    handleRequest(request, response);
    request.end('{"model":"gpt-6-astra"}');
    await new Promise(resolve => setImmediate(resolve));
    const before = logEntries.length;
    upstreamResponse.write('data: first\n\n');
    upstreamResponse.destroy(failure === 'error' ? new Error('upstream reset') : undefined);
    await closed;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(response.destroyed, true);
    assert.equal(upstream.destroyed, true);
    const events = parsedLogEntries()
      .slice(before)
      .map(entry => entry.event);
    assert.deepEqual(events, ['upstream.error']);
  });
}

// OpenRouter would run Codex's hosted web_search on its side and return the
// results only as citations, which later turns do not show the model.
const sse = events => events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
const webSearchFirstResponse = (extraCall = null) => {
  const call = {
    type: 'function_call',
    id: 'fc_search',
    call_id: 'call_search',
    name: 'web_search',
    arguments: '{"query":"openai codex contributors"}',
    status: 'completed',
  };
  const output = [call, ...(extraCall ? [extraCall] : [])];
  return sse([
    { type: 'response.created', response: { id: 'resp_first', status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...call, arguments: '', status: 'in_progress' } },
    {
      type: 'response.function_call_arguments.delta',
      item_id: 'fc_search',
      output_index: 0,
      delta: '{"query":"openai codex contributors"}',
    },
    { type: 'response.function_call_arguments.done', item_id: 'fc_search', output_index: 0, arguments: call.arguments },
    { type: 'response.output_item.done', output_index: 0, item: call },
    ...(extraCall
      ? [
          { type: 'response.output_item.added', output_index: 1, item: extraCall },
          { type: 'response.output_item.done', output_index: 1, item: extraCall },
        ]
      : []),
    {
      type: 'response.completed',
      response: { id: 'resp_first', status: 'completed', output, usage: { input_tokens: 100, output_tokens: 10 } },
    },
  ]);
};
const webSearchResult = status => ({
  status,
  body: JSON.stringify(
    status === 200
      ? {
          output: [
            {
              type: 'message',
              role: 'assistant',
              content: [
                {
                  type: 'output_text',
                  text: 'OK',
                  annotations: [
                    {
                      type: 'url_citation',
                      url: 'https://github.com/openai/codex',
                      title: 'openai/codex',
                      content: 'Lightweight coding agent. 688 contributors.',
                    },
                    {
                      type: 'url_citation',
                      url: 'https://github.com/openai/codex',
                      title: 'duplicate',
                      content: 'dropped',
                    },
                  ],
                },
              ],
            },
          ],
          usage: { cost: 0.007 },
        }
      : { error: { message: 'down' } },
  ),
});
const answer = {
  type: 'message',
  id: 'msg_answer',
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text: 'GitHub lists 688 contributors.', annotations: [] }],
};
const continuationResponse = sse([
  { type: 'response.created', response: { id: 'resp_second', status: 'in_progress', output: [] } },
  { type: 'response.output_item.added', output_index: 0, item: { ...answer, status: 'in_progress', content: [] } },
  { type: 'response.output_item.done', output_index: 0, item: answer },
  {
    type: 'response.completed',
    response: {
      id: 'resp_second',
      status: 'completed',
      output: [answer],
      usage: { input_tokens: 300, output_tokens: 20 },
    },
  },
]);
const searchRequest = (input = 'How many contributors does openai/codex have?') =>
  JSON.stringify({
    model: 'deepseek/deepseek-v4.1-flash-1017',
    input,
    stream: true,
    tools: [
      { type: 'web_search', external_web_access: false },
      { type: 'function', name: 'exec_command', parameters: { type: 'object' } },
    ],
  });

test('web search for OpenRouter models runs in the router, reaches Codex as a web_search_call, and stays in later turns', async t => {
  // One sequence for both requests: a second mock in the same test would outlive it.
  mockUpstreamSequence(t, [
    { status: 200, contentType: 'text/event-stream', body: webSearchFirstResponse() },
    webSearchResult(200),
    { status: 200, contentType: 'text/event-stream', body: continuationResponse },
    { status: 200, contentType: 'text/event-stream', body: continuationResponse },
    { status: 200, contentType: 'text/event-stream', body: continuationResponse },
  ]);
  const before = forwarded.length;
  const result = await exchangeRaw(searchRequest(), { 'session-id': 'web-search-session' });
  assert.equal(result.status, 200);
  const [first, search, continuation] = forwarded.slice(before);
  // The model is offered a function, never OpenRouter's hosted search.
  assert.deepEqual(
    first.body.tools.map(tool => `${tool.type}:${tool.name ?? ''}`),
    ['function:web_search', 'function:exec_command'],
  );
  assert.deepEqual(search.body.plugins, [{ id: 'web', engine: 'exa', max_results: 5 }]);
  assert.equal(search.body.model, 'deepseek/deepseek-v4.1-flash-1017');
  assert.match(JSON.stringify(search.body.input), /openai codex contributors/);
  assert.deepEqual(
    continuation.body.input.slice(-2).map(item => item.type),
    ['function_call', 'function_call_output'],
  );
  const output = continuation.body.input.at(-1).output;
  assert.match(output, /^Web search results for "openai codex contributors":/);
  assert.match(output, /https:\/\/github\.com\/openai\/codex\n {3}Lightweight coding agent\. 688 contributors\./);
  assert.doesNotMatch(output, /dropped/);

  // Codex sees one response: a native search item, the answer, and no function call it cannot run.
  const events = parseSse(result.rawBody);
  assert.equal(events.filter(event => event.type === 'response.created').length, 1);
  assert.ok(
    !events.some(
      event => event.item?.type === 'function_call' || event.type?.startsWith('response.function_call_arguments'),
    ),
  );
  const final = events.at(-1);
  assert.equal(final.type, 'response.completed');
  assert.equal(final.response.id, 'resp_first');
  assert.deepEqual(
    final.response.output.map(item => item.type),
    ['web_search_call', 'message'],
  );
  assert.deepEqual(final.response.output[0], {
    type: 'web_search_call',
    id: 'call_search',
    status: 'completed',
    action: { type: 'search', query: 'openai codex contributors' },
  });
  assert.deepEqual(final.response.usage, { input_tokens: 400, output_tokens: 30 });
  const searchLog = parsedLogEntries().find(entry => entry.event === 'web_search.executed');
  assert.deepEqual([searchLog.results, searchLog.failed, searchLog.cost], [1, false, 0.007]);
  assert.doesNotMatch(JSON.stringify(searchLog), /openai codex contributors/, 'logs never carry the query');

  // The next request carries the search back as a call with its stored results.
  const laterInput = [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Earlier question' }] },
    final.response.output[0],
    answer,
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'reference?' }] },
  ];
  const later = await exchangeRaw(searchRequest(laterInput), { 'session-id': 'web-search-session' });
  assert.equal(later.status, 200);
  const restored = forwarded.at(-1).body.input;
  assert.deepEqual(
    restored.slice(1, 3).map(item => [item.type, item.call_id]),
    [
      ['function_call', 'call_search'],
      ['function_call_output', 'call_search'],
    ],
  );
  assert.equal(restored[2].output, output);
  assert.ok(!restored.some(item => item.type === 'web_search_call'));
  const stored = JSON.parse(readFileSync(join(routerHome, 'web-search-results.json'), 'utf8'));
  assert.equal(stored[JSON.stringify(['web-search-session', 'call_search'])].text, output);

  // Another session with the same call ID never receives these results.
  const other = await exchangeRaw(searchRequest(laterInput), { 'session-id': 'other-session' });
  assert.equal(other.status, 200);
  assert.match(forwarded.at(-1).body.input[2].output, /^The results of this search are not available any more\./);
});

test('the excerpts of one search share 10,000 characters, so a long one keeps the room short ones leave', async t => {
  const searchWith = excerpts => ({
    status: 200,
    body: JSON.stringify({
      output: [
        {
          type: 'message',
          role: 'assistant',
          content: [
            {
              type: 'output_text',
              text: 'OK',
              annotations: excerpts.map((content, index) => ({
                type: 'url_citation',
                url: `https://example.com/${index}`,
                title: `Page ${index}`,
                content,
              })),
            },
          ],
        },
      ],
    }),
  });
  const cases = [
    [
      [300, 9000, 300, 300, 300],
      [300, 8800, 300, 300, 300],
    ],
    [
      [9000, 300, 9000, 300, 300],
      [4550, 300, 4550, 300, 300],
    ],
    [
      [300, 2000, 300, 300, 300],
      [300, 2000, 300, 300, 300],
    ],
  ];
  // One sequence for every request: a second mock in the same test would outlive it.
  mockUpstreamSequence(
    t,
    cases.flatMap(([sent]) => [
      { status: 200, contentType: 'text/event-stream', body: webSearchFirstResponse() },
      searchWith(sent.map((length, index) => 'abcde'[index].repeat(length))),
      { status: 200, contentType: 'text/event-stream', body: continuationResponse },
    ]),
  );
  for (const [sent, kept] of cases) {
    const before = forwarded.length;
    const result = await exchangeRaw(searchRequest(), { 'session-id': 'web-search-budget-session' });
    assert.equal(result.status, 200);
    const output = forwarded.slice(before)[2].body.input.at(-1).output;
    const excerpts = output
      .split('\n\n')
      .slice(1)
      .map(block => block.split('\n')[2].trim());
    assert.deepEqual(
      excerpts.map(excerpt => excerpt.length),
      kept,
      `excerpts of ${sent.join(', ')}`,
    );
    excerpts.forEach((excerpt, index) => assert.equal(excerpt.endsWith('…'), kept[index] < sent[index]));
  }
});

test('a web search beside another call ends the response, and a failed search says so', async t => {
  const exec = {
    type: 'function_call',
    id: 'fc_exec',
    call_id: 'call_exec',
    name: 'exec_command',
    arguments: '{"cmd":"ls"}',
    status: 'completed',
  };
  mockUpstreamSequence(t, [
    { status: 200, contentType: 'text/event-stream', body: webSearchFirstResponse(exec) },
    webSearchResult(500),
  ]);
  const before = forwarded.length;
  const result = await exchangeRaw(searchRequest(), { 'session-id': 'mixed-session' });
  // Codex runs its own call and comes back with the search in its history, so no continuation is sent.
  assert.equal(forwarded.length - before, 2);
  const final = parseSse(result.rawBody).at(-1);
  assert.deepEqual(
    final.response.output.map(item => (item.type === 'function_call' ? item.name : item.type)),
    ['web_search_call', 'exec_command'],
  );
  const stored = JSON.parse(readFileSync(join(routerHome, 'web-search-results.json'), 'utf8'));
  assert.match(
    stored[JSON.stringify(['mixed-session', 'call_search'])].text,
    /^The web search for "openai codex contributors" failed: the search service answered with HTTP 500\./,
  );
  // Without a session there is nothing to scope results to, so nothing is kept.
  assert.ok(!Object.keys(stored).some(key => JSON.parse(key)[0] === ''));
});

test('a refused continuation still ends the response with the searches and a router diagnostic', async t => {
  mockUpstreamSequence(t, [
    { status: 200, contentType: 'text/event-stream', body: webSearchFirstResponse() },
    webSearchResult(200),
    { status: 400, body: JSON.stringify({ error: { message: 'refused' } }) },
  ]);
  const refusedResult = await exchangeRaw(searchRequest());
  assert.equal(refusedResult.status, 200);
  const refused = parseSse(refusedResult.rawBody);
  assert.equal(refused.at(-1).type, 'response.completed');
  assert.deepEqual(
    refused.at(-1).response.output.map(item => item.type),
    ['web_search_call', 'message'],
  );
  assert.match(
    refused.at(-1).response.output[1].content[0].text,
    /^\[router diagnostic\] The web search ran, but OpenRouter rejected the next step\./,
  );
});

test('a step after a search that answers nothing ends the response with a router diagnostic, never searches alone', async t => {
  const empty = sse([
    { type: 'response.created', response: { id: 'resp_empty', status: 'in_progress', output: [] } },
    { type: 'response.completed', response: { id: 'resp_empty', status: 'completed', output: [] } },
  ]);
  mockUpstreamSequence(t, [
    { status: 200, contentType: 'text/event-stream', body: webSearchFirstResponse() },
    webSearchResult(200),
    { status: 200, contentType: 'text/event-stream', body: empty },
  ]);
  const logsBefore = logEntries.length;
  const final = parseSse((await exchangeRaw(searchRequest())).rawBody).at(-1);
  assert.equal(final.type, 'response.completed');
  assert.deepEqual(
    final.response.output.map(item => item.type),
    ['web_search_call', 'message'],
  );
  assert.match(
    final.response.output[1].content[0].text,
    /^\[router diagnostic\] The web search ran, but the next step returned no answer\./,
  );
  assert.ok(
    parsedLogEntries()
      .slice(logsBefore)
      .some(entry => entry.event === 'web_search.continuation_failed' && entry.errorCode === 'NO_ANSWER'),
  );
});

test('after a search, a message without text is no answer and gets the router diagnostic; a refusal is an answer', async t => {
  const continuation = (id, output) =>
    sse([
      { type: 'response.created', response: { id, status: 'in_progress', output: [] } },
      ...output.map((item, index) => ({ type: 'response.output_item.done', output_index: index, item })),
      { type: 'response.completed', response: { id, status: 'completed', output } },
    ]);
  const blank = {
    type: 'message',
    id: 'msg_blank',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', annotations: [], text: ' ' }, { type: 'output_image' }],
  };
  const bare = { type: 'message', id: 'msg_bare', role: 'assistant', status: 'completed' };
  const refusal = {
    type: 'message',
    id: 'msg_refusal',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'refusal', refusal: 'I cannot help with that.' }],
  };
  mockUpstreamSequence(t, [
    { status: 200, contentType: 'text/event-stream', body: webSearchFirstResponse() },
    webSearchResult(200),
    { status: 200, contentType: 'text/event-stream', body: continuation('resp_blank', [blank, bare]) },
    { status: 200, contentType: 'text/event-stream', body: webSearchFirstResponse() },
    webSearchResult(200),
    { status: 200, contentType: 'text/event-stream', body: continuation('resp_refusal', [refusal]) },
  ]);
  const final = parseSse((await exchangeRaw(searchRequest())).rawBody).at(-1);
  assert.deepEqual(
    final.response.output.map(item => item.id),
    ['call_search', 'msg_blank', 'msg_bare', final.response.output[3].id],
  );
  assert.match(
    final.response.output[3].content[0].text,
    /^\[router diagnostic\] The web search ran, but the next step returned no answer\./,
  );
  const refused = parseSse((await exchangeRaw(searchRequest())).rawBody).at(-1);
  assert.deepEqual(
    refused.response.output.map(item => item.id),
    ['call_search', 'msg_refusal'],
  );
});

test('after a search, an answer streamed but left out of the final event is still the answer', async t => {
  const omitted = sse([
    { type: 'response.created', response: { id: 'resp_omitted', status: 'in_progress', output: [] } },
    { type: 'response.output_item.done', output_index: 0, item: answer },
    { type: 'response.completed', response: { id: 'resp_omitted', status: 'completed', output: [] } },
  ]);
  mockUpstreamSequence(t, [
    { status: 200, contentType: 'text/event-stream', body: webSearchFirstResponse() },
    webSearchResult(200),
    { status: 200, contentType: 'text/event-stream', body: omitted },
  ]);
  const events = parseSse((await exchangeRaw(searchRequest())).rawBody);
  assert.ok(!events.some(event => event.item?.content?.[0]?.text?.startsWith('[router diagnostic]')));
  assert.deepEqual(
    events.at(-1).response.output.map(item => item.id),
    ['call_search', 'msg_answer'],
  );
});

test('a continuation that breaks mid-stream ends the response with a router diagnostic', async t => {
  // The continuation starts streaming, then the connection fails.
  const responses = [
    () => Readable.from([webSearchFirstResponse()]),
    () => Readable.from([webSearchResult(200).body]),
    () => {
      const broken = new PassThrough();
      queueMicrotask(() => {
        broken.write(
          sse([
            { type: 'response.created', response: { id: 'resp_second', status: 'in_progress', output: [] } },
            { type: 'response.output_item.done', output_index: 0, item: answer },
            {
              type: 'response.output_item.added',
              output_index: 1,
              item: { type: 'message', id: 'msg_partial', role: 'assistant', status: 'in_progress', content: [] },
            },
            { type: 'response.output_text.delta', item_id: 'msg_partial', output_index: 1, delta: 'Half an ' },
            { type: 'response.output_text.delta', item_id: 'msg_partial', output_index: 1, delta: 'answer' },
          ]),
        );
        setImmediate(() => broken.destroy(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })));
      });
      return broken;
    },
  ];
  let index = 0;
  t.mock.method(
    https,
    'request',
    (_options, onResponse) =>
      new Writable({
        write(_chunk, _encoding, callback) {
          callback();
        },
        final(callback) {
          const response = responses[index]();
          index += 1;
          response.statusCode = 200;
          response.headers = { 'content-type': index === 2 ? 'application/json' : 'text/event-stream' };
          queueMicrotask(() => onResponse(response));
          callback();
        },
      }),
  );
  const before = logEntries.length;
  const broken = await exchangeRaw(searchRequest());
  assert.equal(broken.status, 200);
  const events = parseSse(broken.rawBody);
  assert.equal(events.at(-1).type, 'response.completed');
  const output = events.at(-1).response.output;
  // The finished answer stays, the half-streamed message is closed as incomplete, and the diagnostic follows.
  assert.deepEqual(
    output.map(item => item.id),
    ['call_search', 'msg_answer', 'msg_partial', output[3].id],
  );
  assert.deepEqual([output[2].status, output[2].content[0].text], ['incomplete', 'Half an answer']);
  assert.ok(events.some(event => event.type === 'response.output_item.done' && event.item.id === 'msg_partial'));
  assert.match(output[3].id, /^msg_router_/);
  assert.match(output[3].content[0].text, /the next step was interrupted/);
  assert.ok(
    parsedLogEntries()
      .slice(before)
      .some(entry => entry.event === 'web_search.continuation_failed' && entry.errorCode === 'ECONNRESET'),
  );
});

test('a continuation that ends without a final event still gets one', async t => {
  mockUpstreamSequence(t, [
    { status: 200, contentType: 'text/event-stream', body: webSearchFirstResponse() },
    webSearchResult(200),
    {
      status: 200,
      contentType: 'text/event-stream',
      body: sse([
        { type: 'response.created', response: { id: 'resp_second', status: 'in_progress', output: [] } },
        { type: 'response.output_item.done', output_index: 0, item: answer },
      ]),
    },
  ]);
  const before = logEntries.length;
  const result = await exchangeRaw(searchRequest());
  assert.equal(result.status, 200);
  const final = parseSse(result.rawBody).at(-1);
  assert.equal(final.type, 'response.completed');
  // What the continuation finished stays in the response, ahead of the diagnostic.
  assert.deepEqual(
    final.response.output.slice(0, 2).map(item => item.id),
    ['call_search', 'msg_answer'],
  );
  assert.match(final.response.output[2].id, /^msg_router_/);
  assert.match(final.response.output[2].content[0].text, /the next step was interrupted/);
  assert.ok(
    parsedLogEntries()
      .slice(before)
      .some(
        entry => entry.event === 'web_search.continuation_failed' && entry.errorCode === 'ENDED_WITHOUT_FINAL_EVENT',
      ),
  );
});

test('a continuation over the context window fails the response so Codex compacts', async t => {
  mockUpstreamSequence(t, [
    { status: 200, contentType: 'text/event-stream', body: webSearchFirstResponse() },
    webSearchResult(200),
    { status: 400, body: JSON.stringify({ error: { code: 'context_length_exceeded', message: 'too long' } }) },
  ]);
  const result = await exchangeRaw(searchRequest());
  assert.equal(result.status, 200);
  const final = parseSse(result.rawBody).at(-1);
  assert.equal(final.type, 'response.failed');
  assert.equal(final.response.error.code, 'context_length_exceeded');
});

test('a failed response runs no search, and its search call never reaches Codex', async t => {
  const call = {
    type: 'function_call',
    id: 'fc_search',
    call_id: 'call_search',
    name: 'web_search',
    arguments: '{"query":"x"}',
  };
  mockUpstreamSequence(t, [
    {
      status: 200,
      contentType: 'text/event-stream',
      body: sse([
        { type: 'response.created', response: { id: 'resp_failed', status: 'in_progress', output: [] } },
        { type: 'response.output_item.done', output_index: 0, item: call },
        {
          type: 'response.failed',
          response: { id: 'resp_failed', status: 'failed', output: [call], error: { code: 'server_error' } },
        },
      ]),
    },
  ]);
  const before = forwarded.length;
  const events = parseSse((await exchangeRaw(searchRequest())).rawBody);
  assert.equal(forwarded.length - before, 1, 'no search request');
  assert.equal(events.at(-1).type, 'response.failed');
  assert.deepEqual(events.at(-1).response.output, []);
  assert.ok(!events.some(event => event.item?.type === 'web_search_call' || event.item?.name === 'web_search'));
});

test('a client that disconnects during a search stops the search and any continuation', async t => {
  const requests = [];
  t.mock.method(https, 'request', (_options, onResponse) => {
    const index = requests.length;
    // Like a pending ClientRequest, the mock closes only when it is destroyed.
    const outgoing = new Writable({
      autoDestroy: false,
      write(_chunk, _encoding, callback) {
        callback();
      },
      final(callback) {
        if (index === 0) {
          const first = Readable.from([webSearchFirstResponse()]);
          first.statusCode = 200;
          first.headers = { 'content-type': 'text/event-stream' };
          queueMicrotask(() => onResponse(first));
        }
        // The search never answers; the client leaves while it waits.
        callback();
      },
    });
    requests.push(outgoing);
    return outgoing;
  });
  const request = new PassThrough();
  Object.assign(request, { method: 'POST', url: '/v1/responses', headers: { ...clientHeaders } });
  const response = new PassThrough();
  response.writeHead = () => {
    response.headersSent = true;
  };
  response.resume();
  handleRequest(request, response);
  request.end(searchRequest());
  const before = logEntries.length;
  while (requests.length < 2) await new Promise(resolve => setImmediate(resolve));
  response.destroy();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(requests.length, 2, 'no continuation after the client left');
  assert.equal(requests[1].destroyed, true, 'the pending search is cancelled');
  // Cancelling settles the search, so nothing waits on it.
  assert.ok(
    parsedLogEntries()
      .slice(before)
      .some(entry => entry.event === 'web_search.executed' && entry.failed === true),
  );
});

test('a client that disconnects while the continuation is pending cancels it', async t => {
  const requests = [];
  t.mock.method(https, 'request', (_options, onResponse) => {
    const index = requests.length;
    // Like a pending ClientRequest, the mock closes only when it is destroyed.
    const outgoing = new Writable({
      autoDestroy: false,
      write(_chunk, _encoding, callback) {
        callback();
      },
      final(callback) {
        const body = [webSearchFirstResponse(), webSearchResult(200).body][index];
        if (body) {
          const answer = Readable.from([body]);
          answer.statusCode = 200;
          answer.headers = { 'content-type': index === 0 ? 'text/event-stream' : 'application/json' };
          queueMicrotask(() => onResponse(answer));
        }
        // The continuation never answers.
        callback();
      },
    });
    requests.push(outgoing);
    return outgoing;
  });
  const request = new PassThrough();
  Object.assign(request, {
    method: 'POST',
    url: '/v1/responses',
    headers: { ...clientHeaders, 'session-id': 'pending-continuation' },
  });
  const response = new PassThrough();
  response.writeHead = () => {
    response.headersSent = true;
  };
  response.resume();
  handleRequest(request, response);
  request.end(searchRequest());
  while (requests.length < 3) await new Promise(resolve => setImmediate(resolve));
  response.destroy();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(requests.length, 3);
  assert.equal(requests[2].destroyed, true, 'the pending continuation is cancelled');
});

const searchCalls = (prefix, count) =>
  Array.from({ length: count }, (_, index) => ({
    type: 'function_call',
    id: `fc_${prefix}${index}`,
    call_id: `call_${prefix}${index}`,
    name: 'web_search',
    arguments: JSON.stringify({ query: `query ${prefix}${index}` }),
    status: 'completed',
  }));
const searchCallsResponse = (id, calls) => ({
  status: 200,
  contentType: 'text/event-stream',
  body: sse([
    { type: 'response.created', response: { id, status: 'in_progress', output: [] } },
    ...calls.map((call, index) => ({ type: 'response.output_item.done', output_index: index, item: call })),
    { type: 'response.completed', response: { id, status: 'completed', output: calls } },
  ]),
});

test('a step runs at most eight searches; a call past them is answered with a notice, and the model answers from its results', async t => {
  const calls = searchCalls('', 9);
  mockUpstreamSequence(t, [
    searchCallsResponse('resp_many', calls),
    ...Array.from({ length: 8 }, () => webSearchResult(200)),
    { status: 200, contentType: 'text/event-stream', body: continuationResponse },
    { status: 200, contentType: 'text/event-stream', body: continuationResponse },
  ]);
  const before = forwarded.length;
  const logsBefore = logEntries.length;
  const final = parseSse((await exchangeRaw(searchRequest(), { 'session-id': 'many-searches' })).rawBody).at(-1);
  const sent = forwarded.slice(before);
  assert.equal(sent.length, 10, 'the first response, eight searches and one continuation');
  assert.ok(
    !sent.slice(1, 9).some(search => JSON.stringify(search.body.input).includes('query 8')),
    'the ninth call runs no search',
  );
  const notice = sent[9].body.input.find(
    item => item.type === 'function_call_output' && item.call_id === 'call_8',
  ).output;
  assert.match(
    notice,
    /^No search ran: this step has used the router's 8 web searches\. Answer from the results above/,
  );
  // Codex sees every call as a search, then the answer.
  assert.deepEqual(
    final.response.output.map(item => item.type),
    [...Array(9).fill('web_search_call'), 'message'],
  );
  assert.deepEqual(final.response.output[8], {
    type: 'web_search_call',
    id: 'call_8',
    status: 'completed',
    action: { type: 'search', query: 'query 8' },
  });
  assert.ok(
    parsedLogEntries()
      .slice(logsBefore)
      .some(entry => entry.event === 'web_search.limit_reached' && entry.notRun === 1),
  );
  // A later request restores the ninth call with its notice, as the model saw it.
  const later = await exchangeRaw(
    searchRequest([...final.response.output, { type: 'message', role: 'user', content: 'thanks' }]),
    { 'session-id': 'many-searches' },
  );
  assert.equal(later.status, 200);
  assert.equal(
    forwarded.at(-1).body.input.find(item => item.type === 'function_call_output' && item.call_id === 'call_8').output,
    notice,
  );
});

test('a step saves its search results once per round, not once per search', async t => {
  mockUpstreamSequence(t, [
    searchCallsResponse('resp_saves', searchCalls('saves', 8)),
    ...Array.from({ length: 8 }, () => webSearchResult(200)),
    { status: 200, contentType: 'text/event-stream', body: continuationResponse },
  ]);
  // Every save of the results file ends with its rename into place.
  let saves = 0;
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (String(to).endsWith('web-search-results.json')) saves += 1;
    return rename(from, to);
  };
  syncBuiltinESMExports();
  try {
    const final = parseSse((await exchangeRaw(searchRequest(), { 'session-id': 'one-save-per-round' })).rawBody).at(-1);
    assert.equal(final.response.output.length, 9);
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
  }
  assert.equal(saves, 1);
  const stored = JSON.parse(readFileSync(join(routerHome, 'web-search-results.json'), 'utf8'));
  assert.equal(Object.keys(stored).filter(key => JSON.parse(key)[0] === 'one-save-per-round').length, 8);
});

test('a step that asks to search again after the limit notice ends with a router diagnostic', async t => {
  mockUpstreamSequence(t, [
    searchCallsResponse('resp_eight', searchCalls('', 8)),
    ...Array.from({ length: 8 }, () => webSearchResult(200)),
    searchCallsResponse('resp_ninth', searchCalls('ninth', 1)),
    searchCallsResponse('resp_tenth', searchCalls('tenth', 1)),
  ]);
  const before = forwarded.length;
  const events = parseSse((await exchangeRaw(searchRequest(), { 'session-id': 'searches-past-notice' })).rawBody);
  assert.equal(forwarded.length - before, 11, 'the first response, eight searches and two continuations, no third');
  const final = events.at(-1);
  assert.equal(final.type, 'response.completed');
  assert.deepEqual(
    final.response.output.map(item => item.type),
    [...Array(9).fill('web_search_call'), 'message'],
  );
  assert.equal(final.response.output[8].id, 'call_ninth0');
  assert.match(
    final.response.output[9].content[0].text,
    /^\[router diagnostic\] This step used the router's 8 web searches/,
  );
  // The call the router did not answer never reaches Codex.
  assert.ok(!events.some(event => JSON.stringify(event).includes('call_tenth0')));
});

test('the limit diagnostic keeps an item the step streamed, even when its final event leaves it out', async t => {
  const note = {
    type: 'message',
    id: 'msg_streamed_note',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text: 'One more source.', annotations: [] }],
  };
  const [again] = searchCalls('again', 1);
  const streamedOnly = {
    status: 200,
    contentType: 'text/event-stream',
    body: sse([
      { type: 'response.created', response: { id: 'resp_again', status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { ...note, status: 'in_progress', content: [] } },
      { type: 'response.output_item.done', output_index: 0, item: note },
      { type: 'response.output_item.done', output_index: 1, item: again },
      { type: 'response.completed', response: { id: 'resp_again', status: 'completed', output: [again] } },
    ]),
  };
  mockUpstreamSequence(t, [
    searchCallsResponse('resp_eight_more', searchCalls('', 8)),
    ...Array.from({ length: 8 }, () => webSearchResult(200)),
    searchCallsResponse('resp_ninth_more', searchCalls('ninth', 1)),
    streamedOnly,
  ]);
  const final = parseSse((await exchangeRaw(searchRequest(), { 'session-id': 'limit-keeps-streamed' })).rawBody).at(-1);
  assert.deepEqual(
    final.response.output.slice(-2).map(item => item.id ?? item.type),
    ['msg_streamed_note', final.response.output.at(-1).id],
  );
  assert.match(
    final.response.output.at(-1).content[0].text,
    /^\[router diagnostic\] This step used the router's 8 web searches/,
  );
});

test('a call past the search limit beside another call gets the notice, and a later request restores it with the step', async t => {
  const exec = {
    type: 'function_call',
    id: 'fc_exec',
    call_id: 'call_exec',
    name: 'exec_command',
    arguments: '{}',
    status: 'completed',
  };
  mockUpstreamSequence(t, [
    searchCallsResponse('resp_mixed_many', [...searchCalls('', 9), exec]),
    ...Array.from({ length: 8 }, () => webSearchResult(200)),
    { status: 200, body: JSON.stringify({ id: 'resp_next', output: [] }) },
  ]);
  const session = { 'session-id': 'mixed-past-limit' };
  const before = forwarded.length;
  const final = parseSse((await exchangeRaw(searchRequest(), session)).rawBody).at(-1);
  // Codex runs its own call and comes back with the searches, so nothing continues.
  assert.equal(forwarded.length - before, 9, 'the first response and eight searches');
  assert.deepEqual(
    final.response.output.map(item => (item.type === 'function_call' ? item.name : item.type)),
    [...Array(9).fill('web_search_call'), 'exec_command'],
  );
  const user = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Check.' }] };
  const later = await send(
    {
      model: 'deepseek/deepseek-v4.1-flash-1017',
      tools: [{ type: 'web_search' }],
      input: [user, ...final.response.output, { type: 'function_call_output', call_id: 'call_exec', output: 'ok' }],
    },
    session,
  );
  // The step's calls come first, then their outputs, the notice in its place.
  assert.deepEqual(
    later.body.input.slice(1).map(item => `${item.type}:${item.call_id}`),
    [
      ...Array.from({ length: 9 }, (_, index) => `function_call:call_${index}`),
      'function_call:call_exec',
      ...Array.from({ length: 9 }, (_, index) => `function_call_output:call_${index}`),
      'function_call_output:call_exec',
    ],
  );
  assert.match(
    later.body.input.find(item => item.type === 'function_call_output' && item.call_id === 'call_8').output,
    /^No search ran: /,
  );
});

test('stored search results expire while the router runs', async t => {
  mockUpstreamSequence(t, [
    { status: 200, contentType: 'text/event-stream', body: webSearchFirstResponse() },
    webSearchResult(200),
    { status: 200, contentType: 'text/event-stream', body: continuationResponse },
    { status: 200, contentType: 'text/event-stream', body: continuationResponse },
  ]);
  await exchangeRaw(searchRequest(), { 'session-id': 'expiring-session' });
  const searched = {
    type: 'web_search_call',
    id: 'call_search',
    status: 'completed',
    action: { type: 'search', query: 'openai codex contributors' },
  };
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 31 * 24 * 60 * 60 * 1000 });
  await exchangeRaw(searchRequest([searched, answer]), { 'session-id': 'expiring-session' });
  t.mock.timers.reset();
  assert.match(forwarded.at(-1).body.input[1].output, /^The results of this search are not available any more\./);
  const stored = JSON.parse(readFileSync(join(routerHome, 'web-search-results.json'), 'utf8'));
  assert.equal(
    stored[JSON.stringify(['expiring-session', 'call_search'])],
    undefined,
    'expired results leave the file too',
  );
});

test("a refused continuation ends the response as the first request would: retried, compacted, or with the provider's diagnostic", async t => {
  const error = message => JSON.stringify({ error: { message } });
  mockUpstreamSequence(t, [
    { status: 200, contentType: 'text/event-stream', body: webSearchFirstResponse() },
    webSearchResult(200),
    { status: 429, body: error('Rate limit exceeded') },
    { status: 200, contentType: 'text/event-stream', body: webSearchFirstResponse() },
    webSearchResult(200),
    { status: 413, body: error('Payload too large') },
    { status: 200, body: JSON.stringify({ id: 'resp_claude', output: [] }) },
    { status: 200, contentType: 'text/event-stream', body: webSearchFirstResponse() },
    webSearchResult(200),
    {
      status: 404,
      body: error(
        '0 endpoints out of 39 requested are available matching your guardrail restrictions and data policy.',
      ),
    },
  ]);
  const final = async headers => parseSse((await exchangeRaw(searchRequest(), headers)).rawBody).at(-1);
  const limited = await final();
  assert.equal(limited.type, 'response.failed');
  assert.equal(limited.response.error.code, 'rate_limit_exceeded');
  const oversized = await final();
  assert.equal(oversized.response.error.code, 'context_length_exceeded');
  await send(
    { model: 'openrouter/anthropic/claude-sonnet-5.5', input: 'Hello' },
    inClaudeSession('continuation-policy'),
  );
  const policy = await final(inClaudeSession('continuation-policy'));
  assert.equal(policy.type, 'response.completed');
  assert.match(policy.response.output.at(-1).content[0].text, /go only to endpoints that do not collect data/);
});

test('a continuation the upstream fails with an oversized server error ends the response so Codex retries', async t => {
  mockUpstreamSequence(t, [
    { status: 200, contentType: 'text/event-stream', body: webSearchFirstResponse() },
    webSearchResult(200),
    { status: 500, body: 'x'.repeat(512 * 1024) },
  ]);
  const result = await exchangeRaw(searchRequest());
  assert.equal(result.status, 200);
  const final = parseSse(result.rawBody).at(-1);
  assert.equal(final.type, 'response.failed');
  assert.equal(final.response.error.code, 'server_error');
  assert.deepEqual(
    final.response.output.map(item => item.type),
    ['web_search_call'],
  );
});

test("restored searches keep a step's calls together, ahead of their outputs", async () => {
  const exec = { type: 'function_call', call_id: 'call_exec', name: 'exec_command', arguments: '{}' };
  const reasoning = {
    type: 'reasoning',
    id: 'rs_step',
    summary: [],
    content: [{ type: 'reasoning_text', text: 'Check both.' }],
  };
  const search = id => ({ type: 'web_search_call', id, status: 'completed', action: { type: 'search', query: id } });
  const upstream = await send({
    model: 'deepseek/deepseek-v4.1-flash-1017',
    tools: [{ type: 'web_search' }],
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Check.' }] },
      reasoning,
      exec,
      search('ws_one'),
      search('ws_two'),
      { type: 'function_call_output', call_id: 'call_exec', output: 'ok' },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'And?' }] },
    ],
  });
  assert.deepEqual(
    upstream.body.input.map(item => (item.call_id ? `${item.type}:${item.call_id}` : item.type)),
    [
      'message',
      'reasoning',
      'function_call:call_exec',
      'function_call:ws_one',
      'function_call:ws_two',
      'function_call_output:call_exec',
      'function_call_output:ws_one',
      'function_call_output:ws_two',
      'message',
    ],
  );
});

test("a step's calls reach OpenRouter as one turn across the reasoning between them, ahead of their outputs", async () => {
  const reasoning = id => ({ type: 'reasoning', id, summary: [], content: [{ type: 'reasoning_text', text: id }] });
  const call = id => ({ type: 'function_call', call_id: id, name: 'exec_command', arguments: '{}' });
  const output = id => ({ type: 'function_call_output', call_id: id, output: id });
  const upstream = await send({
    model: 'openrouter/anthropic/claude-sonnet-5.5',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Check.' }] },
      reasoning('rs_one'),
      call('one'),
      reasoning('rs_two'),
      call('two'),
      output('two'),
      output('one'),
      // A later step starts after the outputs and stays separate.
      reasoning('rs_three'),
      call('three'),
      output('three'),
      reasoning('rs_four'),
      call('four'),
      output('four'),
    ],
  });
  assert.deepEqual(
    upstream.body.input.map(item => `${item.type}:${item.call_id ?? item.id ?? item.role}`),
    [
      'message:user',
      'reasoning:rs_one',
      'function_call:one',
      'reasoning:rs_two',
      'function_call:two',
      'function_call_output:one',
      'function_call_output:two',
      'reasoning:rs_three',
      'function_call:three',
      'function_call_output:three',
      'reasoning:rs_four',
      'function_call:four',
      'function_call_output:four',
    ],
  );
});

test('native OpenAI requests keep the hosted web_search tool', async () => {
  const upstream = await send({ model: 'gpt-6-astra', input: 'Hello', tools: [{ type: 'web_search' }] });
  assert.deepEqual(upstream.body.tools, [{ type: 'web_search' }]);
});

test('whole-number floats in OpenRouter tool arguments reach Codex as integers, and nothing else changes', async t => {
  const sent =
    '{"cmd":"sleep 1","timeout_ms":60000.0,"offset":-3.0,"label":"v1.0 \\"60.0\\"","ratio":0.5,"scale":1.50,"big":2.0e3}';
  const expected =
    '{"cmd":"sleep 1","timeout_ms":60000,"offset":-3,"label":"v1.0 \\"60.0\\"","ratio":0.5,"scale":1.50,"big":2.0e3}';
  const call = {
    type: 'function_call',
    id: 'fc_wait',
    call_id: 'call_wait',
    name: 'exec_command',
    arguments: sent,
    status: 'completed',
  };
  mockUpstreamSequence(t, [
    {
      status: 200,
      contentType: 'text/event-stream',
      body: sse([
        { type: 'response.created', response: { id: 'resp_float', status: 'in_progress', output: [] } },
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: { ...call, arguments: '', status: 'in_progress' },
        },
        { type: 'response.function_call_arguments.delta', item_id: 'fc_wait', output_index: 0, delta: sent },
        { type: 'response.function_call_arguments.done', item_id: 'fc_wait', output_index: 0, arguments: sent },
        { type: 'response.output_item.done', output_index: 0, item: call },
        { type: 'response.completed', response: { id: 'resp_float', status: 'completed', output: [call] } },
      ]),
    },
  ]);
  const before = logEntries.length;
  const result = await exchangeRaw(
    JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', input: 'Wait.', stream: true }),
  );
  const events = parseSse(result.rawBody);
  // Codex parses the finished copy; the streamed delta stays as sent.
  assert.equal(events.find(event => event.type === 'response.function_call_arguments.delta').delta, sent);
  assert.equal(events.find(event => event.type === 'response.function_call_arguments.done').arguments, expected);
  assert.equal(events.find(event => event.type === 'response.output_item.done').item.arguments, expected);
  assert.equal(events.at(-1).response.output[0].arguments, expected);
  assert.ok(
    parsedLogEntries()
      .slice(before)
      .some(entry => entry.event === 'tool_arguments.normalized' && entry.name === 'exec_command'),
  );
});

// Claude on Anthropic's API: the router translates Codex's Responses requests
// to Messages requests and Claude's streamed events back. The tests that
// switch a request to OpenRouter come last, because a refusal holds new
// sessions on OpenRouter for an hour.
const anthropicSse = events => events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
const claudeThinking = (thinking, signature) => ({
  type: 'reasoning',
  id: `rs_${signature}`,
  summary: [{ type: 'summary_text', text: thinking }],
  encrypted_content: `codex-router-anthropic-thinking:v1:${Buffer.from(JSON.stringify({ type: 'thinking', thinking, signature })).toString('base64url')}`,
});
const claudeStream = (blocks, { stopReason = 'end_turn', stopDetails, usage = {}, finalUsage = {} } = {}) =>
  anthropicSse([
    {
      type: 'message_start',
      message: {
        id: 'msg_claude',
        model: 'claude-sonnet-5-5',
        usage: {
          input_tokens: 10,
          cache_read_input_tokens: 100,
          cache_creation_input_tokens: 20,
          output_tokens: 1,
          ...usage,
        },
      },
    },
    ...blocks.flatMap((block, index) => [
      { type: 'content_block_start', index, content_block: block.start },
      ...(block.deltas ?? []).map(delta => ({ type: 'content_block_delta', index, delta })),
      { type: 'content_block_stop', index },
    ]),
    {
      type: 'message_delta',
      delta: { stop_reason: stopReason, ...(stopDetails ? { stop_details: stopDetails } : {}) },
      usage: { output_tokens: 30, ...finalUsage },
    },
    { type: 'message_stop' },
  ]);
const claudeRequest = (input, extra = {}) =>
  JSON.stringify({
    model: 'anthropic/claude-sonnet-5-5',
    stream: true,
    input,
    tools: [
      {
        type: 'function',
        name: 'exec_command',
        parameters: { type: 'object', properties: { cmd: { type: 'string' } } },
      },
    ],
    ...extra,
  });
const inClaudeSession = id => ({ 'session-id': id, 'thread-id': id });

test("Claude slugs run on Anthropic's API as Messages requests with the history in Claude's turns", async () => {
  const developer = text => ({ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] });
  const user = text => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
  const call = (callId, name, args, namespace) => ({
    type: 'function_call',
    call_id: callId,
    name,
    arguments: args,
    ...(namespace ? { namespace } : {}),
  });
  const output = (callId, value) => ({ type: 'function_call_output', call_id: callId, output: value });
  const upstream = await send(
    {
      model: 'anthropic/claude-sonnet-5-5',
      reasoning: { effort: 'minimal', summary: 'auto' },
      parallel_tool_calls: true,
      tools: [
        {
          type: 'function',
          name: 'exec_command',
          description: 'Run a command.',
          strict: false,
          parameters: { type: 'object', properties: { cmd: { type: 'string' } } },
        },
        {
          type: 'namespace',
          name: 'multi_agent_v1',
          description: 'Agents.',
          tools: [
            {
              type: 'function',
              name: 'spawn_agent',
              description: 'Spawn.',
              parameters: { type: 'object', properties: { message: { type: 'string' } } },
            },
          ],
        },
        { type: 'web_search', external_web_access: false },
      ],
      input: [
        developer('Base instructions.'),
        developer('Permissions.'),
        user('Context.'),
        user('Spawn a helper and list files.'),
        claudeThinking('Plan both.', 'sig-a'),
        call('toolu_spawn', 'spawn_agent', '{"message":"help"}', 'multi_agent_v1'),
        claudeThinking('Now list.', 'sig-b'),
        call('toolu_ls', 'exec_command', '{"cmd":"ls"}'),
        call('call:lost', 'exec_command', '{}'),
        output('toolu_spawn', 'spawned'),
        output('toolu_ls', [
          { type: 'input_text', text: 'a.txt' },
          { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0K' },
        ]),
        output('call_ghost', 'orphan'),
        deepseekReasoning,
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done: a.txt.' }] },
        developer('Mode changed.'),
        user('Thanks.'),
      ],
    },
    inClaudeSession('claude-translate'),
  );
  assert.equal(upstream.hostname, 'api.anthropic.com');
  assert.equal(upstream.path, '/v1/messages');
  assert.equal(upstream.headers['x-api-key'], 'test-anthropic-key');
  assert.equal(upstream.headers['anthropic-version'], '2026-10-21');
  assert.equal(upstream.headers['anthropic-beta'], 'thinking-binding-controls-2026-08-01');
  // Codex's ChatGPT credentials never reach Anthropic.
  assert.equal(upstream.headers.authorization, undefined);
  assert.equal(upstream.headers['chatgpt-account-id'], undefined);
  const { body } = upstream;
  assert.equal(body.model, 'claude-sonnet-5-5');
  assert.equal(body.stream, true);
  assert.equal(body.max_tokens, 64000);
  assert.deepEqual(body.cache_control, { type: 'ephemeral' });
  assert.deepEqual(body.thinking, {
    type: 'adaptive',
    display: 'summarized',
    block_binding: { prefix_mismatch_behavior: 'drop_block' },
  });
  // `minimal` keeps Claude's thinking on, at its lowest effort, low.
  assert.deepEqual(body.output_config, { effort: 'low' });
  assert.deepEqual(body.tool_choice, { type: 'auto' });
  assert.deepEqual(
    body.tools.map(tool => tool.name),
    ['exec_command', 'multi_agent_v1__spawn_agent', 'web_search'],
  );
  assert.deepEqual(body.tools[0], {
    name: 'exec_command',
    description: 'Run a command.',
    input_schema: { type: 'object', properties: { cmd: { type: 'string' } } },
  });
  // Codex's opening developer messages join the system prompt; a later one sits just before Claude's turn.
  assert.deepEqual(body.system, [
    { type: 'text', text: 'Base instructions.' },
    { type: 'text', text: 'Permissions.' },
  ]);
  assert.deepEqual(body.messages, [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Context.' },
        { type: 'text', text: 'Spawn a helper and list files.' },
      ],
    },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'Plan both.', signature: 'sig-a' },
        { type: 'tool_use', id: 'toolu_spawn', name: 'multi_agent_v1__spawn_agent', input: { message: 'help' } },
        { type: 'thinking', thinking: 'Now list.', signature: 'sig-b' },
        { type: 'tool_use', id: 'toolu_ls', name: 'exec_command', input: { cmd: 'ls' } },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'toolu_spawn', content: 'spawned' },
        {
          type: 'tool_result',
          tool_use_id: 'toolu_ls',
          content: [
            { type: 'text', text: 'a.txt' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0K' } },
          ],
        },
      ],
    },
    { role: 'assistant', content: [{ type: 'text', text: 'Done: a.txt.' }] },
    { role: 'user', content: [{ type: 'text', text: 'Thanks.' }] },
    { role: 'system', content: [{ type: 'text', text: 'Mode changed.' }] },
  ]);
  const routes = JSON.parse(readFileSync(join(routerHome, 'claude-routes.json'), 'utf8'));
  assert.equal(routes['claude-translate'].route, 'anthropic');
});

test("Codex's offer of compressed responses stays with the router, which asks every upstream for plain bodies", async () => {
  // Codex 0.177 sends this; the router reads and rewrites upstream streams.
  const offer = { 'accept-encoding': 'zstd,gzip' };
  for (const [body, headers, hostname] of [
    [{ model: 'gpt-6-astra', input: mixedHistory }, offer, 'chatgpt.com'],
    [{ model: 'deepseek/deepseek-v4.1-flash-1017', input: mixedHistory }, offer, 'openrouter.ai'],
    [
      { model: 'anthropic/claude-sonnet-5-5', input: [{ role: 'user', content: 'howdy' }] },
      { ...offer, ...inClaudeSession('claude-accept-encoding') },
      'api.anthropic.com',
    ],
  ]) {
    const result = await exchangeRaw(JSON.stringify(body), headers);
    assert.equal(result.status, 200, result.rawBody);
    const upstream = forwarded.at(-1);
    assert.equal(upstream.hostname, hostname);
    assert.equal(upstream.headers['accept-encoding'], 'identity');
    assert.equal(result.headers['content-encoding'], undefined);
  }
});

test("Codex's stream exclusions reach OpenAI as sent, and no other upstream", async () => {
  // Codex 0.174 asks OpenAI to leave fields out of its streams; the router reads none of them.
  const exclusions = {
    'x-codex-exclude': 'tools,usage.attribution',
    'x-codex-exclude-stream-fields': 'delta.sequence_number,reasoning.added.encrypted_content',
  };
  for (const [body, headers, hostname] of [
    [{ model: 'gpt-6-astra', input: mixedHistory }, exclusions, 'chatgpt.com'],
    [{ model: 'deepseek/deepseek-v4.1-flash-1017', input: mixedHistory }, exclusions, 'openrouter.ai'],
    [
      { model: 'anthropic/claude-sonnet-5-5', input: [{ role: 'user', content: 'howdy' }] },
      { ...exclusions, ...inClaudeSession('claude-exclusions') },
      'api.anthropic.com',
    ],
  ]) {
    const result = await exchangeRaw(JSON.stringify(body), headers);
    assert.equal(result.status, 200, result.rawBody);
    const upstream = forwarded.at(-1);
    assert.equal(upstream.hostname, hostname);
    for (const [name, value] of Object.entries(exclusions)) {
      assert.equal(upstream.headers[name], hostname === 'chatgpt.com' ? value : undefined, `${name} to ${hostname}`);
    }
  }
});

test("a caller can put Claude's cache breakpoint at the end of its instructions, or set none; Codex's stays as it was", async () => {
  const request = JSON.parse(claudeRequest('Classify this line.', { instructions: 'Shared rubric.' }));
  const marked = value => JSON.stringify(value).includes('cache_control');
  const codex = await send(request);
  assert.deepEqual(codex.body.cache_control, { type: 'ephemeral' });
  assert.deepEqual(codex.body.system, [{ type: 'text', text: 'Shared rubric.' }]);
  const before = parsedLogEntries().length;
  const shared = await send(request, { 'x-codex-router-prompt-cache': 'instructions' });
  assert.equal(shared.hostname, 'api.anthropic.com');
  assert.equal(shared.body.cache_control, undefined);
  assert.deepEqual(shared.body.system, [
    { type: 'text', text: 'Shared rubric.', cache_control: { type: 'ephemeral' } },
  ]);
  assert.ok(!marked(shared.body.messages));
  assert.equal(shared.headers['x-codex-router-prompt-cache'], undefined);
  assert.equal(
    parsedLogEntries()
      .slice(before)
      .find(entry => entry.event === 'request.forwarded').promptCache,
    'instructions',
  );
  // Without instructions there is nothing to mark, and the log says so; "none" marks nothing.
  const bareLogs = parsedLogEntries().length;
  const bare = await send(JSON.parse(claudeRequest('Classify this line.')), {
    'x-codex-router-prompt-cache': 'instructions',
  });
  assert.ok(!marked(bare.body));
  assert.equal(
    parsedLogEntries()
      .slice(bareLogs)
      .find(entry => entry.event === 'request.forwarded').promptCachingAdded,
    false,
  );
  // Opening developer messages form the system prompt, so its end gets the breakpoint.
  const opening = await send(
    JSON.parse(
      claudeRequest([
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Shared rubric.' }] },
        { role: 'user', content: 'Classify this line.' },
      ]),
    ),
    { 'x-codex-router-prompt-cache': 'instructions' },
  );
  assert.deepEqual(opening.body.system, [
    { type: 'text', text: 'Shared rubric.', cache_control: { type: 'ephemeral' } },
  ]);
  assert.ok(!marked((await send(request, { 'x-codex-router-prompt-cache': 'none' })).body));
  // OpenRouter takes only a breakpoint over the whole prompt, so either mode leaves it off
  // there, a breakpoint in the caller's own body included.
  for (const mode of ['instructions', 'none']) {
    const openrouter = await send(
      { ...request, model: 'openrouter/anthropic/claude-sonnet-5.5', cache_control: { type: 'ephemeral', ttl: '1h' } },
      { 'x-codex-router-prompt-cache': mode },
    );
    assert.equal(openrouter.hostname, 'openrouter.ai');
    assert.equal(openrouter.body.cache_control, undefined);
    assert.equal(openrouter.headers['x-codex-router-prompt-cache'], undefined);
  }
  const health = await exchange('', {}, { method: 'GET', url: '/health' });
  assert.deepEqual(health.body.capabilities.promptCacheModes, ['instructions', 'none']);
  const count = forwarded.length;
  const unknown = await exchange(JSON.stringify(request), { 'x-codex-router-prompt-cache': 'everything' });
  assert.equal(unknown.status, 400);
  assert.equal(forwarded.length, count);
});

test("X-Codex-Router-Thinking-Budget turns on Claude's thinking within a budget on Anthropic's API, in place of adaptive thinking and effort", async t => {
  mockUpstreamSequence(t, [
    {
      status: 200,
      contentType: 'text/event-stream',
      body: claudeStream([{ start: { type: 'text', text: '' }, deltas: [{ type: 'text_delta', text: 'OK' }] }]),
    },
  ]);
  const format = {
    type: 'json_schema',
    name: 'verdict',
    schema: { type: 'object', properties: { ok: { type: 'boolean' } } },
  };
  const budgeted = JSON.stringify({
    model: 'anthropic/claude-sonnet-4-6',
    stream: true,
    input: 'Judge.',
    reasoning: { effort: 'medium' },
    text: { format },
  });
  const result = await exchangeRaw(budgeted, { 'x-codex-router-thinking-budget': '2048' });
  assert.equal(result.status, 200);
  const sent = forwarded.at(-1);
  assert.equal(sent.hostname, 'api.anthropic.com');
  // Only the type and the budget: Anthropic rejects other fields beside a budget on some models.
  assert.deepEqual(sent.body.thinking, { type: 'enabled', budget_tokens: 2048 });
  assert.deepEqual(sent.body.output_config, { format: { type: 'json_schema', schema: format.schema } });
  // Malformed budgets, budgets at or above max_tokens, and models off Anthropic's API never leave the router.
  const count = forwarded.length;
  const refused = async (headers, body = budgeted) => (await exchange(body, headers)).status;
  for (const value of ['1023', '2048.5', ' 2048', '0x800', '64000', '1000000']) {
    assert.equal(await refused({ 'x-codex-router-thinking-budget': value }), 400, value);
  }
  const capped = JSON.stringify({ ...JSON.parse(budgeted), max_output_tokens: 2048 });
  assert.equal(await refused({ 'x-codex-router-thinking-budget': '2048' }, capped), 400);
  // max_tokens stops at 128,000 whatever the caller asks, and the refusal names the bound it applied.
  const beyond = await exchange(JSON.stringify({ ...JSON.parse(budgeted), max_output_tokens: 200000 }), {
    'x-codex-router-thinking-budget': '128000',
  });
  assert.equal(beyond.status, 400);
  assert.match(beyond.body.error.message, /below this request's max_tokens, 128000/);
  for (const model of ['openrouter/anthropic/claude-sonnet-5.5', 'deepseek/deepseek-v4.1-flash-1017', 'gpt-6-astra']) {
    assert.equal(
      await refused(
        { 'x-codex-router-thinking-budget': '2048' },
        JSON.stringify({ model, input: 'Judge.', stream: true }),
      ),
      400,
      model,
    );
  }
  assert.equal(await refused({ 'x-codex-router-fallback': 'openrouter' }), 400);
  assert.equal(forwarded.length, count);
  const health = await exchange('', {}, { method: 'GET', url: '/health' });
  assert.deepEqual(health.body.capabilities.fallbackPolicies, ['none']);
  assert.equal(health.body.capabilities.thinkingBudgets, true);
});

test("a step's tool output ends Claude's turn, so the next request extends the same prefix", async () => {
  const first = [
    { role: 'user', content: 'List files.' },
    claudeThinking('List.', 'sig-c'),
    { type: 'function_call', call_id: 'toolu_one', name: 'exec_command', arguments: '{"cmd":"ls"}' },
    { type: 'function_call_output', call_id: 'toolu_one', output: 'a.txt' },
  ];
  const before = (await send(JSON.parse(claudeRequest(first)))).body.messages;
  const after = (
    await send(
      JSON.parse(
        claudeRequest([
          ...first,
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'One file.' }] },
          { role: 'user', content: 'Thanks.' },
        ]),
      ),
    )
  ).body.messages;
  assert.deepEqual(after.slice(0, before.length), before);
  assert.deepEqual(
    after.slice(before.length).map(message => message.role),
    ['assistant', 'user'],
  );
});

test("Claude's stream reaches Codex as Responses events, and its signed thinking comes back unchanged", async t => {
  mockUpstreamSequence(t, [
    {
      status: 200,
      contentType: 'text/event-stream',
      body: claudeStream(
        [
          {
            start: { type: 'thinking', thinking: '', signature: '' },
            deltas: [
              { type: 'thinking_delta', thinking: 'Plan ' },
              { type: 'thinking_delta', thinking: 'it.' },
              { type: 'signature_delta', signature: 'sig-live' },
            ],
          },
          { start: { type: 'text', text: '' }, deltas: [{ type: 'text_delta', text: 'On it.' }] },
          {
            start: { type: 'tool_use', id: 'toolu_live', name: 'multi_agent_v1__spawn_agent', input: {} },
            deltas: [
              { type: 'input_json_delta', partial_json: '{"message":' },
              { type: 'input_json_delta', partial_json: '"go"}' },
            ],
          },
        ],
        { stopReason: 'tool_use' },
      ),
    },
    { status: 200, contentType: 'application/json', body: '{}' },
    { status: 200, contentType: 'application/json', body: '{}' },
    { status: 200, contentType: 'application/json', body: '{}' },
  ]);
  const tools = [
    {
      type: 'namespace',
      name: 'multi_agent_v1',
      tools: [{ type: 'function', name: 'spawn_agent', parameters: { type: 'object' } }],
    },
  ];
  const result = await exchangeRaw(claudeRequest('Spawn.', { tools }));
  assert.equal(result.status, 200);
  const events = parseSse(result.rawBody);
  assert.equal(events[0].type, 'response.created');
  // Every item is announced before its deltas, which Codex requires.
  const added = events.filter(event => event.type === 'response.output_item.added').map(event => event.item.type);
  assert.deepEqual(added, ['reasoning', 'message', 'function_call']);
  assert.deepEqual(
    events.filter(event => event.type === 'response.reasoning_summary_text.delta').map(event => event.delta),
    ['Plan ', 'it.'],
  );
  const done = events.filter(event => event.type === 'response.output_item.done').map(event => event.item);
  assert.deepEqual(done[0].summary, [{ type: 'summary_text', text: 'Plan it.' }]);
  assert.match(done[0].encrypted_content, /^codex-router-anthropic-thinking:v1:/);
  assert.deepEqual(done[1].content, [{ type: 'output_text', text: 'On it.', annotations: [] }]);
  // Codex dispatches a grouped tool by its namespace and name.
  assert.equal(done[2].name, 'spawn_agent');
  assert.equal(done[2].namespace, 'multi_agent_v1');
  assert.equal(done[2].call_id, 'toolu_live');
  assert.equal(done[2].arguments, '{"message":"go"}');
  const completed = events.at(-1);
  assert.equal(completed.type, 'response.completed');
  assert.deepEqual(completed.response.usage, {
    input_tokens: 130,
    input_tokens_details: { cached_tokens: 100, cache_write_tokens: 20 },
    output_tokens: 30,
    total_tokens: 160,
  });

  // Codex sends the items back; Claude gets its turn back unchanged, and no other upstream sees the thinking.
  const history = [
    { role: 'user', content: 'Spawn.' },
    ...done,
    { type: 'function_call_output', call_id: 'toolu_live', output: 'ok' },
  ];
  await exchange(claudeRequest(history, { tools }));
  assert.deepEqual(forwarded.at(-1).body.messages[1].content, [
    { type: 'thinking', thinking: 'Plan it.', signature: 'sig-live' },
    { type: 'text', text: 'On it.' },
    { type: 'tool_use', id: 'toolu_live', name: 'multi_agent_v1__spawn_agent', input: { message: 'go' } },
  ]);
  for (const model of ['gpt-6-astra', 'deepseek/deepseek-v4.1-flash-1017']) {
    await exchange(JSON.stringify({ model, input: history }));
    assert.ok(!forwarded.at(-1).body.input.some(item => item.type === 'reasoning'), model);
  }
});

test('a grouped custom tool call keeps its namespace from Claude to Codex and back', async t => {
  mockUpstreamSequence(t, [
    {
      status: 200,
      contentType: 'text/event-stream',
      body: claudeStream(
        [
          {
            start: { type: 'tool_use', id: 'toolu_note', name: 'notes__journal', input: {} },
            deltas: [{ type: 'input_json_delta', partial_json: '{"input":"first entry"}' }],
          },
        ],
        { stopReason: 'tool_use' },
      ),
    },
    { status: 200, contentType: 'application/json', body: '{}' },
  ]);
  const tools = [
    { type: 'namespace', name: 'notes', tools: [{ type: 'custom', name: 'journal', format: { type: 'text' } }] },
  ];
  const result = await exchangeRaw(claudeRequest('Note it.', { tools }));
  const call = parseSse(result.rawBody).find(event => event.type === 'response.output_item.done').item;
  assert.equal(call.type, 'custom_tool_call');
  assert.equal(call.name, 'journal');
  assert.equal(call.namespace, 'notes');
  assert.equal(call.input, 'first entry');
  const history = [
    { role: 'user', content: 'Note it.' },
    call,
    { type: 'custom_tool_call_output', call_id: 'toolu_note', output: 'ok' },
  ];
  await exchange(claudeRequest(history, { tools }));
  assert.deepEqual(forwarded.at(-1).body.messages[1].content, [
    { type: 'tool_use', id: 'toolu_note', name: 'notes__journal', input: { input: 'first entry' } },
  ]);
});

test('a grouped tool whose joined Claude name matches a top-level tool still gets its own name', async t => {
  const tools = [
    { type: 'function', name: 'goals__get_goal', parameters: { type: 'object' } },
    {
      type: 'namespace',
      name: 'goals',
      tools: [{ type: 'function', name: 'get_goal', parameters: { type: 'object' } }],
    },
  ];
  const first = (await send(JSON.parse(claudeRequest('Check the goal.', { tools })))).body;
  const names = first.tools.map(tool => tool.name);
  assert.equal(names.length, 2);
  assert.equal(names[0], 'goals__get_goal');
  assert.match(names[1], /^goals__get_goal_[0-9a-f]{8}$/);
  mockUpstreamSequence(t, [
    {
      status: 200,
      contentType: 'text/event-stream',
      body: claudeStream(
        [
          {
            start: { type: 'tool_use', id: 'toolu_goal', name: names[1], input: {} },
            deltas: [{ type: 'input_json_delta', partial_json: '{}' }],
          },
        ],
        { stopReason: 'tool_use' },
      ),
    },
    { status: 200, contentType: 'application/json', body: '{}' },
  ]);
  const result = await exchangeRaw(claudeRequest('Check the goal.', { tools }));
  const call = parseSse(result.rawBody).find(event => event.type === 'response.output_item.done').item;
  assert.equal(call.name, 'get_goal');
  assert.equal(call.namespace, 'goals');
  const history = [
    { role: 'user', content: 'Check the goal.' },
    call,
    { type: 'function_call_output', call_id: 'toolu_goal', output: '{}' },
  ];
  await exchange(claudeRequest(history, { tools }));
  assert.equal(forwarded.at(-1).body.messages[1].content[0].name, names[1]);
});

const userText = text => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
const assistantText = text => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const effortRequest = (model, effort, input) => ({
  model,
  stream: true,
  reasoning: { effort, summary: 'auto' },
  input,
  tools: [
    { type: 'function', name: 'exec_command', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
  ],
});

test("Codex changes Claude's effort mid-thread on Anthropic's API without changing the earlier messages", async () => {
  const model = 'anthropic/claude-fable-5-2';
  const thread = inClaudeSession('effort-anthropic');
  const plan = [userText('Context.'), userText('Plan the migration.')];
  const first = await send(effortRequest(model, 'high', plan), thread);
  assert.equal(first.body.model, 'claude-fable-5-2');
  assert.deepEqual(first.body.output_config, { effort: 'high' });
  assert.equal(first.headers['anthropic-beta'], 'thinking-binding-controls-2026-08-01');

  // The thread's first effort stays at the top level; the change sits just before the user message that brought it.
  const planned = [...plan, claudeThinking('Plan it.', 'sig-plan'), assistantText('Here is the plan.')];
  const renamed = [...planned, userText('Rename the config file.')];
  const second = await send(effortRequest(model, 'low', renamed), thread);
  assert.deepEqual(second.body.output_config, { effort: 'high' });
  assert.equal(
    second.headers['anthropic-beta'],
    'thinking-binding-controls-2026-08-01,mid-conversation-output-config-2026-07-01',
  );
  assert.deepEqual(second.body.messages, [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Context.' },
        { type: 'text', text: 'Plan the migration.' },
      ],
    },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'Plan it.', signature: 'sig-plan' },
        { type: 'text', text: 'Here is the plan.' },
      ],
    },
    { role: 'system', content: [], output_config: { effort: 'low' } },
    { role: 'user', content: [{ type: 'text', text: 'Rename the config file.' }] },
  ]);
  assert.equal(parsedLogEntries().findLast(entry => entry.event === 'request.forwarded').effortUpdates, 1);

  // A tool step and a later change keep every earlier message as it was sent, so the cache holds.
  const stepped = [
    ...renamed,
    claudeThinking('Rename it.', 'sig-mv'),
    { type: 'function_call', call_id: 'toolu_mv', name: 'exec_command', arguments: '{"cmd":"mv a b"}' },
    { type: 'function_call_output', call_id: 'toolu_mv', output: 'ok' },
  ];
  const third = await send(effortRequest(model, 'low', stepped), thread);
  assert.deepEqual(third.body.messages.slice(0, second.body.messages.length), second.body.messages);
  const fourth = await send(
    effortRequest(model, 'xhigh', [...stepped, assistantText('Renamed.'), userText('Thanks.')]),
    thread,
  );
  assert.deepEqual(fourth.body.output_config, { effort: 'high' });
  assert.deepEqual(fourth.body.messages.slice(0, third.body.messages.length), third.body.messages);
  assert.deepEqual(fourth.body.messages.slice(-2), [
    { role: 'system', content: [], output_config: { effort: 'xhigh' } },
    { role: 'user', content: [{ type: 'text', text: 'Thanks.' }] },
  ]);
  assert.equal(fourth.body.messages.filter(message => message.role === 'system').length, 2);

  // After compaction the history no longer holds the messages the changes were made at, though it has
  // as many user messages, so the thread starts again at the current effort, at the top level.
  const compacted = await send(
    effortRequest(model, 'max', [userText('Summary.'), userText('Continue.'), userText('More.')]),
    thread,
  );
  assert.deepEqual(compacted.body.output_config, { effort: 'max' });
  assert.deepEqual(compacted.body.messages, [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Summary.' },
        { type: 'text', text: 'Continue.' },
        { type: 'text', text: 'More.' },
      ],
    },
  ]);
  assert.equal(compacted.headers['anthropic-beta'], 'thinking-binding-controls-2026-08-01');
  // The compacted thread's next change goes in as before.
  const resumed = await send(
    effortRequest(model, 'low', [
      userText('Summary.'),
      userText('Continue.'),
      userText('More.'),
      assistantText('Done.'),
      userText('Next.'),
    ]),
    thread,
  );
  assert.deepEqual(resumed.body.output_config, { effort: 'max' });
  assert.deepEqual(resumed.body.messages.slice(-2), [
    { role: 'system', content: [], output_config: { effort: 'low' } },
    { role: 'user', content: [{ type: 'text', text: 'Next.' }] },
  ]);
});

test('a Claude request without an effort change goes out as before the effort updates', async () => {
  const model = 'anthropic/claude-fable-5-2';
  const turns = [userText('Plan.'), assistantText('Planned.'), userText('Go on.')];
  // A thread whose effort never changed matches a request with no session at all.
  await send(effortRequest(model, 'medium', turns.slice(0, 1)), inClaudeSession('effort-steady'));
  const steady = await send(effortRequest(model, 'medium', turns), inClaudeSession('effort-steady'));
  const sessionless = await send(effortRequest(model, 'medium', turns));
  assert.deepEqual(steady.body, sessionless.body);
  assert.equal(steady.headers['anthropic-beta'], 'thinking-binding-controls-2026-08-01');
  assert.deepEqual(steady.body.output_config, { effort: 'medium' });
  // Claude runs `low`, `minimal`, and `none` alike at low, so moving between them changes nothing for it.
  await send(effortRequest(model, 'low', turns.slice(0, 1)), inClaudeSession('effort-same-for-claude'));
  const same = await send(effortRequest(model, 'none', turns), inClaudeSession('effort-same-for-claude'));
  assert.deepEqual(same.body, (await send(effortRequest(model, 'none', turns))).body);
  assert.equal(same.headers['anthropic-beta'], 'thinking-binding-controls-2026-08-01');
  // A model without per-message effort, and a declared thinking budget, keep the top-level effort.
  for (const [slug, headers] of [
    ['anthropic/claude-opus-4-8', {}],
    [model, { 'x-codex-router-thinking-budget': '2048' }],
  ]) {
    const thread = { ...inClaudeSession(`effort-top-level-${slug}-${Object.keys(headers).length}`), ...headers };
    await send(effortRequest(slug, 'high', turns.slice(0, 1)), thread);
    const changed = await send(effortRequest(slug, 'low', turns), thread);
    assert.ok(!changed.body.messages.some(message => message.role === 'system'), slug);
    assert.equal(changed.headers['anthropic-beta'], 'thinking-binding-controls-2026-08-01', slug);
    if (!headers['x-codex-router-thinking-budget']) assert.deepEqual(changed.body.output_config, { effort: 'low' });
  }
  // Spawned agents share their parent's session ID; each thread keeps its own effort.
  await send(effortRequest(model, 'high', turns.slice(0, 1)), {
    'session-id': 'effort-tree',
    'thread-id': 'effort-tree',
  });
  const worker = await send(effortRequest(model, 'low', turns), {
    'session-id': 'effort-tree',
    'thread-id': 'effort-worker',
  });
  assert.deepEqual(worker.body.output_config, { effort: 'low' });
  assert.ok(!worker.body.messages.some(message => message.role === 'system'));
});

test("effort none turns Claude Sonnet 5.5's thinking off on Anthropic's API, and leaves other models and efforts thinking", async () => {
  const sonnet = 'anthropic/claude-sonnet-5-5';
  const off = await send(effortRequest(sonnet, 'none', [userText('Label it.')]));
  assert.equal(off.hostname, 'api.anthropic.com');
  // The setting takes no other thinking field, and an effort of high or below.
  assert.deepEqual(off.body.thinking, { type: 'between_tools' });
  assert.deepEqual(off.body.output_config, { effort: 'low' });
  const adaptive = {
    type: 'adaptive',
    display: 'summarized',
    block_binding: { prefix_mismatch_behavior: 'drop_block' },
  };
  // `minimal` stays Claude's low with thinking on, and so does `none` on every other Claude model.
  for (const [slug, effort] of [
    [sonnet, 'minimal'],
    [sonnet, 'low'],
    ['anthropic/claude-opus-5-5', 'none'],
    ['anthropic/claude-sonnet-5-6', 'none'],
    ['anthropic/claude-opus-5-6', 'none'],
    ['anthropic/claude-fable-5-2', 'none'],
    ['anthropic/claude-haiku-5-5', 'none'],
  ]) {
    const sent = await send(effortRequest(slug, effort, [userText('Label it.')]));
    assert.deepEqual(sent.body.thinking, adaptive, `${slug} ${effort}`);
    assert.deepEqual(sent.body.output_config, { effort: 'low' }, `${slug} ${effort}`);
  }
  // A caller's thinking budget wins over `none`.
  const budgeted = await send(effortRequest(sonnet, 'none', [userText('Label it.')]), {
    'x-codex-router-thinking-budget': '2048',
  });
  assert.deepEqual(budgeted.body.thinking, { type: 'enabled', budget_tokens: 2048 });
  assert.equal(Object.hasOwn(budgeted.body, 'output_config'), false);
  // OpenRouter answers `none` with a 400 on the Claude models that always think there, so they get
  // `low`; the others, and every other effort, go out as sent.
  for (const [model, effort, expected] of [
    ['sonnet-5.5', 'none', 'low'],
    ['sonnet-5.6', 'none', 'low'],
    ['opus-5.5', 'none', 'low'],
    ['opus-5.6', 'none', 'low'],
    ['fable-5', 'none', 'low'],
    ['mythos-5.2', 'none', 'low'],
    ['sonnet-5.5', 'minimal', 'minimal'],
    ['sonnet-5.5', 'high', 'high'],
    ['sonnet-5', 'none', 'none'],
    ['opus-5', 'none', 'none'],
    ['haiku-5.5', 'none', 'none'],
  ]) {
    const openrouter = await send(
      effortRequest(`openrouter/anthropic/claude-${model}`, effort, [userText('Label it.')]),
    );
    assert.equal(openrouter.hostname, 'openrouter.ai');
    assert.deepEqual(openrouter.body.reasoning, { effort: expected, summary: 'auto' }, `${model} ${effort}`);
  }
  const health = await exchange('', {}, { method: 'GET', url: '/health' });
  assert.deepEqual(health.body.capabilities.thinkingOff, { effort: 'none', models: [sonnet] });
});

test('a Sonnet 5.5 thread that moves to or from thinking off sets each effort at the top level', async () => {
  const model = 'anthropic/claude-sonnet-5-5';
  const turns = [
    userText('Plan.'),
    assistantText('Planned.'),
    userText('Go on.'),
    assistantText('Gone on.'),
    userText('Finish.'),
  ];
  const systemMessages = sent => sent.body.messages.filter(message => message.role === 'system').length;
  const thread = inClaudeSession('thinking-off-mid-thread');
  await send(effortRequest(model, 'medium', turns.slice(0, 1)), thread);
  // Per-message effort is a 400 with thinking off, so the move goes in at the top level.
  const quiet = await send(effortRequest(model, 'none', turns.slice(0, 3)), thread);
  assert.deepEqual(quiet.body.thinking, { type: 'between_tools' });
  assert.deepEqual(quiet.body.output_config, { effort: 'low' });
  assert.equal(systemMessages(quiet), 0);
  assert.equal(quiet.headers['anthropic-beta'], 'thinking-binding-controls-2026-08-01');
  assert.equal(parsedLogEntries().findLast(entry => entry.event === 'request.forwarded').effortUpdates, 0);
  // Back to thinking: the new effort sets the top level, with no update for the earlier change.
  const back = await send(effortRequest(model, 'high', turns), thread);
  assert.equal(back.body.thinking.type, 'adaptive');
  assert.deepEqual(back.body.output_config, { effort: 'high' });
  assert.equal(systemMessages(back), 0);
  // `low` and `none` run differently on this model, so moving between them is a change.
  const lowFirst = inClaudeSession('thinking-off-from-low');
  await send(effortRequest(model, 'low', turns.slice(0, 1)), lowFirst);
  const fromLow = await send(effortRequest(model, 'none', turns.slice(0, 3)), lowFirst);
  assert.deepEqual(fromLow.body.thinking, { type: 'between_tools' });
  assert.equal(systemMessages(fromLow), 0);
  // A thread that starts with thinking off changes at the top level too.
  const offFirst = inClaudeSession('thinking-off-first');
  await send(effortRequest(model, 'none', turns.slice(0, 1)), offFirst);
  const raised = await send(effortRequest(model, 'medium', turns.slice(0, 3)), offFirst);
  assert.equal(raised.body.thinking.type, 'adaptive');
  assert.deepEqual(raised.body.output_config, { effort: 'medium' });
  assert.equal(systemMessages(raised), 0);
});

test("Claude Opus 5.6 and Sonnet 5.6 take an effort change inside the conversation on Anthropic's API, not on OpenRouter", async () => {
  const turns = [userText('Plan.'), assistantText('Planned.'), userText('Go on.')];
  for (const name of ['opus', 'sonnet']) {
    const thread = inClaudeSession(`effort-5-6-${name}`);
    await send(effortRequest(`anthropic/claude-${name}-5-6`, 'high', turns.slice(0, 1)), thread);
    const direct = await send(effortRequest(`anthropic/claude-${name}-5-6`, 'low', turns), thread);
    assert.equal(direct.body.model, `claude-${name}-5-6`);
    assert.equal(direct.body.thinking.type, 'adaptive');
    assert.deepEqual(direct.body.output_config, { effort: 'high' });
    assert.deepEqual(
      direct.body.messages.filter(message => message.role === 'system'),
      [{ role: 'system', content: [], output_config: { effort: 'low' } }],
    );
    assert.match(direct.headers['anthropic-beta'], /mid-conversation-output-config-2026-07-01/);
    // OpenRouter answers a configuration_update with a 400 on models it does not list for it, and it lists neither.
    const copy = inClaudeSession(`effort-5-6-${name}-openrouter`);
    await send(effortRequest(`openrouter/anthropic/claude-${name}-5.6`, 'high', turns.slice(0, 1)), copy);
    const openrouter = await send(effortRequest(`openrouter/anthropic/claude-${name}-5.6`, 'low', turns), copy);
    assert.equal(openrouter.body.reasoning.effort, 'low');
    assert.ok(!openrouter.body.input.some(item => item.type === 'configuration_update'));
  }
});

test("Codex changes Claude's effort mid-thread on OpenRouter with a configuration_update item", async () => {
  const turns = [userText('Plan.'), assistantText('Planned.'), userText('Go on.')];
  const thread = inClaudeSession('effort-openrouter');
  const first = await send(effortRequest('openrouter/anthropic/claude-fable-5.2', 'high', turns.slice(0, 1)), thread);
  assert.equal(first.hostname, 'openrouter.ai');
  assert.ok(!first.body.input.some(item => item.type === 'configuration_update'));
  const second = await send(effortRequest('openrouter/anthropic/claude-fable-5.2', 'low', turns), thread);
  assert.equal(second.body.model, 'anthropic/claude-fable-5.2');
  assert.deepEqual(second.body.reasoning, { effort: 'high', summary: 'auto' });
  assert.deepEqual(second.body.input, [
    turns[0],
    turns[1],
    { type: 'configuration_update', reasoning: { effort: 'low' } },
    turns[2],
  ]);
  // OpenRouter lists no configuration_update for Claude Opus 5.5, so its change stays at the top level.
  const opus = inClaudeSession('effort-openrouter-opus');
  await send(effortRequest('openrouter/anthropic/claude-opus-5.5', 'high', turns.slice(0, 1)), opus);
  const changed = await send(effortRequest('openrouter/anthropic/claude-opus-5.5', 'low', turns), opus);
  assert.deepEqual(changed.body.reasoning, { effort: 'low', summary: 'auto' });
  assert.deepEqual(changed.body.input, turns);
});

test('a rejected Claude step with effort updates is retried with the current effort at the top level', async t => {
  const turns = [userText('Plan.'), assistantText('Planned.'), userText('Go on.')];
  const thread = inClaudeSession('effort-recovery');
  await send(effortRequest('openrouter/anthropic/claude-fable-5.2', 'high', turns.slice(0, 1)), thread);
  mockUpstreamSequence(t, [
    { status: 400, body: JSON.stringify({ error: { message: 'invalid request', code: 400 } }) },
    {
      status: 200,
      contentType: 'text/event-stream',
      body: 'data: {"type":"response.completed","response":{"id":"resp_effort","end_turn":true}}\n\n',
    },
  ]);
  const before = forwarded.length;
  const result = await exchangeRaw(
    JSON.stringify(effortRequest('openrouter/anthropic/claude-fable-5.2', 'low', turns)),
    thread,
  );
  assert.equal(result.status, 200);
  assert.equal(forwarded.length, before + 2);
  assert.ok(forwarded.at(-2).body.input.some(item => item.type === 'configuration_update'));
  assert.deepEqual(forwarded.at(-1).body.reasoning, { effort: 'low', summary: 'auto' });
  assert.deepEqual(forwarded.at(-1).body.input, turns);
});

test("Claude's effort records hold through a late request, a rewind, and long threads, and keep what no Codex request sends", async t => {
  const model = 'openrouter/anthropic/claude-fable-5.2';
  const updates = body => body.input.filter(item => item.type === 'configuration_update');
  // A late request with an older part of the thread leaves the newer change in place.
  const late = inClaudeSession('effort-late');
  const history = [userText('One.'), assistantText('A.'), userText('Two.'), assistantText('B.'), userText('Three.')];
  await send(effortRequest(model, 'high', history.slice(0, 1)), late);
  await send(effortRequest(model, 'low', history.slice(0, 3)), late);
  const older = await send(effortRequest(model, 'high', history.slice(0, 1)), late);
  assert.deepEqual(older.body.reasoning, { effort: 'high', summary: 'auto' });
  const next = await send(effortRequest(model, 'low', history), late);
  assert.deepEqual(next.body.input.slice(0, 4), [
    ...history.slice(0, 2),
    { type: 'configuration_update', reasoning: { effort: 'low' } },
    history[2],
  ]);
  assert.equal(updates(next.body).length, 1);

  // A rewind replaces a message, so its change goes before the new one.
  const rewound = await send(effortRequest(model, 'low', [...history.slice(0, 2), userText('Two, again.')]), late);
  assert.deepEqual(rewound.body.input, [
    ...history.slice(0, 2),
    { type: 'configuration_update', reasoning: { effort: 'low' } },
    userText('Two, again.'),
  ]);

  // Past 64 records a thread starts again at the current effort rather than lose one from the middle.
  const long = inClaudeSession('effort-long');
  let input = [userText('Turn 0.')];
  let previous = (await send(effortRequest(model, 'high', input), long)).body;
  let restarted = false;
  for (let turn = 1; turn <= 66; turn += 1) {
    input = [...input, assistantText(`Reply ${turn}.`), userText(`Turn ${turn}.`)];
    const effort = turn % 2 ? 'low' : 'high';
    const { body } = await send(effortRequest(model, effort, input), long);
    const extends_ =
      body.reasoning.effort === previous.reasoning.effort &&
      JSON.stringify(body.input.slice(0, previous.input.length)) === JSON.stringify(previous.input);
    if (!extends_) {
      assert.equal(restarted, false, `turn ${turn}: a second restart`);
      assert.deepEqual(body.reasoning, { effort, summary: 'auto' }, `turn ${turn}`);
      assert.equal(updates(body).length, 0, `turn ${turn}`);
      restarted = true;
    }
    previous = body;
  }
  assert.ok(restarted);

  // An effort outside Codex's names is passed on but never recorded.
  const odd = inClaudeSession('effort-odd');
  await send(effortRequest(model, 'high', history.slice(0, 1)), odd);
  const unnamed = await send(effortRequest(model, 'x'.repeat(4096), history.slice(0, 3)), odd);
  assert.equal(unnamed.body.reasoning.effort, 'x'.repeat(4096));
  assert.equal(updates(unnamed.body).length, 0);
  const named = await send(effortRequest(model, 'high', history), odd);
  assert.deepEqual(named.body.input, history);

  // A thread ID without a session ID keeps no record, as for a request with neither.
  const sessionless = { 'thread-id': 'effort-thread-only' };
  await send(effortRequest(model, 'high', history.slice(0, 1)), sessionless);
  const changed = await send(effortRequest(model, 'low', history.slice(0, 3)), sessionless);
  assert.deepEqual(changed.body.reasoning, { effort: 'low', summary: 'auto' });
  assert.deepEqual(changed.body.input, history.slice(0, 3));
});

test("a retry after a rejected Claude step drops a caller's malformed effort items and logs no updates", async t => {
  const model = 'openrouter/anthropic/claude-fable-5.2';
  const turns = [userText('Plan.'), assistantText('Planned.'), userText('Go on.')];
  const thread = inClaudeSession('effort-retry-log');
  await send(effortRequest(model, 'high', turns.slice(0, 1)), thread);
  const rejected = { status: 400, body: JSON.stringify({ error: { message: 'invalid request', code: 400 } }) };
  const completed = {
    status: 200,
    contentType: 'text/event-stream',
    body: 'data: {"type":"response.completed","response":{"id":"resp_retry","end_turn":true}}\n\n',
  };
  mockUpstreamSequence(t, Array.from({ length: 4 }, () => [rejected, completed]).flat());
  for (const malformed of [
    { type: 'configuration_update' },
    { type: 'configuration_update', reasoning: null },
    { type: 'configuration_update', reasoning: {} },
  ]) {
    const result = await exchangeRaw(
      JSON.stringify(effortRequest(model, 'medium', [turns[0], malformed, ...turns.slice(1)])),
    );
    assert.equal(result.status, 200, JSON.stringify(malformed));
    assert.deepEqual(forwarded.at(-1).body.reasoning, { effort: 'medium', summary: 'auto' });
    assert.deepEqual(forwarded.at(-1).body.input, turns);
  }
  await exchangeRaw(JSON.stringify(effortRequest(model, 'low', turns)), thread);
  const attempts = parsedLogEntries()
    .filter(entry => entry.event === 'request.forwarded' && entry.sessionId === 'effort-retry-log')
    .slice(-2);
  assert.deepEqual(
    attempts.map(entry => [entry.attempt, entry.effortUpdates]),
    [
      [1, 1],
      [2, 0],
    ],
  );
});

test("Claude's progress notes between tool calls reach Codex as reasoning summaries on both routes", async t => {
  const note = (text, signature) => ({
    start: { type: 'thinking', thinking: '', signature: '' },
    deltas: [
      { type: 'thinking_delta', thinking: text },
      { type: 'signature_delta', signature },
    ],
  });
  const call = id => ({
    start: { type: 'tool_use', id, name: 'exec_command', input: {} },
    deltas: [{ type: 'input_json_delta', partial_json: '{"cmd":"ls"}' }],
  });
  const openrouterEvents = [
    { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_note', summary: [] } },
    {
      type: 'response.reasoning_summary_text.delta',
      item_id: 'rs_note',
      output_index: 0,
      summary_index: 0,
      delta: 'Listing the tree next.',
    },
    { type: 'response.completed', response: { id: 'resp_note', status: 'completed', output: [] } },
  ];
  mockUpstreamSequence(t, [
    {
      status: 200,
      contentType: 'text/event-stream',
      body: claudeStream(
        [
          note('Checking the files first.', 'sig-n1'),
          call('toolu_n1'),
          note('Now the tests.', 'sig-n2'),
          call('toolu_n2'),
        ],
        { stopReason: 'tool_use' },
      ),
    },
    {
      status: 200,
      contentType: 'text/event-stream',
      body: openrouterEvents.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''),
    },
  ]);
  const anthropic = parseSse(
    (await exchangeRaw(claudeRequest('Look around.', { reasoning: { effort: 'high', summary: 'auto' } }))).rawBody,
  );
  assert.deepEqual(forwarded.at(-1).body.thinking.display, 'summarized');
  assert.deepEqual(
    anthropic.filter(event => event.type === 'response.output_item.done').map(event => event.item.type),
    ['reasoning', 'function_call', 'reasoning', 'function_call'],
  );
  assert.deepEqual(
    anthropic.filter(event => event.type === 'response.reasoning_summary_text.delta').map(event => event.delta),
    ['Checking the files first.', 'Now the tests.'],
  );
  const openrouter = parseSse(
    (await exchangeRaw(JSON.stringify(effortRequest('openrouter/anthropic/claude-fable-5.2', 'high', 'Look around.'))))
      .rawBody,
  );
  assert.deepEqual(forwarded.at(-1).body.reasoning, { effort: 'high', summary: 'auto' });
  assert.equal(
    openrouter.find(event => event.type === 'response.reasoning_summary_text.delta').delta,
    'Listing the tree next.',
  );
});

test("Claude's stop reasons and stream errors end the response the way Codex expects", async t => {
  const text = { start: { type: 'text', text: '' }, deltas: [{ type: 'text_delta', text: 'Partial' }] };
  mockUpstreamSequence(t, [
    { status: 200, contentType: 'text/event-stream', body: claudeStream([text], { stopReason: 'max_tokens' }) },
    {
      status: 200,
      contentType: 'text/event-stream',
      body: claudeStream([], { stopReason: 'refusal', stopDetails: { type: 'refusal', category: 'cyber' } }),
    },
    {
      status: 200,
      contentType: 'text/event-stream',
      body: claudeStream([text], { stopReason: 'model_context_window_exceeded' }),
    },
    {
      status: 200,
      contentType: 'text/event-stream',
      body: anthropicSse([
        { type: 'message_start', message: { id: 'msg_err', usage: { input_tokens: 5 } } },
        { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
      ]),
    },
    {
      status: 200,
      contentType: 'text/event-stream',
      body: claudeStream(
        [{ start: { type: 'text', text: '' }, deltas: [{ type: 'text_delta', text: '{"verdict":' }] }],
        { stopReason: 'schema_enforcement_failed' },
      ),
    },
  ]);
  const final = async () => parseSse((await exchangeRaw(claudeRequest('Go.'))).rawBody).at(-1);
  const incomplete = await final();
  assert.equal(incomplete.type, 'response.incomplete');
  assert.deepEqual(incomplete.response.incomplete_details, { reason: 'max_output_tokens' });
  const refused = await final();
  assert.equal(refused.type, 'response.completed');
  assert.match(refused.response.output.at(-1).content[0].text, /Claude declined to continue this request \(cyber\)/);
  const overflow = await final();
  assert.equal(overflow.type, 'response.failed');
  assert.equal(overflow.response.error.code, 'context_length_exceeded');
  // Codex retries other failures with backoff.
  const failed = await final();
  assert.equal(failed.type, 'response.failed');
  assert.equal(failed.response.error.code, 'server_error');
  // Output that never matched the caller's schema is no answer, and its usage still counts.
  const unmatched = await final();
  assert.equal(unmatched.type, 'response.failed');
  assert.equal(unmatched.response.status, 'failed');
  assert.equal(unmatched.response.error.code, 'schema_enforcement_failed');
  assert.equal(unmatched.response.usage.output_tokens, 30);
});

test("Claude's rejections: an overflow compacts, another 400 retries once without thinking, and rate limits pass through", async t => {
  const error = (type, message, extra = {}) => JSON.stringify({ type: 'error', error: { type, message, ...extra } });
  mockUpstreamSequence(t, [
    { status: 400, body: error('invalid_request_error', 'prompt is too long: 1000001 tokens > 1000000 maximum') },
    {
      status: 400,
      body: error('invalid_request_error', 'messages.1.content.0: Invalid `signature` in `thinking` block'),
    },
    { status: 400, body: error('invalid_request_error', 'still invalid') },
    { status: 429, body: error('rate_limit_error', 'Slow down'), headers: { 'retry-after': '7' } },
  ]);
  const history = [
    { role: 'user', content: 'Go.' },
    claudeThinking('Think.', 'sig-bad'),
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Went.' }] },
    { role: 'user', content: 'Again.' },
  ];
  const overflow = parseSse((await exchangeRaw(claudeRequest(history))).rawBody).at(-1);
  assert.equal(overflow.response.error.code, 'context_length_exceeded');
  const result = await exchangeRaw(claudeRequest(history));
  assert.equal(result.status, 200);
  assert.equal(result.headers['x-codex-router-diagnostic'], 'anthropic-request-rejected');
  assert.match(
    parseSse(result.rawBody).find(event => event.type === 'response.output_item.done').item.content[0].text,
    /Anthropic rejected this step/,
  );
  // The retry left out the signed thinking.
  assert.ok(forwarded.at(-2).body.messages[1].content.some(block => block.type === 'thinking'));
  assert.ok(!forwarded.at(-1).body.messages[1].content.some(block => block.type === 'thinking'));
  const limited = await exchangeRaw(claudeRequest('Go.'));
  assert.equal(limited.status, 429);
  assert.equal(limited.headers['retry-after'], '7');
});

test('a session keeps its Claude route, and Claude stays apart from the training tier', async () => {
  await send({ model: 'openrouter/anthropic/claude-sonnet-5.5', input: 'Hello' }, inClaudeSession('claude-sticky'));
  const continued = await send(
    { model: 'anthropic/claude-sonnet-5-5', input: 'Hello' },
    inClaudeSession('claude-sticky'),
  );
  assert.equal(continued.hostname, 'openrouter.ai');
  assert.equal(continued.body.model, 'anthropic/claude-sonnet-5.5');
  assert.deepEqual(continued.body.cache_control, { type: 'ephemeral' });
  await send({ model: 'anthropic/claude-opus-5-5', input: 'Hello' }, inClaudeSession('claude-isolated'));
  const refusal = await exchange(
    JSON.stringify({ model: 'openrouter/vendor/trains', input: 'Hello' }),
    inClaudeSession('claude-isolated'),
  );
  assert.equal(refusal.status, 409);
  assert.match(refusal.body.error.message, /already used a Claude model/);
});

test("web search on Claude's direct route runs through OpenRouter and continues on Anthropic's API", async t => {
  mockUpstreamSequence(t, [
    {
      status: 200,
      contentType: 'text/event-stream',
      body: claudeStream(
        [
          {
            start: { type: 'tool_use', id: 'toolu_search', name: 'web_search', input: {} },
            deltas: [{ type: 'input_json_delta', partial_json: '{"query":"openai codex contributors"}' }],
          },
        ],
        { stopReason: 'tool_use' },
      ),
    },
    webSearchResult(200),
    {
      status: 200,
      contentType: 'text/event-stream',
      body: claudeStream([
        { start: { type: 'text', text: '' }, deltas: [{ type: 'text_delta', text: 'GitHub lists 688 contributors.' }] },
      ]),
    },
  ]);
  const result = await exchangeRaw(
    claudeRequest('How many contributors?', { tools: [{ type: 'web_search' }] }),
    inClaudeSession('claude-search'),
  );
  const events = parseSse(result.rawBody);
  assert.ok(events.some(event => event.type === 'response.output_item.done' && event.item.type === 'web_search_call'));
  assert.equal(events.at(-1).type, 'response.completed');
  const [first, search, continuation] = forwarded.slice(-3);
  assert.equal(first.hostname, 'api.anthropic.com');
  assert.equal(search.hostname, 'openrouter.ai');
  assert.equal(search.body.model, 'anthropic/claude-sonnet-5.5');
  assert.equal(continuation.hostname, 'api.anthropic.com');
  assert.deepEqual(
    continuation.body.messages.slice(1).map(message => message.content.map(block => block.type)),
    [['tool_use'], ['tool_result']],
  );
  assert.match(continuation.body.messages[2].content[0].content, /688 contributors/);
});

test('a string input stays the question on the step after a search, on both routes', async t => {
  mockUpstreamSequence(t, [
    { status: 200, contentType: 'text/event-stream', body: webSearchFirstResponse() },
    webSearchResult(200),
    { status: 200, contentType: 'text/event-stream', body: continuationResponse },
    {
      status: 200,
      contentType: 'text/event-stream',
      body: claudeStream(
        [
          {
            start: { type: 'tool_use', id: 'toolu_search', name: 'web_search', input: {} },
            deltas: [{ type: 'input_json_delta', partial_json: '{"query":"openai codex contributors"}' }],
          },
        ],
        { stopReason: 'tool_use' },
      ),
    },
    webSearchResult(200),
    {
      status: 200,
      contentType: 'text/event-stream',
      body: claudeStream([
        { start: { type: 'text', text: '' }, deltas: [{ type: 'text_delta', text: 'GitHub lists 688 contributors.' }] },
      ]),
    },
  ]);
  const before = forwarded.length;
  await exchangeRaw(searchRequest('How many contributors does openai/codex have?'));
  const [, , openrouterNext] = forwarded.slice(before);
  assert.deepEqual(openrouterNext.body.input[0], {
    role: 'user',
    content: 'How many contributors does openai/codex have?',
  });
  await exchangeRaw(
    claudeRequest('How many contributors?', { tools: [{ type: 'web_search' }] }),
    inClaudeSession('claude-string-input'),
  );
  const [claudeFirst, , claudeNext] = forwarded.slice(-3);
  // The step after the search extends the first step's messages, the question included.
  assert.deepEqual(claudeNext.body.messages[0], claudeFirst.body.messages[0]);
  assert.deepEqual(claudeNext.body.messages[0].content, [{ type: 'text', text: 'How many contributors?' }]);
});

test("on Claude's direct route, a call past the search limit gets the notice, and the next turn extends the step unchanged", async t => {
  const searchBlocks = Array.from({ length: 9 }, (_, index) => ({
    start: { type: 'tool_use', id: `toolu_s${index}`, name: 'web_search', input: {} },
    deltas: [{ type: 'input_json_delta', partial_json: JSON.stringify({ query: `q${index}` }) }],
  }));
  const textAnswer = text => ({
    status: 200,
    contentType: 'text/event-stream',
    body: claudeStream([{ start: { type: 'text', text: '' }, deltas: [{ type: 'text_delta', text }] }]),
  });
  mockUpstreamSequence(t, [
    { status: 200, contentType: 'text/event-stream', body: claudeStream(searchBlocks, { stopReason: 'tool_use' }) },
    ...Array.from({ length: 8 }, () => webSearchResult(200)),
    textAnswer('From eight searches: 688.'),
    textAnswer('You are welcome.'),
  ]);
  const session = inClaudeSession('claude-search-limit');
  const question = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'How many contributors?' }] };
  const before = forwarded.length;
  const final = parseSse(
    (await exchangeRaw(claudeRequest([question], { tools: [{ type: 'web_search' }] }), session)).rawBody,
  ).at(-1);
  const sent = forwarded.slice(before);
  assert.equal(sent.length, 10, 'the first step, eight searches and one continuation');
  const continuation = sent[9];
  assert.equal(continuation.hostname, 'api.anthropic.com');
  const results = continuation.body.messages[2].content;
  assert.equal(results.length, 9);
  assert.match(
    results.find(block => block.tool_use_id === 'toolu_s8').content,
    /^No search ran: this step has used the router's 8 web searches/,
  );
  assert.deepEqual(
    final.response.output.map(item => item.type),
    [...Array(9).fill('web_search_call'), 'message'],
  );
  // The next turn carries the step back as Claude saw it, so its messages extend the continuation's.
  await exchangeRaw(
    claudeRequest(
      [
        question,
        ...final.response.output,
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Thanks.' }] },
      ],
      { tools: [{ type: 'web_search' }] },
    ),
    session,
  );
  const next = forwarded.at(-1);
  assert.equal(next.hostname, 'api.anthropic.com');
  assert.deepEqual(next.body.messages.slice(0, 3), continuation.body.messages.slice(0, 3));
});

test('thinking off holds across a router search: both Anthropic steps turn it off, and the report says so', async t => {
  mockUpstreamSequence(t, [
    {
      status: 200,
      contentType: 'text/event-stream',
      body: claudeStream(
        [
          {
            start: { type: 'tool_use', id: 'toolu_quiet', name: 'web_search', input: {} },
            deltas: [{ type: 'input_json_delta', partial_json: '{"query":"openai codex contributors"}' }],
          },
        ],
        { stopReason: 'tool_use' },
      ),
    },
    webSearchResult(200),
    {
      status: 200,
      contentType: 'text/event-stream',
      body: claudeStream([
        { start: { type: 'text', text: '' }, deltas: [{ type: 'text_delta', text: 'GitHub lists 688 contributors.' }] },
      ]),
    },
  ]);
  const result = await exchangeRaw(
    claudeRequest('How many contributors?', { tools: [{ type: 'web_search' }], reasoning: { effort: 'none' } }),
    { ...inClaudeSession('quiet-search'), 'x-codex-router-report': 'provider' },
  );
  const final = parseSse(result.rawBody).at(-1);
  assert.equal(final.type, 'response.completed');
  assert.equal(final.response.route, 'anthropic');
  assert.equal(final.response.thinking, 'off');
  const [first, search, continuation] = forwarded.slice(-3);
  assert.equal(search.hostname, 'openrouter.ai');
  for (const step of [first, continuation]) {
    assert.equal(step.hostname, 'api.anthropic.com');
    assert.deepEqual(step.body.thinking, { type: 'between_tools' });
    assert.deepEqual(step.body.output_config, { effort: 'low' });
    assert.equal(step.headers['anthropic-beta'], 'thinking-binding-controls-2026-08-01');
  }
});

// OpenRouter ends its streams with `[DONE]` after the final event.
const finalEventFor = id =>
  `data: {"type":"response.output_text.delta","delta":"OK"}\n\n` +
  `data: {"type":"response.completed","response":{"id":"${id}","status":"completed"}}\n\ndata: [DONE]\n\n`;
const sseEventsOf = rawBody =>
  rawBody
    .split(/\r?\n/)
    .filter(line => line.startsWith('data: ') && line !== 'data: [DONE]')
    .map(line => JSON.parse(line.slice('data: '.length)));

test('X-Codex-Router-Report: provider marks the final event at once, and the lookup answers later', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  mockUpstreamSequence(t, [
    { status: 200, contentType: 'text/event-stream', body: finalEventFor('gen-1793-served') },
    { status: 429, body: JSON.stringify({ error: { message: 'Rate limited' } }) },
    {
      status: 200,
      body: JSON.stringify({ data: { provider_name: 'Fireworks', model: 'deepseek/deepseek-v4.1-flash-20261017' } }),
    },
  ]);
  const count = forwarded.length;
  const result = await exchangeRaw(
    JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', input: 'Hello', stream: true }),
    { 'x-codex-router-report': 'provider', 'x-codex-router-endpoints': 'fireworks' },
  );
  const events = sseEventsOf(result.rawBody);
  assert.equal(events[0].delta, 'OK');
  // OpenRouter names no provider, so the stream says so without waiting; one pinned endpoint is the one that served.
  assert.equal(events.at(-1).response.provider, 'unknown');
  assert.equal(events.at(-1).response.endpoint, 'fireworks');
  assert.match(result.rawBody, /"endpoint":"fireworks"[^\n]*\n\ndata: \[DONE\]\n\n$/);
  assert.equal(forwarded.length, count + 1);
  // The router looks the generation up only when asked, with its own key. Two polls at once
  // share one lookup, and a rate limit leaves the generation pending.
  const lookup = url => exchange('', {}, { method: 'GET', url });
  const pending = { id: 'gen-1793-served', status: 'pending', provider: 'unknown' };
  const polls = await Promise.all([
    lookup('/v1/generations/gen-1793-served'),
    lookup('/v1/generations/gen-1793-served'),
  ]);
  assert.deepEqual(
    polls.map(poll => poll.body),
    [pending, pending],
  );
  assert.equal(forwarded.length, count + 2);
  const request = forwarded.at(-1);
  assert.equal(request.method, 'GET');
  assert.equal(request.path, '/api/v1/generation?id=gen-1793-served');
  assert.equal(request.headers.authorization, 'Bearer test-openrouter-key');
  // Within a few seconds another poll does not ask OpenRouter again.
  assert.deepEqual((await lookup('/v1/generations/gen-1793-served')).body, pending);
  assert.equal(forwarded.length, count + 2);
  t.mock.timers.tick(6000);
  assert.deepEqual((await lookup('/v1/generations/gen-1793-served')).body, {
    id: 'gen-1793-served',
    status: 'resolved',
    provider: 'Fireworks',
  });
  // A resolved answer is kept, so it costs no further lookup.
  const lookups = forwarded.length;
  t.mock.timers.tick(6000);
  assert.equal((await lookup('/v1/generations/gen-1793-served')).body.provider, 'Fireworks');
  assert.equal(forwarded.length, lookups);
  assert.equal((await lookup('/v1/generations/gen-1793-never')).status, 404);
  assert.equal((await lookup('/v1/generations/%ZZ')).status, 400);
  assert.equal(
    (await exchange('', { 'x-codex-router-token': 'wrong' }, { method: 'GET', url: '/v1/generations/gen-1793-served' }))
      .status,
    401,
  );
  const health = await exchange('', {}, { method: 'GET', url: '/health' });
  assert.deepEqual(health.body.capabilities.reports, ['provider']);
  assert.equal(health.body.capabilities.generationLookup, true);
});

test('the served-by report is absent unless asked for, and names Anthropic on its own route at once', async t => {
  mockUpstreamSequence(t, [
    { status: 200, contentType: 'text/event-stream', body: finalEventFor('gen-1793-plain') },
    {
      status: 200,
      contentType: 'text/event-stream',
      body: finalEventFor('gen-1793-two-pins').replace(
        'data: {"type":"response.completed"',
        'id: 7\nevent: response.completed\ndata: {"type":"response.completed"',
      ),
    },
    {
      status: 200,
      contentType: 'text/event-stream',
      body: claudeStream([{ start: { type: 'text', text: '' }, deltas: [{ type: 'text_delta', text: 'OK' }] }]),
    },
  ]);
  const deepseek = JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', input: 'Hello', stream: true });
  const plain = sseEventsOf((await exchangeRaw(deepseek)).rawBody);
  assert.equal(Object.hasOwn(plain.at(-1).response, 'provider'), false);
  // With two pinned endpoints either may have served, so no endpoint is named.
  const twoPinsRaw = (
    await exchangeRaw(deepseek, {
      'x-codex-router-report': 'provider',
      'x-codex-router-endpoints': 'deepinfra/fp8,fireworks',
    })
  ).rawBody;
  // The final event keeps its other lines; only its data changes.
  assert.match(twoPinsRaw, /\nid: 7\nevent: response\.completed\ndata: \{[^\n]*"provider":"unknown"/);
  const twoPins = sseEventsOf(twoPinsRaw);
  assert.equal(twoPins.at(-1).response.provider, 'unknown');
  assert.equal(Object.hasOwn(twoPins.at(-1).response, 'endpoint'), false);
  const count = forwarded.length;
  const claude = parseSse((await exchangeRaw(claudeRequest('Hello'), { 'x-codex-router-report': 'provider' })).rawBody);
  assert.equal(claude.at(-1).response.provider, 'Anthropic');
  assert.equal(forwarded.length, count + 1);
  assert.equal((await exchange(deepseek, { 'x-codex-router-report': 'everything' })).status, 400);
});

test("Claude's thinking tokens reach the caller as reasoning_tokens, and the report names the route that served", async t => {
  mockUpstreamSequence(t, [
    {
      status: 200,
      contentType: 'text/event-stream',
      body: claudeStream([{ start: { type: 'text', text: '' }, deltas: [{ type: 'text_delta', text: 'OK' }] }], {
        finalUsage: { output_tokens_details: { thinking_tokens: 12 } },
      }),
    },
    { status: 200, contentType: 'text/event-stream', body: finalEventFor('gen-1793-route') },
    { status: 200, contentType: 'text/event-stream', body: finalEventFor('resp_native_route') },
  ]);
  const claude = parseSse(
    (await exchangeRaw(claudeRequest('Hello'), { 'x-codex-router-report': 'provider' })).rawBody,
  ).at(-1);
  assert.deepEqual(claude.response.usage, {
    input_tokens: 130,
    input_tokens_details: { cached_tokens: 100, cache_write_tokens: 20 },
    output_tokens: 30,
    output_tokens_details: { reasoning_tokens: 12 },
    total_tokens: 160,
  });
  assert.equal(claude.response.provider, 'Anthropic');
  assert.equal(claude.response.route, 'anthropic');
  const deepseek = sseEventsOf(
    (
      await exchangeRaw(JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', input: 'Hello', stream: true }), {
        'x-codex-router-report': 'provider',
      })
    ).rawBody,
  ).at(-1);
  assert.equal(deepseek.response.provider, 'unknown');
  assert.equal(deepseek.response.route, 'openrouter');
  const native = sseEventsOf(
    (
      await exchangeRaw(JSON.stringify({ model: 'gpt-6-astra', input: 'Hello', stream: true }), {
        'x-codex-router-report': 'provider',
      })
    ).rawBody,
  ).at(-1);
  assert.equal(native.response.provider, 'OpenAI');
  assert.equal(native.response.route, 'openai');
});

test("the served-by report says how Claude was asked to think on Anthropic's API", async t => {
  const answer = () => ({
    status: 200,
    contentType: 'text/event-stream',
    body: claudeStream([{ start: { type: 'text', text: '' }, deltas: [{ type: 'text_delta', text: 'OK' }] }]),
  });
  mockUpstreamSequence(t, [
    answer(),
    answer(),
    answer(),
    { status: 200, contentType: 'text/event-stream', body: finalEventFor('gen-1793-thinking') },
  ]);
  const reported = async (slug, effort, headers = {}) =>
    sseEventsOf(
      (
        await exchangeRaw(JSON.stringify(effortRequest(slug, effort, [userText('Label it.')])), {
          'x-codex-router-report': 'provider',
          ...headers,
        })
      ).rawBody,
    ).at(-1).response;
  const off = await reported('anthropic/claude-sonnet-5-5', 'none');
  assert.equal(off.route, 'anthropic');
  assert.equal(off.thinking, 'off');
  assert.equal((await reported('anthropic/claude-sonnet-5-5', 'minimal')).thinking, 'adaptive');
  assert.equal(
    (await reported('anthropic/claude-sonnet-4-6', 'none', { 'x-codex-router-thinking-budget': '2048' })).thinking,
    'budget',
  );
  // OpenRouter decides how its copy thinks, so the report says nothing about it.
  const openrouter = await reported('openrouter/anthropic/claude-sonnet-5.5', 'none');
  assert.equal(openrouter.route, 'openrouter');
  assert.equal(Object.hasOwn(openrouter, 'thinking'), false);
});

test("a reported search follows the answer's generation, pins its search, and names no endpoint on a router answer", async t => {
  mockUpstreamSequence(t, [
    {
      status: 200,
      contentType: 'text/event-stream',
      body: webSearchFirstResponse().replaceAll('resp_first', 'gen-first'),
    },
    webSearchResult(200),
    {
      status: 200,
      contentType: 'text/event-stream',
      body: continuationResponse.replaceAll('resp_second', 'gen-second'),
    },
    { status: 200, body: JSON.stringify({ data: { provider_name: 'Fireworks' } }) },
    {
      status: 200,
      contentType: 'text/event-stream',
      body: webSearchFirstResponse().replaceAll('resp_first', 'gen-third'),
    },
    webSearchResult(200),
    { status: 403, body: JSON.stringify({ error: { message: 'Forbidden' } }) },
  ]);
  const headers = { 'x-codex-router-report': 'provider', 'x-codex-router-endpoints': 'fireworks' };
  const result = await exchangeRaw(searchRequest(), headers);
  const final = sseEventsOf(result.rawBody).at(-1);
  assert.equal(final.response.id, 'gen-first');
  assert.equal(final.response.endpoint, 'fireworks');
  // The pin covers the router's own search too.
  const [, search] = forwarded.slice(-3);
  assert.deepEqual(search.body.provider, { order: ['fireworks'], allow_fallbacks: false });
  // Codex sees the first response's id, but the answer came from the continuation's generation.
  const report = await exchange('', {}, { method: 'GET', url: '/v1/generations/gen-first' });
  assert.equal(report.body.provider, 'Fireworks');
  assert.equal(forwarded.at(-1).path, '/api/v1/generation?id=gen-second');
  // A continuation OpenRouter refuses ends in the router's own answer, which no endpoint served.
  const refused = sseEventsOf((await exchangeRaw(searchRequest(), headers)).rawBody).at(-1);
  assert.equal(refused.response.provider, 'unknown');
  assert.equal(Object.hasOwn(refused.response, 'endpoint'), false);
  assert.equal((await exchange('', {}, { method: 'GET', url: '/v1/generations/gen-third' })).status, 404);
});

test("a caller's cache breakpoint holds on the step after the router's search", async t => {
  mockUpstreamSequence(t, [
    {
      status: 200,
      contentType: 'text/event-stream',
      body: claudeStream(
        [
          {
            start: { type: 'tool_use', id: 'toolu_search', name: 'web_search', input: {} },
            deltas: [{ type: 'input_json_delta', partial_json: '{"query":"openai codex contributors"}' }],
          },
        ],
        { stopReason: 'tool_use' },
      ),
    },
    webSearchResult(200),
    {
      status: 200,
      contentType: 'text/event-stream',
      body: claudeStream([
        { start: { type: 'text', text: '' }, deltas: [{ type: 'text_delta', text: 'GitHub lists 688 contributors.' }] },
      ]),
    },
  ]);
  const result = await exchangeRaw(
    claudeRequest('How many contributors?', { instructions: 'Shared rubric.', tools: [{ type: 'web_search' }] }),
    { 'x-codex-router-prompt-cache': 'instructions' },
  );
  assert.equal(parseSse(result.rawBody).at(-1).type, 'response.completed');
  const [first, , continuation] = forwarded.slice(-3);
  for (const step of [first, continuation]) {
    assert.equal(step.hostname, 'api.anthropic.com');
    assert.equal(step.body.cache_control, undefined);
    assert.deepEqual(step.body.system.at(-1).cache_control, { type: 'ephemeral' });
  }
});

test('Claude history survives shapes other models leave: the functions namespace, odd call IDs, other image types, and a closing reply', async () => {
  const history = [
    {
      role: 'user',
      content: [
        { type: 'input_text', text: 'Look.' },
        { type: 'input_image', image_url: 'data:image/tiff;base64,SUkqAA' },
      ],
    },
    // A native model records top-level calls under the `functions` namespace, which Codex treats as none.
    { type: 'function_call', call_id: 'a:b', name: 'exec_command', namespace: 'functions', arguments: '{"cmd":"ls"}' },
    { type: 'function_call', call_id: 'a/b', name: 'exec_command', arguments: '{"cmd":"pwd"}' },
    { type: 'function_call_output', call_id: 'a:b', output: 'one' },
    { type: 'function_call_output', call_id: 'a/b', output: 'two' },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Both ran.' }] },
  ];
  const { body } = await send(JSON.parse(claudeRequest(history)));
  assert.deepEqual(body.messages[0].content[1], {
    type: 'text',
    text: '[image omitted: Claude does not read image/tiff]',
  });
  const calls = body.messages[1].content;
  assert.deepEqual(
    calls.map(block => block.name),
    ['exec_command', 'exec_command'],
  );
  // Each ID Claude cannot take becomes its own valid ID, and its result follows it.
  const ids = calls.map(block => block.id);
  assert.notEqual(ids[0], ids[1]);
  for (const id of ids) assert.match(id, /^[a-zA-Z0-9_-]+$/);
  assert.deepEqual(
    body.messages[2].content.map(block => block.tool_use_id),
    ids,
  );
  // The same history maps IDs the same way, so the prefix holds.
  assert.deepEqual(
    (await send(JSON.parse(claudeRequest(history)))).body.messages[1].content.map(block => block.id),
    ids,
  );
  // These models reject a request that ends with Claude's own turn.
  assert.deepEqual(body.messages.at(-1), { role: 'user', content: [{ type: 'text', text: '(Continue.)' }] });
});

test('a Claude tool call whose input arrives in its start event keeps that input', async t => {
  mockUpstreamSequence(t, [
    {
      status: 200,
      contentType: 'text/event-stream',
      body: claudeStream(
        [{ start: { type: 'tool_use', id: 'toolu_start', name: 'exec_command', input: { cmd: 'ls' } } }],
        { stopReason: 'tool_use' },
      ),
    },
  ]);
  const events = parseSse((await exchangeRaw(claudeRequest('List.'))).rawBody);
  const call = events.find(event => event.type === 'response.output_item.done').item;
  assert.equal(call.arguments, '{"cmd":"ls"}');
});

test('requests too large to send compact the thread, and OpenRouter refusals end in a diagnostic, never a retried status', async t => {
  // Codex retries a 413 with the same bytes and answers a 401 by refreshing its ChatGPT sign-in.
  const oversized = await exchangeRaw(Buffer.alloc(64 * 1024 * 1024 + 1, ' '));
  assert.equal(oversized.status, 200);
  assert.equal(oversized.headers['x-codex-router-diagnostic'], 'router-request-too-large');
  assert.equal(parseSse(oversized.rawBody).at(-1).response.error.code, 'context_length_exceeded');
  mockUpstreamSequence(t, [
    {
      status: 413,
      body: JSON.stringify({
        type: 'error',
        error: { type: 'request_too_large', message: 'Request exceeds the maximum allowed number of bytes.' },
      }),
    },
    {
      status: 400,
      body: JSON.stringify({
        type: 'error',
        error: { type: 'invalid_request_error', message: 'prompt is too long: 1000001 tokens > 1000000 maximum' },
      }),
    },
    { status: 413, body: JSON.stringify({ error: { message: 'Payload too large' } }) },
    { status: 401, body: JSON.stringify({ error: { code: 401, message: 'User not found.' } }) },
  ]);
  for (const [body, diagnostic] of [
    [claudeRequest('Go.'), 'anthropic-context-overflow'],
    [claudeRequest('Go.'), 'anthropic-context-overflow'],
    [JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', input: 'Go.' }), 'openrouter-context-overflow'],
  ]) {
    const result = await exchangeRaw(body);
    assert.equal(result.status, 200);
    assert.equal(result.headers['x-codex-router-diagnostic'], diagnostic);
    const failed = parseSse(result.rawBody).at(-1);
    assert.equal(failed.response.error.code, 'context_length_exceeded');
    assert.doesNotMatch(failed.response.error.message, /OpenRouter/);
  }
  const refused = await exchangeRaw(JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', input: 'Go.' }));
  assert.equal(refused.status, 200);
  assert.equal(refused.headers['x-codex-router-diagnostic'], 'openrouter-request-refused');
  assert.match(
    parseSse(refused.rawBody).find(event => event.type === 'response.output_item.done').item.content[0].text,
    /OpenRouter refused this request \(HTTP 401\)/,
  );
});

test('a search a thread keeps replaying keeps its results past 30 days', async t => {
  mockUpstreamSequence(t, [
    { status: 200, contentType: 'text/event-stream', body: webSearchFirstResponse() },
    webSearchResult(200),
    { status: 200, contentType: 'text/event-stream', body: continuationResponse },
    { status: 200, contentType: 'text/event-stream', body: webSearchFirstResponse() },
    webSearchResult(200),
    { status: 200, contentType: 'text/event-stream', body: continuationResponse },
    { status: 200, body: JSON.stringify({ id: 'resp_replay', output: [] }) },
    { status: 200, body: JSON.stringify({ id: 'resp_replay', output: [] }) },
  ]);
  const session = inClaudeSession('search-replayed');
  await exchangeRaw(searchRequest(), session);
  const replay = async () => {
    await exchange(
      JSON.stringify({
        model: 'deepseek/deepseek-v4.1-flash-1017',
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'How many?' }] },
          {
            type: 'web_search_call',
            id: 'call_search',
            status: 'completed',
            action: { type: 'search', query: 'openai codex contributors' },
          },
          answer,
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Thanks.' }] },
        ],
      }),
      session,
    );
    return forwarded.at(-1).body.input.find(item => item.type === 'function_call_output').output;
  };
  // Each replay restarts the result's 30 days, so a thread active for two months still sees what it found.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 29 * dayMs });
  // Another session's search saves the results just before the replay.
  await exchangeRaw(searchRequest(), inClaudeSession('search-fresh'));
  assert.match(await replay(), /688 contributors/);
  // The renewal is saved at once, so a restart keeps it.
  const saved = Object.entries(JSON.parse(readFileSync(join(routerHome, 'web-search-results.json'), 'utf8'))).find(
    ([key]) => key.includes('search-replayed'),
  )[1];
  assert.equal(saved.at, Date.now());
  t.mock.timers.setTime(Date.now() + 29 * dayMs);
  assert.match(await replay(), /688 contributors/);
});

test('after a native OpenAI or Claude model, OpenRouter requests go only to endpoints that do not collect data', async t => {
  const deepseek = { model: 'deepseek/deepseek-v4.1-flash-1017', input: 'Hello' };
  // A session on DeepSeek alone keeps OpenRouter's normal routing.
  assert.equal((await send(deepseek, inClaudeSession('policy-open'))).body.provider, undefined);
  // After Claude, the same model is asked only of endpoints that do not collect data, so a
  // DeepSeek pinned to such an endpoint runs there, and DeepSeek's own endpoint does not qualify.
  await send({ model: 'openrouter/anthropic/claude-sonnet-5.5', input: 'Hello' }, inClaudeSession('policy-claude'));
  assert.deepEqual((await send(deepseek, inClaudeSession('policy-claude'))).body.provider, { data_collection: 'deny' });
  // A configured endpoint order keeps its place beside the policy.
  const pinned = await send({ model: 'openrouter/vendor/pinned', input: 'Hello' }, inClaudeSession('policy-claude'));
  assert.deepEqual(pinned.body.provider, { order: ['google-vertex/us', 'google-ai-studio'], data_collection: 'deny' });
  await send({ model: 'gpt-6-astra', input: 'Hello' }, inClaudeSession('policy-openai'));
  assert.deepEqual((await send(deepseek, inClaudeSession('policy-openai'))).body.provider, { data_collection: 'deny' });
  const logged = parsedLogEntries().findLast(entry => entry.event === 'request.forwarded');
  assert.equal(logged.dataCollection, 'deny');

  // When every endpoint the account allows collects data, Codex gets a diagnostic, not a retried 404.
  mockUpstreamSequence(t, [
    {
      status: 404,
      body: JSON.stringify({
        error: {
          code: 404,
          message:
            '0 endpoints out of 39 requested are available matching your guardrail restrictions and data policy.',
        },
      }),
    },
    { status: 200, contentType: 'text/event-stream', body: webSearchFirstResponse() },
    webSearchResult(200),
    { status: 200, contentType: 'text/event-stream', body: continuationResponse },
  ]);
  const refused = await exchangeRaw(JSON.stringify(deepseek), inClaudeSession('policy-claude'));
  assert.equal(refused.status, 200);
  assert.equal(refused.headers['x-codex-router-diagnostic'], 'openrouter-data-policy');
  assert.match(
    parseSse(refused.rawBody).find(event => event.type === 'response.output_item.done').item.content[0].text,
    /go only to endpoints that do not collect data/,
  );
  // The router's own search, which carries a query from the session, follows the same policy.
  await exchangeRaw(searchRequest(), inClaudeSession('policy-claude'));
  const search = forwarded.find(
    request =>
      Array.isArray(request.body?.plugins) &&
      request.body.input?.[0]?.content?.[0]?.text?.startsWith('Search the web') &&
      forwarded.indexOf(request) >= forwarded.length - 3,
  );
  assert.deepEqual(search.body.provider, { data_collection: 'deny' });
});

test('a model the OpenRouter guardrails block is reported as blocked, not as a data policy a new thread would lift', async t => {
  const refusal = (reasons, endpoints) => ({
    status: 404,
    body: JSON.stringify({
      error: {
        code: 404,
        message: '0 endpoints out of 5 requested are available matching your guardrail restrictions and data policy.',
        metadata: { input_endpoint_count: endpoints, ineligibility_reasons: reasons },
      },
    }),
  });
  const model = { reason: 'model-ignored-by-guardrail', endpoint_count: 5 };
  const provider = { reason: 'provider-not-allowed-by-guardrail', endpoint_count: 5 };
  const deny = { 'x-codex-router-data-policy': 'deny' };
  const cases = [
    [
      [provider, model],
      deny,
      'openrouter-request-refused',
      /guardrails block this model/,
      { dataPolicy: false, modelBlocked: true },
    ],
    [
      [model],
      {},
      'openrouter-request-refused',
      /guardrails block this model/,
      { dataPolicy: false, modelBlocked: true },
    ],
    // The deny can be what left out the endpoints these guardrails allow, so a new thread can still help.
    [[provider], deny, 'openrouter-data-policy', /do not collect data/, { dataPolicy: true, modelBlocked: false }],
    [
      [{ ...model, endpoint_count: 4 }],
      deny,
      'openrouter-data-policy',
      /do not collect data/,
      { dataPolicy: true, modelBlocked: false },
    ],
    // Without both counts, nothing says that the guardrail covers every endpoint.
    [
      [{ reason: model.reason }],
      deny,
      'openrouter-data-policy',
      /do not collect data/,
      { dataPolicy: true, modelBlocked: false },
      undefined,
    ],
  ];
  mockUpstreamSequence(
    t,
    cases.map(([reasons, , , , , endpoints = reasons.at(-1).endpoint_count && 5]) => refusal(reasons, endpoints)),
  );
  for (const [, headers, name, text, logged] of cases) {
    const refused = await exchangeRaw(
      JSON.stringify({ model: 'openrouter/vendor/model', stream: true, input: 'Hello' }),
      headers,
    );
    assert.equal(refused.status, 200);
    assert.equal(refused.headers['x-codex-router-diagnostic'], name);
    assert.match(
      parseSse(refused.rawBody).find(event => event.type === 'response.output_item.done').item.content[0].text,
      text,
    );
    const { dataPolicy, modelBlocked } = parsedLogEntries().findLast(entry => entry.event === 'openrouter.refused');
    assert.deepEqual({ dataPolicy, modelBlocked }, logged);
  }
});

test("a protected session's data policy holds against a caller's own provider settings", async () => {
  await send({ model: 'openrouter/anthropic/claude-sonnet-5.5', input: 'Hello' }, inClaudeSession('policy-caller'));
  const overridden = await send(
    {
      model: 'deepseek/deepseek-v4.1-flash-1017',
      input: 'Hello',
      provider: { order: ['deepseek'], data_collection: 'allow' },
    },
    inClaudeSession('policy-caller'),
  );
  assert.deepEqual(overridden.body.provider, { order: ['deepseek'], data_collection: 'deny' });
  // A stricter policy from the caller is kept in any session.
  const strict = await send(
    { model: 'deepseek/deepseek-v4.1-flash-1017', input: 'Hello', provider: { data_collection: 'deny' } },
    inClaudeSession('policy-caller-open'),
  );
  assert.deepEqual(strict.body.provider, { data_collection: 'deny' });
});

test("the router's search request follows the model's configured endpoint order", async t => {
  mockUpstreamSequence(t, [
    { status: 200, contentType: 'text/event-stream', body: webSearchFirstResponse() },
    webSearchResult(200),
    { status: 200, contentType: 'text/event-stream', body: continuationResponse },
  ]);
  await exchangeRaw(
    JSON.stringify({
      model: 'openrouter/vendor/pinned',
      input: 'Find it.',
      stream: true,
      tools: [{ type: 'web_search' }],
    }),
  );
  const search = forwarded.at(-2);
  assert.ok(Array.isArray(search.body.plugins));
  assert.deepEqual(search.body.provider, { order: ['google-vertex/us', 'google-ai-studio'] });
});

test("a restored search keeps its step as the model saw it: continued alone, or beside the step's other calls", async t => {
  const exec = {
    type: 'function_call',
    id: 'fc_exec',
    call_id: 'call_exec',
    name: 'exec_command',
    arguments: '{}',
    status: 'completed',
  };
  mockUpstreamSequence(t, [
    // A step with a search and another call: Codex runs the call, nothing continues.
    { status: 200, contentType: 'text/event-stream', body: webSearchFirstResponse(exec) },
    webSearchResult(200),
    { status: 200, body: JSON.stringify({ id: 'resp_next', output: [] }) },
    // A step of searches alone continues with their results.
    { status: 200, contentType: 'text/event-stream', body: webSearchFirstResponse() },
    webSearchResult(200),
    { status: 200, contentType: 'text/event-stream', body: continuationResponse },
    { status: 200, body: JSON.stringify({ id: 'resp_next', output: [] }) },
  ]);
  const reasoning = id => ({ type: 'reasoning', id, summary: [], content: [{ type: 'reasoning_text', text: id }] });
  const search = {
    type: 'web_search_call',
    id: 'call_search',
    status: 'completed',
    action: { type: 'search', query: 'q' },
  };
  const later = (session, items) =>
    send(
      {
        model: 'deepseek/deepseek-v4.1-flash-1017',
        tools: [{ type: 'web_search' }],
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Check.' }] }, ...items],
      },
      session,
    );
  const order = upstream => upstream.body.input.slice(1).map(item => `${item.type}:${item.call_id ?? item.id}`);

  const mixed = inClaudeSession('restore-mixed');
  await exchangeRaw(searchRequest(), mixed);
  assert.deepEqual(
    order(
      await later(mixed, [
        reasoning('rs_one'),
        search,
        reasoning('rs_two'),
        exec,
        { type: 'function_call_output', call_id: 'call_exec', output: 'ok' },
      ]),
    ),
    [
      'reasoning:rs_one',
      'function_call:call_search',
      'reasoning:rs_two',
      'function_call:call_exec',
      'function_call_output:call_search',
      'function_call_output:call_exec',
    ],
  );

  const alone = inClaudeSession('restore-alone');
  await exchangeRaw(searchRequest(), alone);
  assert.deepEqual(
    order(
      await later(alone, [
        search,
        reasoning('rs_next'),
        exec,
        { type: 'function_call_output', call_id: 'call_exec', output: 'ok' },
      ]),
    ),
    [
      'function_call:call_search',
      'function_call_output:call_search',
      'reasoning:rs_next',
      'function_call:call_exec',
      'function_call_output:call_exec',
    ],
  );
});

test("a restored search step keeps its rounds: one after another, text between a round's calls, and a later call Codex ran", async t => {
  const call = (id, query) => ({
    type: 'function_call',
    id: `fc_${id}`,
    call_id: id,
    name: 'web_search',
    arguments: JSON.stringify({ query }),
    status: 'completed',
  });
  const text = (id, words) => ({
    type: 'message',
    id,
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text: words, annotations: [] }],
  });
  const exec = {
    type: 'function_call',
    id: 'fc_exec_later',
    call_id: 'call_exec_later',
    name: 'exec_command',
    arguments: '{}',
    status: 'completed',
  };
  const next = { status: 200, body: JSON.stringify({ id: 'resp_next', output: [] }) };
  mockUpstreamSequence(t, [
    // Two rounds of one search each, then the answer.
    searchCallsResponse('resp_round_one', [call('call_r1', 'one')]),
    webSearchResult(200),
    searchCallsResponse('resp_round_two', [call('call_r2', 'two')]),
    webSearchResult(200),
    { status: 200, contentType: 'text/event-stream', body: continuationResponse },
    next,
    // One round with text between its calls.
    searchCallsResponse('resp_between', [
      text('msg_first', 'First.'),
      call('call_i0', 'a'),
      text('msg_then', 'Then.'),
      call('call_i1', 'b'),
    ]),
    webSearchResult(200),
    webSearchResult(200),
    { status: 200, contentType: 'text/event-stream', body: continuationResponse },
    next,
    // A round of searches, then a round with a call Codex runs.
    searchCallsResponse('resp_search_then_call', [call('call_c1', 'c')]),
    webSearchResult(200),
    searchCallsResponse('resp_exec', [exec]),
    next,
  ]);
  const user = words => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text: words }] });
  const order = upstream =>
    upstream.body.input.slice(1).map(item => `${item.type}:${item.call_id ?? item.id ?? item.role}`);
  const replay = async (session, after = []) => {
    const headers = { 'session-id': session };
    const final = parseSse((await exchangeRaw(searchRequest([user('Check.')]), headers)).rawBody).at(-1);
    return order(
      await send(
        {
          model: 'deepseek/deepseek-v4.1-flash-1017',
          tools: [{ type: 'web_search' }],
          input: [user('Check.'), ...final.response.output, ...after],
        },
        headers,
      ),
    );
  };
  assert.deepEqual(await replay('rounds-in-order', [user('More?')]), [
    'function_call:call_r1',
    'function_call_output:call_r1',
    'function_call:call_r2',
    'function_call_output:call_r2',
    'message:msg_answer',
    'message:user',
  ]);
  assert.deepEqual(await replay('text-between-calls', [user('More?')]), [
    'message:msg_first',
    'function_call:call_i0',
    'message:msg_then',
    'function_call:call_i1',
    'function_call_output:call_i0',
    'function_call_output:call_i1',
    'message:msg_answer',
    'message:user',
  ]);
  assert.deepEqual(
    await replay('search-then-call', [{ type: 'function_call_output', call_id: 'call_exec_later', output: 'ok' }]),
    [
      'function_call:call_c1',
      'function_call_output:call_c1',
      'function_call:call_exec_later',
      'function_call_output:call_exec_later',
    ],
  );
});

test("on Claude's direct route, a restored search step extends the messages of its last round: rounds in order, thinking between calls", async t => {
  const tool = (id, query) => ({
    start: { type: 'tool_use', id, name: 'web_search', input: {} },
    deltas: [{ type: 'input_json_delta', partial_json: JSON.stringify({ query }) }],
  });
  const thinking = {
    start: { type: 'thinking', thinking: '' },
    deltas: [
      { type: 'thinking_delta', thinking: 'One more source.' },
      { type: 'signature_delta', signature: 'sig-between' },
    ],
  };
  const stream = (blocks, stopReason) => ({
    status: 200,
    contentType: 'text/event-stream',
    body: claudeStream(blocks, stopReason ? { stopReason } : {}),
  });
  const says = words => stream([{ start: { type: 'text', text: '' }, deltas: [{ type: 'text_delta', text: words }] }]);
  mockUpstreamSequence(t, [
    stream([tool('toolu_r1', 'one')], 'tool_use'),
    webSearchResult(200),
    stream([tool('toolu_r2', 'two')], 'tool_use'),
    webSearchResult(200),
    says('From both.'),
    says('Welcome.'),
    stream([tool('toolu_i0', 'a'), thinking, tool('toolu_i1', 'b')], 'tool_use'),
    webSearchResult(200),
    webSearchResult(200),
    says('From both.'),
    says('Welcome.'),
  ]);
  const question = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Question.' }] };
  const thanks = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Thanks.' }] };
  for (const session of ['claude-rounds-in-order', 'claude-thinking-between']) {
    const headers = inClaudeSession(session);
    const final = parseSse(
      (await exchangeRaw(claudeRequest([question], { tools: [{ type: 'web_search' }] }), headers)).rawBody,
    ).at(-1);
    const lastRound = forwarded.at(-1).body.messages;
    await exchangeRaw(
      claudeRequest([question, ...final.response.output, thanks], { tools: [{ type: 'web_search' }] }),
      headers,
    );
    assert.deepEqual(forwarded.at(-1).body.messages.slice(0, lastRound.length), lastRound, session);
  }
});

test("the router's search never takes over a caller's own tool named web_search", async t => {
  // A caller that declares its own top-level web_search keeps it, declared once.
  const own = { type: 'function', name: 'web_search', description: 'Search the docs.', parameters: { type: 'object' } };
  const upstream = await send({
    model: 'deepseek/deepseek-v4.1-flash-1017',
    input: 'Find it.',
    tools: [own, { type: 'web_search' }],
  });
  assert.deepEqual(
    upstream.body.tools.filter(tool => tool.name === 'web_search'),
    [own],
  );
  // A grouped tool named web_search reaches Codex as the caller's call, not as the router's search.
  const grouped = {
    type: 'function_call',
    id: 'fc_docs',
    call_id: 'call_docs',
    name: 'web_search',
    namespace: 'docs',
    arguments: '{"query":"x"}',
    status: 'completed',
  };
  mockUpstreamSequence(t, [
    {
      status: 200,
      contentType: 'text/event-stream',
      body: sse([
        { type: 'response.created', response: { id: 'resp_docs', status: 'in_progress', output: [] } },
        { type: 'response.output_item.added', output_index: 0, item: { ...grouped, arguments: '' } },
        { type: 'response.output_item.done', output_index: 0, item: grouped },
        { type: 'response.completed', response: { id: 'resp_docs', status: 'completed', output: [grouped] } },
      ]),
    },
  ]);
  const before = forwarded.length;
  const events = parseSse((await exchangeRaw(searchRequest())).rawBody);
  assert.equal(forwarded.length, before + 1);
  assert.deepEqual(
    events
      .filter(event => event.type === 'response.output_item.done')
      .map(event => `${event.item.type}:${event.item.namespace}`),
    ['function_call:docs'],
  );
});

test("a caller's web_search in the functions group keeps the name, as a top-level one does", async t => {
  // Codex treats the `functions` namespace as none.
  const own = {
    type: 'namespace',
    name: 'functions',
    tools: [{ type: 'function', name: 'web_search', parameters: { type: 'object' } }],
  };
  const call = {
    type: 'function_call',
    id: 'fc_own',
    call_id: 'call_own',
    name: 'web_search',
    namespace: 'functions',
    arguments: '{"query":"x"}',
    status: 'completed',
  };
  mockUpstreamSequence(t, [
    {
      status: 200,
      contentType: 'text/event-stream',
      body: sse([
        { type: 'response.created', response: { id: 'resp_own', status: 'in_progress', output: [] } },
        { type: 'response.output_item.added', output_index: 0, item: { ...call, arguments: '' } },
        { type: 'response.output_item.done', output_index: 0, item: call },
        { type: 'response.completed', response: { id: 'resp_own', status: 'completed', output: [call] } },
      ]),
    },
  ]);
  const before = forwarded.length;
  const result = await exchangeRaw(
    JSON.stringify({
      model: 'deepseek/deepseek-v4.1-flash-1017',
      input: 'Find it.',
      stream: true,
      tools: [own, { type: 'web_search' }],
    }),
  );
  assert.equal(forwarded.length, before + 1);
  assert.deepEqual(forwarded.at(-1).body.tools, [own]);
  assert.deepEqual(
    parseSse(result.rawBody)
      .filter(event => event.type === 'response.output_item.done')
      .map(event => event.item),
    [call],
  );
});

test("Claude's Messages translation of a parallel tool round grows linearly with its calls", async () => {
  const { messagesRequest } = await import('../router/anthropic.mjs');
  const round = count => ({
    model: 'claude-sonnet-5-5',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Run the checks.' }] },
      ...Array.from({ length: count }, (_, index) => ({
        type: 'function_call',
        call_id: `call_${index}`,
        name: 'lookup',
        arguments: '{}',
      })),
      ...Array.from({ length: count }, (_, index) => ({
        type: 'function_call_output',
        call_id: `call_${index}`,
        output: `result ${index}`,
      })),
    ],
  });
  // Count the elements array scans inspect while translating.
  const scans = count => {
    const originals = { includes: Array.prototype.includes, indexOf: Array.prototype.indexOf };
    let inspected = 0;
    for (const [name, original] of Object.entries(originals)) {
      Array.prototype[name] = function (...args) {
        inspected += this.length;
        return original.apply(this, args);
      };
    }
    try {
      messagesRequest(round(count));
    } finally {
      Object.assign(Array.prototype, originals);
    }
    return inspected;
  };
  const small = scans(100);
  const large = scans(200);
  assert.ok(large <= 2.5 * small + 1000, `doubling the calls took scans from ${small} to ${large} elements`);
});

test('Claude keeps tool names apart and an earlier tool result as it first saw it', async () => {
  const tool = name => ({ type: 'function', name, parameters: { type: 'object' } });
  const { body } = await send(JSON.parse(claudeRequest('Hello', { tools: [tool('a.b'), tool('a_b')] })));
  const names = body.tools.map(entry => entry.name);
  assert.equal(new Set(names).size, 2);
  assert.ok(names.includes('a_b'));
  const step = [
    { role: 'user', content: 'Go.' },
    { type: 'function_call', call_id: 'toolu_dup', name: 'exec_command', arguments: '{}' },
    { type: 'function_call_output', call_id: 'toolu_dup', output: 'first result' },
  ];
  const before = (await send(JSON.parse(claudeRequest(step)))).body.messages;
  const after = (
    await send(
      JSON.parse(
        claudeRequest([...step, { type: 'function_call_output', call_id: 'toolu_dup', output: 'replacement result' }]),
      ),
    )
  ).body.messages;
  assert.deepEqual(after.slice(0, before.length), before);
});

// Work counts, not times: characters searched while a request runs.
async function scannedWhile(run) {
  let scanned = 0;
  const split = String.prototype.split;
  const test = RegExp.prototype.test;
  const indexOf = String.prototype.indexOf;
  const slice = String.prototype.slice;
  String.prototype.split = function counted(...args) {
    scanned += this.length;
    return split.apply(this, args);
  };
  RegExp.prototype.test = function counted(text) {
    scanned += String(text).length;
    return test.call(this, text);
  };
  String.prototype.indexOf = function counted(...args) {
    scanned += this.length;
    return indexOf.apply(this, args);
  };
  // A slice of a string built up chunk by chunk first copies the whole of it.
  String.prototype.slice = function counted(...args) {
    scanned += this.length;
    return slice.apply(this, args);
  };
  try {
    await run();
  } finally {
    String.prototype.split = split;
    RegExp.prototype.test = test;
    String.prototype.indexOf = indexOf;
    String.prototype.slice = slice;
  }
  return scanned;
}

test('a large streamed event that arrives in many chunks is scanned once, on either stream', async t => {
  const chunked = (text, size = 1024) =>
    Array.from({ length: Math.ceil(text.length / size) }, (_, index) => text.slice(index * size, (index + 1) * size));
  const openrouterEvent = bytes =>
    sse([{ type: 'response.output_text.delta', item_id: 'msg_big', output_index: 0, delta: 'x'.repeat(bytes) }]);
  const claudeEvent = bytes =>
    anthropicSse([{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x'.repeat(bytes) } }]);
  const measure = async (bytes, claude) => {
    mockUpstreamSequence(t, [
      {
        status: 200,
        contentType: 'text/event-stream',
        chunks: chunked(claude ? claudeEvent(bytes) : openrouterEvent(bytes)),
      },
    ]);
    return scannedWhile(() =>
      exchangeRaw(
        claude ? claudeRequest('Go.') : JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', input: 'Go.' }),
      ),
    );
  };
  for (const claude of [false, true]) {
    const small = await measure(128 * 1024, claude);
    const large = await measure(256 * 1024, claude);
    assert.ok(
      large < small * 3,
      `${claude ? 'Claude' : 'OpenRouter'}: doubling the event took ${small} to ${large} scanned characters`,
    );
  }
});

test('a refusal no retry can fix moves the request and its session to OpenRouter, and new sessions follow for an hour', async t => {
  mockUpstreamSequence(t, [
    {
      status: 400,
      body: JSON.stringify({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: 'Your credit balance is too low to access the Anthropic API.',
        },
      }),
    },
    { status: 200, body: JSON.stringify({ id: 'resp_fallback', output: [] }) },
    { status: 200, body: JSON.stringify({ id: 'resp_next', output: [] }) },
  ]);
  const history = [
    { role: 'user', content: 'Go.' },
    claudeThinking('Think.', 'sig-x'),
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Went.' }] },
    { role: 'user', content: 'Again.' },
  ];
  const before = parsedLogEntries().length;
  const result = await exchange(claudeRequest(history), inClaudeSession('claude-fallback'));
  assert.equal(result.status, 200);
  const [refused, fallback] = forwarded.slice(-2);
  assert.equal(refused.hostname, 'api.anthropic.com');
  assert.equal(fallback.hostname, 'openrouter.ai');
  assert.equal(fallback.body.model, 'anthropic/claude-sonnet-5.5');
  assert.equal(fallback.headers.authorization, 'Bearer test-openrouter-key');
  assert.deepEqual(fallback.body.cache_control, { type: 'ephemeral' });
  assert.ok(!fallback.body.input.some(item => item.type === 'reasoning'));
  const log = parsedLogEntries()
    .slice(before)
    .find(entry => entry.event === 'anthropic.refused');
  assert.equal(log.reason, 'billing');
  assert.equal(log.fallback, true);
  const routes = JSON.parse(readFileSync(join(routerHome, 'claude-routes.json'), 'utf8'));
  assert.equal(routes['claude-fallback'].route, 'openrouter');
  const next = await exchange(claudeRequest('Hello'), inClaudeSession('claude-after-refusal'));
  assert.equal(next.status, 200);
  assert.equal(forwarded.at(-1).hostname, 'openrouter.ai');
});

test('an Anthropic refusal on the step after a search moves the thread to OpenRouter and fails the response so Codex retries there', async t => {
  // The test before this one held new sessions on OpenRouter for an hour.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 2 * 60 * 60 * 1000 });
  mockUpstreamSequence(t, [
    {
      status: 200,
      contentType: 'text/event-stream',
      body: claudeStream(
        [
          {
            start: { type: 'tool_use', id: 'toolu_find', name: 'web_search', input: {} },
            deltas: [{ type: 'input_json_delta', partial_json: '{"query":"openai codex contributors"}' }],
          },
        ],
        { stopReason: 'tool_use' },
      ),
    },
    webSearchResult(200),
    {
      status: 401,
      body: JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }),
    },
    { status: 200, body: JSON.stringify({ id: 'resp_retry', output: [] }) },
  ]);
  const before = parsedLogEntries().length;
  const result = await exchangeRaw(
    claudeRequest('How many contributors?', { tools: [{ type: 'web_search' }] }),
    inClaudeSession('continuation-refused'),
  );
  const final = parseSse(result.rawBody).at(-1);
  assert.equal(final.type, 'response.failed');
  assert.equal(final.response.error.code, 'server_error');
  assert.match(final.response.error.message, /continues on OpenRouter/);
  const log = parsedLogEntries()
    .slice(before)
    .find(entry => entry.event === 'anthropic.refused');
  assert.equal(log.continuation, true);
  assert.equal(
    JSON.parse(readFileSync(join(routerHome, 'claude-routes.json'), 'utf8'))['continuation-refused'].route,
    'openrouter',
  );
  // Codex's retry of the step goes to OpenRouter.
  await exchange(claudeRequest('How many contributors?'), inClaudeSession('continuation-refused'));
  assert.equal(forwarded.at(-1).hostname, 'openrouter.ai');
});

test("a caller's cache breakpoint choice holds when a refusal moves the request to OpenRouter", async t => {
  // The tests before this one held new sessions on OpenRouter for an hour.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 4 * 60 * 60 * 1000 });
  mockUpstreamSequence(t, [
    {
      status: 400,
      body: JSON.stringify({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: 'Your credit balance is too low to access the Anthropic API.',
        },
      }),
    },
    { status: 200, body: JSON.stringify({ id: 'resp_fallback', output: [] }) },
  ]);
  const result = await exchange(claudeRequest('Go.', { instructions: 'Shared rubric.' }), {
    ...inClaudeSession('cache-mode-fallback'),
    'x-codex-router-prompt-cache': 'instructions',
  });
  assert.equal(result.status, 200);
  const [refused, fallback] = forwarded.slice(-2);
  assert.equal(refused.hostname, 'api.anthropic.com');
  assert.deepEqual(refused.body.system.at(-1).cache_control, { type: 'ephemeral' });
  assert.equal(fallback.hostname, 'openrouter.ai');
  assert.equal(fallback.body.cache_control, undefined);
});

test("X-Codex-Router-Fallback: none keeps a Claude request on Anthropic's API: a refusal ends it, and the hour's hold does not move it", async t => {
  // The tests before this one held new sessions on OpenRouter for an hour.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 6 * 60 * 60 * 1000 });
  const credits = {
    status: 400,
    body: JSON.stringify({
      type: 'error',
      error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' },
    }),
  };
  const answered = () => ({
    status: 200,
    contentType: 'text/event-stream',
    body: claudeStream([{ start: { type: 'text', text: '' }, deltas: [{ type: 'text_delta', text: 'OK' }] }]),
  });
  mockUpstreamSequence(t, [
    credits,
    answered(),
    { status: 200, body: JSON.stringify({ id: 'resp_codex', output: [] }) },
    credits,
  ]);
  const pinned = { 'x-codex-router-fallback': 'none' };
  const before = parsedLogEntries().length;
  const count = forwarded.length;
  const refused = await exchange(claudeRequest('Judge.'), { ...inClaudeSession('pinned-refused'), ...pinned });
  assert.equal(refused.status, 502);
  assert.equal(refused.body.error.code, 'anthropic_refused');
  assert.equal(refused.body.error.reason, 'billing');
  assert.equal(forwarded.length, count + 1);
  assert.equal(forwarded.at(-1).hostname, 'api.anthropic.com');
  assert.equal(
    parsedLogEntries()
      .slice(before)
      .find(entry => entry.event === 'anthropic.refused').fallback,
    false,
  );
  assert.equal(
    JSON.parse(readFileSync(join(routerHome, 'claude-routes.json'), 'utf8'))['pinned-refused'].route,
    'anthropic',
  );
  // The refusal holds new sessions on OpenRouter for an hour, but not a request that asks to stay.
  const stayed = await exchangeRaw(claudeRequest('Judge.'), { ...pinned, 'x-codex-router-report': 'provider' });
  assert.equal(forwarded.at(-1).hostname, 'api.anthropic.com');
  assert.equal(parseSse(stayed.rawBody).at(-1).response.route, 'anthropic');
  // Codex, which sends no such header, keeps its fallback.
  await exchange(claudeRequest('Hello'), inClaudeSession('codex-held'));
  assert.equal(forwarded.at(-1).hostname, 'openrouter.ai');
  // A session already on OpenRouter cannot be pinned back, and nothing is sent.
  const moved = forwarded.length;
  const conflict = await exchange(claudeRequest('Hello'), { ...inClaudeSession('codex-held'), ...pinned });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, 'route');
  assert.equal(forwarded.length, moved);
  // A thinking budget, which OpenRouter cannot express, never falls back either.
  const budgeted = await exchange(
    JSON.stringify({ model: 'anthropic/claude-sonnet-4-6', stream: true, input: 'Judge.' }),
    { 'x-codex-router-thinking-budget': '2048' },
  );
  assert.equal(budgeted.status, 502);
  assert.equal(budgeted.body.error.code, 'anthropic_refused');
  assert.equal(forwarded.length, moved + 1);
});

test("with X-Codex-Router-Fallback: none, a refusal on the step after a search fails the response and leaves the thread on Anthropic's API", async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 8 * 60 * 60 * 1000 });
  mockUpstreamSequence(t, [
    {
      status: 200,
      contentType: 'text/event-stream',
      body: claudeStream(
        [
          {
            start: { type: 'tool_use', id: 'toolu_find', name: 'web_search', input: {} },
            deltas: [{ type: 'input_json_delta', partial_json: '{"query":"openai codex contributors"}' }],
          },
        ],
        { stopReason: 'tool_use' },
      ),
    },
    webSearchResult(200),
    {
      status: 401,
      body: JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }),
    },
  ]);
  const result = await exchangeRaw(claudeRequest('How many contributors?', { tools: [{ type: 'web_search' }] }), {
    ...inClaudeSession('pinned-continuation'),
    'x-codex-router-fallback': 'none',
    'x-codex-router-report': 'provider',
  });
  const final = parseSse(result.rawBody).at(-1);
  assert.equal(final.type, 'response.failed');
  assert.equal(final.response.error.code, 'anthropic_refused');
  // The router wrote this final event, so it names the route but no provider.
  assert.equal(final.response.provider, 'unknown');
  assert.equal(final.response.route, 'anthropic');
  assert.doesNotMatch(final.response.error.message, /continues on OpenRouter/);
  assert.equal(
    JSON.parse(readFileSync(join(routerHome, 'claude-routes.json'), 'utf8'))['pinned-continuation'].route,
    'anthropic',
  );
});

test('a refusal that moves a thinking-off request to OpenRouter sends it at effort low, and the report names no thinking', async t => {
  // The tests before this one held new sessions on OpenRouter for an hour.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 10 * 60 * 60 * 1000 });
  mockUpstreamSequence(t, [
    {
      status: 400,
      body: JSON.stringify({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: 'Your credit balance is too low to access the Anthropic API.',
        },
      }),
    },
    { status: 200, contentType: 'text/event-stream', body: finalEventFor('gen-1793-quiet-fallback') },
  ]);
  const result = await exchangeRaw(claudeRequest('Label it.', { reasoning: { effort: 'none' } }), {
    ...inClaudeSession('quiet-fallback'),
    'x-codex-router-report': 'provider',
  });
  const final = sseEventsOf(result.rawBody).at(-1);
  assert.equal(final.type, 'response.completed');
  const [refused, fallback] = forwarded.slice(-2);
  assert.equal(refused.hostname, 'api.anthropic.com');
  assert.deepEqual(refused.body.thinking, { type: 'between_tools' });
  // OpenRouter's copy cannot turn thinking off and rejects `none`, so it gets the lowest effort.
  assert.equal(fallback.hostname, 'openrouter.ai');
  assert.equal(fallback.body.model, 'anthropic/claude-sonnet-5.5');
  assert.deepEqual(fallback.body.reasoning, { effort: 'low' });
  assert.equal(Object.hasOwn(fallback.body, 'thinking'), false);
  assert.equal(final.response.route, 'openrouter');
  assert.equal(Object.hasOwn(final.response, 'thinking'), false);
});

// Coverage for router/upstream.mjs and router/unified-router.mjs uncovered paths.
test('upstreamHeaders reports missing keys and missing Codex auth without leaking values', async () => {
  const { upstreamHeaders, testKeyOverrides } = await import('../router/upstream.mjs');
  // Direct overrides, without touching the process environment.
  assert.throws(
    () => upstreamHeaders({}, 'anthropic', 10, { anthropicApiKey: '', openrouterApiKey: 'k' }),
    error => error.statusCode === 503 && /ANTHROPIC_API_KEY/.test(error.message),
  );
  assert.throws(
    () => upstreamHeaders({}, 'openrouter', 10, { anthropicApiKey: 'k', openrouterApiKey: '' }),
    error => error.statusCode === 503 && /OPENROUTER_API_KEY/.test(error.message),
  );
  assert.throws(
    () => upstreamHeaders({}, 'openai', 10, { anthropicApiKey: 'k', openrouterApiKey: 'k' }),
    error => error.statusCode === 401 && /Codex authentication/.test(error.message),
  );
  assert.throws(
    () => upstreamHeaders({}, 'openai-api', 10, { openaiApiKey: '' }),
    error => error.statusCode === 503 && /OPENAI_API_KEY/.test(error.message),
  );
  // Effective keys default to the configured test keys.
  assert.equal(upstreamHeaders({ authorization: 'Bearer x' }, 'openai', 2).authorization, 'Bearer x');
  assert.match(upstreamHeaders({}, 'openrouter', 2).authorization, /^Bearer test-openrouter-key$/);
  // Global overrides simulate a missing key for the router's own calls.
  testKeyOverrides.openrouterApiKey = '';
  try {
    assert.throws(
      () => upstreamHeaders({}, 'openrouter', 2),
      error => error.statusCode === 503,
    );
  } finally {
    delete testKeyOverrides.openrouterApiKey;
  }
  testKeyOverrides.anthropicApiKey = '';
  try {
    assert.throws(
      () => upstreamHeaders({}, 'anthropic', 2),
      error => error.statusCode === 503,
    );
  } finally {
    delete testKeyOverrides.anthropicApiKey;
  }
});

test('upstream routing helpers keep their contracts on odd inputs', async () => {
  const { routeFor, upstreamModelFor, upstreamTrace, parseUpstreamError, openaiRefusal } =
    await import('../router/upstream.mjs');
  // An empty error code names nothing: the refusal takes its status, so it still falls back.
  assert.equal(openaiRefusal(401, Buffer.from(JSON.stringify({ error: { code: '', type: '' } }))), 'http_401');
  assert.equal(
    openaiRefusal(403, Buffer.from(JSON.stringify({ error: { code: '', type: 'invalid_request_error' } }))),
    'invalid_request_error',
  );
  assert.equal(routeFor(null).provider, 'openai');
  assert.equal(routeFor(undefined).provider, 'openai');
  assert.equal(routeFor('gpt-6-astra').provider, 'openai');
  assert.equal(routeFor('anthropic/claude-sonnet-5-5').provider, 'anthropic');
  assert.equal(routeFor('deepseek/x').provider, 'openrouter');
  assert.equal(upstreamModelFor(null, 'openrouter'), null);
  assert.equal(upstreamModelFor('anthropic/claude-x', 'anthropic'), 'claude-x');
  assert.equal(upstreamModelFor('gpt-6-astra', 'openai'), 'gpt-6-astra');
  assert.equal(upstreamModelFor('anthropic/claude-sonnet-5-5', 'openrouter'), 'anthropic/claude-sonnet-5.5');
  assert.equal(upstreamModelFor('openrouter/vendor/model', 'openrouter'), 'vendor/model');
  assert.equal(
    upstreamModelFor('ultra-spark/deepseek-v4.1-flash-1017', 'openrouter'),
    'deepseek/deepseek-v4.1-flash-1017',
  );
  assert.equal(
    upstreamModelFor('ultra-spark-private/deepseek-v4.1-flash-1017', 'openrouter'),
    'deepseek/deepseek-v4.1-flash-1017',
  );
  assert.equal(
    upstreamModelFor('ultra-spark/deepseek-v4.1-flash-1214', 'openrouter'),
    'deepseek/deepseek-v4.1-flash-1214',
  );
  assert.equal(
    upstreamModelFor('ultra-spark-private/deepseek-v4.1-flash-1214', 'openrouter'),
    'deepseek/deepseek-v4.1-flash-1214',
  );
  assert.equal(
    upstreamModelFor('deepseek/deepseek-v4.1-flash-1017', 'openrouter'),
    'deepseek/deepseek-v4.1-flash-1017',
  );
  assert.deepEqual(upstreamTrace(null), {
    generationId: null,
    providerName: null,
    upstreamRequestId: null,
    cloudflareRayId: null,
  });
  assert.deepEqual(upstreamTrace({}), {
    generationId: null,
    providerName: null,
    upstreamRequestId: null,
    cloudflareRayId: null,
  });
  assert.equal(upstreamTrace({ 'x-request-id': 'a', 'request-id': 'b' }).upstreamRequestId, 'a');
  assert.equal(upstreamTrace({ 'request-id': 'b' }).upstreamRequestId, 'b');
  assert.equal(upstreamTrace({ 'x-generation-id': 7 }).generationId, null);
  assert.equal(upstreamTrace({ 'x-generation-id': 'x'.repeat(300) }).generationId, null);
  assert.equal(upstreamTrace({ 'x-generation-id': 'gen_ok' }).generationId, 'gen_ok');
  assert.deepEqual(parseUpstreamError(Buffer.from('not json')), {
    errorCode: null,
    errorType: null,
    contextOverflow: false,
  });
  assert.equal(
    parseUpstreamError(Buffer.from(JSON.stringify({ error: { code: 'context_length_exceeded' } }))).contextOverflow,
    true,
  );
  assert.equal(
    parseUpstreamError(Buffer.from(JSON.stringify({ error_type: 'context_length_exceeded' }))).contextOverflow,
    true,
  );
  assert.equal(
    parseUpstreamError(
      Buffer.from(JSON.stringify({ error: { message: 'prompt is too long, maximum context reached' } })),
    ).contextOverflow,
    true,
  );
  assert.equal(
    parseUpstreamError(Buffer.from(JSON.stringify({ error: { message: 'other', code: 400 } }))).contextOverflow,
    false,
  );
  assert.equal(
    parseUpstreamError(Buffer.from(JSON.stringify({ error: { code: 400, type: 'invalid', message: 'bad' } })))
      .errorType,
    'invalid',
  );
});

test('readUpstreamBody settles once across data, errors, aborts, and closes', async () => {
  const { readUpstreamBody } = await import('../router/upstream.mjs');
  const { PassThrough } = await import('node:stream');
  // Normal end.
  {
    const stream = PassThrough();
    const pending = readUpstreamBody(stream);
    stream.end('hello');
    const { body, bytes, truncated } = await pending;
    assert.equal(body.toString(), 'hello');
    assert.equal(bytes, 5);
    assert.equal(truncated, false);
  }
  // Error wins.
  {
    const stream = new PassThrough();
    const pending = readUpstreamBody(stream);
    stream.destroy(new Error('boom'));
    await assert.rejects(pending, /boom/);
  }
  // Abort is reported, and a later end does not settle twice.
  {
    const stream = new PassThrough();
    const pending = readUpstreamBody(stream);
    stream.emit('aborted');
    stream.emit('end');
    await assert.rejects(pending, /aborted/);
  }
  // Close before end is reported.
  {
    const stream = new PassThrough();
    const pending = readUpstreamBody(stream);
    stream.emit('close');
    await assert.rejects(pending, /closed before it ended/);
  }
  // Truncation resolves once; later events are ignored.
  {
    const stream = new PassThrough();
    const pending = readUpstreamBody(stream, 4);
    stream.write('123456');
    const first = await pending;
    assert.equal(first.truncated, true);
    assert.equal(first.bytes, 4);
    stream.emit('error', new Error('late'));
    stream.emit('end');
    const second = await pending;
    assert.equal(second.truncated, true);
  }
});

test('usageTap ignores malformed final events and honors a small line bound', async () => {
  const { usageTap } = await import('../router/upstream.mjs');
  const { PassThrough } = await import('node:stream');
  const collect = tap =>
    new Promise((resolve, reject) => {
      const chunks = [];
      tap.on('data', chunk => chunks.push(chunk));
      tap.on('end', () => resolve(Buffer.concat(chunks).toString()));
      tap.on('error', reject);
    });
  // A line that names a final event but is not JSON leaves nothing to log and passes through.
  {
    let calls = 0;
    const tap = usageTap(() => {
      calls += 1;
    });
    const body =
      'data: {"type":"response.completed",\n\ndata: {"type":"response.completed","response":{"id":"r","status":"completed","usage":{"input_tokens":1}}}\n\n';
    tap.end(body);
    assert.equal(await collect(tap), body);
    // The malformed line is ignored; the well-formed one logs once. Count via fresh tap below.
  }
  {
    let seen = null;
    const tap = usageTap(value => {
      seen = value;
    });
    const good =
      'data: {"type":"response.completed","response":{"id":"r","status":"completed","usage":{"input_tokens":2}}}\n\n';
    tap.end(good);
    assert.equal(await collect(tap), good);
    assert.deepEqual(seen, { responseStatus: 'completed', usage: { input_tokens: 2 } });
  }
  // A final event without numeric usage logs nothing.
  {
    let calls = 0;
    const tap = usageTap(() => {
      calls += 1;
    });
    const body =
      'data: {"type":"response.completed","response":{"id":"r","status":"completed","usage":{"note":"x"}}}\n\n';
    tap.end(body);
    assert.equal(await collect(tap), body);
    assert.equal(calls, 0);
  }
  // A non-final type that mentions a final type in text is not usage.
  {
    let calls = 0;
    const tap = usageTap(() => {
      calls += 1;
    });
    const body = 'data: {"type":"response.output_text.delta","delta":"\\"type\\":\\"response.completed\\""}\n\n';
    tap.end(body);
    assert.equal(await collect(tap), body);
    assert.equal(calls, 0);
  }
  // With a small bound, an overlong line overflows and the next final event still logs.
  {
    let seen = null;
    const tap = usageTap(value => {
      seen = value;
    }, 120);
    const longLine = 'data: ' + 'x'.repeat(200) + '\n\n';
    const good =
      'data: {"type":"response.failed","response":{"id":"r","status":"failed","usage":{"input_tokens":3}}}\n\n';
    const body = longLine + good;
    tap.end(body);
    assert.equal(await collect(tap), body);
    assert.deepEqual(seen, { responseStatus: 'failed', usage: { input_tokens: 3 } });
  }
  // Split multibyte characters survive the tap.
  {
    let seen = null;
    const tap = usageTap(value => {
      seen = value;
    });
    const event = {
      type: 'response.completed',
      response: { id: 'r', status: 'completed', usage: { input_tokens: 1 } },
    };
    const text = 'data: ' + JSON.stringify(event) + '\n\nGrüße\n\n';
    const buf = Buffer.from(text);
    const cut = buf.indexOf(Buffer.from('ü'));
    tap.write(buf.subarray(0, cut));
    tap.end(buf.subarray(cut));
    await collect(tap);
    assert.deepEqual(seen, { responseStatus: 'completed', usage: { input_tokens: 1 } });
  }
  // The event type is authoritative even when quoted text elsewhere on the line
  // matches, and a final event without a status keeps a null status.
  {
    const seen = [];
    const tap = usageTap(value => seen.push(value));
    const quoted = 'data: {"type":"message","meta":{"type":"response.completed"}}\n\n';
    const noStatus = 'data: {"type":"response.completed","response":{"usage":{"input_tokens":7}}}\n\n';
    tap.end(quoted + noStatus);
    assert.equal(await collect(tap), quoted + noStatus);
    assert.deepEqual(seen, [{ responseStatus: null, usage: { input_tokens: 7 } }]);
  }
});

test('openUpstream calls Anthropic logging through its default logger', async () => {
  const { openUpstream } = await import('../router/upstream.mjs');
  const body = Buffer.from(JSON.stringify({ model: 'claude-sonnet-5-5', input: 'Hello' }));
  const upstreamResponse = Readable.from([
    anthropicSse([
      {
        type: 'message_start',
        message: { id: 'msg_default_log', model: 'claude-sonnet-5-5', usage: { input_tokens: 1 } },
      },
      { type: 'message_stop' },
    ]),
  ]);
  upstreamResponse.statusCode = 200;
  upstreamResponse.headers = { 'content-type': 'text/event-stream' };
  const target = {
    provider: 'anthropic',
    hostname: 'api.anthropic.com',
    path: '/v1/messages',
    protocol: {
      request(_options, onResponse) {
        return {
          on() {},
          end() {
            onResponse(upstreamResponse);
          },
        };
      },
    },
  };
  const response = await new Promise(resolve =>
    openUpstream(
      {
        target,
        headers: {},
        body,
        onError: () => {},
      },
      resolve,
    ),
  );
  const chunks = [];
  for await (const chunk of response) chunks.push(Buffer.from(chunk));
  assert.match(Buffer.concat(chunks).toString(), /response\.completed/);
});

test('a malformed final event in an upstream stream passes through without usage', async t => {
  mockUpstreamSequence(t, [
    {
      status: 200,
      contentType: 'text/event-stream',
      body: 'data: {"type":"response.completed",\n\ndata: {"type":"response.completed","response":{"id":"resp_mal","status":"completed","usage":{"input_tokens":5}}}\n\n',
    },
  ]);
  const logsBefore = parsedLogEntries().length;
  const result = await exchangeRaw(JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', input: 'Hello' }));
  assert.equal(result.status, 200);
  assert.match(result.rawBody, /response\.completed/);
  const usage = parsedLogEntries()
    .slice(logsBefore)
    .filter(entry => entry.event === 'upstream.usage');
  assert.equal(usage.length, 1);
  assert.deepEqual(usage[0].usage, { input_tokens: 5 });
});

test('sendJson honors an already-sent response', async () => {
  const { sendJson } = await import('../router/unified-router.mjs');
  let ended = 0;
  let wrote = 0;
  const sent = {
    headersSent: true,
    end() {
      ended += 1;
    },
    writeHead() {
      wrote += 1;
    },
  };
  sendJson(sent, 500, { error: { message: 'x' } });
  assert.equal(ended, 1);
  assert.equal(wrote, 0);
  let status = null;
  let body = null;
  const fresh = {
    headersSent: false,
    writeHead(s) {
      status = s;
      this.headersSent = true;
    },
    end(v) {
      body = v;
    },
  };
  sendJson(fresh, 400, { error: { message: 'bad' } });
  assert.equal(status, 400);
  assert.deepEqual(JSON.parse(body), { error: { message: 'bad' } });
});

test('captureRejectedRequest refuses non-private directories and reports write failures', async t => {
  const { captureRejectedRequest } = await import('../router/unified-router.mjs');
  const logs = [];
  t.mock.method(console, 'error', line => logs.push(String(line)));
  // A subdirectory of the router directory is not the directory itself on Windows.
  const refused = captureRejectedRequest(
    { requestId: 'req-test', attempt: 1, requestBody: Buffer.from('{}'), responseBody: Buffer.from('{}') },
    { directory: join(routerHome, 'rejections'), routerDirectory: routerHome, platform: 'win32' },
  );
  assert.equal(refused, null);
  assert.match(logs.at(-1), /"event":"openrouter\.rejection_capture_refused"/);
  // No directory means no capture.
  assert.equal(
    captureRejectedRequest(
      { requestId: 'x', attempt: 1, requestBody: Buffer.from('{}'), responseBody: Buffer.from('{}') },
      { directory: '', routerDirectory: routerHome, platform: 'linux' },
    ),
    null,
  );
  // A write failure is logged and returns null.
  const failingDir = join(routerHome, 'capture-fails');
  writeFileSync(failingDir, 'file, not a directory');
  try {
    const failed = captureRejectedRequest(
      { requestId: 'req-fail', attempt: 1, requestBody: Buffer.from('{}'), responseBody: Buffer.from('{}') },
      { directory: join(failingDir, 'child'), routerDirectory: join(failingDir, 'child'), platform: 'linux' },
    );
    assert.equal(failed, null);
    assert.match(logs.at(-1), /"event":"openrouter\.rejection_capture_failed"/);
  } finally {
    fs.rmSync(failingDir, { force: true });
  }
  // The configured directory still captures.
  const ok = captureRejectedRequest({
    requestId: 'req-ok',
    attempt: 9,
    requestBody: Buffer.from('{"a":1}'),
    responseBody: Buffer.from('{"b":2}'),
  });
  assert.match(ok, /^req-ok-attempt-9$/);
  fs.rmSync(join(rejectedRequestDir, ok + '.request.json'), { force: true });
  fs.rmSync(join(rejectedRequestDir, ok + '.response.json'), { force: true });
  // A filesystem error without a code is logged as a null code.
  const mkdir = fs.mkdirSync;
  fs.mkdirSync = () => {
    throw new Error('no code');
  };
  syncBuiltinESMExports();
  try {
    const uncodedBefore = logs.length;
    assert.equal(
      captureRejectedRequest(
        { requestId: 'req-uncoded', attempt: 1, requestBody: Buffer.from('{}'), responseBody: Buffer.from('{}') },
        { directory: routerHome, routerDirectory: routerHome, platform: 'linux' },
      ),
      null,
    );
    const uncoded = logs
      .slice(uncodedBefore)
      .map(line => JSON.parse(line))
      .find(entry => entry.event === 'openrouter.rejection_capture_failed');
    assert.equal(uncoded.errorCode, null);
  } finally {
    fs.mkdirSync = mkdir;
    syncBuiltinESMExports();
  }
});

test('request framing uses a supplied socket port and tolerates a missing response status', async () => {
  const socketHealth = await exchangeRaw(
    '',
    { host: '127.0.0.1:18888' },
    { method: 'GET', url: '/health', socket: { localPort: 18888 } },
  );
  assert.equal(socketHealth.status, 200);
  assert.equal(JSON.parse(socketHealth.rawBody).ok, true);

  const noStatus = await exchangeRaw('', {}, { method: 'GET', url: '/health', recordStatus: false });
  assert.equal(noStatus.status, undefined);
  assert.equal(JSON.parse(noStatus.rawBody).ok, true);

  const noUrl = await exchangeRaw('', {}, { method: 'GET', url: null });
  assert.equal(noUrl.status, 404);
  assert.match(JSON.parse(noUrl.rawBody).error.message, /GET null/);
});

test('a request stream error destroys the downstream response and excess chunks are ignored', async () => {
  const erroredRequest = new PassThrough();
  Object.assign(erroredRequest, { method: 'POST', url: '/v1/responses', headers: { ...clientHeaders } });
  const erroredResponse = new PassThrough();
  erroredResponse.writeHead = () => {
    erroredResponse.headersSent = true;
  };
  erroredResponse.resume();
  const requestClosed = once(erroredResponse, 'close');
  handleRequest(erroredRequest, erroredResponse);
  erroredRequest.emit('error', new Error('client stream failed'));
  await requestClosed;
  assert.equal(erroredResponse.destroyed, true);

  const oversized = new EventEmitter();
  Object.assign(oversized, {
    method: 'POST',
    url: '/v1/responses',
    headers: { ...clientHeaders },
    destroyed: false,
    destroy() {
      oversized.destroyed = true;
    },
  });
  const oversizedResponse = new PassThrough();
  oversizedResponse.writeHead = status => {
    oversizedResponse.statusCode = status;
    oversizedResponse.headersSent = true;
  };
  oversizedResponse.resume();
  handleRequest(oversized, oversizedResponse);
  oversized.emit('data', Buffer.alloc(64 * 1024 * 1024 + 1));
  oversized.emit('data', Buffer.from('ignored after the limit'));
  await once(oversizedResponse, 'finish');
  assert.equal(oversizedResponse.statusCode, 200);
  assert.equal(oversized.destroyed, true);
});

test('a failing generation lookup returns 502 rather than an unhandled rejection', async t => {
  mockUpstreamSequence(t, [
    {
      status: 200,
      contentType: 'text/event-stream',
      body: finalEventFor('gen-lookup-failure'),
    },
  ]);
  await exchangeRaw(JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', input: 'Hello', stream: true }), {
    'x-codex-router-report': 'provider',
  });

  const originalNow = Date.now;
  Date.now = function failingLookupClock() {
    if (new Error().stack.includes('generationReport')) throw new Error('lookup clock failed');
    return originalNow();
  };
  try {
    const lookup = await exchange('', {}, { method: 'GET', url: '/v1/generations/gen-lookup-failure' });
    assert.equal(lookup.status, 502);
    assert.equal(lookup.body.error.message, 'The generation lookup failed');
  } finally {
    Date.now = originalNow;
  }
});

test('a rejection capture failure still completes with a diagnostic', async t => {
  const original = fs.writeFileSync;
  fs.writeFileSync = () => {
    const error = new Error('disk full');
    error.code = 'ENOSPC';
    throw error;
  };
  syncBuiltinESMExports();
  try {
    mockUpstreamSequence(t, [
      { status: 400, body: JSON.stringify({ error: { message: 'bad', code: 400 } }) },
      { status: 400, body: JSON.stringify({ error: { message: 'bad', code: 400 } }) },
    ]);
    const logsBefore = parsedLogEntries().length;
    const result = await exchangeRaw(JSON.stringify({ model: 'openrouter/vendor/model', input: recoveryHistory }));
    assert.equal(result.status, 200);
    assert.equal(result.headers['x-codex-router-diagnostic'], 'openrouter-request-rejected');
    assert.ok(
      parsedLogEntries()
        .slice(logsBefore)
        .some(entry => entry.event === 'openrouter.rejection_capture_failed'),
    );
  } finally {
    fs.writeFileSync = original;
    syncBuiltinESMExports();
  }
});

test('the model list is empty when the catalog cannot be read', async () => {
  const backup = readFileSync(modelCatalog, 'utf8');
  try {
    writeFileSync(modelCatalog, '{invalid');
    assert.deepEqual((await exchange('', {}, { method: 'GET', url: '/v1/models' })).body, { object: 'list', data: [] });
    fs.rmSync(modelCatalog);
    assert.deepEqual((await exchange('', {}, { method: 'GET', url: '/models' })).body, { object: 'list', data: [] });
  } finally {
    writeFileSync(modelCatalog, backup);
  }
});

test('unknown routes return 404 without forwarding', async () => {
  const count = forwarded.length;
  for (const options of [
    { method: 'GET', url: '/unknown' },
    { method: 'POST', url: '/v1/unknown' },
    { method: 'DELETE', url: '/v1/responses' },
  ]) {
    const result = await exchange('{}', {}, options);
    assert.equal(result.status, 404);
    assert.match(result.body.error.message, /Unsupported route/);
  }
  assert.equal(forwarded.length, count);
});

test('a Claude request without an Anthropic key ends in 503, or 502 when pinned, never 400', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 12 * 60 * 60 * 1000 });
  const { testKeyOverrides } = await import('../router/upstream.mjs');
  testKeyOverrides.anthropicApiKey = '';
  try {
    const count = forwarded.length;
    const missing = await exchange(claudeRequest('Hello'), inClaudeSession('no-anthropic-key'));
    assert.equal(missing.status, 503);
    assert.match(missing.body.error.message, /ANTHROPIC_API_KEY/);
    assert.equal(forwarded.length, count);
    const pinned = await exchange(claudeRequest('Hello'), {
      ...inClaudeSession('no-anthropic-key-pinned'),
      'x-codex-router-fallback': 'none',
    });
    assert.equal(pinned.status, 502);
    assert.equal(pinned.body.error.code, 'anthropic_refused');
    assert.equal(pinned.body.error.reason, 'no_api_key');
    assert.equal(forwarded.length, count);
  } finally {
    delete testKeyOverrides.anthropicApiKey;
  }
});

test('an OpenRouter request without a key ends in 503, and native auth stays required', async () => {
  const { testKeyOverrides } = await import('../router/upstream.mjs');
  testKeyOverrides.openrouterApiKey = '';
  try {
    const count = forwarded.length;
    const missing = await exchange(JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', input: 'Hello' }));
    assert.equal(missing.status, 503);
    assert.match(missing.body.error.message, /OPENROUTER_API_KEY/);
    assert.equal(forwarded.length, count);
  } finally {
    delete testKeyOverrides.openrouterApiKey;
  }
  const count = forwarded.length;
  const native = await exchange(JSON.stringify({ model: 'gpt-6-astra', input: 'Hello' }), { authorization: undefined });
  assert.equal(native.status, 401);
  assert.match(native.body.error.message, /Codex authentication/);
  assert.equal(forwarded.length, count);
});

test('an unencodable request returns 400 without forwarding', async t => {
  const count = forwarded.length;
  const original = JSON.stringify;
  const marker = 'TRIGGER_ENCODE_FAILURE_1793';
  const rawBody = original({ model: 'gpt-6-astra', input: 'Hello', markerForEncodeFailure: marker });
  t.mock.method(JSON, 'stringify', (value, ...rest) => {
    if (value && typeof value === 'object' && value.markerForEncodeFailure === marker) throw new Error('mock circular');
    return original(value, ...rest);
  });
  try {
    const result = await exchange(rawBody);
    assert.equal(result.status, 400);
    assert.match(result.body.error.message, /Unable to encode request/);
    assert.equal(forwarded.length, count);
  } finally {
    t.mock.restoreAll();
    mock.method(console, 'log', line => logEntries.push(String(line)));
    mock.method(console, 'error', line => logEntries.push(String(line)));
    mock.method(http, 'createServer', handler => {
      handleRequest = handler;
      return { on() {}, listen: (_port, _host, ready) => ready() };
    });
    // Re-establish the default https mock used by other tests.
    mock.method(https, 'request', (options, onResponse) => {
      const chunks = [];
      return new Writable({
        write(chunk, _encoding, callback) {
          chunks.push(chunk);
          callback();
        },
        final(callback) {
          const rawBody = Buffer.concat(chunks);
          const body = JSON.parse(rawBody.toString('utf8'));
          forwarded.push({ ...options, body, byteLength: rawBody.length });
          const payload = { id: 'resp_test', output: [] };
          const response = Readable.from([JSON.stringify(payload)]);
          response.statusCode = 200;
          response.headers = { 'content-type': 'application/json' };
          queueMicrotask(() => onResponse(response));
          callback();
        },
      });
    });
  }
});

test('an upstream response after the client destroyed the request is discarded', async t => {
  const upstream = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  const upstreamResponse = new PassThrough();
  upstreamResponse.statusCode = 200;
  upstreamResponse.headers = { 'content-type': 'application/json' };
  let deliver;
  t.mock.method(https, 'request', (_options, onResponse) => {
    deliver = () => onResponse(upstreamResponse);
    return upstream;
  });
  t.after(() => {
    upstream.destroy();
    upstreamResponse.destroy();
  });
  const request = new PassThrough();
  Object.assign(request, { method: 'POST', url: '/v1/responses', headers: { ...clientHeaders } });
  const response = new PassThrough();
  response.headersSent = false;
  response.writeHead = status => {
    response.statusCode = status;
    response.headersSent = true;
  };
  response.resume();
  t.after(() => {
    request.destroy();
    response.destroy();
  });
  handleRequest(request, response);
  request.end(JSON.stringify({ model: 'gpt-6-astra', input: 'Hello' }));
  await once(upstream, 'finish');
  response.destroy();
  await new Promise(resolve => setImmediate(resolve));
  deliver();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(upstreamResponse.destroyed, true);
});

test('an Anthropic refusal without an OpenRouter key ends in a diagnostic, never 401', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 12 * 60 * 60 * 1000 });
  const { testKeyOverrides } = await import('../router/upstream.mjs');
  testKeyOverrides.openrouterApiKey = '';
  try {
    mockUpstreamSequence(t, [
      {
        status: 401,
        body: JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }),
      },
    ]);
    const result = await exchangeRaw(claudeRequest('Hello'), inClaudeSession('anthropic-no-fallback-key'));
    assert.equal(result.status, 200);
    assert.equal(result.headers['x-codex-router-diagnostic'], 'anthropic-request-refused');
    assert.match(
      parseSse(result.rawBody).find(event => event.type === 'response.output_item.done').item.content[0].text,
      /no OpenRouter key is configured/,
    );
  } finally {
    delete testKeyOverrides.openrouterApiKey;
  }
});

test('OpenRouter 401/402/403 become diagnostics, never 401 to Codex', async t => {
  for (const status of [401, 402, 403]) {
    mockUpstreamSequence(t, [{ status, body: JSON.stringify({ error: { code: status, message: 'refused' } }) }]);
    const result = await exchangeRaw(JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', input: 'Hello' }));
    assert.equal(result.status, 200);
    assert.equal(result.headers['x-codex-router-diagnostic'], 'openrouter-request-refused');
    assert.match(
      parseSse(result.rawBody).find(event => event.type === 'response.output_item.done').item.content[0].text,
      new RegExp('HTTP ' + status),
    );
  }
});

test('rate limits pass through with Retry-After, which Codex honours', async t => {
  mockUpstreamSequence(t, [
    {
      status: 429,
      headers: { 'retry-after': '7', 'x-custom': 'kept' },
      body: JSON.stringify({ error: { message: 'slow down' } }),
    },
  ]);
  const openrouter = await exchangeRaw(JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', input: 'Hello' }));
  assert.equal(openrouter.status, 429);
  assert.equal(openrouter.headers['retry-after'], '7');
  assert.equal(openrouter.headers['x-custom'], 'kept');
  mockUpstreamSequence(t, [
    {
      status: 429,
      headers: { 'retry-after': '9' },
      body: JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'slow' } }),
    },
  ]);
  const claude = await exchangeRaw(claudeRequest('Hello'), inClaudeSession('rate-limit-passthrough'));
  assert.equal(claude.status, 429);
  assert.equal(claude.headers['retry-after'], '9');
});

test('OpenRouter 404/400 without a key path stay diagnostics with the provider message', async t => {
  mockUpstreamSequence(t, [{ status: 404, body: JSON.stringify({ error: { code: 404, message: 'not found' } }) }]);
  const notFound = await exchangeRaw(JSON.stringify({ model: 'openrouter/vendor/model', input: 'Hello' }));
  assert.equal(notFound.headers['x-codex-router-diagnostic'], 'openrouter-request-refused');
  mockUpstreamSequence(t, [
    { status: 400, body: JSON.stringify({ error: { code: 400, message: 'bad' } }) },
    { status: 400, body: JSON.stringify({ error: { code: 400, message: 'bad' } }) },
  ]);
  const bad = await exchangeRaw(JSON.stringify({ model: 'openrouter/vendor/model', input: recoveryHistory }));
  assert.equal(bad.headers['x-codex-router-diagnostic'], 'openrouter-request-rejected');
});

test('a client that leaves before the first upstream answers cancels the search setup', async t => {
  const requests = [];
  let respondFirst;
  t.mock.method(https, 'request', (_options, onResponse) => {
    const index = requests.length;
    const outgoing = new Writable({
      autoDestroy: false,
      write(_chunk, _encoding, callback) {
        callback();
      },
      final(callback) {
        if (index === 0) {
          respondFirst = () => {
            const first = Readable.from([webSearchFirstResponse()]);
            first.statusCode = 200;
            first.headers = { 'content-type': 'text/event-stream' };
            onResponse(first);
          };
        }
        callback();
      },
    });
    requests.push(outgoing);
    return outgoing;
  });
  const request = new PassThrough();
  Object.assign(request, {
    method: 'POST',
    url: '/v1/responses',
    headers: { ...clientHeaders, 'session-id': 'early-leave' },
  });
  const response = new PassThrough();
  response.writeHead = () => {
    response.headersSent = true;
  };
  response.resume();
  t.after(() => {
    request.destroy();
    response.destroy();
    for (const r of requests) r.destroy();
  });
  handleRequest(request, response);
  request.end(searchRequest());
  while (requests.length < 1) await new Promise(resolve => setImmediate(resolve));
  response.destroy();
  await new Promise(resolve => setTimeout(resolve, 20));
  // The first upstream had not answered yet; answering now must not start a search.
  respondFirst();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(requests.length <= 2);
  if (requests.length === 2) assert.equal(requests[1].destroyed, true);
});

test('a client that leaves during a search cancels the pending continuation', async t => {
  const requests = [];
  let releaseSearch;
  t.mock.method(https, 'request', (_options, onResponse) => {
    const index = requests.length;
    const outgoing = new Writable({
      autoDestroy: false,
      write(_chunk, _encoding, callback) {
        callback();
      },
      final(callback) {
        if (index === 0) {
          const first = Readable.from([webSearchFirstResponse()]);
          first.statusCode = 200;
          first.headers = { 'content-type': 'text/event-stream' };
          queueMicrotask(() => onResponse(first));
        } else if (index === 1) {
          releaseSearch = () => {
            const result = Readable.from([webSearchResult(200).body]);
            result.statusCode = 200;
            result.headers = { 'content-type': 'application/json' };
            onResponse(result);
          };
        }
        callback();
      },
    });
    requests.push(outgoing);
    return outgoing;
  });
  const request = new PassThrough();
  Object.assign(request, {
    method: 'POST',
    url: '/v1/responses',
    headers: { ...clientHeaders, 'session-id': 'leave-before-continuation' },
  });
  const response = new PassThrough();
  response.writeHead = () => {
    response.headersSent = true;
  };
  response.resume();
  t.after(() => {
    request.destroy();
    response.destroy();
    for (const r of requests) r.destroy();
  });
  handleRequest(request, response);
  request.end(searchRequest());
  while (requests.length < 2) await new Promise(resolve => setImmediate(resolve));
  response.destroy();
  await new Promise(resolve => setTimeout(resolve, 10));
  releaseSearch();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(requests.length, 2, 'no continuation after the client left');
});

test('a continuation without a key ends the response instead of hanging', async t => {
  const { testKeyOverrides } = await import('../router/upstream.mjs');
  t.mock.method(https, 'request', (options, onResponse) => {
    const chunks = [];
    return new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk);
        callback();
      },
      final(callback) {
        const rawBody = Buffer.concat(chunks);
        const body = rawBody.length > 0 ? JSON.parse(rawBody.toString('utf8')) : null;
        forwarded.push({ ...options, body, byteLength: rawBody.length });
        // The first request carries the search step; flip the key before the continuation.
        if (forwarded.length > 0 && body && Array.isArray(body.input)) testKeyOverrides.openrouterApiKey = '';
        const isSearch = body && Array.isArray(body.plugins);
        const spec = isSearch
          ? webSearchResult(200)
          : { status: 200, contentType: 'text/event-stream', body: webSearchFirstResponse() };
        const response = Readable.from([spec.body]);
        response.statusCode = spec.status;
        response.headers = { 'content-type': spec.contentType || 'application/json' };
        queueMicrotask(() => onResponse(response));
        callback();
      },
    });
  });
  t.after(() => {
    delete testKeyOverrides.openrouterApiKey;
  });
  const result = await exchangeRaw(searchRequest(), { 'session-id': 'continuation-no-key' });
  assert.equal(result.status, 200);
  assert.ok(parseSse(result.rawBody).length > 0);
  delete testKeyOverrides.openrouterApiKey;
});

test('router lifecycle helpers report listen failures and shut down', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'], now: Date.now() });
  const logs = [];
  t.mock.method(console, 'error', line => logs.push(String(line)));
  t.mock.method(console, 'log', line => logs.push(String(line)));
  const { listenFailed, handleServerError, listenServer, registerSignalHandler, shutdown } =
    await import('../router/unified-router.mjs');
  const exitBefore = process.exitCode;
  const originalExit = process.exit;
  let exited = null;
  process.exit = code => {
    exited = code;
  };
  try {
    listenFailed(Object.assign(new Error('taken'), { code: 'EADDRINUSE' }));
    assert.equal(process.exitCode, 1);
    assert.match(logs.at(-1), /"event":"router\.listen_failed".*"errorCode":"EADDRINUSE"/);
    process.exitCode = exitBefore;
    assert.throws(() => handleServerError(Object.assign(new Error('other'), { syscall: 'other' })), /other/);
    handleServerError(Object.assign(new Error('taken'), { syscall: 'listen', code: 'EADDRINUSE' }));
    assert.match(logs.at(-1), /"event":"router\.listen_failed"/);
    process.exitCode = exitBefore;
    // A throwing listen is reported the same way.
    listenServer({
      listen() {
        const error = new Error('bad port');
        error.code = 'EINVAL';
        throw error;
      },
    });
    assert.match(logs.at(-1), /"event":"router\.listen_failed"/);
    process.exitCode = exitBefore;
    // A successful listen reports readiness.
    let readyCalled = false;
    listenServer({
      listen(_port, _host, ready) {
        readyCalled = true;
        ready();
      },
    });
    assert.equal(readyCalled, true);
    assert.match(logs.at(-1), /"event":"router\.ready"/);
    // Shutdown closes the server and exits.
    let closed = false;
    exited = null;
    shutdown('SIGTERM', {
      close(done) {
        closed = true;
        done();
      },
    });
    assert.equal(closed, true);
    assert.equal(exited, 0);
    assert.match(logs.at(-1), /"event":"router\.shutdown"/);
    // The delayed exits run on timers, not on the request path.
    exited = null;
    listenFailed(Object.assign(new Error('taken'), { code: 'EADDRINUSE' }));
    t.mock.timers.tick(1000);
    assert.equal(exited, 1);
    exited = null;
    shutdown('SIGINT', {
      close(done) {
        done();
      },
    });
    t.mock.timers.tick(5000);
    assert.equal(exited, 0);
    // An error without a code logs null, and the registered signal callback
    // reaches the same shutdown path without emitting a real process signal.
    const uncodedBefore = logs.length;
    listenFailed(new Error('unknown listen failure'));
    const uncoded = logs
      .slice(uncodedBefore)
      .map(line => JSON.parse(line))
      .find(entry => entry.event === 'router.listen_failed');
    assert.equal(uncoded.errorCode, null);
    process.exitCode = exitBefore;
    t.mock.timers.tick(1000);
    let signalClosed = false;
    let signalHandler;
    registerSignalHandler(
      'SIGINT',
      {
        on(signal, handler) {
          assert.equal(signal, 'SIGINT');
          signalHandler = handler;
        },
      },
      {
        close(done) {
          signalClosed = true;
          done();
        },
      },
    );
    exited = null;
    signalHandler();
    assert.equal(signalClosed, true);
    assert.equal(exited, 0);
    assert.ok(
      logs.some(line => {
        const entry = JSON.parse(line);
        return entry.event === 'router.shutdown' && entry.signal === 'SIGINT';
      }),
    );
  } finally {
    process.exit = originalExit;
    process.exitCode = exitBefore;
  }
});

test('openUpstream translates Claude requests, times out, and reports errors', async () => {
  const { openUpstream } = await import('../router/upstream.mjs');
  // Anthropic translation without betas.
  {
    const seen = {};
    const fakeProtocol = {
      request(options, onResponse) {
        seen.options = options;
        seen.headers = options.headers;
        queueMicrotask(() => onResponse({ statusCode: 200, headers: {} }));
        return {
          on() {},
          end(body) {
            seen.body = JSON.parse(body.toString());
          },
        };
      },
    };
    const target = {
      provider: 'anthropic',
      hostname: 'api.anthropic.com',
      path: '/v1/messages',
      protocol: fakeProtocol,
    };
    const body = Buffer.from(JSON.stringify({ model: 'claude-sonnet-5-5', input: 'Hello' }));
    await new Promise(resolve =>
      openUpstream({ target, headers: { 'content-type': 'application/json' }, body, onError: () => {} }, () =>
        resolve(),
      ),
    );
    assert.equal(seen.body.model, 'claude-sonnet-5-5');
    assert.equal(seen.headers['anthropic-beta'], undefined);
  }
  // An effort update adds the beta header.
  {
    const seen = {};
    const fakeProtocol = {
      request(options, onResponse) {
        seen.headers = options.headers;
        queueMicrotask(() => onResponse({ statusCode: 200, headers: {} }));
        return { on() {}, end() {} };
      },
    };
    const target = {
      provider: 'anthropic',
      hostname: 'api.anthropic.com',
      path: '/v1/messages',
      protocol: fakeProtocol,
    };
    const body = Buffer.from(
      JSON.stringify({
        model: 'claude-sonnet-5-5',
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'a' }] },
          { type: 'configuration_update', reasoning: { effort: 'high' } },
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'b' }] },
        ],
      }),
    );
    await new Promise(resolve =>
      openUpstream({ target, headers: { 'anthropic-beta': 'existing' }, body, onError: () => {} }, () => resolve()),
    );
    assert.match(seen.headers['anthropic-beta'] || '', /mid-conversation-output-config/);
    assert.match(seen.headers['anthropic-beta'] || '', /existing/);
  }
  // Timeout destroys the request.
  {
    let handlers = {};
    let destroyed = null;
    const fakeRequest = {
      on(event, handler) {
        handlers[event] = handler;
        return this;
      },
      end() {},
      destroy(error) {
        destroyed = error;
      },
    };
    const fakeProtocol = {
      request(_options, _onResponse) {
        return fakeRequest;
      },
    };
    const target = {
      provider: 'openrouter',
      hostname: 'openrouter.ai',
      path: '/api/v1/responses',
      protocol: fakeProtocol,
    };
    openUpstream({ target, headers: {}, body: Buffer.from('{}'), onError: () => {} }, () => {});
    handlers.timeout();
    assert.match(destroyed.message, /timed out/);
    let reported = null;
    const failing = {
      on(event, handler) {
        if (event === 'error') queueMicrotask(() => handler(new Error('net down')));
        return this;
      },
      end() {},
      destroy() {},
    };
    openUpstream(
      {
        target: { ...target, protocol: { request: () => failing } },
        headers: {},
        body: Buffer.from('{}'),
        onError: error => {
          reported = error;
        },
      },
      () => {},
    );
    await new Promise(resolve => setImmediate(resolve));
    assert.match(reported.message, /net down/);
  }
});

test('usageTap survives scanner faults without affecting the stream', async () => {
  const { usageTap } = await import('../router/upstream.mjs');
  const collect = tap =>
    new Promise((resolve, reject) => {
      const chunks = [];
      tap.on('data', chunk => chunks.push(chunk));
      tap.on('end', () => resolve(Buffer.concat(chunks).toString()));
      tap.on('error', reject);
    });
  // A fault during transform overflows the line but passes bytes through.
  {
    const tap = usageTap(() => {
      throw new Error('must not be called');
    });
    const original = String.prototype.indexOf;
    String.prototype.indexOf = function () {
      throw new Error('mock scanner fault');
    };
    try {
      tap.write(Buffer.from('data: partial'));
    } finally {
      String.prototype.indexOf = original;
    }
    tap.end(
      Buffer.from(
        'data: {"type":"response.completed","response":{"id":"r","status":"completed","usage":{"input_tokens":9}}}\n\n',
      ),
    );
    const body = await collect(tap);
    assert.match(body, /response\.completed/);
  }
  // A fault during flush never affects the response.
  {
    const tap = usageTap(() => {});
    tap.write(Buffer.from('data: hello\n\n'));
    const original = String.prototype.startsWith;
    String.prototype.startsWith = function () {
      throw new Error('mock flush fault');
    };
    try {
      tap.end();
    } finally {
      String.prototype.startsWith = original;
    }
    await collect(tap);
  }
});

test('work started after the client left is cancelled at once', async t => {
  const request = new PassThrough();
  Object.assign(request, {
    method: 'POST',
    url: '/v1/responses',
    headers: { ...clientHeaders, 'session-id': 'track-after-leave' },
  });
  const response = new PassThrough();
  response.writeHead = () => {
    response.headersSent = true;
  };
  response.resume();
  t.after(() => {
    request.destroy();
    response.destroy();
  });
  const requests = [];
  t.mock.method(https, 'request', (_options, onResponse) => {
    const index = requests.length;
    const outgoing = new Writable({
      autoDestroy: false,
      write(_chunk, _encoding, callback) {
        callback();
      },
      final(callback) {
        if (index === 0) {
          const first = Readable.from([webSearchFirstResponse()]);
          first.statusCode = 200;
          first.headers = { 'content-type': 'text/event-stream' };
          queueMicrotask(() => onResponse(first));
        } else if (index === 1) {
          // Destroy the downstream response synchronously while the search is created,
          // so tracking it sees the client already gone and cancels at once.
          response.destroy();
        }
        callback();
      },
    });
    requests.push(outgoing);
    return outgoing;
  });
  handleRequest(request, response);
  request.end(searchRequest());
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(requests.length >= 2);
  assert.equal(requests[1].destroyed, true);
});

test('a continuation started after the client left never reaches the upstream', async t => {
  const request = new PassThrough();
  Object.assign(request, {
    method: 'POST',
    url: '/v1/responses',
    headers: { ...clientHeaders, 'session-id': 'continuation-after-leave' },
  });
  const response = new PassThrough();
  response.writeHead = () => {
    response.headersSent = true;
  };
  response.resume();
  t.after(() => {
    request.destroy();
    response.destroy();
  });
  const requests = [];
  t.mock.method(https, 'request', (_options, onResponse) => {
    const index = requests.length;
    const outgoing = new Writable({
      autoDestroy: false,
      write(_chunk, _encoding, callback) {
        callback();
      },
      final(callback) {
        if (index === 0) {
          const first = Readable.from([webSearchFirstResponse()]);
          first.statusCode = 200;
          first.headers = { 'content-type': 'text/event-stream' };
          queueMicrotask(() => onResponse(first));
        } else if (index === 1) {
          const result = Readable.from([webSearchResult(200).body]);
          result.statusCode = 200;
          result.headers = { 'content-type': 'application/json' };
          queueMicrotask(() => onResponse(result));
        }
        callback();
      },
    });
    requests.push(outgoing);
    return outgoing;
  });
  // Saving the search results runs just before the continuation; leaving then
  // means the continuation sees the client gone and never reaches the upstream.
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (String(to).endsWith('web-search-results.json')) response.destroy();
    return rename(from, to);
  };
  syncBuiltinESMExports();
  try {
    handleRequest(request, response);
    request.end(searchRequest());
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(requests.length, 2, 'no continuation after the client left during the save');
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
  }
});

test('upstream responses without a status or SSE content use the safe fallbacks', async t => {
  let index = 0;
  t.mock.method(https, 'request', (_options, onResponse) => {
    const current = index;
    index += 1;
    return new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
      final(callback) {
        const response = Readable.from(['{}']);
        response.statusCode = current === 0 ? undefined : 200;
        response.headers = current === 0 ? { 'content-type': 'application/json' } : {};
        queueMicrotask(() => onResponse(response));
        callback();
      },
    });
  });

  const missingStatus = await exchangeRaw(JSON.stringify({ model: 'gpt-6-astra', input: 'Hello' }));
  assert.equal(missingStatus.status, 502);
  assert.equal(missingStatus.rawBody, '{}');
  const missingContentType = await exchangeRaw(JSON.stringify({ model: 'gpt-6-astra', input: 'Hello' }));
  assert.equal(missingContentType.status, 200);
  assert.equal(missingContentType.rawBody, '{}');
});

test('an upstream error after headers destroys the downstream response', async t => {
  const response = new PassThrough();
  response.writeHead = () => {
    response.headersSent = true;
  };
  response.resume();
  let errorHandler;
  let deliver;
  let upstreamResponse;
  t.mock.method(https, 'request', (_options, onResponse) => ({
    on(event, handler) {
      if (event === 'error') errorHandler = handler;
    },
    destroy() {},
    end() {
      deliver = () => {
        upstreamResponse = new PassThrough();
        upstreamResponse.statusCode = 200;
        upstreamResponse.headers = { 'content-type': 'application/json' };
        onResponse(upstreamResponse);
      };
    },
  }));
  const request = new PassThrough();
  Object.assign(request, { method: 'POST', url: '/v1/responses', headers: { ...clientHeaders } });
  const closed = once(response, 'close');
  handleRequest(request, response);
  request.end(JSON.stringify({ model: 'gpt-6-astra', input: 'Hello' }));
  await new Promise(resolve => setImmediate(resolve));
  deliver();
  errorHandler(new Error('failed after the headers'));
  await closed;
  upstreamResponse?.end();
  assert.equal(response.headersSent, true);
  assert.equal(response.destroyed, true);
});

test('an upstream end after the client leaves does not log a completed response', async t => {
  let upstreamResponse;
  let delivered;
  const response = new PassThrough();
  response.writeHead = status => {
    response.statusCode = status;
    response.headersSent = true;
  };
  response.resume();
  t.mock.method(https, 'request', (_options, onResponse) => {
    const outgoing = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
      final(callback) {
        upstreamResponse = new PassThrough();
        upstreamResponse.statusCode = 200;
        upstreamResponse.headers = { 'content-type': 'application/json' };
        delivered = true;
        queueMicrotask(() => onResponse(upstreamResponse));
        callback();
      },
    });
    return outgoing;
  });
  const request = new PassThrough();
  Object.assign(request, { method: 'POST', url: '/v1/responses', headers: { ...clientHeaders } });
  const logsBefore = parsedLogEntries().length;
  handleRequest(request, response);
  request.end(JSON.stringify({ model: 'gpt-6-astra', input: 'Hello' }));
  while (!delivered) await new Promise(resolve => setImmediate(resolve));
  const closed = once(response, 'close');
  response.destroy();
  await closed;
  upstreamResponse.emit('end');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(
    parsedLogEntries()
      .slice(logsBefore)
      .some(entry => entry.event === 'upstream.response_finished'),
    false,
  );
});

function mockClaudeSearchContinuation(t, continuation) {
  const requests = [];
  t.mock.method(https, 'request', (_options, onResponse) => {
    const current = requests.length;
    const outgoing = new Writable({
      autoDestroy: false,
      write(_chunk, _encoding, callback) {
        callback();
      },
      final(callback) {
        if (current === 0) {
          const first = Readable.from([
            claudeStream(
              [
                {
                  start: { type: 'tool_use', id: 'toolu_cover', name: 'web_search', input: {} },
                  deltas: [{ type: 'input_json_delta', partial_json: '{"query":"coverage edge"}' }],
                },
              ],
              { stopReason: 'tool_use' },
            ),
          ]);
          first.statusCode = 200;
          first.headers = { 'content-type': 'text/event-stream' };
          queueMicrotask(() => onResponse(first));
        } else if (current === 1) {
          const search = Readable.from([webSearchResult(200).body]);
          search.statusCode = 200;
          search.headers = { 'content-type': 'application/json' };
          queueMicrotask(() => onResponse(search));
        } else {
          continuation({ onResponse, outgoing });
        }
        callback();
      },
    });
    requests.push(outgoing);
    return outgoing;
  });
  return requests;
}

test('an Anthropic continuation refusal without an OpenRouter key ends in the no-key diagnostic', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 24 * 60 * 60 * 1000 });
  const { testKeyOverrides } = await import('../router/upstream.mjs');
  mockClaudeSearchContinuation(t, ({ onResponse }) => {
    testKeyOverrides.openrouterApiKey = '';
    const refused = Readable.from([
      JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }),
    ]);
    refused.statusCode = 401;
    refused.headers = { 'content-type': 'application/json' };
    queueMicrotask(() => onResponse(refused));
  });
  t.after(() => {
    delete testKeyOverrides.openrouterApiKey;
  });
  const result = await exchangeRaw(
    claudeRequest('How many contributors?', { tools: [{ type: 'web_search' }] }),
    inClaudeSession('continuation-no-openrouter-key'),
  );
  assert.match(result.rawBody, /no OpenRouter key is configured/);
  assert.equal(parseSse(result.rawBody).at(-1).type, 'response.completed');
});

test('an unexpected Anthropic continuation status names Anthropic in the diagnostic', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 24 * 60 * 60 * 1000 });
  mockClaudeSearchContinuation(t, ({ onResponse }) => {
    const rejected = Readable.from([
      JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'bad step shape' } }),
    ]);
    rejected.statusCode = 400;
    rejected.headers = { 'content-type': 'application/json' };
    queueMicrotask(() => onResponse(rejected));
  });
  const result = await exchangeRaw(claudeRequest('How many contributors?', { tools: [{ type: 'web_search' }] }), {
    ...inClaudeSession('continuation-anthropic-diagnostic'),
    'x-codex-router-fallback': 'none',
  });
  assert.match(result.rawBody, /Anthropic rejected the next step/);
  assert.equal(parseSse(result.rawBody).at(-1).type, 'response.completed');
});

test('a continuation request error fails the response so Codex retries', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 24 * 60 * 60 * 1000 });
  mockClaudeSearchContinuation(t, ({ outgoing }) => {
    queueMicrotask(() => outgoing.emit('error', new Error('continuation connection failed')));
  });
  const result = await exchangeRaw(claudeRequest('How many contributors?', { tools: [{ type: 'web_search' }] }), {
    ...inClaudeSession('continuation-request-error'),
    'x-codex-router-fallback': 'none',
  });
  const failed = parseSse(result.rawBody).at(-1);
  assert.equal(failed.type, 'response.failed');
  assert.equal(failed.response.error.code, 'server_error');
});

test('a continuation body that closes early fails the response so Codex retries', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 24 * 60 * 60 * 1000 });
  mockClaudeSearchContinuation(t, ({ onResponse }) => {
    const broken = new PassThrough();
    broken.statusCode = 500;
    broken.headers = { 'content-type': 'application/json' };
    queueMicrotask(() => {
      onResponse(broken);
      broken.write('{"error":');
      broken.destroy();
    });
  });
  const result = await exchangeRaw(claudeRequest('How many contributors?', { tools: [{ type: 'web_search' }] }), {
    ...inClaudeSession('continuation-body-closed'),
    'x-codex-router-fallback': 'none',
  });
  const failed = parseSse(result.rawBody).at(-1);
  assert.equal(failed.type, 'response.failed');
  assert.equal(failed.response.error.code, 'server_error');
});

test('a continuation without a status or content type falls back safely', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 24 * 60 * 60 * 1000 });
  for (const [status, headers, session] of [
    [undefined, { 'content-type': 'application/json' }, 'continuation-no-status'],
    [200, {}, 'continuation-no-content-type'],
  ]) {
    mockClaudeSearchContinuation(t, ({ onResponse }) => {
      const answer = Readable.from(['{"error":{"message":"not a stream"}}']);
      answer.statusCode = status;
      answer.headers = headers;
      queueMicrotask(() => onResponse(answer));
    });
    const result = await exchangeRaw(claudeRequest('How many contributors?', { tools: [{ type: 'web_search' }] }), {
      ...inClaudeSession(session),
      'x-codex-router-fallback': 'none',
    });
    assert.equal(parseSse(result.rawBody).at(-1).type, 'response.completed');
  }
});

// OpenAI's API as a route: OpenAI's models on OpenRouter run there while the
// router has OPENAI_API_KEY, for callers other than Codex.
const openaiApiRequest = (input = 'Judge.', extra = {}) =>
  JSON.stringify({ model: 'openrouter/openai/gpt-6-luna', input, ...extra });
async function withOpenaiKey(t) {
  const { testKeyOverrides } = await import('../router/upstream.mjs');
  testKeyOverrides.openaiApiKey = 'test-openai-key';
  t.after(() => {
    delete testKeyOverrides.openaiApiKey;
  });
  return testKeyOverrides;
}
const openaiCompleted = id => ({
  status: 200,
  contentType: 'text/event-stream',
  body: sse([
    {
      type: 'response.completed',
      response: {
        id,
        object: 'response',
        status: 'completed',
        model: 'gpt-6-luna',
        output: [],
        usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 200 }, output_tokens: 100 },
      },
    },
  ]),
});
// OpenRouter's public price list, which prices OpenAI's models as OpenAI does.
const openaiPriceList = {
  status: 200,
  body: JSON.stringify({
    data: [
      {
        id: 'openai/gpt-6-luna',
        pricing: { prompt: '0.0000001', completion: '0.0000005', input_cache_read: '0.00000001' },
      },
    ],
  }),
};
const openaiAnswered = id => ({ status: 200, body: JSON.stringify({ id, output: [] }) });

test("with OPENAI_API_KEY, an OpenAI model on OpenRouter runs on OpenAI's API for callers other than Codex", async t => {
  const before = await exchange('', {}, { method: 'GET', url: '/health' });
  assert.equal(before.body.openaiApi, false);
  await withOpenaiKey(t);
  mockUpstreamSequence(t, [
    openaiCompleted('resp_api'),
    openaiPriceList,
    openaiAnswered('resp_stored'),
    openaiAnswered('resp_codex'),
    openaiAnswered('resp_pinned'),
    openaiAnswered('resp_provider'),
  ]);
  const reported = await exchangeRaw(openaiApiRequest('Judge.', { stream: true, reasoning: { effort: 'none' } }), {
    'x-codex-router-report': 'provider',
    'x-codex-router-data-policy': 'deny',
    'user-agent': 'reader/1.0',
  });
  assert.equal(reported.status, 200);
  const [api, priceList] = forwarded.slice(-2);
  assert.equal(api.hostname, 'api.openai.com');
  assert.equal(api.path, '/v1/responses');
  assert.equal(api.headers.authorization, 'Bearer test-openai-key');
  assert.equal(api.headers['chatgpt-account-id'], undefined);
  assert.equal(api.headers['user-agent'], 'reader/1.0');
  assert.equal(api.body.model, 'gpt-6-luna');
  assert.deepEqual(api.body.reasoning, { effort: 'none' });
  // OpenAI's API stores nothing unless asked, and the deny policy adds no OpenRouter field there.
  assert.equal(api.body.store, false);
  assert.equal(api.body.provider, undefined);
  const final = parseSse(reported.rawBody).at(-1);
  assert.equal(final.response.provider, 'OpenAI');
  assert.equal(final.response.route, 'openai-api');
  // The final event carries OpenAI's price, read from OpenRouter's public list without a key.
  assert.equal(priceList.hostname, 'openrouter.ai');
  assert.equal(priceList.path, '/api/v1/models');
  assert.equal(priceList.method, 'GET');
  assert.equal(priceList.headers.authorization, undefined);
  // 800 uncached input tokens, 200 cached, and 100 output tokens.
  assert.equal(final.response.usage.cost, 0.000132);
  await exchange(openaiApiRequest('Keep it.', { store: true }));
  assert.equal(forwarded.at(-1).hostname, 'api.openai.com');
  assert.equal(forwarded.at(-1).body.store, true);
  // Codex's requests, pinned endpoints and OpenRouter's provider preferences stay on OpenRouter.
  for (const [body, headers] of [
    [openaiApiRequest(), { originator: 'codex_exec' }],
    [openaiApiRequest(), { 'x-codex-router-endpoints': 'openai' }],
    [openaiApiRequest('Judge.', { provider: { sort: 'price' } }), {}],
  ]) {
    assert.equal((await exchange(body, headers)).status, 200);
    assert.equal(forwarded.at(-1).hostname, 'openrouter.ai');
    assert.equal(forwarded.at(-1).body.model, 'openai/gpt-6-luna');
    assert.equal(forwarded.at(-1).headers.authorization, 'Bearer test-openrouter-key');
    assert.equal(forwarded.at(-1).body.store, undefined);
  }
  const health = await exchange('', {}, { method: 'GET', url: '/health' });
  assert.equal(health.body.openaiApi, true);
});

// GPT-5.6 and later write a prompt to the cache unless the request asks for
// explicit breakpoints and marks none, so `none` sends exactly that.
const noCaching = { 'x-codex-router-prompt-cache': 'none' };
const cacheMarked = value => /prompt_cache_breakpoint|cache_control/.test(JSON.stringify(value));

test('none turns off the OpenAI prompt cache on its own API', async t => {
  await withOpenaiKey(t);
  mockUpstreamSequence(t, [openaiAnswered('resp_uncached'), openaiAnswered('resp_instructions')]);
  await exchange(openaiApiRequest(), noCaching);
  const uncached = forwarded.at(-1);
  assert.equal(uncached.hostname, 'api.openai.com');
  assert.deepEqual(uncached.body.prompt_cache_options, { mode: 'explicit' });
  assert.equal(uncached.headers['x-codex-router-prompt-cache'], undefined);
  // `instructions` places Claude's breakpoint only.
  await exchange(openaiApiRequest('Judge.', { instructions: 'Shared rubric.' }), {
    'x-codex-router-prompt-cache': 'instructions',
  });
  assert.equal(forwarded.at(-1).body.prompt_cache_options, undefined);
});

test('none turns off the OpenAI prompt cache on OpenRouter', async t => {
  mockUpstreamSequence(t, [
    openaiAnswered('resp_keyless'),
    openaiAnswered('resp_versioned'),
    openaiAnswered('resp_other'),
  ]);
  for (const model of ['openrouter/openai/gpt-6-luna', 'openrouter/openai/gpt-5.6-mini:batch']) {
    await exchange(openaiApiRequest('Judge.', { model }), noCaching);
    assert.equal(forwarded.at(-1).hostname, 'openrouter.ai');
    assert.deepEqual(forwarded.at(-1).body.prompt_cache_options, { mode: 'explicit' }, model);
  }
  // Another vendor's model gets no OpenAI setting.
  await exchange(openaiApiRequest('Judge.', { model: 'openrouter/meta/muse-ember-1.1' }), noCaching);
  assert.equal(forwarded.at(-1).body.prompt_cache_options, undefined);
});

const cachedByCaller = [
  {
    type: 'message',
    role: 'developer',
    content: [
      { type: 'input_text', text: 'Rubric.', prompt_cache_breakpoint: { mode: 'explicit', ttl: '12h' } },
      { type: 'input_text', text: 'Scale.' },
    ],
  },
  { role: 'user', content: 'Judge.' },
  { type: 'function_call', call_id: 'read', name: 'read', arguments: '{}' },
  {
    type: 'function_call_output',
    call_id: 'read',
    output: [{ type: 'input_text', text: 'Read.', cache_control: { type: 'ephemeral' } }],
  },
];
const callerCaching = { prompt_cache_options: { mode: 'implicit', ttl: '12h' }, cache_control: { type: 'ephemeral' } };

test('none overrides OpenAI cache settings in the request', async t => {
  const keys = await withOpenaiKey(t);
  mockUpstreamSequence(t, [openaiAnswered('resp_own_api'), openaiAnswered('resp_own_openrouter')]);
  for (const hostname of ['api.openai.com', 'openrouter.ai']) {
    if (hostname === 'openrouter.ai') delete keys.openaiApiKey;
    await exchange(openaiApiRequest(cachedByCaller, callerCaching), noCaching);
    const { hostname: reached, body } = forwarded.at(-1);
    assert.equal(reached, hostname);
    assert.deepEqual(body.prompt_cache_options, { mode: 'explicit' });
    assert.ok(!cacheMarked(body), hostname);
    // Only the marks go: the text and the calls stay as they were.
    assert.deepEqual(body.input[0].content, [
      { type: 'input_text', text: 'Rubric.' },
      { type: 'input_text', text: 'Scale.' },
    ]);
    assert.equal(body.input[1].content, 'Judge.');
    assert.equal(body.input.at(-1).output[0].text, 'Read.');
  }
  // An item that is no object passes as it came, for the provider to refuse.
  const { adaptForUpstream } = await import('../router/adapt.mjs');
  const odd = { input: ['loose text', null] };
  adaptForUpstream(odd, 'openai-api', 'gpt-6-luna', null, { promptCache: 'none' });
  assert.deepEqual(odd.input, ['loose text', null]);
});

test('none leaves OpenAI models before GPT-5.6 alone', async t => {
  await withOpenaiKey(t);
  const models = ['gpt-5.5', 'gpt-5-mini', 'gpt-5-2025-08-07', 'gpt-4.1', 'gpt-4o', 'o3'];
  mockUpstreamSequence(
    t,
    models.flatMap(id => [openaiAnswered(`resp_plain_${id}`), openaiAnswered(`resp_none_${id}`)]),
  );
  for (const id of models) {
    const body = openaiApiRequest('Judge.', { model: `openrouter/openai/${id}` });
    await exchange(body);
    const plain = forwarded.at(-1).body;
    await exchange(body, noCaching);
    assert.deepEqual(forwarded.at(-1).body, plain, id);
    assert.equal(plain.prompt_cache_options, undefined);
  }
});

test('OpenAI cache settings pass unchanged without the header', async t => {
  const keys = await withOpenaiKey(t);
  mockUpstreamSequence(t, [openaiAnswered('resp_kept_api'), openaiAnswered('resp_kept_openrouter')]);
  for (const hostname of ['api.openai.com', 'openrouter.ai']) {
    if (hostname === 'openrouter.ai') delete keys.openaiApiKey;
    await exchange(openaiApiRequest(cachedByCaller, { prompt_cache_options: callerCaching.prompt_cache_options }));
    const { hostname: reached, body } = forwarded.at(-1);
    assert.equal(reached, hostname);
    assert.deepEqual(body.prompt_cache_options, callerCaching.prompt_cache_options);
    assert.deepEqual(body.input[0].content, cachedByCaller[0].content);
  }
});

test("a refusal on OpenAI's API that no retry fixes moves the request and its session to OpenRouter, and new sessions follow for an hour", async t => {
  await withOpenaiKey(t);
  const session = { 'session-id': 'openai-fallback', 'thread-id': 'openai-fallback' };
  mockUpstreamSequence(t, [
    {
      status: 429,
      body: JSON.stringify({
        error: { message: 'You exceeded your current quota.', type: 'insufficient_quota', code: 'insufficient_quota' },
      }),
    },
    openaiAnswered('resp_fallback'),
    openaiAnswered('resp_followed'),
    openaiAnswered('resp_stayed'),
  ]);
  const before = parsedLogEntries().length;
  const result = await exchange(
    openaiApiRequest([{ role: 'user', content: 'Go.' }, nativeReasoning, { role: 'user', content: 'Again.' }]),
    { ...session, ...noCaching },
  );
  assert.equal(result.status, 200);
  const [refused, fallback] = forwarded.slice(-2);
  assert.equal(refused.hostname, 'api.openai.com');
  assert.equal(fallback.hostname, 'openrouter.ai');
  assert.equal(fallback.body.model, 'openai/gpt-6-luna');
  assert.equal(fallback.headers.authorization, 'Bearer test-openrouter-key');
  // The request is shaped again from the caller's body, for OpenRouter.
  assert.equal(fallback.body.store, undefined);
  assert.deepEqual(fallback.body.prompt_cache_options, { mode: 'explicit' });
  const log = parsedLogEntries()
    .slice(before)
    .find(entry => entry.event === 'openai.refused');
  assert.equal(log.reason, 'insufficient_quota');
  assert.equal(log.fallback, true);
  assert.equal(
    JSON.parse(readFileSync(join(routerHome, 'openai-routes.json'), 'utf8'))['openai-fallback'].route,
    'openrouter',
  );
  await exchange(openaiApiRequest(), { 'session-id': 'openai-after-refusal' });
  assert.equal(forwarded.at(-1).hostname, 'openrouter.ai');
  // After the hour, the moved session still keeps its route.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 2 * 60 * 60 * 1000 });
  await exchange(openaiApiRequest(), session);
  assert.equal(forwarded.at(-1).hostname, 'openrouter.ai');
});

test("X-Codex-Router-Fallback: none keeps an OpenAI request on OpenAI's API, and without an OpenRouter key a refusal ends in 502", async t => {
  // The test before this one held new sessions on OpenRouter for an hour.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 4 * 60 * 60 * 1000 });
  const keys = await withOpenaiKey(t);
  mockUpstreamSequence(t, [
    {
      status: 401,
      body: JSON.stringify({
        error: { message: 'Incorrect API key provided.', type: 'invalid_request_error', code: 'invalid_api_key' },
      }),
    },
    openaiCompleted('resp_pinned'),
    {
      status: 403,
      body: JSON.stringify({
        error: { message: 'Project does not have access to the model.', type: 'invalid_request_error', code: null },
      }),
    },
    { status: 404, body: 'not json' },
    {
      status: 429,
      headers: { 'retry-after': '2' },
      body: JSON.stringify({
        error: { message: 'Rate limit reached.', type: 'requests', code: 'rate_limit_exceeded' },
      }),
    },
  ]);
  const pinned = { 'x-codex-router-fallback': 'none' };
  const before = parsedLogEntries().length;
  const count = forwarded.length;
  const refused = await exchange(openaiApiRequest(), { 'session-id': 'openai-pinned', ...pinned });
  assert.equal(refused.status, 502);
  assert.equal(refused.body.error.code, 'openai_refused');
  assert.equal(refused.body.error.reason, 'invalid_api_key');
  assert.match(refused.body.error.message, /X-Codex-Router-Fallback: none/);
  assert.equal(forwarded.length, count + 1);
  assert.equal(
    parsedLogEntries()
      .slice(before)
      .find(entry => entry.event === 'openai.refused').fallback,
    false,
  );
  // The refusal's hold does not move a request that asks to stay.
  await exchangeRaw(openaiApiRequest('Judge.', { stream: true }), pinned);
  assert.equal(forwarded.at(-1).hostname, 'api.openai.com');
  // A session already on OpenRouter cannot be pinned back, and nothing is sent.
  const moved = forwarded.length;
  const conflict = await exchange(openaiApiRequest(), { 'session-id': 'openai-fallback', ...pinned });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, 'route');
  assert.match(conflict.body.error.message, /OpenAI's API/);
  assert.equal(forwarded.length, moved);
  // Without an OpenRouter key, OpenAI's API answers during the hold, and nothing falls back.
  keys.openrouterApiKey = '';
  t.after(() => {
    delete keys.openrouterApiKey;
  });
  const access = await exchange(openaiApiRequest());
  assert.equal(forwarded.at(-1).hostname, 'api.openai.com');
  assert.equal(access.status, 502);
  assert.equal(access.body.error.reason, 'invalid_request_error');
  assert.match(access.body.error.message, /no OpenRouter key/);
  assert.equal((await exchange(openaiApiRequest())).body.error.reason, 'http_404');
  delete keys.openrouterApiKey;
  // Other rate limits pass through with their retry-after.
  const limited = await exchangeRaw(openaiApiRequest(), pinned);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers['retry-after'], '2');
});

test("a client that leaves while OpenAI's refusal is read gets nothing more, and nothing falls back", async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 8 * 60 * 60 * 1000 });
  await withOpenaiKey(t);
  const upstreamResponse = new PassThrough();
  upstreamResponse.statusCode = 401;
  upstreamResponse.headers = { 'content-type': 'application/json' };
  t.after(() => upstreamResponse.destroy());
  let requests = 0;
  t.mock.method(https, 'request', (_options, onResponse) => {
    requests += 1;
    return new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
      final(callback) {
        queueMicrotask(() => onResponse(upstreamResponse));
        callback();
      },
    });
  });
  const request = new PassThrough();
  Object.assign(request, { method: 'POST', url: '/v1/responses', headers: { ...clientHeaders } });
  const response = new PassThrough();
  response.headersSent = false;
  response.writeHead = () => {
    response.headersSent = true;
  };
  const before = parsedLogEntries().length;
  handleRequest(request, response);
  request.end(openaiApiRequest());
  const tick = () => new Promise(resolve => setImmediate(resolve));
  for (let ticks = 0; ticks < 100 && upstreamResponse.listenerCount('data') === 0; ticks += 1) await tick();
  assert.ok(upstreamResponse.listenerCount('data') > 0, 'the router reads the refusal');
  upstreamResponse.write('{"error":');
  const closed = once(response, 'close');
  response.destroy();
  await closed;
  upstreamResponse.end('{"code":"invalid_api_key"}}');
  const refusedLogged = () =>
    parsedLogEntries()
      .slice(before)
      .some(entry => entry.event === 'openai.refused');
  for (let ticks = 0; ticks < 100 && !refusedLogged(); ticks += 1) await tick();
  assert.ok(refusedLogged());
  await tick();
  assert.equal(requests, 1);
  assert.equal(response.headersSent, false);
});

test('an OpenAI session keeps the route it ran on, and a request that must stay on OpenRouter moves it there', async t => {
  // The tests before this one held new sessions on OpenRouter until nine hours on.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 10 * 60 * 60 * 1000 });
  const keys = await withOpenaiKey(t);
  mockUpstreamSequence(
    t,
    Array.from({ length: 9 }, (_, index) => openaiAnswered(`resp_kept_${index}`)),
  );
  const session = id => ({ 'session-id': id, 'thread-id': id });
  const hostOf = async (body, headers) => {
    assert.equal((await exchange(body, headers)).status, 200);
    return forwarded.at(-1).hostname;
  };
  // A session that Codex or OpenRouter's provider preferences started on OpenRouter stays there.
  for (const [id, body, headers] of [
    ['kept-codex', openaiApiRequest(), { originator: 'codex_exec' }],
    ['kept-provider', openaiApiRequest('Judge.', { provider: { sort: 'price' } }), {}],
  ]) {
    assert.equal(await hostOf(body, { ...session(id), ...headers }), 'openrouter.ai');
    assert.equal(await hostOf(openaiApiRequest(), session(id)), 'openrouter.ai');
  }
  // So does one that started before the key was added.
  delete keys.openaiApiKey;
  assert.equal(await hostOf(openaiApiRequest(), session('kept-keyless')), 'openrouter.ai');
  keys.openaiApiKey = 'test-openai-key';
  assert.equal(await hostOf(openaiApiRequest(), session('kept-keyless')), 'openrouter.ai');
  // A pinned request moves a session on OpenAI's API to OpenRouter, where it then stays.
  assert.equal(await hostOf(openaiApiRequest(), session('moved-by-pin')), 'api.openai.com');
  assert.equal(
    await hostOf(openaiApiRequest(), { ...session('moved-by-pin'), 'x-codex-router-endpoints': 'openai' }),
    'openrouter.ai',
  );
  assert.equal(await hostOf(openaiApiRequest(), session('moved-by-pin')), 'openrouter.ai');
  const routes = JSON.parse(readFileSync(join(routerHome, 'openai-routes.json'), 'utf8'));
  for (const id of ['kept-codex', 'kept-provider', 'kept-keyless', 'moved-by-pin'])
    assert.equal(routes[id].route, 'openrouter');
});

test('a request that fell back counts its recovery as the next attempt, and keeps both rejected captures', async t => {
  // The tests before this one held new sessions on OpenRouter until nine hours on.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 12 * 60 * 60 * 1000 });
  await withOpenaiKey(t);
  const rejection = message => ({ status: 400, body: JSON.stringify({ error: { message, code: 400 } }) });
  mockUpstreamSequence(t, [
    {
      status: 401,
      body: JSON.stringify({
        error: { message: 'Incorrect API key provided.', type: 'invalid_request_error', code: 'invalid_api_key' },
      }),
    },
    rejection('first rejection'),
    rejection('second rejection'),
  ]);
  const before = parsedLogEntries().length;
  const input = [...recoveryHistory, { type: 'function_call_output', call_id: 'call_lost', output: 'lost' }];
  const result = await exchangeRaw(openaiApiRequest(input));
  assert.equal(result.headers['x-codex-router-diagnostic'], 'openrouter-request-rejected');
  assert.deepEqual(
    forwarded.slice(-3).map(request => request.hostname),
    ['api.openai.com', 'openrouter.ai', 'openrouter.ai'],
  );
  const entries = parsedLogEntries().slice(before);
  const logged = event => entries.filter(entry => entry.event === event);
  assert.deepEqual(
    logged('request.forwarded').map(entry => entry.attempt),
    [1, 2, 3],
  );
  assert.deepEqual(
    logged('openrouter.recovery_attempt').map(entry => entry.attempt),
    [3],
  );
  const rejected = logged('openrouter.request_rejected');
  assert.deepEqual(
    rejected.map(entry => entry.attempt),
    [2, 3],
  );
  // Each rejection keeps its own capture.
  assert.deepEqual(
    rejected.map(
      entry =>
        JSON.parse(readFileSync(join(rejectedRequestDir, `${entry.capture}.response.json`), 'utf8')).error.message,
    ),
    ['first rejection', 'second rejection'],
  );
  // The request that fell back names its own history repairs, as a first attempt does.
  assert.equal(logged('request.forwarded')[1].historyRepairs?.changed, true);
});

// Every refusal, by the route it came from and the caller's choice, before the
// answer starts and after a router search, when it is already streaming.
const refusalBodies = {
  '400 plain': [400, { message: 'invalid request', code: 400 }],
  '400 overflow': [400, { message: 'prompt is too long', code: 'context_length_exceeded' }],
  '400 billing': [
    400,
    { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' },
  ],
  401: [401, { type: 'authentication_error', code: 'invalid_api_key', message: 'invalid key' }],
  402: [402, { message: 'insufficient credits', code: 402 }],
  403: [403, { type: 'permission_error', message: 'no access' }],
  404: [404, { type: 'not_found_error', message: 'no such model' }],
  '404 policy': [404, { message: 'No endpoints found matching your data policy', code: 404 }],
  413: [413, { type: 'request_too_large', message: 'too large' }],
  429: [429, { type: 'rate_limit_error', message: 'slow down' }],
  '429 spent': [
    429,
    {
      type: 'insufficient_quota',
      code: 'insufficient_quota',
      message: 'quota',
      details: { error_code: 'enforced_spend_limit_reached' },
    },
  ],
  '401 tokens': [
    401,
    { type: 'authentication_error', code: 'invalid_api_key', message: 'invalid key; the context window was not read' },
  ],
  '429 tokens': [429, { type: 'rate_limit_error', message: 'Too many tokens, please wait before trying again.' }],
  500: [500, { type: 'api_error', message: 'broken' }],
};
const refusalRoutes = {
  openai: { host: 'api.openai.com', model: 'openrouter/openai/gpt-6-luna' },
  claude: {
    host: 'api.anthropic.com',
    model: 'anthropic/claude-sonnet-5-5',
    search: () =>
      claudeStream(
        [
          {
            start: { type: 'tool_use', id: 'toolu_find', name: 'web_search', input: {} },
            deltas: [{ type: 'input_json_delta', partial_json: '{"query":"contributors"}' }],
          },
        ],
        { stopReason: 'tool_use' },
      ),
  },
  openrouter: { host: 'openrouter.ai', model: 'openrouter/vendor/model', search: () => webSearchFirstResponse() },
};
const refusalChoices = {
  default: {},
  stay: { headers: { 'x-codex-router-fallback': 'none' } },
  deny: { headers: { 'x-codex-router-data-policy': 'deny' } },
  'no OpenRouter key': { keyless: true },
};
// What the caller gets, and whether its session moved to OpenRouter.
async function refusalOutcome(t, keys, { route, refusal, choice, searched }) {
  const { host, model, search } = refusalRoutes[route];
  const [status, error] = refusalBodies[refusal];
  const { headers = {}, keyless = false } = refusalChoices[choice];
  const refused = {
    body: JSON.stringify({ type: 'error', error }),
    // The key goes missing as the refusal arrives, since a search needs it.
    get status() {
      if (keyless) keys.openrouterApiKey = '';
      return status;
    },
  };
  const answered = {
    status: 200,
    contentType: 'text/event-stream',
    body: sse([{ type: 'response.completed', response: { id: 'resp_fallback', status: 'completed', output: [] } }]),
  };
  mockUpstreamSequence(t, [
    ...(searched ? [{ status: 200, contentType: 'text/event-stream', body: search() }, webSearchResult(200)] : []),
    refused,
    answered,
  ]);
  const id = `refusal-${route}-${refusal}-${choice}-${searched}`;
  const before = { sent: forwarded.length, logged: parsedLogEntries().length };
  const result = await exchangeRaw(
    JSON.stringify({ model, stream: true, input: 'Go.', ...(searched ? { tools: [{ type: 'web_search' }] } : {}) }),
    { ...inClaudeSession(id), ...headers },
  );
  delete keys.openrouterApiKey;
  const sent = forwarded.slice(before.sent).map(request => request.hostname);
  assert.equal(sent[searched ? 2 : 0], host);
  const reason = parsedLogEntries()
    .slice(before.logged)
    .find(entry => /^(?:openai|anthropic)\.refused$/.test(entry.event))?.reason;
  const moved = ['claude-routes.json', 'openai-routes.json'].some(
    file =>
      fs.existsSync(join(routerHome, file)) &&
      JSON.parse(readFileSync(join(routerHome, file), 'utf8'))[id]?.route === 'openrouter',
  );
  const events = parseSse(result.rawBody);
  const said = events
    .flatMap(event => (event.item?.type === 'message' ? event.item.content : []))
    .map(part => /^\[router diagnostic\] (.*? (?:refused|rejected|used))/.exec(part.text)?.[1])
    .at(-1);
  const answer =
    events.length === 0
      ? `HTTP ${result.status}`
      : said
        ? `"${said}"`
        : (events.at(-1).response.error?.code ?? 'answered');
  return `${moved ? 'moved, ' : ''}${answer}${reason ? ` (${reason})` : ''}`;
}
// What each refusal gets: one answer for every choice, or one per choice
// in the order of refusalChoices. `moved` is a session now on OpenRouter.
const refusalAnswers = {
  openai: {
    '400 plain': 'HTTP 400',
    '400 overflow': 'HTTP 400',
    '400 billing': 'HTTP 400',
    401: [
      'moved, answered (invalid_api_key)',
      'HTTP 502 (invalid_api_key)',
      'moved, answered (invalid_api_key)',
      'HTTP 502 (invalid_api_key)',
    ],
    '401 tokens': [
      'moved, answered (invalid_api_key)',
      'HTTP 502 (invalid_api_key)',
      'moved, answered (invalid_api_key)',
      'HTTP 502 (invalid_api_key)',
    ],
    402: 'HTTP 402',
    403: [
      'moved, answered (permission_error)',
      'HTTP 502 (permission_error)',
      'moved, answered (permission_error)',
      'HTTP 502 (permission_error)',
    ],
    404: [
      'moved, answered (not_found_error)',
      'HTTP 502 (not_found_error)',
      'moved, answered (not_found_error)',
      'HTTP 502 (not_found_error)',
    ],
    '404 policy': [
      'moved, answered (http_404)',
      'HTTP 502 (http_404)',
      'moved, answered (http_404)',
      'HTTP 502 (http_404)',
    ],
    413: 'HTTP 413',
    429: 'HTTP 429',
    '429 spent': [
      'moved, answered (insufficient_quota)',
      'HTTP 502 (insufficient_quota)',
      'moved, answered (insufficient_quota)',
      'HTTP 502 (insufficient_quota)',
    ],
    '429 tokens': 'HTTP 429',
    500: 'HTTP 500',
  },
  claude: {
    '400 plain': '"Anthropic rejected"',
    '400 overflow': 'context_length_exceeded',
    '400 billing': [
      'moved, answered (billing)',
      'HTTP 502 (billing)',
      'moved, answered (billing)',
      '"Anthropic\'s API refused" (billing)',
    ],
    401: [
      'moved, answered (authentication_error)',
      'HTTP 502 (authentication_error)',
      'moved, answered (authentication_error)',
      '"Anthropic\'s API refused" (authentication_error)',
    ],
    '401 tokens': [
      'moved, answered (authentication_error)',
      'HTTP 502 (authentication_error)',
      'moved, answered (authentication_error)',
      '"Anthropic\'s API refused" (authentication_error)',
    ],
    402: [
      'moved, answered (http_402)',
      'HTTP 502 (http_402)',
      'moved, answered (http_402)',
      '"Anthropic\'s API refused" (http_402)',
    ],
    403: [
      'moved, answered (permission_error)',
      'HTTP 502 (permission_error)',
      'moved, answered (permission_error)',
      '"Anthropic\'s API refused" (permission_error)',
    ],
    404: [
      'moved, answered (not_found_error)',
      'HTTP 502 (not_found_error)',
      'moved, answered (not_found_error)',
      '"Anthropic\'s API refused" (not_found_error)',
    ],
    '404 policy': [
      'moved, answered (http_404)',
      'HTTP 502 (http_404)',
      'moved, answered (http_404)',
      '"Anthropic\'s API refused" (http_404)',
    ],
    413: 'context_length_exceeded',
    429: 'HTTP 429',
    '429 spent': [
      'moved, answered (enforced_spend_limit_reached)',
      'HTTP 502 (enforced_spend_limit_reached)',
      'moved, answered (enforced_spend_limit_reached)',
      '"Anthropic\'s API refused" (enforced_spend_limit_reached)',
    ],
    '429 tokens': 'HTTP 429',
    500: 'HTTP 500',
  },
  'claude after a search': {
    '400 plain': '"The web search ran, but Anthropic rejected"',
    '400 overflow': 'context_length_exceeded',
    '400 billing': [
      'moved, server_error (billing)',
      'anthropic_refused (billing)',
      'moved, server_error (billing)',
      '"Anthropic\'s API refused" (billing)',
    ],
    401: [
      'moved, server_error (authentication_error)',
      'anthropic_refused (authentication_error)',
      'moved, server_error (authentication_error)',
      '"Anthropic\'s API refused" (authentication_error)',
    ],
    '401 tokens': [
      'moved, server_error (authentication_error)',
      'anthropic_refused (authentication_error)',
      'moved, server_error (authentication_error)',
      '"Anthropic\'s API refused" (authentication_error)',
    ],
    402: [
      'moved, server_error (http_402)',
      'anthropic_refused (http_402)',
      'moved, server_error (http_402)',
      '"Anthropic\'s API refused" (http_402)',
    ],
    403: [
      'moved, server_error (permission_error)',
      'anthropic_refused (permission_error)',
      'moved, server_error (permission_error)',
      '"Anthropic\'s API refused" (permission_error)',
    ],
    404: [
      'moved, server_error (not_found_error)',
      'anthropic_refused (not_found_error)',
      'moved, server_error (not_found_error)',
      '"Anthropic\'s API refused" (not_found_error)',
    ],
    '404 policy': [
      'moved, server_error (http_404)',
      'anthropic_refused (http_404)',
      'moved, server_error (http_404)',
      '"Anthropic\'s API refused" (http_404)',
    ],
    413: 'context_length_exceeded',
    429: 'rate_limit_exceeded',
    '429 spent': [
      'moved, server_error (enforced_spend_limit_reached)',
      'anthropic_refused (enforced_spend_limit_reached)',
      'moved, server_error (enforced_spend_limit_reached)',
      '"Anthropic\'s API refused" (enforced_spend_limit_reached)',
    ],
    '429 tokens': 'rate_limit_exceeded',
    500: 'server_error',
  },
  openrouter: {
    '400 plain': '"OpenRouter rejected"',
    '400 overflow': 'context_length_exceeded',
    '400 billing': '"OpenRouter rejected"',
    401: '"OpenRouter refused"',
    '401 tokens': '"OpenRouter refused"',
    402: '"OpenRouter refused"',
    403: '"OpenRouter refused"',
    404: '"OpenRouter refused"',
    '404 policy': ['"OpenRouter refused"', '"OpenRouter refused"', '"This session used"'],
    413: 'context_length_exceeded',
    429: 'HTTP 429',
    '429 spent': 'HTTP 429',
    '429 tokens': 'HTTP 429',
    500: 'HTTP 500',
  },
  'openrouter after a search': {
    '400 plain': '"The web search ran, but OpenRouter rejected"',
    '400 overflow': 'context_length_exceeded',
    '400 billing': '"The web search ran, but OpenRouter rejected"',
    401: '"OpenRouter refused"',
    '401 tokens': '"OpenRouter refused"',
    402: '"OpenRouter refused"',
    403: '"OpenRouter refused"',
    404: '"OpenRouter refused"',
    '404 policy': ['"OpenRouter refused"', '"OpenRouter refused"', '"This session used"'],
    413: 'context_length_exceeded',
    429: 'rate_limit_exceeded',
    '429 spent': 'rate_limit_exceeded',
    '429 tokens': 'rate_limit_exceeded',
    500: 'server_error',
  },
};

test("each refusal gets its own answer, by route, moment and the caller's choice", async t => {
  // The tests before this one held new sessions on OpenRouter until 13 hours on.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 14 * 60 * 60 * 1000 });
  const keys = await withOpenaiKey(t);
  for (const [name, answers] of Object.entries(refusalAnswers)) {
    const [route, searched] = [name.split(' ')[0], name.endsWith('search')];
    // Without its key, no request reaches OpenRouter to be refused.
    const choices = Object.keys(refusalChoices).filter(
      choice => route !== 'openrouter' || !refusalChoices[choice].keyless,
    );
    const seen = {};
    for (const refusal of Object.keys(refusalBodies)) {
      const outcomes = [];
      for (const choice of choices) {
        // Past the hour that a refusal holds new sessions on OpenRouter.
        t.mock.timers.tick(2 * 60 * 60 * 1000);
        outcomes.push(await refusalOutcome(t, keys, { route, refusal, choice, searched }));
      }
      seen[refusal] = new Set(outcomes).size === 1 ? outcomes[0] : outcomes;
    }
    assert.deepEqual(seen, answers, name);
  }
});

test('a refusal of one model holds that model alone on OpenRouter, and a refusal of the account holds them all', async t => {
  // Past every hold the tests before this one left.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 100 * 24 * 60 * 60 * 1000 });
  await withOpenaiKey(t);
  const refusal = (status, type) => ({
    status,
    body: JSON.stringify({ error: { type, code: type, message: 'Refused.' } }),
  });
  for (const {
    name,
    api,
    models: [refused, other],
    account,
  } of [
    {
      name: 'anthropic',
      api: 'api.anthropic.com',
      models: ['anthropic/claude-haiku-5-5', 'anthropic/claude-sonnet-5-6'],
      account: 401,
    },
    {
      name: 'openai',
      api: 'api.openai.com',
      models: ['openrouter/openai/gpt-6.2-sol', 'openrouter/openai/gpt-6-luna'],
      account: 401,
    },
  ]) {
    let session = 0;
    const served = async (model, ...answers) => {
      const count = forwarded.length;
      const before = parsedLogEntries().length;
      mockUpstreamSequence(t, [...answers, { status: 200, body: JSON.stringify({ id: 'resp_held', output: [] }) }]);
      const id = `held-${name}-${++session}`;
      const result = await exchange(JSON.stringify({ model, input: 'Hello' }), { 'session-id': id, 'thread-id': id });
      assert.equal(result.status, 200);
      return {
        hosts: forwarded.slice(count).map(entry => entry.hostname),
        held: parsedLogEntries()
          .slice(before)
          .find(entry => entry.event === `${name}.refused`)?.held,
      };
    };
    for (const status of [404, 403]) {
      assert.deepEqual(await served(refused, refusal(status, 'refused')), {
        hosts: [api, 'openrouter.ai'],
        held: 'model',
      });
      assert.deepEqual(await served(refused), { hosts: ['openrouter.ai'], held: undefined });
      assert.deepEqual(
        await served(other),
        { hosts: [api], held: undefined },
        `${name} ${status}: another model keeps its own API`,
      );
      t.mock.timers.tick(61 * 60 * 1000);
      assert.deepEqual(await served(refused), { hosts: [api], held: undefined });
    }
    assert.deepEqual(await served(refused, refusal(account, 'refused')), {
      hosts: [api, 'openrouter.ai'],
      held: 'account',
    });
    assert.deepEqual(await served(other), { hosts: ['openrouter.ai'], held: undefined });
  }
});
