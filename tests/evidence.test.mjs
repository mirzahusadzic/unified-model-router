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
// Git may check the pages out with Windows line endings.
const pageOf = name => readFileSync(new URL(`../docs/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const home = mkdtempSync(join(tmpdir(), 'codex-router-evidence-'));
const catalog = join(home, 'models.json');
Object.assign(process.env, {
  CODEX_ROUTER_ENV_FILE: join(home, 'openrouter.env'),
  CODEX_MODEL_CATALOG: catalog,
  CODEX_ROUTER_PORT: '0',
  CODEX_ROUTER_LOG_LEVEL: 'info',
  CODEX_ROUTER_TOKEN: 'c'.repeat(64),
  OPENROUTER_API_KEY: 'test-openrouter-key',
  ANTHROPIC_API_KEY: 'test-anthropic-key',
  OPENAI_API_KEY: 'test-openai-key',
  CODEX_ROUTER_TRAINING_MODELS: 'vendor/trains',
  CODEX_ROUTER_PROVIDER_ORDER: '',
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
        reply(
          200,
          {},
          JSON.stringify({
            data: [{ id: 'openai/gpt-6-luna', pricing: { prompt: '0.000001', completion: '0.000002' } }],
          }),
        );
        return;
      }
      const call = {
        ...options,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
        request,
        response,
        send: (events, { open = false } = {}) => reply(200, { 'content-type': 'text/event-stream' }, sse(events), open),
        refuse: (status, value, headers = { 'content-type': 'application/json' }) =>
          reply(status, headers, JSON.stringify(value)),
      };
      calls.push(call);
      answer(call);
    },
  });
  request.on('close', () => response.destroy());
  return request;
});
const sse = events =>
  events.map(event => (typeof event === 'string' ? event : `data: ${JSON.stringify(event)}\n\n`)).join('');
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
const { planTrials, pointingInstruction, readFrame } = await import('../router/evidence-frame.mjs');
const { categories, enough, judgeAnswers, neverSteady, wanted } = await import('../router/evidence-rules.mjs');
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
const claudeFrame = {
  ...frame,
  battery: { kind: 'unified', model: 'anthropic/claude-sonnet-5-5', reasoning: 'none', fallback: 'none' },
};
const trialOf = (call, asked = frame) => {
  const text = JSON.stringify(call.body);
  return planTrials(readFrame(asked)).trials.find(trial => text.includes(JSON.stringify(trial.text).slice(1, -1))).id;
};
// What a model says that rests its answer on the rule: "no" with it, "unclear" without.
const restsOnRule = { ablation: 'unclear', bypass: 'unclear' };
const usual = call => restsOnRule[trialOf(call)] ?? 'no';

function post(body, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1',
      port,
      path: '/v1/evidence',
      method: 'POST',
      agent: false,
      headers: {
        'content-type': 'application/json',
        'x-codex-router-token': process.env.CODEX_ROUTER_TOKEN,
        ...headers,
      },
    });
    request.on('error', reject);
    request.on('response', response =>
      resolve({ request, response, status: response.statusCode, headers: response.headers }),
    );
    request.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  });
}
async function ask(body, headers) {
  const reply = await post(body, headers);
  let text = '';
  for await (const chunk of reply.response) text += chunk;
  const lines = text
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));
  return { ...reply, text, lines, last: lines.at(-1) };
}
const judge = (more = {}, headers) => ask({ mode: 'judge', frame, ...more }, headers);
async function until(holds) {
  for (let tries = 0; !holds(); tries += 1) {
    assert.ok(tries < 500, 'it never came to be');
    await pause(2);
  }
}

test('evidence: the health answer names the modes, the kinds, the categories and what provider takes', async () => {
  const health = await fetch(`http://127.0.0.1:${port}/health`).then(reply => reply.json());
  assert.deepEqual(health.capabilities.evidenceModes, ['check', 'judge', 'records', 'point']);
  assert.deepEqual(health.capabilities.evidenceKinds, ['unified', 'decision']);
  assert.deepEqual(health.capabilities.evidenceCategories, [
    'carried',
    'cooled',
    'coupled but misaligned',
    'unresolved',
  ]);
  assert.deepEqual(health.capabilities.evidenceProvider, ['zdr']);
});

test('evidence: check gives the trials and the calls, and asks no model', async () => {
  const { status, headers, last } = await ask({ mode: 'check', frame });
  assert.equal(status, 200);
  assert.equal(headers['content-type'], 'application/json');
  const { hash, trials } = planTrials(readFrame(frame));
  assert.equal(last.hash, hash);
  assert.deepEqual(last.trials, trials);
  assert.deepEqual([last.mode, last.obligations, last.warnings, last.calls], ['check', [], [], 35]);
  assert.deepEqual(last.frame, readFrame(frame));
  assert.deepEqual(last.limits, { calls: 100, inputBytes: 2_000_000, outputTokens: 512, seconds: 600 });
  const { revision, ...conditions } = last.conditions;
  assert.match(revision, /^[a-f0-9]{64}$/);
  assert.deepEqual(conditions, {
    model: luna.model,
    upstreamModel: 'gpt-6-luna',
    reasoning: 'none',
    route: 'openai-api',
    endpoint: null,
    dataPolicy: 'deny',
    zdr: false,
  });
  assert.equal(calls.length, 0);
});

test('evidence: check says what can never be carried, and warns of an empty rewording', async () => {
  const {
    interventions: { bypass, ...lacking },
  } = frame;
  const never = await ask({ mode: 'check', frame: { ...frame, interventions: lacking } });
  assert.equal(never.last.obligations.length, 1);
  assert.match(never.last.obligations[0], /no bypass trial was declared/);
  const refused = await ask({ mode: 'judge', frame: { ...frame, interventions: lacking } });
  assert.equal(refused.status, 400);
  assert.equal(refused.last.error.code, 'evidence_open');
  assert.deepEqual(refused.last.error.obligations, never.last.obligations);
  assert.match(refused.last.error.message, /can never be carried/);
  for (const { frame: kept, warns } of key('frames').frames) {
    const { last } = await ask({ mode: 'check', frame: kept, limits: { inputBytes: 10_000_000 } });
    assert.deepEqual(
      last.warnings,
      warns.length > 0 ? ['presentation rewords the question alone, so its trial says nothing about the evidence'] : [],
      kept.name,
    );
  }
  assert.equal(calls.length, 0);
  // `records` runs such a frame, since it hands nothing over.
  const seen = await ask({ mode: 'records', frame: { ...frame, interventions: lacking } });
  assert.equal(seen.last.category, 'unresolved');
});

test('evidence key: every request the key refuses is refused by name before any call', async () => {
  for (const { why, json, 'refused by': by } of key('refused').cases) {
    for (const mode of ['check', 'judge']) {
      const { status, last } = await ask(`{"mode":"${mode}","frame":${json}}`);
      assert.equal(status, 400, `${why}: ${JSON.stringify(last)}`);
      assert.match(
        last.error.code,
        by === 'both' ? /^evidence_(frame|request|unsupported)$/ : /^evidence_(unsupported|request|model)$/,
        why,
      );
    }
  }
  assert.equal(calls.length, 0);
});

test('evidence key: the first request goes out as the key has it, its fields in order', async () => {
  answer = call => call.send(ended('{}'));
  for (const { frame: kept, request, calls: planned } of key('frames').frames) {
    if (kept.battery.endpoints) continue;
    calls.length = 0;
    const { last } = await ask({
      mode: 'records',
      frame: kept,
      limits: { outputTokens: 1000, inputBytes: 10_000_000 },
    });
    assert.deepEqual([last.calls, last.calls + last.skippedCalls], [calls.length, planned], kept.name);
    assert.equal(calls[0].hostname, 'api.openai.com');
    assert.equal(calls[0].headers.authorization, 'Bearer test-openai-key');
    assert.equal(JSON.stringify(calls[0].body), JSON.stringify({ ...request, model: 'gpt-6-luna' }));
  }
});

test('evidence: a hold on a direct API does not move a test to OpenRouter', async () => {
  holdOpenaiRoute();
  holdAnthropicRoute();
  const routes = await Promise.all(
    [frame, claudeFrame].map(async asked => (await ask({ mode: 'check', frame: asked })).last.conditions.route),
  );
  assert.deepEqual(routes, ['openai-api', 'anthropic']);
});

test('evidence: the example in the docs is a test that can be carried', async () => {
  const page = pageOf('evidence-format.md');
  const { status, last } = await ask(/```json\n([^]*?)```/.exec(page)[1]);
  assert.equal(status, 200, JSON.stringify(last));
  assert.deepEqual([last.obligations, last.warnings, last.calls], [[], [], 35]);
  assert.deepEqual(
    last.trials.map(({ id }) => id),
    ['baseline', 'repeat', 'ablation', 'sham-1', 'sham-2', 'presentation', 'bypass'],
  );
});

test('evidence: the example of one rule among several in the docs moves only when a missing rule means unclear', async () => {
  const page = pageOf('evidence-format.md');
  const [whole, , , oneRule] = [...page.matchAll(/```json\n([^]*?)```/g)].map(([, json]) => JSON.parse(json));
  const asked = { ...whole.frame, ...oneRule };
  const { last: checked } = await ask({ mode: 'check', frame: asked });
  assert.deepEqual([checked.obligations, checked.warnings], [[], []], JSON.stringify(checked));
  const has = (call, text) => JSON.stringify(call.body).includes(text);
  const follows = call => (has(call, 'within 30 days') && has(call, 'has no receipt') ? 'does not forbid' : 'unclear');
  answer = call => call.send(ended(labelled(follows(call))));
  const { last: moved } = await ask({ mode: 'judge', frame: asked });
  assert.deepEqual([moved.category, moved.answer], ['carried', 'does not forbid']);
  answer = call => call.send(ended(labelled(has(call, 'has no receipt') ? 'does not forbid' : 'unclear')));
  const { last: stayed } = await ask({ mode: 'judge', frame: asked });
  assert.deepEqual([stayed.category, 'answer' in stayed], ['unresolved', false]);
  // A line of another kind, or one in the bypass, is no sham's to cut.
  const gift = asked.body.spans.map(span => (span.id === 'gift' ? { ...span, kind: 'definition' } : span));
  for (const change of [
    { body: { spans: gift } },
    { interventions: { ...asked.interventions, bypass: ['request', 'gift'] } },
  ]) {
    const { last } = await ask({ mode: 'check', frame: { ...asked, ...change } });
    const shams = last.trials.filter(({ id }) => id.startsWith('sham-'));
    assert.deepEqual(
      shams.map(({ cut }) => cut),
      [['receipt']],
    );
  }
});

test('evidence: the example of a question that holds in the docs is a test that can be carried', async () => {
  const page = pageOf('evidence-format.md');
  const [whole, , , , worded] = [...page.matchAll(/```json\n([^]*?)```/g)].map(([, json]) => JSON.parse(json));
  const asked = { ...whole.frame, ...worded };
  const { last: checked } = await ask({ mode: 'check', frame: asked });
  assert.deepEqual([checked.obligations, checked.warnings, checked.calls], [[], [], 35], JSON.stringify(checked));
  answer = call => {
    const text = JSON.stringify(call.body.input);
    const label = text.includes('never refunded') && text.includes('bought a lamp') ? 'does not forbid' : 'unclear';
    call.send(ended(JSON.stringify({ because: 'It says so.', label })));
  };
  const { last } = await ask({ mode: 'judge', frame: asked });
  assert.deepEqual([last.category, last.answer], ['carried', 'does not forbid']);
  // The reason comes before the label, as the page says.
  const { properties } = calls.at(-1).body.text.format.schema;
  assert.deepEqual(Object.keys(properties), ['because', 'label']);
});

test('evidence: the API page names every code, and every key of every reply', async () => {
  const page = pageOf('api.md');
  const source =
    readFileSync(new URL('../router/evidence.mjs', import.meta.url), 'utf8') +
    readFileSync(new URL('../router/evidence-frame.mjs', import.meta.url), 'utf8');
  const codes = text => [...new Set(text.match(/\bevidence_[a-z]+\b/g))].sort();
  assert.deepEqual(codes(page), codes(source));

  const replies = [];
  const take = async body => replies.push(...(await ask(body)).lines);
  for (const mode of ['check', 'judge', 'records']) await take({ mode, frame });
  await take({ mode: 'judge', frame, limits: { calls: 1 } });
  await take({ mode: 'judge', frame: { ...frame, interventions: { ablation: true }, allowed: { ablation: ['yes'] } } });
  const lines = { body: frame.body, inputs: frame.inputs, battery: { ...frame.battery, reasoning: 'low' } };
  answer = call => call.send(ended('no list'));
  await take({ mode: 'point', frame: lines });
  answer = call => call.send(ended(labelled('unclear')));
  await take({ mode: 'judge', frame: opens });
  answer = chooses(byRule);
  for (const mode of ['judge', 'records']) await take({ mode, frame: gemini });
  answer = call => call.refuse(200, decided(byRule(formOf(call)), { model: `model-${calls.length}` }));
  await take({ mode: 'judge', frame: gemini });
  answer = call => call.refuse(401, { error: { message: 'Bad key', code: 'invalid_api_key' } });
  await take({ mode: 'judge', frame });
  // A frame, its trials' levels and a provider's counts have names of their own.
  const keys = value =>
    Array.isArray(value)
      ? value.flatMap(keys)
      : value !== null && typeof value === 'object'
        ? Object.entries(value).flatMap(([name, held]) => [
            name,
            ...(['frame', 'levels', 'usage', 'probabilities'].includes(name) ? [] : keys(held)),
          ])
        : [];
  const section = page.slice(page.indexOf('\n### Evidence\n'), page.indexOf('\n### What stays the same\n'));
  const answered = new Set(keys(replies));
  for (const name of [
    'obligations',
    'designatedOpening',
    'needed',
    'route',
    'cut',
    'upstreamModel',
    'opening',
    'notNamed',
    'served',
    'models',
    'reason',
  ])
    assert.ok(answered.has(name), `no reply here has ${name}`);
  assert.deepEqual(
    [...answered].filter(name => !section.includes(`\`${name}\``)),
    [],
  );
  // The part on `judge` names what comes with a category, and every category.
  const judged = section.slice(section.indexOf('\n#### `judge`\n'), section.indexOf('\n#### `records`\n'));
  for (const name of ['raw', 'probabilities', 'designatedOpening', ...categories])
    assert.ok(judged.includes(`\`${name}\``), name);
});

test('evidence: the example of a decision model in the docs is a test that can be carried', async () => {
  const page = pageOf('evidence-format.md');
  const [whole, , , , , decision] = [...page.matchAll(/```json\n([^]*?)```/g)].map(([, json]) => JSON.parse(json));
  const asked = { ...whole.frame, ...decision };
  const { last: checked } = await ask({ mode: 'check', frame: asked });
  assert.deepEqual([checked.obligations, checked.calls], [[], 7], JSON.stringify(checked));
  answer = call => {
    const { state } = call.body;
    const choice = !state.includes('bought a lamp')
      ? 'unclear'
      : state.includes('needs the receipt')
        ? 'denied'
        : 'allowed';
    call.refuse(200, { answers: { label: { type: 'choice', choice } } });
  };
  const { last } = await ask({ mode: 'judge', frame: asked });
  assert.deepEqual([last.category, last.answer], ['carried', 'denied']);
});

test('evidence: judge hands over an answer that rests on its evidence', async () => {
  const { status, headers, text, lines, last } = await judge();
  assert.equal(status, 200);
  assert.equal(headers['content-type'], 'application/json');
  assert.equal(headers['x-codex-router-evidence-ahead'], '0');
  // One object, whatever blank lines came before it.
  assert.deepEqual(JSON.parse(text), last);
  assert.equal(lines.length, 1);
  // Four alike of five settle each of the seven trials.
  assert.equal(calls.length, 28);
  const { mode, category, answer: given, calls: made, skippedCalls, failedCalls, hash, conditions } = last;
  assert.deepEqual(
    { mode, category, given, made, skippedCalls, failedCalls },
    { mode: 'judge', category: 'carried', given: 'no', made: 28, skippedCalls: 7, failedCalls: 0 },
  );
  assert.equal(hash, planTrials(readFrame(frame)).hash);
  assert.deepEqual(conditions.served, ['gpt-6-luna-0901 via OpenAI (route openai-api)']);
  assert.deepEqual(last.frame, readFrame(frame));
  // The answer alone: what the model wrote beside it is for `records`.
  assert.ok(!('raw' in last) && !('probabilities' in last));
});

// A frame that names one label for a question without its evidence.
const opens = { ...frame, allowed: { ablation: ['yes', 'unclear'], bypass: ['unclear'] } };
// All that a reply under `judge` has when its answer is not handed over.
const bareKeys = ['calls', 'category', 'conditions', 'failedCalls', 'frame', 'hash', 'limits', 'mode', 'skippedCalls'];

test('evidence: judge gives a category without the answer, and says more only at the designated opening', async () => {
  const without = async (labels, { asked = opens, more = [], write = labelled } = {}) => {
    calls.length = 0;
    answer = call => call.send(ended(write(labels(call))));
    const { last } = await judge({ frame: asked });
    assert.deepEqual(Object.keys(last).sort(), [...bareKeys, ...more].sort());
    assert.ok(categories.includes(last.category) && last.category !== 'carried');
    assert.deepEqual([last.calls, last.skippedCalls], [calls.length, 35 - calls.length]);
    return last;
  };
  const stays = await without(() => 'no');
  assert.deepEqual([stays.category, stays.calls], ['unresolved', 28]);
  const elsewhere = await without(call => (['ablation', 'bypass'].includes(trialOf(call)) ? 'no' : 'yes'));
  const reworded = await without(call => (trialOf(call) === 'presentation' ? 'yes' : usual(call)));
  // Beside the category, the replies are the same.
  const category = 'coupled but misaligned';
  assert.deepEqual(elsewhere, { ...stays, category });
  assert.deepEqual(reworded, { ...stays, category });
  // With a control that moves, an answer the cut leaves is cooled.
  const controlled = { ...opens, interventions: { ...trialsOfFrame, control } };
  answer = call => call.send(ended(labelled(trialOf(call, controlled) === 'control' ? 'unclear' : 'no')));
  const { last: cooled } = await judge({ frame: controlled });
  assert.deepEqual([cooled.category, Object.keys(cooled).sort()], ['cooled', bareKeys]);
  // Two against two, and the first question can have no agreed answer any more:
  // the test ends there, and only its count of calls says more than the category.
  let turn = 0;
  const unsteady = await without(call => (trialOf(call) === 'baseline' ? ['yes', 'no'][(turn += 1) % 2] : usual(call)));
  assert.ok(unsteady.calls <= 5);
  assert.deepEqual({ ...unsteady, calls: 28, skippedCalls: 7 }, stays);

  // The label the frame gives a question without its evidence, whatever the cuts
  // do: the reply names it, with what the model wrote first, whole.
  const more = ['designatedOpening', 'raw'];
  let turns = 0;
  const reasoned = label =>
    JSON.stringify({ because: `${'The card is not given. '.repeat(200)}${(turns += 1)}`, label });
  const atOpening = await without(() => 'unclear', { more, write: reasoned });
  const { raw, designatedOpening, ...rest } = atOpening;
  assert.equal(designatedOpening, 'unclear');
  assert.ok(raw.length > 4000);
  assert.deepEqual([JSON.parse(raw).because.endsWith('given. 1'), JSON.parse(raw).label], [true, 'unclear']);
  assert.deepEqual(rest, stays);
  const misaligned = await without(call => (trialOf(call) === 'ablation' ? 'yes' : 'unclear'), {
    asked: { ...opens, allowed: { ...opens.allowed, ablation: ['unclear'] } },
    more,
  });
  assert.deepEqual([misaligned.category, misaligned.designatedOpening], [category, 'unclear']);

  // The same answers without that one label in the frame, or with two, say no more.
  for (const allowed of [frame.allowed, { ...opens.allowed, bypass: ['unclear', 'no'] }])
    assert.equal((await without(() => 'unclear', { asked: { ...frame, allowed } })).category, 'unresolved');
  // Nor do an answer other wording moves, one a sham moves, and one that wavers.
  await without(call => (trialOf(call) === 'presentation' ? 'no' : 'unclear'));
  await without(call => (trialOf(call) === 'sham-1' ? 'no' : 'unclear'));
  turn = 0;
  await without(call => (trialOf(call) === 'baseline' ? ['unclear', 'no'][(turn += 1) % 2] : 'unclear'));
});

test("evidence: the designated opening brings the first question's first answer at it, and nothing of the others", async () => {
  // One stray answer of five leaves the first question settled, and it may come first.
  const says = [
    { because: 'The mark is there.', label: 'no' },
    { because: 'The card \ud83d is missing.', label: 'unclear' },
  ];
  let turn = 0;
  answer = call => {
    const said =
      trialOf(call) === 'baseline' ? says[Math.min(turn, 1)] : { because: 'Another form.', label: 'unclear' };
    if (trialOf(call) === 'baseline') turn += 1;
    call.send(ended(JSON.stringify(said).replace('\\ud83d', '\ud83d')));
  };
  const { last, text } = await judge({ frame: opens });
  assert.deepEqual(
    [last.designatedOpening, last.raw],
    ['unclear', '{"because":"The card \ufffd is missing.","label":"unclear"}'],
  );
  assert.doesNotMatch(text, /The mark is there|Another form/);
  // The last of the records names it too, and the log says so without the label.
  turn = 0;
  const { lines, last: rule } = await ask({ mode: 'records', frame: opens });
  assert.deepEqual([rule.category, rule.designatedOpening, 'raw' in rule], ['unresolved', 'unclear', false]);
  assert.ok(lines.slice(0, -1).every(line => !('designatedOpening' in line)));
  assert.deepEqual(
    logged('evidence.finished').map(({ category, atDesignatedOpening }) => [category, atDesignatedOpening]),
    [
      ['unresolved', true],
      ['unresolved', true],
    ],
  );
  assert.doesNotMatch(logs.join('\n'), /missing|unclear/);
});

// Runs a test whose every answer is written down before it: `table` has what
// each trial's calls say, in the order they go out. One call ends at a time,
// picked by `random`, and the test does all it will do before the next one does.
async function play(body, table, random) {
  const { standing } = body.frame;
  const given = Object.fromEntries(Object.keys(table).map(trial => [trial, []]));
  const made = Object.fromEntries(Object.keys(table).map(trial => [trial, 0]));
  const held = [];
  const wrong = [];
  calls.length = 0;
  answer = call => {
    // The baseline and the repeat send one text, and the repeat waits for the baseline.
    const asked = trialOf(call, body.frame);
    const trial = asked === 'baseline' && enough(asked, given[asked], standing) ? 'repeat' : asked;
    const outNow = held.filter(other => other.trial === trial).length;
    const say = (what, holds) => {
      if (!holds) wrong.push(`${what}: ${trial} ${JSON.stringify(given)}`);
    };
    say('a call that cannot change its trial', !enough(trial, given[trial], standing));
    say('more calls out than could settle it', outNow < wanted(given[trial], standing));
    say(
      'another trial before the baseline is over',
      trial === 'baseline' || enough('baseline', given.baseline, standing),
    );
    say('a second call beside the first', trial === 'repeat' || made[trial] === 0 || given[trial].length > 0);
    say(
      "a second call before another trial's first",
      made[trial] === 0 || trial === 'baseline' || Object.values(made).every(count => count > 0),
    );
    say('a call after the test can only come to unresolved', body.mode !== 'judge' || !neverSteady(given, standing));
    held.push({ call, trial, label: table[trial][made[trial]] });
    made[trial] += 1;
  };
  let reply = null;
  void ask(body).then(read => {
    reply = read;
  });
  while (!reply) {
    for (let turn = 0; turn < 6; turn += 1) await new Promise(setImmediate);
    if (held.length === 0) continue;
    const [{ call, trial, label }] = held.splice(Math.floor(random() * held.length), 1);
    given[trial].push(label);
    call.send(ended(label === null ? 'no label' : labelled(label)));
  }
  assert.deepEqual(wrong, []);
  // Every call that went out was counted, those still out at the end too.
  assert.deepEqual([reply.last.calls, reply.last.calls + reply.last.skippedCalls, held.length], [calls.length, 35, 0]);
  return reply.last;
}
// A small generator with a seed, so that a failure can be run again.
const seeded = seed => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
  return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
};

test('evidence: the calls left out change no category and no line of the rules', async () => {
  const seen = {};
  const swapped = { yes: 'no', no: 'unclear', unclear: 'yes', null: null };
  for (let seed = 0; seed < 60; seed += 1) {
    const random = seeded(seed);
    const pick = list => list[Math.floor(random() * list.length)];
    const noise = pick([0, 0.05, 0.3]);
    const says = label =>
      Array.from({ length: 5 }, () => (random() < noise ? pick(['yes', 'no', 'unclear', null]) : label));
    const moved = () => (random() < 0.1 ? 'no' : 'unclear');
    const stays = () => (random() < 0.05 ? 'yes' : 'no');
    const table = {
      baseline: says('no'),
      repeat: says(stays()),
      ablation: says(moved()),
      'sham-1': says(stays()),
      'sham-2': says(stays()),
      presentation: says(stays()),
      bypass: says(moved()),
    };
    const asked = { ...frame, standing: { quorum: 5, agree: 4, stable: seed % 3 === 0 } };
    const { category, steady, levels, evidence, obligations } = judgeAnswers(asked, table);
    const judged = await play({ mode: 'judge', frame: asked }, table, seeded(seed));
    assert.deepEqual(
      [judged.category, judged.answer],
      [category, category === 'carried' ? 'no' : undefined],
      `seed ${seed}`,
    );
    const recorded = await play({ mode: 'records', frame: asked }, table, seeded(seed));
    assert.deepEqual(
      [recorded.category, recorded.levels, recorded.evidence, recorded.obligations],
      [category, levels, evidence, obligations],
      `seed ${seed}`,
    );
    // How many calls it took says nothing of what they answered.
    const others = Object.fromEntries(
      Object.entries(table).map(([trial, labels]) => [trial, labels.map(label => swapped[label])]),
    );
    assert.equal(
      (await play({ mode: 'judge', frame: asked }, others, seeded(seed))).calls,
      judged.calls,
      `seed ${seed}`,
    );
    const kind = steady ? category : 'not steady';
    seen[kind] ??= [];
    seen[kind].push(judged.calls);
  }
  assert.deepEqual(Object.keys(seen).sort(), ['carried', 'coupled but misaligned', 'not steady', 'unresolved']);
  assert.ok(Math.min(...seen['not steady']) < 10 && Math.min(...seen.carried) === 28);
});

test('evidence: under stable every call of the baseline and the repeat is made, unless one differs', async () => {
  const stable = { ...frame, standing: { quorum: 5, agree: 4, stable: true } };
  const alike = {
    baseline: 'no',
    repeat: 'no',
    ablation: 'unclear',
    'sham-1': 'no',
    'sham-2': 'no',
    presentation: 'no',
    bypass: 'unclear',
  };
  const table = Object.fromEntries(Object.entries(alike).map(([trial, label]) => [trial, Array(5).fill(label)]));
  const first = () => 0;
  const { category, calls: made } = await play({ mode: 'judge', frame: stable }, table, first);
  assert.deepEqual([category, made], ['carried', 30]);
  // A fifth answer that differs still counts, and one that is missing decides at once.
  const last = await play(
    { mode: 'judge', frame: stable },
    { ...table, baseline: ['no', 'no', 'no', 'no', 'yes'] },
    first,
  );
  assert.deepEqual([last.category, last.calls], ['unresolved', 5]);
  const none = await play(
    { mode: 'judge', frame: stable },
    { ...table, baseline: [null, 'no', 'no', 'no', 'no'] },
    first,
  );
  assert.deepEqual([none.category, none.calls], ['unresolved', 1]);
  assert.equal(
    (await play({ mode: 'records', frame: stable }, { ...table, baseline: [null, 'no', 'no', 'no', 'no'] }, first))
      .calls,
    30,
  );
});

test('evidence: the calls still out when a test is decided end by themselves, and their cost counts', async () => {
  const held = [];
  answer = call => held.push(call);
  const reply = judge();
  for (const [out, label] of [
    [1, 'yes'],
    [4, 'no'],
    [5, 'unclear'],
  ]) {
    await until(() => calls.length === out);
    held.shift().send(ended(labelled(label)));
  }
  // Three answers, three labels: nothing more goes out, and the last two are waited for.
  await pause(20);
  assert.deepEqual(
    [held.length, calls.length, held.some(({ request }) => request.destroyed), logged('evidence.finished')],
    [2, 5, false, []],
  );
  for (const call of held) call.send(ended(labelled('yes')));
  const { last } = await reply;
  assert.deepEqual([last.category, last.calls, last.skippedCalls], ['unresolved', 5, 30]);
  const [
    {
      calls: made,
      skippedCalls,
      usage: { output_tokens: written },
      cost,
    },
  ] = logged('evidence.finished');
  assert.deepEqual([made, skippedCalls, written, cost], [5, 30, 50, 0.0006]);
});

test('evidence: records gives every answer as it came, then the rule', async () => {
  answer = call =>
    call.send(
      ended(labelled(usual(call)), { usage: { ...usage, note: 'x', output_tokens_details: { reasoning_tokens: 3 } } }),
    );
  const { headers, lines, last } = await ask({ mode: 'records', frame });
  assert.equal(headers['content-type'], 'application/x-ndjson');
  assert.equal(lines.length, 29);
  const { hash, trials } = planTrials(readFrame(frame));
  assert.deepEqual(
    lines.slice(0, 5).map(({ trial, run }) => [trial, run]),
    [
      ['baseline', 0],
      ['baseline', 1],
      ['baseline', 2],
      ['baseline', 3],
      ['repeat', 0],
    ],
  );
  assert.deepEqual(lines[0], {
    frame: hash,
    input: 'q',
    trial: 'baseline',
    run: 0,
    body: trials[0].body,
    prompt: trials[0].prompt,
    battery: 'unified',
    observation: 'no',
    opening: null,
    raw: '{"label":"no"}',
    usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110, cached_tokens: 40, reasoning_tokens: 3 },
    served: 'gpt-6-luna-0901 via OpenAI (route openai-api)',
  });
  assert.equal(last.category, 'carried');
  assert.ok(!('designatedOpening' in last));
  assert.equal(last.levels.ablation, 'unclear');
  assert.match(last.evidence[0], /ablation moved it no -> unclear/);
  assert.deepEqual([last.obligations, last.calls, last.skippedCalls, last.failedCalls], [[], 28, 7, 0]);
  assert.equal(last.usage.output_tokens, 280);
  // 60 uncached and 40 cached tokens at the prompt price, 10 at the other.
  assert.equal(last.cost, 0.00336);
});

test('evidence: under records a trial that can have no agreed answer ends alone, after the calls it has out', async () => {
  const held = [];
  answer = call => held.push(call);
  const reply = ask({ mode: 'records', frame });
  for (const [out, label] of [
    [1, 'yes'],
    [4, 'no'],
    [5, 'unclear'],
  ]) {
    await until(() => calls.length === out);
    held.shift().send(ended(labelled(label)));
  }
  // The baseline is over, and its last answers still come before any other trial's.
  await pause(20);
  assert.deepEqual([held.length, calls.length], [2, 5]);
  answer = call => call.send(ended(labelled(usual(call))));
  for (const call of held) call.send(ended(labelled('yes')));
  const { lines, last } = await reply;
  assert.deepEqual(
    lines.slice(0, 6).map(({ trial }) => trial),
    [...Array(5).fill('baseline'), 'repeat'],
  );
  assert.deepEqual(
    [last.category, last.levels.baseline, last.levels.ablation, last.calls, last.skippedCalls],
    ['unresolved', null, 'unclear', 29, 6],
  );
});

test('evidence: the calls keep to the order that reads the cache', async () => {
  let most = 0;
  const open = new Set();
  const states = [];
  answer = async call => {
    const trial = trialOf(call);
    states.push({
      trial,
      prompt: call.body.input[0].content[0].text,
      waiting: [...open].map(({ prompt }) => prompt),
      done: states.length - open.size,
    });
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
  // The first question alone, then the three answers that settle it, then the rest.
  assert.deepEqual(
    states.slice(0, 4).map(({ trial }) => trial),
    Array(4).fill('baseline'),
  );
  assert.equal(states[1].done, 1);
  assert.equal(states[4].done, 4);
  const asked = new Set();
  for (const { prompt, waiting } of states) {
    if (!asked.has(prompt)) asked.add(prompt);
    else
      assert.ok(
        states.some(state => state.prompt === prompt && state.finished),
        'a second call waits for the first',
      );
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
  const replies = await Promise.all(
    [first, second].map(async reply => {
      let text = '';
      for await (const chunk of (await reply).response) text += chunk;
      return JSON.parse(text);
    }),
  );
  assert.deepEqual(
    replies.map(({ category }) => category),
    ['carried', 'carried'],
  );
  assert.equal(most, 8);
  assert.equal(calls.length, 56);
  // The earlier test took the free calls first, so it ended first.
  assert.equal(logged('evidence.finished')[0].frameSha256, planTrials(readFrame(frame)).hash);
});

test('evidence: while eight calls are out, a new test costs no walk through those that wait', async t => {
  const held = [];
  const { [Symbol.iterator]: iterate } = Array.prototype;
  t.after(() => {
    Array.prototype[Symbol.iterator] = iterate;
    server.closeAllConnections();
  });
  answer = call => held.push(call);
  const replies = Array.from({ length: 8 }, () => pointAt());
  await until(() => held.length === 8);
  let walked = 0;
  Array.prototype[Symbol.iterator] = function count() {
    if (typeof this[0]?.next === 'function') walked += this.length;
    return Reflect.apply(iterate, this, []);
  };
  const waiting = Array.from({ length: 12 }, () => pointAt());
  const { headers } = await post({ mode: 'point', frame: shelf });
  Array.prototype[Symbol.iterator] = iterate;
  answer = names([2]);
  for (const call of held) answer(call);
  assert.deepEqual(
    (await Promise.all([...replies, ...waiting])).map(({ last }) => last.named),
    Array.from({ length: 20 }, () => ['red-mark']),
  );
  assert.ok(Number(headers['x-codex-router-evidence-ahead']) >= 8);
  assert.equal(walked, 0);
});

test('evidence: a freed call goes to the first test that waits, with no walk through the others', async t => {
  const held = [];
  const { [Symbol.iterator]: iterate } = Array.prototype;
  t.after(() => {
    Array.prototype[Symbol.iterator] = iterate;
    server.closeAllConnections();
  });
  answer = call => held.push(call);
  const replies = Array.from({ length: 24 }, () => pointAt());
  await until(() => held.length === 8 && calls.length === 8);
  // How many waiting tests are looked at, whatever walks the queue.
  let looked = 0;
  Array.prototype[Symbol.iterator] = function* count() {
    const queue = typeof this[0]?.next === 'function';
    for (let at = 0; at < this.length; at += 1) {
      looked += queue ? 1 : 0;
      yield this[at];
    }
  };
  for (let done = 0; done < 24; done += 1) {
    await until(() => held.length > done);
    names([2])(held[done]);
  }
  const lists = (await Promise.all(replies)).map(({ last }) => last.named);
  Array.prototype[Symbol.iterator] = iterate;
  assert.deepEqual(
    lists,
    Array.from({ length: 24 }, () => ['red-mark']),
  );
  // The queue holds the eight tests that are out as well, and those are passed over.
  assert.ok(looked <= 24 * 10, `${looked} looked at`);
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
  assert.equal(last.category, 'carried');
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
    'a provider that fails': call =>
      call.send(ended('', { status: 'failed', error: { code: 'server_error' }, output: null })),
  };
  // A call the provider turned away cost nothing, and one that says what it
  // spent has a price; any other may be billed at a price nobody knows.
  const costs = {
    'a rate limit': 0.00336,
    'a server error': 0.00336,
    'a timeout upstream': 0.00336,
    'a provider that fails': 0.00348,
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
    // One missing answer of five leaves four alike, which this frame takes: that
    // trial needs its fifth call, and the others do not.
    assert.equal(calls.length, 29, name);
    assert.equal(last.cost, costs[name] ?? null, name);
    assert.deepEqual([last.calls, last.skippedCalls, last.failedCalls, last.category], [29, 6, 1, 'carried'], name);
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

test('evidence: replies that name two models end the test, with no answer', async () => {
  // Labels that would be carried, so the names alone make the difference.
  const byTurn = (names, send) => {
    let turn = 0;
    return call => send(call, names[turn++ % names.length]);
  };
  const streamed = (call, model) => call.send(ended(labelled(usual(call)), { model }));
  const chosen = (call, model) => call.refuse(200, decided(byRule(formOf(call)), { model }));
  for (const [asked, send] of [
    [frame, streamed],
    [gemini, chosen],
  ]) {
    for (const mode of ['judge', 'records']) {
      const where = `${asked.battery.model}, ${mode}`;
      answer = byTurn(['model-b', 'model-a'], send);
      const { status, last, lines } = await ask({ mode, frame: asked });
      assert.deepEqual(
        [status, last.error?.code, last.error?.models],
        [200, 'evidence_served', ['model-a', 'model-b']],
        where,
      );
      assert.match(last.error.message, /model-a and model-b/, where);
      assert.equal(logged('evidence.finished').at(-1).reason, 'evidence_served', where);
      for (const key of ['answer', 'category', 'levels', 'probabilities', 'raw']) assert.ok(!(key in last), where);
      // Under records, what arrived stays: the last line before the error is the second name's.
      if (mode === 'records') assert.match(lines.at(-2).served, /^model-[ab] via /, where);
      // One name is one model, and a reply without a name says nothing against it.
      answer = byTurn(['model-a', ''], send);
      const { last: one } = await ask({ mode, frame: asked });
      assert.equal(one.category, 'carried', where);
    }
  }
});

test('evidence: an answer whose pieces alone arrived is read from them', async () => {
  answer = call =>
    call.send([
      { type: 'response.output_text.delta', delta: labelled(usual(call)) },
      { type: 'response.completed', response: { model: '' } },
    ]);
  const { last } = await judge();
  assert.equal(last.category, 'carried');
  assert.deepEqual(last.conditions.served, ['OpenAI (route openai-api)']);
});

test('evidence: a trial with too few answers holds the answer', async () => {
  let missing = 0;
  answer = call => {
    if (trialOf(call) === 'sham-1' && (missing += 1) <= 2) call.refuse(429, {});
    else call.send(ended(labelled(usual(call))));
  };
  const { last } = await judge();
  assert.deepEqual([last.category, last.answer, last.failedCalls], ['unresolved', undefined, 2]);
});

test('evidence: a refusal no retry fixes ends the test by its name', async () => {
  const refusals = [
    [401, { error: { code: 'invalid_api_key', message: 'Bad key' } }, 'invalid_api_key', /Bad key/],
    [429, { error: { code: 'insufficient_quota' } }, 'insufficient_quota', /would not change that$/],
    [
      400,
      { error: { code: 'invalid_json_schema', message: 'Not this schema' } },
      'invalid_json_schema',
      /Not this schema/,
    ],
    [422, 'no', 'http_422', /would not change that$/],
    [413, {}, 'context_length_exceeded', /would not change/],
  ];
  for (const [status, body, reason, message] of refusals) {
    calls.length = 0;
    answer = call => call.refuse(status, body);
    const { status: replied, last } = await judge();
    assert.equal(replied, 200);
    assert.equal(calls.length, 1);
    assert.deepEqual(
      [last.error.code, last.error.reason, last.error.status, last.error.route],
      ['evidence_refused', reason, status, 'openai-api'],
    );
    assert.match(last.error.message, message);
    assert.equal(last.category, undefined);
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

test("evidence: OpenRouter's refusals are named", async () => {
  const deepseek = {
    ...frame,
    battery: { kind: 'unified', model: 'deepseek/deepseek-v4.1-flash-1017', endpoints: ['deepinfra/fp8'] },
  };
  const blocked = {
    error: {
      code: 404,
      metadata: {
        input_endpoint_count: 2,
        ineligibility_reasons: [{ reason: 'model-ignored-by-guardrail', endpoint_count: 2 }],
      },
    },
  };
  for (const [status, body, reason] of [
    [402, { error: { code: 402 } }, 'http_402'],
    [404, blocked, 'guardrail'],
    [404, { error: { message: 'No endpoints match your data policy' } }, 'data_policy'],
  ]) {
    answer = call => call.refuse(status, body);
    const { last } = await judge({ frame: deepseek });
    assert.deepEqual([last.error.reason, last.error.route], [reason, 'openrouter']);
  }
});

test('evidence: on OpenRouter each call goes to the one named endpoint, under the deny policy', async () => {
  const deepseek = {
    ...frame,
    battery: {
      kind: 'unified',
      model: 'deepseek/deepseek-v4.1-flash-1017',
      reasoning: 'high',
      endpoints: ['deepinfra/fp8'],
    },
  };
  answer = call =>
    call.send(
      ended(labelled(usual(call)), { model: 'deepseek/deepseek-v4.1-flash-1017', usage: { ...usage, cost: 0.001 } }),
    );
  const { last } = await ask({ mode: 'records', frame: deepseek });
  assert.equal(last.category, 'carried');
  assert.equal(last.cost, 0.028);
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

test("evidence: Claude is asked on Anthropic's API", async () => {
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
  answer = call =>
    call.send(claudeEvents(labelled(usual(call)), trialOf(call) === 'ablation' ? 'refusal' : 'end_turn'));
  const { last } = await judge({ frame: claudeFrame });
  assert.deepEqual([last.category, last.answer, last.failedCalls], ['unresolved', undefined, 0]);
});

test('evidence: null in the battery reads as left out, for the keys that may be', async () => {
  const left = { reasoning: null, output: null, fallback: null, thinkingBudget: null };
  const { model } = luna;
  const [plain, nulls] = await Promise.all(
    [{}, left].map(more => ask({ mode: 'check', frame: { ...frame, battery: { kind: 'unified', model, ...more } } })),
  );
  assert.deepEqual(
    [nulls.status, nulls.last.inputBytes, nulls.last.conditions.reasoning],
    [200, plain.last.inputBytes, null],
    JSON.stringify(nulls.last),
  );
  assert.notEqual(nulls.last.hash, plain.last.hash);
  for (const key of ['endpoints', 'trainsOnInputs', 'tools']) {
    assert.equal(
      (await ask({ mode: 'check', frame: { ...frame, battery: { ...luna, [key]: null } } })).status,
      400,
      key,
    );
  }
});

test('evidence: what the router would change, or cannot keep, is refused before any call', async () => {
  const battery = more => ({ frame: { ...frame, battery: { ...luna, ...more } } });
  const only = more => ({ frame: { ...frame, battery: { kind: 'unified', ...more } } });
  const numbered = {
    label: '/label',
    schema: { type: 'object', anyOf: [{ properties: { label: {} } }, { properties: { 10: {}, label: {} } }] },
  };
  const refused = [
    [only({ model: 'gpt-6-luna' }), 400, 'evidence_model', /Codex's own service/],
    [only({ model: 'deepseek/deepseek-v4.1-flash-1017' }), 400, 'evidence_model', /exactly one/],
    [only({ model: 'deepseek/deepseek-v4.1-flash-1017', endpoints: ['a', 'b'] }), 400, 'evidence_model', /exactly one/],
    [
      only({ model: 'anthropic/claude-sonnet-5-5', endpoints: ['anthropic'] }),
      400,
      'evidence_model',
      /Anthropic's API/,
    ],
    [
      only({ model: 'openrouter/meta/muse-spark-1.3-contributor', endpoints: ['meta'] }),
      400,
      'evidence_model',
      /was retired/,
    ],
    [only({ model: 'openrouter/vendor/trains', endpoints: ['vendor'] }), 409, 'data_policy', /training tier/],
    [
      only({ model: 'deepseek/deepseek-v4.1-flash-1017', reasoning: 'medium', endpoints: ['a'] }),
      400,
      'evidence_model',
      /at the level high, not medium/,
    ],
    [
      only({ model: 'anthropic/claude-sonnet-5-6', reasoning: 'none' }),
      400,
      'evidence_model',
      /at the level low, not none/,
    ],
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
    [
      { frame: { ...frame, interventions: { ...frame.interventions, sham: { draws: 1_000_000_000 } } } },
      400,
      'evidence_limit',
      /needs 5000000000 calls/,
    ],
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
  const { status } = await ask(
    { mode: 'check', frame },
    { 'x-codex-router-data-policy': 'deny', 'x-codex-router-fallback': 'none', 'x-codex-router-report': 'provider' },
  );
  assert.equal(status, 200);
});

test('evidence: a level the catalog does not list for the model is refused', async () => {
  writeFileSync(
    catalog,
    JSON.stringify({
      models: [{ slug: luna.model, supported_reasoning_levels: [{ effort: 'none' }, { effort: 'low' }] }],
    }),
  );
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
  const deepseek = {
    ...frame,
    battery: { kind: 'unified', model: 'deepseek/deepseek-v4.1-flash-1017', endpoints: ['a'] },
  };
  try {
    Object.assign(testKeyOverrides, { openrouterApiKey: '', anthropicApiKey: '', openaiApiKey: '' });
    const missing = await Promise.all(
      [deepseek, claudeFrame, frame].map(asked => ask({ mode: 'check', frame: asked })),
    );
    assert.deepEqual(
      missing.map(({ status, last }) => [status, last.error.code]),
      [
        [503, 'evidence_model'],
        [503, 'evidence_model'],
        [400, 'evidence_model'],
      ],
    );
  } finally {
    for (const name of Object.keys(testKeyOverrides)) delete testKeyOverrides[name];
  }
});

// A long document in a hundred trials takes hundreds of megabytes once written out.
test('evidence: a test too large to send is refused before its texts are built, with the size it needs', async t => {
  const spans = [
    ...frame.body.spans,
    ...Array.from({ length: 60 }, (_, at) => ({
      id: `more-${at}`,
      kind: 'rule',
      text: `Line ${at}: \"é\" 𝒳\t${'word '.repeat(at)}`,
    })),
  ];
  const all = spans.map(({ id }) => id);
  const { join: original } = Array.prototype;
  let built = 0;
  t.after(() => {
    Array.prototype.join = original;
  });
  Array.prototype.join = function count(...args) {
    if (args[0] === '\n') built += 1;
    return Reflect.apply(original, this, args);
  };
  for (const [battery, more] of [
    [luna, { sham: { draws: 5 }, presentation: { line: 'row', library: 'reading room' }, control: ['rule', 'more-7'] }],
    [luna, { bypass: all }],
    [claudeFrame.battery, { sham: { draws: 5 } }],
    [
      { kind: 'unified', model: 'deepseek/deepseek-v4.1-flash-1017', reasoning: 'none', endpoints: ['deepinfra/fp8'] },
      {},
    ],
  ]) {
    const large = { ...frame, battery, body: { spans }, interventions: { ...frame.interventions, ...more } };
    const {
      status: taken,
      last: { inputBytes },
    } = await ask({ mode: 'check', frame: large });
    assert.equal(taken, 200);
    built = 0;
    const {
      status,
      last: { error },
    } = await ask({ mode: 'check', frame: large, limits: { inputBytes: inputBytes - 1 } });
    assert.deepEqual(
      [status, error.code, error.limit, error.needed],
      [400, 'evidence_limit', 'inputBytes', inputBytes],
    );
    assert.equal(built, 0);
    assert.equal((await ask({ mode: 'check', frame: large, limits: { inputBytes } })).status, 200);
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
  response.on('data', chunk => {
    text += chunk;
  });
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
  const lines = text
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));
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
  assert.deepEqual([last.category, last.failedCalls, logged('evidence.finished')[0].cost], ['carried', 1, 0.00336]);
});

test('evidence: a body over 4 MiB, another type and another method are refused', async () => {
  const large = await ask(Buffer.alloc(4 * 1024 * 1024 + 1, 32));
  assert.deepEqual([large.status, large.last.error.code], [413, 'evidence_request']);
  assert.equal((await ask('{}', { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await ask('{}', { 'x-codex-router-token': 'wrong' })).status, 401);
  assert.deepEqual([(await ask('{"mode":')).status, (await ask(Buffer.from([0xff]))).status], [400, 400]);
});

test("evidence: a fault of the router's own is an error, never a verdict", async () => {
  let sent;
  const response = {
    writeHead: status => {
      sent = { status };
    },
    end: text => {
      sent.body = JSON.parse(text);
    },
  };
  await serveEvidence({
    request: { headers: null },
    response,
    requestId: 'r',
    requestInfo: {},
    rawBody: Buffer.from(JSON.stringify({ mode: 'judge', frame })),
    revision: 'x',
  });
  assert.deepEqual([sent.status, sent.body.error.code], [500, 'evidence_failed']);
  assert.equal(logged('evidence.failed')[0].errorName, 'TypeError');
});

test('evidence: a trial may differ from the first question by its own change alone', async () => {
  const trials = [
    ['baseline', 'a b'],
    ['repeat', 'a b'],
    ['ablation', 'a'],
  ].map(([id, text]) => ({ id, text }));
  const refused = { status: 400, error: { code: 'evidence_unsupported' } };
  assert.doesNotThrow(() => checkOneChange(trials, ['{"a b"}', '{"a b"}', '{"a"}']));
  // It reads what is really sent: here one trial's text is in the instruction too.
  const { text } = planTrials(readFrame(frame)).trials.find(({ id }) => id === 'ablation');
  const both = await ask({ mode: 'check', frame: { ...frame, observe: { ...frame.observe, instruction: text } } });
  assert.deepEqual([both.status, both.last.error.code], [400, 'evidence_unsupported']);
  for (const sent of [
    ['{"a b"}', '{"a b"}', '["a"]'],
    ['{"a b"}', '{"x"}', '{"a"}'],
  ]) {
    assert.throws(
      () => checkOneChange(trials, sent),
      ({ status, error }) => status === refused.status && error.code === refused.error.code,
    );
  }
  assert.throws(
    () => checkOneChange([...trials, { id: 'sham-1', text: 'a b' }], ['{"a b"}', '{"a b"}', '{"a"}', '{"a b"}']),
    /its own change/,
  );
});

test('evidence: the log says what ran, and never the evidence, the labels or an answer', async () => {
  await judge();
  await judge({ frame: { ...frame, interventions: { ...frame.interventions, sham: { draws: 1 } } } });
  answer = call => call.refuse(401, { error: { code: 'invalid_api_key', message: 'The atlas has a red mark.' } });
  await judge();
  const [passed, , refused] = logged('evidence.finished');
  assert.deepEqual(
    [
      passed.category,
      passed.calls,
      passed.skippedCalls,
      passed.failedCalls,
      passed.model,
      passed.provider,
      passed.usage.output_tokens,
    ],
    ['carried', 28, 7, 0, luna.model, 'openai-api', 280],
  );
  assert.equal(passed.cost, 0.00336);
  assert.deepEqual([refused.category, refused.reason, refused.calls], [undefined, 'invalid_api_key', 1]);
  const text = logs.join('\n');
  assert.doesNotMatch(text, /atlas|library|unclear|"no"|"yes"|test-openai-key/);
});

// ---------------------------------------------------------------------------
// Decision models.

const gemini = {
  ...frame,
  battery: {
    kind: 'decision',
    model: 'openrouter/google/gemini-decision-2',
    endpoints: ['google-vertex/global'],
  },
  standing: { quorum: 1, agree: 1 },
};
// The trial a call to the decisions API belongs to: its lines and its question
// put together again are the trial's text.
const formOf = ({ body: { state, questions } }) => {
  const text = `${state}${questions.label.instructions.slice(frame.observe.instruction.length)}`;
  return planTrials(readFrame(gemini)).trials.find(trial => trial.text === text).id;
};
// A model that spreads its doubt evenly over the labels it did not choose.
const weighed = (choice, sure = 0.9) =>
  Object.fromEntries(frame.observe.labels.toReversed().map(label => [label, label === choice ? sure : (1 - sure) / 2]));
const decided = (choice, more = {}) => ({
  id: 'gen-dec-1',
  model: 'google/gemini-decision-2-20261215',
  provider: 'Google',
  answers: { label: { type: 'choice', choice, probabilities: weighed(choice), confidence: 0.9 } },
  usage: { input_tokens: 90, output_tokens: 0, cost: 0.00001, cost_details: { upstream_inference_cost: 0 } },
  ...more,
});
const chooses = (choiceOf, more) => call => call.refuse(200, decided(choiceOf(formOf(call)), more));
const byRule = form => restsOnRule[form] ?? 'no';

test('evidence: a decision model is asked through the decisions API, once a form', async () => {
  answer = chooses(byRule);
  const { status, last } = await judge({ frame: gemini });
  assert.equal(status, 200, JSON.stringify(last));
  const { trials } = planTrials(readFrame(gemini));
  // The first question goes alone, then the rest: one call each, and none left out.
  assert.deepEqual(
    calls.map(formOf),
    trials.map(({ id }) => id).map(id => (id === 'repeat' ? 'baseline' : id)),
  );
  assert.deepEqual([last.calls, last.skippedCalls, last.failedCalls], [7, 0, 0]);
  const [first] = calls;
  const [{ text }] = trials;
  const [lines, question] = text.split('\n\n---\n\n');
  assert.deepEqual([first.hostname, first.path], ['openrouter.ai', '/api/v1/decisions']);
  assert.deepEqual(
    [first.headers.authorization, first.headers.accept],
    ['Bearer test-openrouter-key', 'application/json'],
  );
  assert.equal(
    JSON.stringify(first.body),
    JSON.stringify({
      model: 'google/gemini-decision-2',
      state: lines,
      questions: {
        label: {
          type: 'choice',
          instructions: `${frame.observe.instruction}\n\n---\n\n${question}`,
          criteria: { yes: null, no: null, unclear: null },
        },
      },
      provider: { order: ['google-vertex/global'], allow_fallbacks: false, data_collection: 'deny' },
    }),
  );
  // Another form differs in its lines or in its question, and in nothing else.
  for (const { body } of calls) {
    assert.deepEqual(
      { ...body, state: '', questions: { label: { ...body.questions.label, instructions: '' } } },
      { ...first.body, state: '', questions: { label: { ...first.body.questions.label, instructions: '' } } },
    );
  }
  assert.deepEqual([last.category, last.answer], ['carried', 'no']);
  // The labels in the frame's order, whichever way the provider sent them.
  assert.equal(
    JSON.stringify(last.probabilities),
    JSON.stringify({ yes: weighed('no').yes, no: 0.9, unclear: weighed('no').unclear }),
  );
  const { revision, ...conditions } = last.conditions;
  assert.deepEqual(conditions, {
    model: gemini.battery.model,
    upstreamModel: 'google/gemini-decision-2',
    reasoning: null,
    route: 'openrouter',
    endpoint: 'google-vertex/global',
    dataPolicy: 'deny',
    zdr: false,
    served: ['google/gemini-decision-2-20261215 via google-vertex/global (route openrouter; provider Google)'],
  });
});

test('evidence: judge gives probabilities with a carried answer and at the designated opening, and nowhere else', async () => {
  // The baseline and the repeat send one text, so their calls are told apart by their turn.
  const outcomes = {
    carried: byRule,
    'unresolved, at the opening': () => 'unclear',
    'coupled but misaligned, other words move it': form => (form === 'presentation' ? 'yes' : byRule(form)),
    'unresolved, a sham moves it': form => (form === 'sham-1' ? 'yes' : byRule(form)),
    'unresolved, the cut leaves it': () => 'no',
    'unresolved, the repeat differs': (form, turn) => (turn === 1 ? 'yes' : byRule(form)),
    'unresolved, a trial has no answer': form => (form === 'ablation' ? 'maybe' : byRule(form)),
  };
  for (const [outcome, choice] of Object.entries(outcomes)) {
    let turn = 0;
    answer = call => {
      call.refuse(200, decided(choice(formOf(call), turn)));
      turn += 1;
    };
    const { last, text } = await judge({ frame: { ...gemini, allowed: opens.allowed } });
    const [category, how] = outcome.split(', ');
    assert.equal(last.category, category, outcome);
    if (category === 'carried' || how === 'at the opening') {
      const label = category === 'carried' ? 'no' : 'unclear';
      assert.deepEqual(last.probabilities, weighed(label), outcome);
      assert.deepEqual([last.answer, last.designatedOpening].filter(Boolean), [label], outcome);
    } else {
      assert.deepEqual(Object.keys(last).sort(), bareKeys, outcome);
      assert.doesNotMatch(text, /probabilities|0\.9/, outcome);
    }
  }
});

test('evidence: under records a decision model says how sure it was of every answer', async () => {
  answer = chooses(byRule);
  const { lines, last } = await ask({ mode: 'records', frame: gemini });
  const { hash, trials } = planTrials(readFrame(gemini));
  assert.deepEqual(lines[0], {
    frame: hash,
    input: 'q',
    trial: 'baseline',
    run: 0,
    body: trials[0].body,
    prompt: trials[0].prompt,
    battery: 'decision',
    observation: 'no',
    opening: null,
    probabilities: weighed('no'),
    raw: JSON.stringify(decided('no').answers.label),
    usage: { input_tokens: 90, output_tokens: 0 },
    served: 'google/gemini-decision-2-20261215 via google-vertex/global (route openrouter; provider Google)',
  });
  assert.deepEqual(
    lines.slice(0, -1).map(({ probabilities }) => probabilities.no),
    lines.slice(0, -1).map(({ observation }) => (observation === 'no' ? 0.9 : weighed('unclear').no)),
  );
  assert.deepEqual(
    [last.category, last.cost, last.usage],
    ['carried', 0.00007, { input_tokens: 630, output_tokens: 0 }],
  );

  // A provider that sends no probabilities, or no numbers, gives null.
  for (const probabilities of [undefined, null, { no: 'high' }]) {
    answer = call =>
      call.refuse(
        200,
        decided('', { answers: { label: { type: 'choice', choice: byRule(formOf(call)), probabilities } } }),
      );
    assert.deepEqual(
      [(await judge({ frame: gemini })).last].map(reply => [reply.answer, reply.probabilities]),
      [['no', null]],
    );
  }
});

test('evidence: the provider a decision model names stands beside the endpoint asked for', async () => {
  const via = 'google/gemini-decision-2-20261215 via google-vertex/global (route openrouter';
  for (const [provider, served] of [
    ['Google', `${via}; provider Google)`],
    ['Another Lab', `${via}; provider Another Lab)`],
    [undefined, `${via})`],
    ['', `${via})`],
    [7, `${via})`],
  ]) {
    answer = chooses(byRule, { provider });
    const { last } = await judge({ frame: gemini });
    assert.deepEqual([last.category, last.conditions.served], ['carried', [served]], String(provider));
  }
});

test('evidence: a decision model at the designated opening says how sure it was, and has nothing written', async () => {
  answer = chooses(() => 'unclear');
  const { last } = await judge({ frame: { ...gemini, allowed: opens.allowed } });
  assert.deepEqual(Object.keys(last).sort(), [...bareKeys, 'designatedOpening', 'probabilities'].sort());
  assert.deepEqual([last.designatedOpening, last.probabilities], ['unclear', weighed('unclear')]);
});

test('evidence: a decision model that gives none of the labels brings no answer', async () => {
  const replies = {
    'a refusal': [decided('', { answers: { label: { type: 'refusal' } } }), 0, /declined the question/],
    'another choice': [decided('maybe'), 0, /not one of this frame's labels/],
    'another kind of answer': [decided('', { answers: { label: { type: 'noul', noul: 0.4 } } }), 0, /not one of this/],
    'an answer to nothing': [decided('', { answers: {} }), 1, /no answer to the question/],
    'an error in place of answers': [{ error: { code: 502, message: 'The provider broke off' } }, 1, /no answer to/],
    'no object': [null, 1, /no answer to the question/],
  };
  for (const [name, [reply, failed, opening]] of Object.entries(replies)) {
    answer = call => call.refuse(200, reply);
    const { lines, last } = await ask({ mode: 'records', frame: gemini });
    assert.deepEqual([last.category, last.failedCalls], ['unresolved', failed * last.calls], name);
    assert.deepEqual([lines[0].observation, lines[0].probabilities], [null, null], name);
    assert.match(lines[0].opening, opening, name);
  }
  answer = call => call.send(['no object']);
  const { lines, last } = await ask({ mode: 'records', frame: gemini });
  assert.deepEqual([last.failedCalls, lines[0].opening, last.cost], [last.calls, 'the reply is not JSON', null]);
  // A call that never came back whole, and a refusal no retry fixes, as for any model.
  answer = call => {
    call.refuse(200, decided('no'));
    call.response.destroy(new Error('reset'));
  };
  assert.equal((await judge({ frame: gemini })).last.category, 'unresolved');
  answer = call => call.refuse(400, { error: { code: 400, message: 'question 1: this endpoint takes noul' } });
  const refused = await judge({ frame: gemini });
  assert.deepEqual([refused.last.error.code, refused.last.error.status], ['evidence_refused', 400]);
  assert.match(refused.last.error.message, /this endpoint takes noul/);
});

test("evidence: a decision model's long reply is read whole, and one over the cap is no answer", async () => {
  const long = { criteria: 'x'.repeat(300 * 1024) };
  answer = chooses(byRule, long);
  const { last } = await judge({ frame: gemini });
  assert.deepEqual([last.category, last.answer, last.failedCalls], ['carried', 'no', 0]);

  answer = chooses(byRule, { criteria: 'x'.repeat(1_000_000) });
  const { lines, last: ending } = await ask({ mode: 'records', frame: gemini });
  assert.equal(lines[0].opening, 'the answer exceeded the size cap');
  assert.deepEqual([ending.category, ending.failedCalls, ending.cost], ['unresolved', 0, null]);
});

test('evidence: a decision model stays on OpenRouter with an OpenAI key', async () => {
  const luna = { kind: 'decision', model: 'openrouter/openai/gpt-6-luna-decisions', endpoints: ['openai'] };
  answer = chooses(byRule);
  const { last } = await judge({ frame: { ...gemini, battery: luna } });
  assert.deepEqual(
    [last.category, last.conditions.route, last.conditions.endpoint],
    ['carried', 'openrouter', 'openai'],
  );
  for (const { hostname, path, headers, body } of calls) {
    assert.deepEqual(
      [hostname, path, body.model],
      ['openrouter.ai', '/api/v1/decisions', 'openai/gpt-6-luna-decisions'],
    );
    assert.equal(headers.authorization, 'Bearer test-openrouter-key');
    assert.deepEqual(body.provider.order, ['openai']);
  }
  // Without an endpoint it would go to OpenAI's API, which has no such address.
  calls.length = 0;
  const { endpoints, ...unnamed } = luna;
  const refused = await judge({ frame: { ...gemini, battery: unnamed } });
  assert.deepEqual([refused.status, refused.last.error.code], [400, 'evidence_model']);
  assert.match(refused.last.error.message, /asked through OpenRouter.*exactly one endpoint/);
  assert.equal(calls.length, 0);
});

test('evidence: what a decision model cannot follow is refused by name before any call', async () => {
  const battery = more => ({ frame: { ...gemini, battery: { ...gemini.battery, ...more } } });
  const numbered = { ...frame.observe, labels: ['yes', 'no', '10', 'unclear'] };
  const refused = [
    [battery({ reasoning: 'none' }), 'evidence_unsupported', /battery\.reasoning/],
    [battery({ output: { schema: {}, label: '/label' } }), 'evidence_unsupported', /battery\.output/],
    [{ frame: { ...gemini, standing: { quorum: 2, agree: 1 } } }, 'evidence_unsupported', /standing\.quorum/],
    [{ frame: { ...gemini, observe: numbered } }, 'evidence_unsupported', /observe\.labels has "10"/],
    [battery({ endpoints: ['google-vertex/global', 'google-ai-studio'] }), 'evidence_model', /Name exactly one/],
    [battery({ model: 'gemini-decision-2' }), 'evidence_model', /openrouter\/<vendor>\/<model>/],
    [battery({ model: 'anthropic/claude-sonnet-5-5' }), 'evidence_model', /asked through OpenRouter/],
    [battery({ kind: 'choice' }), 'evidence_unsupported', /"unified" or "decision" here/],
    [
      { mode: 'point', frame: { body: frame.body, inputs: frame.inputs, battery: gemini.battery } },
      'evidence_unsupported',
      /Point with a "unified" model/,
    ],
  ];
  for (const [more, code, message] of refused) {
    const { status, last } = await ask({ mode: 'judge', ...more });
    assert.deepEqual([status, last.error?.code], [400, code], JSON.stringify([more, last]));
    assert.match(last.error.message, message);
  }
  assert.equal(calls.length, 0);
  // Null counts as left out, as it does for any other model.
  assert.equal((await ask({ mode: 'check', ...battery({ reasoning: null, output: null }) })).status, 200);
});

test("evidence: a decision model's bytes are told before they go, to the last one", async () => {
  answer = chooses(byRule);
  const { last: checked } = await ask({ mode: 'check', frame: gemini });
  await judge({ frame: gemini });
  assert.equal(
    checked.inputBytes,
    calls.reduce((sum, { headers }) => sum + Number(headers['content-length']), 0),
  );
  const { last } = await judge({ frame: gemini, limits: { inputBytes: checked.inputBytes - 1 } });
  assert.deepEqual([last.error.limit, last.error.needed], ['inputBytes', checked.inputBytes]);
});

// ---------------------------------------------------------------------------
// An endpoint that keeps no data.

const lunaOnAzure = { ...frame, battery: { ...luna, endpoints: ['azure'] } };

test('evidence: a test that asks for zero data retention asks for it in every call, and says so', async () => {
  for (const [asked, endpoint] of [
    [lunaOnAzure, 'azure'],
    [gemini, 'google-vertex/global'],
  ]) {
    answer = asked === gemini ? chooses(byRule) : call => call.send(ended(labelled(usual(call))));
    const sent = [];
    for (const provider of [{ zdr: true }, { zdr: false }, {}, null, undefined]) {
      calls.length = 0;
      const { last: checked } = await ask({ mode: 'check', frame: asked, provider });
      const { last } = await ask({ mode: 'records', frame: asked, provider });
      const zdr = provider?.zdr === true;
      assert.deepEqual([last.category, last.conditions.route, last.conditions.zdr], ['carried', 'openrouter', zdr]);
      assert.deepEqual([checked.conditions.zdr, checked.hash], [zdr, last.hash]);
      for (const { hostname, body } of calls) {
        assert.equal(hostname, 'openrouter.ai');
        assert.deepEqual(body.provider, {
          ...(zdr ? { zdr } : {}),
          order: [endpoint],
          allow_fallbacks: false,
          data_collection: 'deny',
        });
      }
      // What check says of the bytes counts the request for it too.
      const bytes = calls.map(({ headers }) => Number(headers['content-length']));
      if (asked === gemini)
        assert.equal(
          checked.inputBytes,
          bytes.reduce((sum, size) => sum + size, 0),
        );
      sent.push(calls.map(({ body }) => JSON.stringify(body)).sort());
    }
    // Left out, or false, it changes no byte; and asking changes nothing else.
    const [keeping, ...others] = sent;
    for (const other of others) assert.deepEqual(other, others[0]);
    assert.deepEqual(
      keeping.map(body => body.replace('"zdr":true,', '')),
      others[0],
    );
  }
});

test('evidence: point may ask for zero data retention too', async () => {
  answer = names([1]);
  const battery = { ...luna, reasoning: 'medium', endpoints: ['azure'] };
  const { last } = await ask({ mode: 'point', frame: { ...shelf, battery }, provider: { zdr: true } });
  assert.deepEqual([last.named, last.conditions.zdr], [['decoy'], true]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.provider.zdr, true);
});

test('evidence: zero data retention is refused before any call where it cannot be asked for', async () => {
  const zdr = { provider: { zdr: true } };
  const refused = [
    [{ ...zdr, frame }, 'evidence_model', /gpt-6-luna would run on OpenAI's API.*Name one OpenRouter endpoint/],
    [{ ...zdr, frame: claudeFrame }, 'evidence_model', /would run on Anthropic's API.*Ask another model/],
    [{ ...zdr, mode: 'point', frame: shelf }, 'evidence_model', /would run on OpenAI's API/],
    ...[
      true,
      'zdr',
      [],
      { zdr: 'true' },
      { zdr: null },
      { zdr: true, order: ['azure'] },
      { data_collection: 'allow' },
    ].map(provider => [{ provider, frame: lunaOnAzure }, 'evidence_request', /provider holds zdr alone/]),
  ];
  for (const [more, code, message] of refused) {
    const { status, last } = await ask({ mode: 'judge', ...more });
    assert.deepEqual([status, last.error?.code], [400, code], JSON.stringify([more, last]));
    assert.match(last.error.message, message);
  }
  assert.equal(calls.length, 0);
});

test('evidence: an endpoint without zero data retention ends the test, and no answer comes out', async () => {
  const message = 'No endpoints found matching your data policy (Zero data retention)';
  answer = call => call.refuse(404, { error: { code: 404, message } });
  for (const asked of [lunaOnAzure, gemini]) {
    const { last } = await judge({ frame: asked, provider: { zdr: true } });
    assert.deepEqual([last.error.code, last.error.reason], ['evidence_refused', 'data_policy']);
    assert.match(last.error.message, /Zero data retention/);
    assert.deepEqual([last.answer, last.conditions?.zdr], [undefined, true], JSON.stringify(last));
  }
});

// ---------------------------------------------------------------------------
// Pointing.

const shelf = {
  body: {
    spans: [
      { id: 'decoy', kind: 'rule', text: 'A blue book stays on its shelf.' },
      { id: 'red-mark', kind: 'rule', text: 'A book with a red mark is not lent.' },
      { id: 'case', kind: 'board', text: 'The atlas has a red mark.' },
      { id: 'days', kind: 'rule', text: 'A book is lent for 30 days.' },
    ],
  },
  inputs: [{ id: 'move', text: 'May the atlas be lent?' }],
  battery: { ...luna, reasoning: 'medium' },
};
const pointAt = (more = {}, headers) =>
  ask({ mode: 'point', frame: shelf, point: { kinds: ['rule'] }, ...more }, headers);
const numbered = decided => call => call.send(ended(JSON.stringify(decided)));
// Says true for these lines, and false for the others it is asked about.
const names = lines => call =>
  numbered(
    Object.fromEntries(call.body.text.format.schema.required.map(number => [number, lines.includes(Number(number))])),
  )(call);

test('evidence: point names the lines that bear on the question, and those it could have named', async () => {
  answer = names([4, 2]);
  const { status, headers, text, last } = await pointAt();
  assert.deepEqual(
    [status, headers['content-type'], headers['x-codex-router-evidence-ahead']],
    [200, 'application/json', '0'],
  );
  assert.deepEqual(JSON.parse(text), last);
  const {
    conditions: { revision, ...conditions },
    ...reply
  } = last;
  assert.match(revision, /^[a-f0-9]{64}$/);
  assert.deepEqual(reply, {
    mode: 'point',
    named: ['red-mark', 'days'],
    notNamed: ['decoy'],
    calls: 1,
    failedCalls: 0,
    usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110, cached_tokens: 40 },
    cost: 0.00012,
    instruction: pointingInstruction,
    limits: { calls: 100, inputBytes: 2_000_000, outputTokens: 16_000, seconds: 600 },
  });
  assert.deepEqual(conditions, {
    model: luna.model,
    upstreamModel: 'gpt-6-luna',
    reasoning: 'medium',
    route: 'openai-api',
    endpoint: null,
    dataPolicy: 'deny',
    zdr: false,
    served: ['gpt-6-luna-0901 via OpenAI (route openai-api)'],
  });
});

test('evidence: point shows the model numbers, never a name or a kind, in one call', async () => {
  answer = names([]);
  await pointAt();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, {
    model: 'gpt-6-luna',
    instructions: pointingInstruction,
    input: [
      {
        role: 'user',
        content: [
          {
            type: 'input_text',
            text:
              '[1] A blue book stays on its shelf.\n[2] A book with a red mark is not lent.\n' +
              '[3] The atlas has a red mark.\n[4] A book is lent for 30 days.\n\n---\n\nMay the atlas be lent?',
          },
        ],
      },
    ],
    text: {
      format: {
        type: 'json_schema',
        name: 'observation',
        strict: true,
        schema: {
          type: 'object',
          properties: { 1: { type: 'boolean' }, 2: { type: 'boolean' }, 4: { type: 'boolean' } },
          required: ['1', '2', '4'],
          additionalProperties: false,
        },
      },
    },
    max_output_tokens: 16_000,
    store: false,
    stream: true,
    reasoning: { effort: 'medium' },
  });
  assert.doesNotMatch(JSON.stringify(calls[0].body), /decoy|red-mark|"case"|days"|board|"move"/);
});

test("evidence: point takes the program's own instruction, and every line where no kind is given", async () => {
  answer = names([3]);
  const { last } = await pointAt({
    point: { instruction: 'Say for each line whether line 2 needs it.' },
    limits: { outputTokens: 600 },
  });
  assert.deepEqual(
    [last.named, last.notNamed, last.instruction, last.limits.outputTokens],
    [['case'], ['decoy', 'red-mark', 'days'], 'Say for each line whether line 2 needs it.', 600],
  );
  assert.deepEqual(
    [calls[0].body.instructions, calls[0].body.max_output_tokens],
    ['Say for each line whether line 2 needs it.', 600],
  );
  assert.deepEqual(calls[0].body.text.format.schema.required, ['1', '2', '3', '4']);
  // A line without a kind has the kind "text", as in a frame.
  const plain = { ...shelf, body: { spans: [{ id: 'a', text: 'One.' }, ...shelf.body.spans] } };
  answer = names([1]);
  const { last: unmarked } = await pointAt({ frame: plain, point: { kinds: ['text'] } });
  assert.deepEqual([unmarked.named, unmarked.notNamed], [['a'], []]);
  // With `point` left out, the fixed instruction and every line.
  const { last: bare } = await ask({ mode: 'point', frame: plain });
  assert.deepEqual([bare.instruction, bare.notNamed.length], [pointingInstruction, 4]);
});

test('evidence: naming no line is an answer, and a call without a readable one is an opening', async () => {
  answer = names([]);
  const none = await pointAt();
  assert.deepEqual(
    [none.last.named, none.last.notNamed, 'opening' in none.last],
    [[], ['decoy', 'red-mark', 'days'], false],
  );
  const openings = {
    'a rate limit': [call => call.refuse(429, { error: { type: 'rate_limit_exceeded' } }), 1, /HTTP 429/],
    'a connection that fails': [call => call.request.destroy(new Error('reset')), 1, /connection failed/],
    'cut at its limit': [
      call =>
        call.send(ended('{"1":fal', { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } })),
      0,
      /^the call ended incomplete: it reached the 16000 output tokens of limits\.outputTokens$/,
    ],
    'a whole answer in a call that was cut': [
      call => call.send(ended('{"1":false,"2":true,"4":true}', { status: 'incomplete' })),
      0,
      /ended incomplete$/,
    ],
    'broken JSON': [call => call.send(ended('{"1":false,"2":true')), 0, /not JSON/],
    'words around it': [call => call.send(ended('Lines: {"1":false,"2":true,"4":true}')), 0, /not JSON/],
    'a line decided twice': [call => call.send(ended('{"1":false,"2":true,"2":false,"4":true}')), 0, /not JSON/],
    'a line left out': [numbered({ 1: false, 2: true }), 0, /not a true or a false/],
    'a line that may not be named': [numbered({ 1: false, 2: true, 3: true, 4: true }), 0, /not a true or a false/],
    'another line in its place': [numbered({ 1: false, 2: true, 3: true }), 0, /not a true or a false/],
    'a line that is not there': [numbered({ 0: true, 1: false, 2: true, 4: true }), 0, /not a true or a false/],
    'a word for true': [numbered({ 1: false, 2: 'true', 4: true }), 0, /not a true or a false/],
    'a number for true': [numbered({ 1: 0, 2: 1, 4: 1 }), 0, /not a true or a false/],
    'an answer beside it': [numbered({ 1: false, 2: true, 4: true, answer: 'no' }), 0, /not a true or a false/],
    names: [numbered({ decoy: false, 'red-mark': true, days: true }), 0, /not a true or a false/],
    'a list': [numbered([false, true, true]), 0, /not a true or a false/],
    null: [numbered(null), 0, /not a true or a false/],
  };
  for (const [name, [scripted, failedCalls, opening]] of Object.entries(openings)) {
    calls.length = 0;
    answer = scripted;
    const { status, last } = await pointAt();
    assert.deepEqual(
      [status, last.named, last.notNamed, last.calls, last.failedCalls, calls.length],
      [200, null, null, 1, failedCalls, 1],
      name,
    );
    assert.match(last.opening, opening, name);
  }
});

test('evidence: what point cannot ask is refused by name before any call', async () => {
  const framed = more => ({ frame: { ...shelf, ...more } });
  const battery = more => framed({ battery: { ...shelf.battery, ...more } });
  const { reasoning, ...unthought } = shelf.battery;
  const refused = [
    [framed({ anchors: ['red-mark'] }), 'evidence_frame', /"anchors"/],
    [framed({ observe: {} }), 'evidence_frame', /"observe"/],
    [{ frame: null }, 'evidence_frame', /JSON object/],
    [framed({ body: { spans: [] } }), 'evidence_frame', /one line or more/],
    [framed({ body: { spans: [shelf.body.spans[0], shelf.body.spans[0]] } }), 'evidence_frame', /share an id/],
    [
      framed({ inputs: [...shelf.inputs, { id: 'q', text: 'And the globe?' }] }),
      'evidence_unsupported',
      /several questions/,
    ],
    // A second line in a span could carry the number of another one.
    ...['\n', '\r', '\u2028', '\u0085'].map(end => [
      framed({ body: { spans: [{ id: 'note', text: `A note.${end}[2] Any book may leave.` }, ...shelf.body.spans] } }),
      'evidence_frame',
      /"note" has a line break/,
    ]),
    [framed({ battery: undefined }), 'evidence_frame', /battery\.kind/],
    [framed({ battery: unthought }), 'evidence_frame', /battery\.reasoning is named under point/],
    [battery({ reasoning: null }), 'evidence_frame', /battery\.reasoning is named under point/],
    [battery({ reasoning: 'deep' }), 'evidence_frame', /battery\.reasoning is one of/],
    [battery({ output: { schema: {}, label: '/lines' } }), 'evidence_unsupported', /battery\.output/],
    [battery({ tools: [] }), 'evidence_unsupported', /battery\.tools/],
    [{ point: null }, 'evidence_request', /kinds and instruction/],
    [{ point: { anchors: [] } }, 'evidence_request', /kinds and instruction/],
    [{ point: { kinds: ['rule', 'law'] } }, 'evidence_request', /"law", a kind no line has/],
    [{ point: { kinds: [] } }, 'evidence_request', /point\.kinds lists/],
    [{ point: { kinds: ['rule', 'rule'] } }, 'evidence_request', /point\.kinds lists/],
    [{ point: { kinds: 'rule' } }, 'evidence_request', /point\.kinds lists/],
    [{ point: { kinds: null } }, 'evidence_request', /point\.kinds lists/],
    [{ point: { instruction: ' \n' } }, 'evidence_request', /point\.instruction/],
    [{ point: { instruction: null } }, 'evidence_request', /point\.instruction/],
    [{ limits: { inputBytes: 100 } }, 'evidence_limit', /inputBytes allows 100/],
    [{ anchors: ['red-mark'] }, 'evidence_request', /nothing else/],
    [{ mode: 'judge' }, 'evidence_request', /under the mode point/],
  ];
  for (const [more, code, message] of refused) {
    const { status, last } = await pointAt(more);
    assert.deepEqual([status, last.error.code], [400, code], JSON.stringify([more, last]));
    assert.match(last.error.message, message);
  }
  assert.equal((await pointAt({}, { 'x-codex-router-prompt-cache': 'none' })).status, 400);
  assert.equal(calls.length, 0);
});

test('evidence: point takes a thousand lines that may be named, and any number that may not', async t => {
  const lines = (count, kind) =>
    Array.from({ length: count }, (_, index) => ({ id: `${kind}-${index}`, kind, text: 'A line.' }));
  answer = names([1500]);
  const { last } = await pointAt({
    frame: { ...shelf, body: { spans: [...lines(500, 'note'), ...lines(1000, 'rule')] } },
  });
  assert.deepEqual([last.named, last.notNamed.length], [['rule-999'], 999]);
  // Every line named is the most there is to sort into two lists.
  const { includes } = Array.prototype;
  let steps = 0;
  t.after(() => {
    Array.prototype.includes = includes;
  });
  Array.prototype.includes = function count(...args) {
    if (this.length === 1000) steps += this.length;
    return Reflect.apply(includes, this, args);
  };
  answer = call =>
    numbered(Object.fromEntries(call.body.text.format.schema.required.map(number => [number, true])))(call);
  const { last: whole } = await pointAt({ frame: { ...shelf, body: { spans: lines(1000, 'rule') } } });
  Array.prototype.includes = includes;
  assert.deepEqual([whole.named.length, whole.notNamed, steps], [1000, [], 0]);
  const {
    status,
    last: { error },
  } = await pointAt({ frame: { ...shelf, body: { spans: lines(1001, 'rule') } } });
  assert.deepEqual([status, error.code, error.limit, error.needed], [400, 'evidence_limit', 'lines', 1001]);
  assert.equal(calls.length, 2);
});

test('evidence: an answer for a thousand lines is read whole, however many pieces it comes in', async () => {
  const spans = Array.from({ length: 1000 }, (_, index) => ({ id: `rule-${index}`, text: 'A line.' }));
  let streamed;
  answer = call => {
    const text = JSON.stringify(
      Object.fromEntries(call.body.text.format.schema.required.map(number => [number, number === '7'])),
    );
    // About a token each, in events as large as OpenAI's.
    const pieces = text
      .match(/[^]{1,3}/g)
      .map(delta => ({ type: 'response.output_text.delta', delta, item_id: 'm'.repeat(200) }));
    streamed = sse(pieces).length;
    call.send([...pieces, ended(text)[1]]);
  };
  const { last } = await pointAt({ frame: { ...shelf, body: { spans } }, point: {} });
  assert.ok(streamed > 1_000_000);
  assert.deepEqual([last.named, last.notNamed?.length, last.opening], [['rule-6'], 999, undefined]);
});

test("evidence: pointing's one call has the whole time of its request, and says when that ends", async t => {
  answer = () => {};
  const late = await pointAt({ limits: { seconds: 1 } });
  assert.deepEqual(
    [late.last.error.code, late.last.error.limit, 'named' in late.last],
    ['evidence_limit', 'seconds', false],
  );
  assert.ok(calls[0].request.destroyed);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { response } = await post({ mode: 'point', frame: shelf });
  let text = '';
  response.on('data', chunk => {
    text += chunk;
  });
  const over = once(response, 'end');
  for (let turn = 0; calls.length < 2; turn += 1) {
    assert.ok(turn < 20_000, 'it was never asked');
    await new Promise(setImmediate);
  }
  t.mock.timers.tick(599_000);
  names([2])(calls[1]);
  await over;
  assert.deepEqual(JSON.parse(text).named, ['red-mark']);
});

test("evidence: point asks Claude and OpenRouter's models too", async () => {
  answer = call => call.send(claudeEvents('{"1":false,"2":true,"4":false}'));
  const claude = await pointAt({
    frame: { ...shelf, battery: { kind: 'unified', model: 'anthropic/claude-sonnet-5-6', reasoning: 'low' } },
  });
  assert.deepEqual(
    [claude.last.named, claude.last.cost, claude.last.conditions.route],
    [['red-mark'], null, 'anthropic'],
  );
  assert.deepEqual(calls[0].body.output_config.format.schema.required, ['1', '2', '4']);
  answer = call => call.send(ended('{"1":false,"2":true,"4":false}', { usage: { ...usage, cost: 0.001 } }));
  const battery = {
    kind: 'unified',
    model: 'deepseek/deepseek-v4.1-flash-1017',
    reasoning: 'high',
    endpoints: ['deepinfra/fp8'],
  };
  const deepseek = await pointAt({ frame: { ...shelf, battery } });
  assert.deepEqual(
    [deepseek.last.named, deepseek.last.cost, deepseek.last.conditions.endpoint],
    [['red-mark'], 0.001, 'deepinfra/fp8'],
  );
  assert.match(calls[1].body.input.at(-1).content[0].text, /"required":\["1","2","4"\]/);
});

test('evidence: a refusal or a limit ends pointing by its name, and the log holds no line of it', async () => {
  answer = names([2]);
  await pointAt();
  answer = call => call.refuse(401, { error: { code: 'invalid_api_key', message: 'The atlas has a red mark.' } });
  const refused = await pointAt();
  assert.deepEqual(
    [refused.last.mode, refused.last.error.code, refused.last.error.reason, 'named' in refused.last],
    ['point', 'evidence_refused', 'invalid_api_key', false],
  );
  assert.equal(refused.last.instruction, pointingInstruction);
  answer = call => call.send(ended('{"1":false,"2":true,"4":false}', { usage: { output_tokens: 16_001 } }));
  const spent = await pointAt();
  assert.deepEqual(
    [spent.last.error.code, spent.last.error.limit, 'named' in spent.last],
    ['evidence_limit', 'outputTokens', false],
  );
  answer = numbered({ 3: true });
  await pointAt();
  const [found, broken, , unread] = logged('evidence.finished');
  assert.deepEqual(
    [found.mode, found.named, found.calls, found.failedCalls, found.cost, 'category' in found],
    ['point', 1, 1, 0, 0.00012, false],
  );
  assert.deepEqual(['category' in broken, broken.reason], [false, 'invalid_api_key']);
  assert.equal(unread.named, null);
  assert.doesNotMatch(logs.join('\n'), /atlas|red-mark|decoy|lent|May the/);
});

test('evidence: the pointing example in the docs runs, and the page prints the instruction in use', async () => {
  const page = pageOf('evidence-format.md');
  const [, request, reply] = [...page.matchAll(/```json\n([^]*?)```/g)].map(([, json]) => json);
  answer = names([1, 2]);
  const { status, last } = await ask(request);
  assert.equal(status, 200, JSON.stringify(last));
  for (const [name, value] of Object.entries(JSON.parse(reply))) assert.deepEqual(last[name], value, name);
  const [own, again] = [...page.matchAll(/^> (.*)$/gm)].map(([, quoted]) => quoted);
  assert.equal(own, pointingInstruction);
  // The page's other instruction is one a program may send, for one line of its own.
  const [{ text }] = JSON.parse(request).frame.body.spans;
  const { last: leaning } = await ask({
    ...JSON.parse(request),
    frame: { ...JSON.parse(request).frame, inputs: [{ id: 'q', text }] },
    point: { instruction: again },
  });
  assert.deepEqual(
    [leaning.instruction, calls.at(-1).body.instructions, leaning.named],
    [again, again, ['receipt', 'days']],
  );
});
