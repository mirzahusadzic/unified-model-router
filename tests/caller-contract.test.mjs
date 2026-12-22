import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// The tests of the callers' instructions, the X-Codex-Router-* headers, as they
// stood at commit 3f57e3d, except the data policy's, whose training model was
// since retired. Programs written then still send those headers. An
// edited test could hide that one of them changed, so each is held to its text.
const instructionTests = [
  ['3aa2d57f530a9011', 'revision preconditions reject stale or malformed revisions before either upstream'],
  ['cedc1dda6cb018cd', 'the deny data policy keeps a request off collecting endpoints and the training tier, with or without a session'],
  ['f52249bc4ccd42eb', 'X-Codex-Router-Endpoints pins OpenRouter endpoints in its order, with no fallbacks'],
  ['b04126a0c2a25df8', 'a caller can put Claude\'s cache breakpoint at the end of its instructions, or set none; Codex\'s stays as it was'],
  ['d85af5fb141f6b5b', 'X-Codex-Router-Thinking-Budget turns on Claude\'s thinking within a budget on Anthropic\'s API, in place of adaptive thinking and effort'],
  ['7f4b8bf2ec2cb4c2', 'X-Codex-Router-Report: provider marks the final event at once, and the lookup answers later'],
  ['0e9b9e213a6bbaa4', 'the served-by report is absent unless asked for, and names Anthropic on its own route at once'],
  ['d6861829477ee868', 'Claude\'s thinking tokens reach the caller as reasoning_tokens, and the report names the route that served'],
  ['1f77d1e9d13bc8bd', 'a reported search follows the answer\'s generation, pins its search, and names no endpoint on a router answer'],
  ['ff66dc495147cd42', 'a caller\'s cache breakpoint holds on the step after the router\'s search'],
  ['5b877974c21567d7', 'a caller\'s cache breakpoint choice holds when a refusal moves the request to OpenRouter'],
  ['818b3cf3c1e88f90', 'X-Codex-Router-Fallback: none keeps a Claude request on Anthropic\'s API: a refusal ends it, and the hour\'s hold does not move it'],
  ['9e7cfd64127ff9e3', 'with X-Codex-Router-Fallback: none, a refusal on the step after a search fails the response and leaves the thread on Anthropic\'s API'],
];

test('the tests of the callers\' instructions stand as they were written', () => {
  const source = readFileSync(new URL('./unified-router.test.mjs', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  for (const [digest, title] of instructionTests) {
    const start = source.indexOf(`\ntest('${title.replaceAll('\'', '\\\'')}'`) + 1;
    assert.ok(start > 0, `missing: ${title}`);
    const text = source.slice(start, source.indexOf('\n});\n', start) + 5);
    assert.equal(createHash('sha256').update(text).digest('hex').slice(0, 16), digest,
      `changed: ${title}. A caller that relies on this instruction must see no difference. Add a test beside it for new behavior, and change its digest here only when the edit leaves the instruction as it was.`);
  }
});
