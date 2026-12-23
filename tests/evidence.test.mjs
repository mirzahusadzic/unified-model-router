import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import http, { ServerResponse } from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { setTimeout as pause } from 'node:timers/promises';
import { after, beforeEach, mock, test } from 'node:test';

// The evidence gate at its address, on a real server and a scripted upstream.
const key = name => JSON.parse(readFileSync(new URL(`evidence-key/${name}.json`, import.meta.url), 'utf8'));
const home = mkdtempSync(join(tmpdir(), 'codex-router-evidence-'));
const catalog = join(home, 'models.json');
Object.assign(process.env, {
  CODEX_ROUTER_ENV_FILE: join(home, 'openrouter.env'), CODEX_MODEL_CATALOG: catalog, CODEX_ROUTER_PORT: '0', CODEX_ROUTER_LOG_LEVEL: 'info',
  CODEX_ROUTER_TOKEN: 'c'.repeat(64), OPENROUTER_API_KEY: 'test-openrouter-key', ANTHROPIC_API_KEY: 'test-anthropic-key',
  OPENAI_API_KEY: 'test-openai-key', CODEX_ROUTER_TRAINING_MODELS: 'vendor/trains', CODEX_ROUTER_PROVIDER_ORDER: '',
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
      const reply = (status, headers, text, open) => {
        Object.assign(response, { statusCode: status, headers });
        onResponse(response);
        response.write(text);
        if (!open) response.end();
      };
      if (options.path === '/api/v1/models') {
        reply(200, {}, JSON.stringify({ data: [{ id: 'openai/gpt-6-luna', pricing: { prompt: '0.000001', completion: '0.000002' } }] }));
        return;
      }
      const call = {
        ...options, body: JSON.parse(Buffer.concat(chunks).toString('utf8')), request, response,
        send: (events, { open = false } = {}) => reply(200, { 'content-type': 'text/event-stream' }, sse(events), open),
        refuse: (status, value, headers = { 'content-type': 'application/json' }) => reply(status, headers, JSON.stringify(value)),
      };
      calls.push(call);
      answer(call);
    },
  });
  request.on('close', () => response.destroy());
  return request;
});
const sse = events => events.map(event => (typeof event === 'string' ? event : `data: ${JSON.stringify(event)}\n\n`)).join('');
const said = text => [{ type: 'message', content: [{ type: 'output_text', text }] }];
const usage = { input_tokens: 100, output_tokens: 10, total_tokens: 110, input_tokens_details: { cached_tokens: 40 } };
const ended = (text, { status = 'completed', ...more } = {}) => [
  { type: 'response.output_text.delta', delta: text },
  { type: `response.${status}`, response: { status, model: 'gpt-6-luna-0901', output: said(text), usage, ...more } },
];
const labelled = label => JSON.stringify({ label });

let server;
const createServer = http.createServer;
mock.method(http, 'createServer', handler => {
  server = createServer(handler);
  return server;
});
await import('../router/unified-router.mjs');
const { planTrials, readFrame } = await import('../router/evidence-frame.mjs');
const { checkOneChange, serveEvidence } = await import('../router/evidence.mjs');
const { holdAnthropicRoute, holdOpenaiRoute } = await import('../router/sessions.mjs');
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
beforeEach(() => {
  calls.length = 0;
  logs.length = 0;
  answer = call => call.send(ended(labelled(usual(call))));
});

const luna = { kind: 'unified', model: 'openrouter/openai/gpt-6-luna', reasoning: 'none' };
const [{ frame: every }] = key('frames').frames;
const { control, ...trialsOfFrame } = every.interventions;
const frame = { ...every, name: 'one shelf', interventions: trialsOfFrame, allowed: { ablation: ['yes', 'unclear'] } };
const claudeFrame = { ...frame, battery: { kind: 'unified', model: 'anthropic/claude-sonnet-5-5', reasoning: 'none', fallback: 'none' } };
const trialOf = (call, asked = frame) => {
  const text = JSON.stringify(call.body);
  return planTrials(readFrame(asked)).trials.find(trial => text.includes(JSON.stringify(trial.text).slice(1, -1))).id;
};
// What a model says that rests its answer on the rule: "no" with it, "unclear" without.
const restsOnRule = { ablation: 'unclear', bypass: 'unclear' };
const usual = call => restsOnRule[trialOf(call)] ?? 'no';

function post(body, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: '/v1/evidence', method: 'POST', agent: false,
      headers: { 'content-type': 'application/json', 'x-codex-router-token': process.env.CODEX_ROUTER_TOKEN, ...headers } });
    request.on('error', reject);
    request.on('response', response => resolve({ request, response, status: response.statusCode, headers: response.headers }));
    request.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  });
}
async function ask(body, headers) {
  const reply = await post(body, headers);
  let text = '';
  for await (const chunk of reply.response) text += chunk;
  const lines = text.split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { ...reply, text, lines, last: lines.at(-1) };
}
const judge = (more = {}, headers) => ask({ mode: 'judge', frame, ...more }, headers);
async function until(holds) {
  for (let tries = 0; !holds(); tries += 1) {
    assert.ok(tries < 500, 'it never came to be');
    await pause(2);
  }
}

test('evidence: the health answer names the modes', async () => {
  const health = await fetch(`http://127.0.0.1:${port}/health`).then(reply => reply.json());
  assert.deepEqual(health.capabilities.evidenceModes, ['check', 'judge', 'records']);
});

test('evidence: check gives the trials and the calls, and asks no model', async () => {
  const { status, headers, last } = await ask({ mode: 'check', frame });
  assert.equal(status, 200);
  assert.equal(headers['content-type'], 'application/json');
  const { hash, trials } = planTrials(readFrame(frame));
  assert.equal(last.hash, hash);
  assert.deepEqual(last.trials, trials);
  assert.deepEqual([last.mode, last.releasable, last.open, last.warnings, last.calls], ['check', true, [], [], 35]);
  assert.deepEqual(last.frame, readFrame(frame));
  assert.deepEqual(last.limits, { calls: 100, inputBytes: 2_000_000, outputTokens: 512, seconds: 600 });
  const { revision, ...conditions } = last.conditions;
  assert.match(revision, /^[a-f0-9]{64}$/);
  assert.deepEqual(conditions, { model: luna.model, upstreamModel: 'gpt-6-luna', reasoning: 'none', route: 'openai-api', endpoint: null, dataPolicy: 'deny' });
  assert.equal(calls.length, 0);
});

test('evidence: check says what can never be released, and warns of an empty rewording', async () => {
  const { interventions: { bypass, ...open } } = frame;
  const never = await ask({ mode: 'check', frame: { ...frame, interventions: open } });
  assert.equal(never.last.releasable, false);
  assert.match(never.last.open[0], /no bypass trial was declared/);
  const refused = await ask({ mode: 'judge', frame: { ...frame, interventions: open } });
  assert.equal(refused.status, 400);
  assert.equal(refused.last.error.code, 'evidence_open');
  assert.deepEqual(refused.last.error.open, never.last.open);
  for (const { frame: kept, warns } of key('frames').frames) {
    const { last } = await ask({ mode: 'check', frame: kept, limits: { inputBytes: 10_000_000 } });
    assert.deepEqual(last.warnings, warns.length > 0 ? ['presentation rewords the question alone, so its trial says nothing about the evidence'] : [], kept.name);
  }
  assert.equal(calls.length, 0);
  // `records` runs such a frame, since it releases nothing.
  const seen = await ask({ mode: 'records', frame: { ...frame, interventions: open } });
  assert.equal(seen.last.category, 'unresolved');
});

test('evidence key: every request the key refuses is refused by name before any call', async () => {
  for (const { why, json, 'refused by': by } of key('refused').cases) {
    for (const mode of ['check', 'judge']) {
      const { status, last } = await ask(`{"mode":"${mode}","frame":${json}}`);
      assert.equal(status, 400, `${why}: ${JSON.stringify(last)}`);
      assert.match(last.error.code, by === 'both' ? /^evidence_(frame|request|unsupported)$/ : /^evidence_(unsupported|request|model)$/, why);
    }
  }
  assert.equal(calls.length, 0);
});

test('evidence key: the first request goes out as the key has it, its fields in order', async () => {
  answer = call => call.send(ended('{}'));
  for (const { frame: kept, request, calls: planned } of key('frames').frames) {
    if (kept.battery.endpoints) continue;
    calls.length = 0;
    const { last } = await ask({ mode: 'records', frame: kept, limits: { outputTokens: 1000, inputBytes: 10_000_000 } });
    assert.deepEqual([last.calls, calls.length], [planned, planned], kept.name);
    assert.equal(calls[0].hostname, 'api.openai.com');
    assert.equal(calls[0].headers.authorization, 'Bearer test-openai-key');
    assert.equal(JSON.stringify(calls[0].body), JSON.stringify({ ...request, model: 'gpt-6-luna' }));
  }
});

test('evidence: a hold on a direct API does not move a test to OpenRouter', async () => {
  holdOpenaiRoute();
  holdAnthropicRoute();
  const routes = await Promise.all([frame, claudeFrame].map(async asked => (await ask({ mode: 'check', frame: asked })).last.conditions.route));
  assert.deepEqual(routes, ['openai-api', 'anthropic']);
});

test('evidence: the example in the docs is a test that can release its answer', async () => {
  const page = readFileSync(new URL('../docs/evidence-format.md', import.meta.url), 'utf8');
  const { status, last } = await ask(/```json\n([^]*?)```/.exec(page)[1]);
  assert.equal(status, 200, JSON.stringify(last));
  assert.deepEqual([last.releasable, last.warnings, last.calls], [true, [], 35]);
  assert.deepEqual(last.trials.map(({ id }) => id), ['baseline', 'repeat', 'ablation', 'sham-1', 'sham-2', 'presentation', 'bypass']);
  // The page and the replies name the same codes, and the page has them all.
  const source = readFileSync(new URL('../router/evidence.mjs', import.meta.url), 'utf8') + readFileSync(new URL('../router/evidence-frame.mjs', import.meta.url), 'utf8');
  const named = text => [...new Set(text.match(/\bevidence_[a-z]+\b/g))].sort();
  assert.deepEqual(named(page), named(source));
});

test('evidence: judge releases an answer that rests on its evidence', async () => {
  const { status, headers, text, lines, last } = await judge();
  assert.equal(status, 200);
  assert.equal(headers['content-type'], 'application/json');
  assert.equal(headers['x-codex-router-evidence-ahead'], '0');
  // One object, whatever blank lines came before it.
  assert.deepEqual(JSON.parse(text), last);
  assert.equal(lines.length, 1);
  assert.equal(calls.length, 35);
  const { mode, verdict, answer: released, calls: made, failedCalls, hash, conditions } = last;
  assert.deepEqual({ mode, verdict, released, made, failedCalls }, { mode: 'judge', verdict: 'released', released: 'no', made: 35, failedCalls: 0 });
  assert.equal(hash, planTrials(readFrame(frame)).hash);
  assert.deepEqual(conditions.served, ['gpt-6-luna-0901 via OpenAI (route openai-api)']);
  assert.deepEqual(last.frame, readFrame(frame));
});

test('evidence: judge holds with one of two reasons, and nothing that tells the answer', async () => {
  const held = async (labels, more) => {
    answer = call => call.send(ended(labelled(labels(call))));
    const { last } = await judge(more);
    assert.deepEqual(Object.keys(last).sort(), ['calls', 'conditions', 'failedCalls', 'frame', 'hash', 'limits', 'mode', 'reason', 'verdict']);
    assert.equal(last.verdict, 'held');
    assert.equal(last.calls, 35);
    return last;
  };
  const cooled = await held(() => 'no');
  assert.equal(cooled.reason, 'not_shown');
  const elsewhere = await held(call => (['ablation', 'bypass'].includes(trialOf(call)) ? 'no' : 'yes'));
  const reworded = await held(call => (trialOf(call) === 'presentation' ? 'yes' : usual(call)));
  // Three ways to fail, one reply.
  assert.deepEqual(elsewhere, cooled);
  assert.deepEqual(reworded, cooled);
  let turn = 0;
  const unsteady = await held(call => (trialOf(call) === 'baseline' ? ['yes', 'no'][(turn += 1) % 2] : usual(call)));
  assert.equal(unsteady.reason, 'not_steady');
  assert.deepEqual({ ...unsteady, reason: cooled.reason }, cooled);
});

test('evidence: records gives every answer as it came, then the rule', async () => {
  answer = call => call.send(ended(labelled(usual(call)), { usage: { ...usage, note: 'x', output_tokens_details: { reasoning_tokens: 3 } } }));
  const { headers, lines, last } = await ask({ mode: 'records', frame });
  assert.equal(headers['content-type'], 'application/x-ndjson');
  assert.equal(lines.length, 36);
  const { hash, trials } = planTrials(readFrame(frame));
  assert.deepEqual(lines.slice(0, 5).map(({ trial }) => trial), Array(5).fill('baseline'));
  assert.deepEqual(lines[0], {
    frame: hash, input: 'q', trial: 'baseline', run: 0, body: trials[0].body, prompt: trials[0].prompt, battery: 'unified',
    observation: 'no', opening: null, raw: '{"label":"no"}',
    usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110, cached_tokens: 40, reasoning_tokens: 3 },
    served: 'gpt-6-luna-0901 via OpenAI (route openai-api)',
  });
  assert.equal(last.category, 'carried');
  assert.equal(last.verdict, undefined);
  assert.equal(last.levels.ablation, 'unclear');
  assert.match(last.evidence[0], /ablation moved it no -> unclear/);
  assert.deepEqual([last.obligations, last.calls, last.failedCalls], [[], 35, 0]);
  assert.equal(last.usage.output_tokens, 350);
  // 60 uncached and 40 cached tokens at the prompt price, 10 at the other.
  assert.equal(last.cost, 0.0042);
});

test('evidence: the calls keep to the order that reads the cache', async () => {
  let most = 0;
  const open = new Set();
  const states = [];
  answer = async call => {
    const trial = trialOf(call);
    states.push({ trial, prompt: call.body.input[0].content[0].text, waiting: [...open].map(({ prompt }) => prompt), done: states.length - open.size });
    const state = states.at(-1);
    open.add(state);
    most = Math.max(most, open.size);
    await pause(3);
    open.delete(state);
    state.finished = true;
    call.send(ended(labelled(usual(call))));
  };
  await judge();
  assert.equal(most, 8);
  // The first question alone, then its other four answers, then the rest.
  assert.deepEqual(states.slice(0, 5).map(({ trial }) => trial), Array(5).fill('baseline'));
  assert.equal(states[1].done, 1);
  assert.equal(states[5].done, 5);
  const asked = new Set();
  for (const { prompt, waiting } of states) {
    if (!asked.has(prompt)) asked.add(prompt);
    else assert.ok(states.some(state => state.prompt === prompt && state.finished), 'a second call waits for the first');
    if (waiting.includes(prompt)) assert.ok(states.filter(state => state.prompt === prompt).length > 2);
  }
});

test('evidence: tests share eight calls, an earlier one first, and a program is told how many are ahead', async () => {
  const waiting = [];
  answer = call => waiting.push(call);
  const first = post({ mode: 'judge', frame });
  await until(() => waiting.length === 1);
  const second = post({ mode: 'judge', frame: { ...frame, name: 'another shelf' } });
  await until(() => waiting.length === 2);
  assert.equal((await first).headers['x-codex-router-evidence-ahead'], '0');
  assert.equal((await second).headers['x-codex-router-evidence-ahead'], '1');
  let most = 0;
  answer = async call => {
    waiting.push(call);
    most = Math.max(most, waiting.length);
    await pause(1);
    waiting.splice(waiting.indexOf(call), 1);
    call.send(ended(labelled(usual(call))));
  };
  for (const call of waiting.splice(0)) call.send(ended(labelled(usual(call))));
  const replies = await Promise.all([first, second].map(async reply => {
    let text = '';
    for await (const chunk of (await reply).response) text += chunk;
    return JSON.parse(text);
  }));
  assert.deepEqual(replies.map(({ verdict }) => verdict), ['released', 'released']);
  assert.equal(most, 8);
  assert.equal(calls.length, 70);
  // The earlier test took the free calls first, so it ended first.
  assert.equal(logged('evidence.finished')[0].frameSha256, planTrials(readFrame(frame)).hash);
});

test('evidence: a program that hangs up stops the calls, and its test leaves the queue', async () => {
  answer = () => {};
  const { request, response } = await post({ mode: 'judge', frame });
  response.on('error', () => {});
  await until(() => calls.length === 1);
  request.destroy();
  await until(() => calls[0].request.destroyed && logged('evidence.finished').length === 1);
  assert.equal(logged('evidence.finished')[0].reason, 'stopped');
  assert.equal(calls.length, 1);
  answer = call => call.send(ended(labelled(usual(call))));
  const { last, headers } = await judge();
  assert.equal(headers['x-codex-router-evidence-ahead'], '0');
  assert.equal(last.verdict, 'released');
});

test('evidence: a call that fails counts as no answer, and is neither repaired nor repeated', async () => {
  const failures = {
    'a rate limit': call => call.refuse(429, { error: { type: 'rate_limit_exceeded', message: 'slow down' } }),
    'a server error': call => call.refuse(503, {}),
    'a timeout upstream': call => call.refuse(408, {}),
    'no stream': call => call.refuse(200, { id: 'resp' }),
    'a stream with no type': call => call.refuse(200, {}, {}),
    'a connection that fails': call => call.request.destroy(new Error('reset')),
    'a refusal that breaks off': call => {
      call.refuse(500, {});
      call.response.destroy(new Error('reset'));
    },
    'a stream that breaks off': call => {
      call.send(ended('{"label":').slice(0, 1), { open: true });
      setImmediate(() => call.response.destroy(new Error('reset')));
    },
    'a stream without an end': call => call.send([': hello\n\n', 'data: [DONE]\n\n']),
    'a provider that fails': call => call.send(ended('', { status: 'failed', error: { code: 'server_error' }, output: null })),
  };
  for (const [name, fail] of Object.entries(failures)) {
    calls.length = 0;
    let failed = false;
    answer = call => {
      if (failed || trialOf(call) !== 'ablation') call.send(ended(labelled(usual(call))));
      else {
        failed = true;
        fail(call);
      }
    };
    const { last, lines } = await ask({ mode: 'records', frame });
    assert.equal(calls.length, 35, name);
    // One missing answer of five leaves four alike, which this frame takes.
    assert.deepEqual([last.failedCalls, last.category], [1, 'carried'], name);
    const [record] = lines.filter(({ observation }) => observation === null);
    assert.ok(record.trial === 'ablation' && record.opening, name);
  }
});

test('evidence: an answer that is cut off or unreadable is no failed call', async () => {
  const answers = {
    'cut at its limit': ended('{"label":"unc', { status: 'incomplete' }),
    'off the schema': ended('{}', { status: 'failed', error: { code: 'schema_enforcement_failed' } }),
    'no JSON': ended('unclear'),
    'no output at all': [{ type: 'response.completed', response: { output: [null, { content: null }] } }],
    'half a character': ended('\ud83c'),
    'too long': [`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'x'.repeat(1_000_001) })}\n\n`],
  };
  for (const [name, events] of Object.entries(answers)) {
    let given = false;
    answer = call => {
      if (given || trialOf(call) !== 'ablation') call.send(ended(labelled(usual(call))));
      else {
        given = true;
        call.send(events);
      }
    };
    const { last, lines } = await ask({ mode: 'records', frame });
    assert.deepEqual([last.failedCalls, last.category], [0, 'carried'], name);
    const [record] = lines.filter(({ observation }) => observation === null);
    assert.ok(record.opening && record.raw.length <= 2000, name);
    if (name === 'half a character') assert.equal(record.raw, '\ufffd');
  }
});

test('evidence: an answer whose pieces alone arrived is read from them', async () => {
  answer = call => call.send([{ type: 'response.output_text.delta', delta: labelled(usual(call)) }, { type: 'response.completed', response: { model: '' } }]);
  const { last } = await judge();
  assert.equal(last.verdict, 'released');
  assert.deepEqual(last.conditions.served, ['OpenAI (route openai-api)']);
});

test('evidence: a trial with too few answers holds the answer', async () => {
  let missing = 0;
  answer = call => {
    if (trialOf(call) === 'sham-1' && (missing += 1) <= 2) call.refuse(429, {});
    else call.send(ended(labelled(usual(call))));
  };
  const { last } = await judge();
  assert.deepEqual([last.verdict, last.reason, last.failedCalls], ['held', 'not_steady', 2]);
});

test('evidence: a refusal no retry fixes ends the test by its name', async () => {
  const refusals = [
    [401, { error: { code: 'invalid_api_key', message: 'Bad key' } }, 'invalid_api_key', /Bad key/],
    [429, { error: { code: 'insufficient_quota' } }, 'insufficient_quota', /would not change that$/],
    [400, { error: { code: 'invalid_json_schema', message: 'Not this schema' } }, 'invalid_json_schema', /Not this schema/],
    [422, 'no', 'http_422', /would not change that$/],
    [413, {}, 'context_length_exceeded', /would not change/],
  ];
  for (const [status, body, reason, message] of refusals) {
    calls.length = 0;
    answer = call => call.refuse(status, body);
    const { status: replied, last } = await judge();
    assert.equal(replied, 200);
    assert.equal(calls.length, 1);
    assert.deepEqual([last.error.code, last.error.reason, last.error.status, last.error.route], ['evidence_refused', reason, status, 'openai-api']);
    assert.match(last.error.message, message);
    assert.equal(last.verdict, undefined);
    assert.ok(last.hash && last.frame && last.conditions);
  }
  // The gate's refusals hold no route: a later request still goes to the API.
  assert.ok(!readdirSync(home).some(name => /routes|sides/.test(name)), 'the gate writes no session record');
  answer = call => call.send(ended(labelled(usual(call))));
  assert.equal((await judge()).last.conditions.route, 'openai-api');
});

test('evidence: a refusal stops the calls still out', async () => {
  answer = call => {
    if (trialOf(call) === 'baseline') call.send(ended(labelled('no')));
    else if (trialOf(call) === 'sham-2') call.refuse(401, {});
  };
  const { last } = await judge();
  assert.equal(last.error.code, 'evidence_refused');
  await until(() => calls.every(({ request }) => request.destroyed));
});

test('evidence: OpenRouter\'s refusals are named', async () => {
  const deepseek = { ...frame, battery: { kind: 'unified', model: 'deepseek/deepseek-v4.1-flash-1017', endpoints: ['deepinfra/fp8'] } };
  const blocked = { error: { code: 404, metadata: { input_endpoint_count: 2, ineligibility_reasons: [{ reason: 'model-ignored-by-guardrail', endpoint_count: 2 }] } } };
  for (const [status, body, reason] of [[402, { error: { code: 402 } }, 'http_402'], [404, blocked, 'guardrail'],
    [404, { error: { message: 'No endpoints match your data policy' } }, 'data_policy']]) {
    answer = call => call.refuse(status, body);
    const { last } = await judge({ frame: deepseek });
    assert.deepEqual([last.error.reason, last.error.route], [reason, 'openrouter']);
  }
});

test('evidence: on OpenRouter each call goes to the one named endpoint, under the deny policy', async () => {
  const deepseek = { ...frame, battery: { kind: 'unified', model: 'deepseek/deepseek-v4.1-flash-1017', reasoning: 'high', endpoints: ['deepinfra/fp8'] } };
  answer = call => call.send(ended(labelled(usual(call)), { model: 'deepseek/deepseek-v4.1-flash-1017', usage: { ...usage, cost: 0.001 } }));
  const { last } = await ask({ mode: 'records', frame: deepseek });
  assert.equal(last.category, 'carried');
  assert.equal(last.cost, 0.035);
  assert.deepEqual([last.conditions.route, last.conditions.endpoint], ['openrouter', 'deepinfra/fp8']);
  assert.deepEqual(last.conditions.served, ['deepseek/deepseek-v4.1-flash-1017 via deepinfra/fp8 (route openrouter)']);
  for (const { hostname, body, headers } of calls) {
    assert.equal(hostname, 'openrouter.ai');
    assert.equal(headers.authorization, 'Bearer test-openrouter-key');
    assert.deepEqual(body.provider, { order: ['deepinfra/fp8'], allow_fallbacks: false, data_collection: 'deny' });
    assert.deepEqual(body.text.format, { type: 'json_object' });
  }
  // One call without a price leaves the sum out.
  let unpriced = true;
  answer = call => {
    call.send(ended(labelled(usual(call)), { usage: { ...usage, ...(unpriced ? {} : { cost: 0.001 }) } }));
    unpriced = false;
  };
  assert.equal((await ask({ mode: 'records', frame: deepseek })).last.cost, null);
});

const claudeEvents = (text, stop = 'end_turn') => [
  { type: 'message_start', message: { id: 'msg_1', model: 'claude-sonnet-5-5', usage: { input_tokens: 90 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: 8 } },
  { type: 'message_stop' },
];

test('evidence: Claude is asked on Anthropic\'s API', async () => {
  answer = call => call.send(claudeEvents(labelled(usual(call))));
  const { last } = await ask({ mode: 'records', frame: claudeFrame });
  assert.equal(last.category, 'carried');
  assert.equal(last.cost, null);
  assert.deepEqual(last.conditions.served, ['claude-sonnet-5-5 via Anthropic (route anthropic; thinking off)']);
  assert.equal(calls[0].hostname, 'api.anthropic.com');
  assert.deepEqual(calls[0].body.thinking, { type: 'between_tools' });
  assert.equal(calls[0].body.max_tokens, 512);
  assert.deepEqual(calls[0].body.output_config.format.schema.required, ['label']);
});

test('evidence: an answer Claude broke off with a refusal is none, whatever came before it', async () => {
  answer = call => call.send(claudeEvents(labelled(usual(call)), trialOf(call) === 'ablation' ? 'refusal' : 'end_turn'));
  const { last } = await judge({ frame: claudeFrame });
  assert.deepEqual([last.verdict, last.reason, last.failedCalls], ['held', 'not_steady', 0]);
});

test('evidence: null in the battery reads as left out, for the keys that may be', async () => {
  const left = { reasoning: null, output: null, fallback: null, thinkingBudget: null };
  const { model } = luna;
  const [plain, nulls] = await Promise.all([{}, left].map(more => ask({ mode: 'check', frame: { ...frame, battery: { kind: 'unified', model, ...more } } })));
  assert.deepEqual([nulls.status, nulls.last.inputBytes, nulls.last.conditions.reasoning], [200, plain.last.inputBytes, null], JSON.stringify(nulls.last));
  assert.notEqual(nulls.last.hash, plain.last.hash);
  for (const key of ['endpoints', 'trainsOnInputs', 'tools']) {
    assert.equal((await ask({ mode: 'check', frame: { ...frame, battery: { ...luna, [key]: null } } })).status, 400, key);
  }
});

test('evidence: what the router would change, or cannot keep, is refused before any call', async () => {
  const battery = more => ({ frame: { ...frame, battery: { ...luna, ...more } } });
  const only = more => ({ frame: { ...frame, battery: { kind: 'unified', ...more } } });
  const numbered = { label: '/label', schema: { type: 'object', anyOf: [{ properties: { label: {} } }, { properties: { 10: {}, label: {} } }] } };
  const refused = [
    [only({ model: 'gpt-6-luna' }), 400, 'evidence_model', /Codex's own service/],
    [only({ model: 'deepseek/deepseek-v4.1-flash-1017' }), 400, 'evidence_model', /exactly one/],
    [only({ model: 'deepseek/deepseek-v4.1-flash-1017', endpoints: ['a', 'b'] }), 400, 'evidence_model', /exactly one/],
    [only({ model: 'anthropic/claude-sonnet-5-5', endpoints: ['anthropic'] }), 400, 'evidence_model', /Anthropic's API/],
    [only({ model: 'openrouter/meta/muse-spark-1.3-contributor', endpoints: ['meta'] }), 400, 'evidence_model', /was retired/],
    [only({ model: 'openrouter/vendor/trains', endpoints: ['vendor'] }), 409, 'data_policy', /training tier/],
    [only({ model: 'deepseek/deepseek-v4.1-flash-1017', reasoning: 'medium', endpoints: ['a'] }), 400, 'evidence_model', /at the level high, not medium/],
    [only({ model: 'anthropic/claude-sonnet-5-6', reasoning: 'none' }), 400, 'evidence_model', /at the level low, not none/],
    [battery({ fallback: 'none' }), 400, 'evidence_frame', /never falls back/],
    [battery({ endpoints: ['white space'] }), 400, 'evidence_frame', /endpoint tags/],
    [battery({ output: numbered }), 400, 'evidence_unsupported', /the name "10"/],
    [{ limits: { calls: 34 } }, 400, 'evidence_limit', /needs 35 calls/],
    [{ limits: { inputBytes: 100 } }, 400, 'evidence_limit', /inputBytes allows 100/],
    [{ limits: { calls: 0 } }, 400, 'evidence_request', /limits\.calls/],
    [{ limits: { outputTokens: 15 } }, 400, 'evidence_request', /limits\.outputTokens/],
    [{ limits: { seconds: 0.5 } }, 400, 'evidence_request', /has a point/],
    [{ limits: { tokens: 1 } }, 400, 'evidence_request', /limits holds/],
    [{ limits: null }, 400, 'evidence_request', /limits holds/],
    [{ limits: { calls: null } }, 400, 'evidence_request', /limits\.calls/],
    [{ frame: { ...frame, interventions: { ...frame.interventions, sham: { draws: 1_000_000_000 } } } }, 400, 'evidence_limit', /needs 5000000000 calls/],
    [{ limits: [] }, 400, 'evidence_request', /limits holds/],
    [{ mode: 'release' }, 400, 'evidence_request', /mode is one of/],
    [{ stream: true }, 400, 'evidence_request', /nothing else/],
  ];
  for (const [more, status, code, message] of refused) {
    const reply = await judge(more);
    assert.deepEqual([reply.status, reply.last.error.code], [status, code], JSON.stringify([more, reply.last]));
    assert.match(reply.last.error.message, message);
  }
  assert.equal(calls.length, 0);
});

test('evidence: headers that would change the test unseen are refused, and the others are read', async () => {
  for (const [headers, message] of [
    [{ 'x-codex-router-prompt-cache': 'none' }, /in the frame's battery/],
    [{ 'x-codex-router-endpoints': 'deepinfra/fp8' }, /in the frame's battery/],
    [{ 'x-codex-router-data-policy': 'allow' }, /Unsupported data policy/],
  ]) {
    const { status, last } = await ask({ mode: 'check', frame }, headers);
    assert.deepEqual([status, last.error.code], [400, 'evidence_request']);
    assert.match(last.error.message, message);
  }
  const { status } = await ask({ mode: 'check', frame }, { 'x-codex-router-data-policy': 'deny', 'x-codex-router-fallback': 'none', 'x-codex-router-report': 'provider' });
  assert.equal(status, 200);
});

test('evidence: a level the catalog does not list for the model is refused', async () => {
  writeFileSync(catalog, JSON.stringify({ models: [{ slug: luna.model, supported_reasoning_levels: [{ effort: 'none' }, { effort: 'low' }] }] }));
  try {
    assert.equal((await ask({ mode: 'check', frame })).status, 200);
    const { status, last } = await ask({ mode: 'check', frame: { ...frame, battery: { ...luna, reasoning: 'max' } } });
    assert.equal(status, 400);
    assert.match(last.error.message, /takes the levels none, low, not max/);
  } finally {
    rmSync(catalog);
  }
});

test('evidence: a missing key is named before any call', async () => {
  const deepseek = { ...frame, battery: { kind: 'unified', model: 'deepseek/deepseek-v4.1-flash-1017', endpoints: ['a'] } };
  try {
    Object.assign(testKeyOverrides, { openrouterApiKey: '', anthropicApiKey: '', openaiApiKey: '' });
    const missing = await Promise.all([deepseek, claudeFrame, frame].map(asked => ask({ mode: 'check', frame: asked })));
    assert.deepEqual(missing.map(({ status, last }) => [status, last.error.code]), [[503, 'evidence_model'], [503, 'evidence_model'], [400, 'evidence_model']]);
  } finally {
    for (const name of Object.keys(testKeyOverrides)) delete testKeyOverrides[name];
  }
});

test('evidence: a limit reached on the way ends the test by its name', async () => {
  answer = call => call.send(ended(labelled('no'), { usage: { output_tokens: 513 } }));
  const spent = await judge();
  assert.deepEqual([spent.last.error.code, spent.last.error.limit], ['evidence_limit', 'outputTokens']);
  assert.doesNotMatch(spent.last.error.message, /513/);
  assert.equal(calls.length, 1);
  answer = () => {};
  const late = await judge({ limits: { seconds: 1 } });
  assert.deepEqual([late.last.error.code, late.last.error.limit], ['evidence_limit', 'seconds']);
  assert.ok(calls.at(-1).request.destroyed);
});

test('evidence: blank lines show that a test is alive, and a call has its own deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  answer = () => {};
  const { response } = await post({ mode: 'records', frame, limits: { seconds: 3600 } });
  let text = '';
  response.on('data', chunk => { text += chunk; });
  const over = once(response, 'end');
  // The mocked clock stands still, so the wait counts turns of the loop.
  const turns = async holds => {
    for (let turn = 0; !holds(); turn += 1) {
      assert.ok(turn < 20_000, 'it never came to be');
      await new Promise(setImmediate);
    }
  };
  const tick = async (ms, holds) => {
    t.mock.timers.tick(ms);
    await turns(holds);
  };
  await turns(() => calls.length === 1);
  const before = text.length;
  await tick(15_000, () => text.length > before);
  assert.match(text, /^\n+$/);
  answer = call => call.send(ended(labelled(usual(call))));
  await tick(105_000, () => text.includes('category'));
  await over;
  // The signs of life end with the reply; a late one would fail in silence.
  const late = t.mock.method(ServerResponse.prototype, 'write');
  t.mock.timers.tick(15_000);
  assert.equal(late.mock.callCount(), 0);
  const lines = text.split('\n').filter(Boolean).map(line => JSON.parse(line));
  assert.equal(lines[0].opening, 'the call passed its timeout');
  assert.deepEqual([lines.at(-1).failedCalls, lines.at(-1).category], [1, 'carried']);
});

test('evidence: a call the router cannot make counts as failed', async t => {
  const usualRequest = https.request;
  let thrown = false;
  t.mock.method(https, 'request', (...args) => {
    if (thrown || args[0].hostname !== 'api.openai.com') return usualRequest(...args);
    thrown = true;
    throw new Error('Invalid character in header content');
  });
  const { last } = await judge();
  assert.deepEqual([last.verdict, last.failedCalls], ['released', 1]);
});

test('evidence: a body over 4 MiB, another type and another method are refused', async () => {
  const large = await ask(Buffer.alloc(4 * 1024 * 1024 + 1, 32));
  assert.deepEqual([large.status, large.last.error.code], [413, 'evidence_request']);
  assert.equal((await ask('{}', { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await ask('{}', { 'x-codex-router-token': 'wrong' })).status, 401);
  assert.deepEqual([(await ask('{"mode":')).status, (await ask(Buffer.from([0xff]))).status], [400, 400]);
});

test('evidence: a fault of the router\'s own is an error, never a verdict', async () => {
  let sent;
  const response = { writeHead: status => { sent = { status }; }, end: text => { sent.body = JSON.parse(text); } };
  await serveEvidence({ request: { headers: null }, response, requestId: 'r', requestInfo: {}, rawBody: Buffer.from(JSON.stringify({ mode: 'judge', frame })), revision: 'x' });
  assert.deepEqual([sent.status, sent.body.error.code], [500, 'evidence_failed']);
  assert.equal(logged('evidence.failed')[0].errorName, 'TypeError');
});

test('evidence: a trial may differ from the first question by its own change alone', async () => {
  const trials = [['baseline', 'a b'], ['repeat', 'a b'], ['ablation', 'a']].map(([id, text]) => ({ id, text }));
  const refused = { status: 400, error: { code: 'evidence_unsupported' } };
  assert.doesNotThrow(() => checkOneChange(trials, ['{"a b"}', '{"a b"}', '{"a"}']));
  // It reads what is really sent: here one trial's text is in the instruction too.
  const { text } = planTrials(readFrame(frame)).trials.find(({ id }) => id === 'ablation');
  const both = await ask({ mode: 'check', frame: { ...frame, observe: { ...frame.observe, instruction: text } } });
  assert.deepEqual([both.status, both.last.error.code], [400, 'evidence_unsupported']);
  for (const sent of [['{"a b"}', '{"a b"}', '["a"]'], ['{"a b"}', '{"x"}', '{"a"}']]) {
    assert.throws(() => checkOneChange(trials, sent), ({ status, error }) => status === refused.status && error.code === refused.error.code);
  }
  assert.throws(() => checkOneChange([...trials, { id: 'sham-1', text: 'a b' }], ['{"a b"}', '{"a b"}', '{"a"}', '{"a b"}']), /its own change/);
});

test('evidence: the log says what ran, and never the evidence, the labels or an answer', async () => {
  await judge();
  await judge({ frame: { ...frame, interventions: { ...frame.interventions, sham: { draws: 1 } } } });
  answer = call => call.refuse(401, { error: { code: 'invalid_api_key', message: 'The atlas has a red mark.' } });
  await judge();
  const [released, , refused] = logged('evidence.finished');
  assert.deepEqual([released.verdict, released.calls, released.failedCalls, released.model, released.provider, released.usage.output_tokens], ['released', 35, 0, luna.model, 'openai-api', 350]);
  assert.equal(released.cost, 0.0042);
  assert.deepEqual([refused.verdict, refused.reason], ['none', 'invalid_api_key']);
  const text = logs.join('\n');
  assert.doesNotMatch(text, /atlas|library|unclear|"no"|"yes"|test-openai-key/);
});
