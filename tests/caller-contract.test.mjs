import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

// The tests of the callers' instructions, the X-Codex-Router-* headers, as they
// stood at commit 3f57e3d, except the data policy's, whose training model was
// since retired, and laid out by the formatter since. Programs written then still
// send those headers. An edited test could hide that one of them changed, so each
// is held to its text.
const instructionTests = [
  ['a873337df9c974a1', 'revision preconditions reject stale or malformed revisions before either upstream'],
  [
    'fa79e1cf792853fa',
    'the deny data policy keeps a request off collecting endpoints and the training tier, with or without a session',
  ],
  ['62a3f1fa2386e1eb', 'X-Codex-Router-Endpoints pins OpenRouter endpoints in its order, with no fallbacks'],
  [
    '48dc105109853397',
    "a caller can put Claude's cache breakpoint at the end of its instructions, or set none; Codex's stays as it was",
  ],
  [
    '933cae0e9a85042b',
    "X-Codex-Router-Thinking-Budget turns on Claude's thinking within a budget on Anthropic's API, in place of adaptive thinking and effort",
  ],
  ['6f4ac00e6c9784e7', 'X-Codex-Router-Report: provider marks the final event at once, and the lookup answers later'],
  ['2b930abc06942051', 'the served-by report is absent unless asked for, and names Anthropic on its own route at once'],
  [
    'd3f1b0714fa6fbf4',
    "Claude's thinking tokens reach the caller as reasoning_tokens, and the report names the route that served",
  ],
  [
    '3d0abe2fb970882d',
    "a reported search follows the answer's generation, pins its search, and names no endpoint on a router answer",
  ],
  ['326a84dcf561e06d', "a caller's cache breakpoint holds on the step after the router's search"],
  ['bb9d63be453dab9f', "a caller's cache breakpoint choice holds when a refusal moves the request to OpenRouter"],
  [
    '07248f4a3c0891fa',
    "X-Codex-Router-Fallback: none keeps a Claude request on Anthropic's API: a refusal ends it, and the hour's hold does not move it",
  ],
  [
    'f0a7a8489b9ad787',
    "with X-Codex-Router-Fallback: none, a refusal on the step after a search fails the response and leaves the thread on Anthropic's API",
  ],
];

test("the tests of the callers' instructions stand as they were written", () => {
  const source = readFileSync(new URL('./unified-router.test.mjs', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  for (const [digest, title] of instructionTests) {
    const quote = title.includes("'") ? '"' : "'";
    const start = source.indexOf(`\ntest(${quote}${title}${quote}`) + 1;
    assert.ok(start > 0, `missing: ${title}`);
    const text = source.slice(start, source.indexOf('\n});\n', start) + 5);
    assert.equal(
      createHash('sha256').update(text).digest('hex').slice(0, 16),
      digest,
      `changed: ${title}. A caller that relies on this instruction must see no difference. Add a test beside it for new behavior, and change its digest here only when the edit leaves the instruction as it was.`,
    );
  }
});

test('the API page names every header, error code and diagnostic of the router', () => {
  const page = readFileSync(new URL('../docs/api.md', import.meta.url), 'utf8');
  const folder = new URL('../router/', import.meta.url);
  const source = readdirSync(folder)
    .map(name => readFileSync(new URL(name, folder), 'utf8'))
    .join('\n');
  const headers = text =>
    [...new Set(text.match(/\bx-codex-rout(?:er|ing)-[a-z-]+\b/gi).map(name => name.toLowerCase()))].sort();
  assert.deepEqual(headers(page), headers(source));
  const named = [
    ...source.matchAll(/\bcode: '([a-z_]+)'/g),
    ...source.matchAll(/'((?:openrouter|anthropic|router)-(?:request|data)-[a-z-]+|model-retired)'/g),
  ].map(([, name]) => name);
  assert.ok(named.includes('data_policy') && named.includes('openrouter-request-rejected'));
  assert.deepEqual(
    [...new Set(named)].filter(name => !page.includes(`\`${name}\``)),
    [],
  );
});
