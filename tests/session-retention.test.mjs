import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs, { mkdtempSync, readFileSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { after, mock, test } from 'node:test';

// Training sides and Claude's routes expire 30 days after their last request,
// also while the router keeps running: a clock moved forward after startup must
// see them gone. Protected sides must outlast it.
const day = 24 * 60 * 60 * 1000;
let now = Date.parse('2026-01-01T00:00:00Z');
mock.method(Date, 'now', () => now);

const home = mkdtempSync(join(tmpdir(), 'session-retention-'));
writeFileSync(
  join(home, 'session-sides.json'),
  JSON.stringify({
    'idle-training': { side: 'training', at: now },
    // A protected side survives startup however old it is.
    'idle-openai': { side: 'openai', at: now - 400 * day },
    'idle-claude': { side: 'anthropic', at: now - 400 * day },
    'idle-private': { side: 'private', at: now - 400 * day },
    // What this version does not know, as after a return from a later one.
    'later-side': { side: 'sealed', at: now - 400 * day },
    'no-side': { at: now },
    'no-record': null,
    'persisted-policy': {
      side: 'private',
      at: now,
      leadModel: 'ultra-spark/deepseek-v4.1-flash-1017',
      workerModel: 'openrouter/meta/muse-ember-1.1',
    },
    // A session an Ultra Spark lead ran with Contributor workers before Ember.
    'contributor-lead': {
      side: 'training',
      at: now,
      leadModel: 'ultra-spark/deepseek-v4.1-flash-1017',
      workerModel: 'openrouter/meta/muse-spark-1.3-contributor',
    },
    // A pin recorded for a worker model the lead no longer uses.
    'stale-pin': {
      side: 'private',
      at: now,
      leadModel: 'ultra-spark/deepseek-v4.1-flash-1017',
      workerModel: 'openrouter/meta/muse-spark-1.3-contributor',
    },
  }),
);
writeFileSync(join(home, 'claude-routes.json'), JSON.stringify({ 'idle-route': { route: 'openrouter', at: now } }));
Object.assign(process.env, {
  CODEX_ROUTER_ENV_FILE: join(home, 'openrouter.env'),
  CODEX_ROUTER_TOKEN: 'a'.repeat(64),
  CODEX_ROUTER_LOG_LEVEL: 'error',
  OPENROUTER_API_KEY: 'test-openrouter-key',
  ANTHROPIC_API_KEY: 'test-anthropic-key',
  OPENAI_API_KEY: '',
});
delete process.env.CODEX_ROUTER_PROVIDER_ORDER;
process.env.CODEX_ROUTER_TRAINING_MODELS = 'vendor/trains';

let handleRequest;
const forwarded = [];
mock.method(console, 'error', () => {});
mock.method(http, 'createServer', handler => {
  handleRequest = handler;
  return { on() {}, listen: (_port, _host, ready) => ready() };
});
mock.method(https, 'request', (options, onResponse) => {
  const chunks = [];
  return new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
    final(callback) {
      forwarded.push({ hostname: options.hostname, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      const response = Readable.from([JSON.stringify({ id: 'resp_test', output: [] })]);
      response.statusCode = 200;
      response.headers = { 'content-type': 'application/json' };
      queueMicrotask(() => onResponse(response));
      callback();
    },
  });
});
await import('../router/unified-router.mjs');
after(() => {
  mock.restoreAll();
  for (const name of readdirSync(home)) rmSync(join(home, name));
  rmdirSync(home);
});

async function post(model, sessionId, threadId = sessionId) {
  const request = new PassThrough();
  Object.assign(request, {
    method: 'POST',
    url: '/v1/responses',
    headers: {
      host: '127.0.0.1:18766',
      'content-type': 'application/json',
      'x-codex-router-token': 'a'.repeat(64),
      'session-id': sessionId,
      'thread-id': threadId,
    },
  });
  const response = new PassThrough();
  response.writeHead = status => {
    response.statusCode = status;
  };
  response.resume();
  const ended = once(response, 'end');
  handleRequest(request, response);
  request.end(JSON.stringify({ model, input: 'Hello', stream: true }));
  await ended;
  return response.statusCode;
}

test('a persisted Ultra Spark worker policy survives a router restart', async () => {
  const count = forwarded.length;
  assert.equal(await post('openrouter/meta/muse-spark-1.3', 'persisted-policy', 'persisted-worker'), 409);
  assert.equal(forwarded.length, count);
  assert.equal(await post('openrouter/meta/muse-ember-1.1', 'persisted-policy', 'persisted-worker'), 200);
});

test('an Ultra Spark lead replaces a stale worker pin, keeps a fresh one, and refreshes it daily', async () => {
  const stored = () => JSON.parse(readFileSync(join(home, 'session-sides.json'), 'utf8'))['stale-pin'];
  assert.equal(await post('ultra-spark/deepseek-v4.1-flash-1017', 'stale-pin'), 200);
  assert.equal(stored().workerModel, 'openrouter/meta/muse-ember-1.1');
  assert.equal(await post('openrouter/meta/muse-ember-1.1', 'stale-pin', 'stale-pin-worker'), 200);
  // The same lead within a day leaves the record as it is.
  const pinnedAt = stored().at;
  now += 60 * 60 * 1000;
  assert.equal(await post('ultra-spark/deepseek-v4.1-flash-1017', 'stale-pin'), 200);
  assert.equal(stored().at, pinnedAt);
  // A day later the lead's request refreshes it.
  now += day;
  assert.equal(await post('ultra-spark/deepseek-v4.1-flash-1017', 'stale-pin'), 200);
  assert.equal(stored().at, now);
});

test('a thread from before Ultra Spark Ember keeps its training record and is refused on Ember', async () => {
  const count = forwarded.length;
  assert.equal(await post('ultra-spark/deepseek-v4.1-flash-1017', 'contributor-lead'), 409);
  assert.equal(await post('openrouter/meta/muse-ember-1.1', 'contributor-lead', 'contributor-worker'), 409);
  assert.equal(forwarded.length, count);
  const stored = JSON.parse(readFileSync(join(home, 'session-sides.json'), 'utf8'))['contributor-lead'];
  assert.equal(stored.side, 'training');
});

test('a new Ultra Spark lead writes its session record once per request', async t => {
  const writes = [];
  const original = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', function writeFileSync(file, ...rest) {
    if (String(file).startsWith(join(home, 'session-sides.json'))) writes.push(file);
    return original.call(this, file, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  // The side and the worker pin of a lead's first request are one write.
  assert.equal(await post('ultra-spark/deepseek-v4.1-flash-1214', 'one-write'), 200);
  assert.equal(writes.length, 1);
  // So is a switch to the other Ultra Spark mode, which changes the pin.
  assert.equal(await post('ultra-spark-private/deepseek-v4.1-flash-1214', 'one-write'), 200);
  assert.equal(writes.length, 2);
  const stored = JSON.parse(readFileSync(join(home, 'session-sides.json'), 'utf8'))['one-write'];
  assert.deepEqual([stored.side, stored.workerModel], ['private', 'openrouter/meta/muse-spark-1.3']);
});

test('a training side is forgotten after 30 idle days', async () => {
  assert.equal(await post('openrouter/openai/gpt-6-luna', 'idle-training'), 409);
  now += 31 * day;
  assert.equal(await post('openrouter/openai/gpt-6-luna', 'idle-training'), 200);
});

test('an OpenAI or Claude side never expires: its session keeps deny and refuses the training tier', async () => {
  // Another session's record prunes the expired ones, and must leave these.
  await post('openrouter/vendor/trains', 'prunes');
  for (const [session, side] of [
    ['idle-openai', 'openai'],
    ['idle-claude', 'anthropic'],
  ]) {
    const count = forwarded.length;
    assert.equal(await post('openrouter/vendor/trains', session), 409, session);
    assert.equal(forwarded.length, count, session);
    assert.equal(await post('deepseek/deepseek-v4.1-flash-1017', session), 200, session);
    assert.equal(forwarded.at(-1).body.provider.data_collection, 'deny', session);
    // The clock moves on while the router runs.
    now += 400 * day;
    assert.equal(await post('openrouter/vendor/trains', session), 409, session);
    assert.equal(JSON.parse(readFileSync(join(home, 'session-sides.json'), 'utf8'))[session].side, side);
  }
});

test('a record whose side this version does not know keeps its session protected', async () => {
  for (const session of ['later-side', 'no-side', 'no-record']) {
    const count = forwarded.length;
    assert.equal(await post('openrouter/vendor/trains', session), 409, session);
    assert.equal(forwarded.length, count, session);
    assert.equal(await post('deepseek/deepseek-v4.1-flash-1017', session), 200, session);
    assert.equal(forwarded.at(-1).body.provider.data_collection, 'deny', session);
    // It counts as `private`, which OpenAI's and Claude's models may join.
    assert.equal(await post('openrouter/openai/gpt-6-luna', session), 200, session);
  }
});

test('a non-training Ultra Spark side never expires: its session keeps deny and refuses the training tier', async () => {
  now += 31 * day;
  assert.equal(await post('deepseek/deepseek-v4.1-flash-1017', 'idle-private'), 200);
  assert.equal(forwarded.at(-1).body.provider.data_collection, 'deny');
  const count = forwarded.length;
  assert.equal(await post('openrouter/vendor/trains', 'idle-private'), 409);
  assert.equal(forwarded.length, count);
  // Recording another session prunes expired records, but not this one.
  await post('openrouter/vendor/trains', 'fresh-training');
  const stored = JSON.parse(readFileSync(join(home, 'session-sides.json'), 'utf8'));
  assert.equal(stored['idle-private'].side, 'private');
  assert.equal(stored['fresh-training'].side, 'training');
});

test('a Claude route older than 30 days no longer pins the session to OpenRouter', async () => {
  now += 31 * day;
  await post('anthropic/claude-sonnet-5-5', 'idle-route');
  assert.equal(forwarded.at(-1).hostname, 'api.anthropic.com');
});

test('an OpenAI or Claude session that switches to non-training Ultra Spark becomes private for good', async () => {
  for (const [first, session] of [
    ['openrouter/openai/gpt-6-luna', 'openai-then-private'],
    ['anthropic/claude-sonnet-5-5', 'claude-then-private'],
  ]) {
    await post(first, session);
    assert.equal(await post('ultra-spark-private/deepseek-v4.1-flash-1017', session), 200);
  }
  const stored = JSON.parse(readFileSync(join(home, 'session-sides.json'), 'utf8'));
  assert.equal(stored['openai-then-private'].side, 'private');
  assert.equal(stored['claude-then-private'].side, 'private');
  now += 31 * day;
  for (const session of ['openai-then-private', 'claude-then-private']) {
    const count = forwarded.length;
    assert.equal(await post('openrouter/vendor/trains', session), 409, session);
    assert.equal(forwarded.length, count);
  }
});
