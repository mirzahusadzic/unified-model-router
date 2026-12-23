import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { after, mock, test } from 'node:test';

// The router starts beside isolation records it cannot read. Nobody knows then
// which sessions were protected, so each one without a record counts as one.
const home = mkdtempSync(join(tmpdir(), 'isolation-records-'));
const recordsFile = join(home, 'session-sides.json');
writeFileSync(recordsFile, '{"protected-before": {"side": "private", "at"');
Object.assign(process.env, {
  CODEX_ROUTER_ENV_FILE: join(home, 'openrouter.env'),
  CODEX_ROUTER_TOKEN: 'a'.repeat(64),
  CODEX_ROUTER_LOG_LEVEL: 'error',
  CODEX_ROUTER_TRAINING_MODELS: 'vendor/trains',
  OPENROUTER_API_KEY: 'test-openrouter-key',
  ANTHROPIC_API_KEY: '',
  OPENAI_API_KEY: '',
});
delete process.env.CODEX_ROUTER_PROVIDER_ORDER;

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

async function exchange(method, url, headers, body) {
  const request = new PassThrough();
  Object.assign(request, {
    method,
    url,
    headers: { host: '127.0.0.1:18766', 'content-type': 'application/json', ...headers },
  });
  const response = new PassThrough();
  response.writeHead = status => {
    response.statusCode = status;
  };
  const chunks = [];
  response.on('data', chunk => chunks.push(chunk));
  const ended = once(response, 'end');
  handleRequest(request, response);
  request.end(body);
  await ended;
  return { status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
}
const post = (model, sessionId) =>
  exchange(
    'POST',
    '/v1/responses',
    {
      'x-codex-router-token': 'a'.repeat(64),
      ...(sessionId ? { 'session-id': sessionId, 'thread-id': sessionId } : {}),
    },
    JSON.stringify({ model, input: 'Hello' }),
  );
const deepseek = 'deepseek/deepseek-v4.1-flash-1214';
const training = 'openrouter/vendor/trains';

test('with its isolation records lost, the router protects every session without one, and says so', async () => {
  assert.equal((await exchange('GET', '/health', {})).body.isolationRecords, 'lost');

  // Its earlier side is gone, and its next request still stays off endpoints that collect data.
  assert.equal((await post(deepseek, 'protected-before')).status, 200);
  assert.equal(forwarded.at(-1).body.provider.data_collection, 'deny');

  const count = forwarded.length;
  const refused = await post(training, 'protected-before');
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, 'isolation_unknown');
  assert.match(refused.body.error.message, /session-sides\.json/);
  assert.equal(forwarded.length, count);

  // Without a session ID there is nothing to protect, as before.
  assert.equal((await post(deepseek)).status, 200);
  assert.equal(forwarded.at(-1).body.provider?.data_collection, undefined);
  assert.equal((await post(training)).status, 200);
});

test('the loss is saved with the next record, so it outlives the unreadable file', async () => {
  assert.equal((await post('openrouter/anthropic/claude-sonnet-5.6', 'recorded-after')).status, 200);
  const stored = JSON.parse(readFileSync(recordsFile, 'utf8'));
  assert.equal(stored['recorded-after'].side, 'anthropic');
  assert.deepEqual(stored['*'], { lost: true });
  // A session that calls itself by the mark's key takes nothing away from it.
  assert.equal((await post('openrouter/anthropic/claude-sonnet-5.6', '*')).status, 200);
  assert.deepEqual(JSON.parse(readFileSync(recordsFile, 'utf8'))['*'], { lost: true });
});
