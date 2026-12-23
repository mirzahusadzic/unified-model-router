import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  canonical,
  digest,
  hashFrame,
  planTrials,
  readFrame,
  readLabel,
  readStrictJson,
  rewording,
  seededRandom,
} from '../router/evidence-frame.mjs';

// Holds the evidence gate's format and trials to tests/evidence-key/.
const key = name => JSON.parse(readFileSync(new URL(`evidence-key/${name}.json`, import.meta.url), 'utf8'));

test('evidence key: a value has one text and one hash', () => {
  for (const { json, canonical: text, sha256 } of key('canonical').cases) {
    assert.equal(canonical(JSON.parse(json)), text);
    assert.equal(digest(JSON.parse(json)), sha256);
  }
});

test('evidence key: other wording changes whole words and keeps capitals', () => {
  for (const { map, text, gives } of key('renames').cases)
    assert.equal(rewording(map)(text), gives, JSON.stringify(map));
});

test('evidence key: the seeded draw gives the same numbers and the same sham cuts', () => {
  const { random, frames } = key('draws');
  for (const { seed, gives, 'after 706': later } of random) {
    const next = seededRandom(BigInt(seed));
    assert.deepEqual(
      gives.map(() => next()),
      gives,
      seed,
    );
    for (let drawn = gives.length; drawn < 706; drawn += 1) next();
    assert.deepEqual(
      later.map(() => next()),
      later,
      seed,
    );
  }
  for (const { frame, hash, seed, shams } of frames) {
    const read = readFrame(frame);
    assert.deepEqual(hashFrame(read), { hash, seed: BigInt(seed) });
    assert.deepEqual(
      planTrials(read)
        .trials.filter(({ id }) => id.startsWith('sham-'))
        .map(({ cut }) => cut),
      shams,
    );
  }
});

test('evidence key: a frame gives the same hash, trials and texts', () => {
  for (const { frame, hash, calls, trials } of key('frames').frames) {
    const plan = planTrials(readFrame(frame));
    assert.equal(plan.hash, hash, frame.name);
    assert.equal(plan.trials.length * frame.standing.quorum, calls);
    assert.deepEqual(
      plan.trials.map(({ id, cut, body, text, prompt }) => ({
        id,
        removed: cut,
        body,
        prompt: text,
        'prompt hash': prompt,
      })),
      trials,
    );
  }
});

test('evidence key: the label is read exactly where the frame says it is', () => {
  for (const { pointer, answer, gives, 'gadfly says': says } of key('labels').cases) {
    const read = readLabel(answer, {
      battery: { output: { schema: {}, label: pointer } },
      observe: { labels: ['yes', 'no', 'unclear'] },
    });
    assert.deepEqual(read, gives === null ? { opening: says } : { label: gives }, answer);
  }
});

test('evidence: what only a longer study reads changes the hash and no trial', () => {
  const [{ frame }] = key('frames').frames;
  const plain = planTrials(readFrame(frame));
  const studied = planTrials(
    readFrame({ ...frame, standing: { ...frame.standing, most: 3 }, expected: { q: ['no'] } }),
  );
  assert.notEqual(studied.hash, plain.hash);
  assert.deepEqual(planTrials(readFrame({ ...frame, expected: { q: ['no'] } })).trials, plain.trials);
  assert.deepEqual(
    studied.trials.map(({ id }) => id),
    plain.trials.map(({ id }) => id),
  );
});

test('evidence: of the trials not made here, only each anchor cut alone may be declared false', () => {
  const [{ frame }] = key('frames').frames;
  const declare = more => () => readFrame({ ...frame, interventions: { ...frame.interventions, ...more } });
  assert.doesNotThrow(declare({ eachAnchor: false }));
  for (const name of ['cumulative', 'placement', 'inversion', 'inputInversion']) {
    assert.throws(declare({ [name]: false }), { code: 'evidence_unsupported' }, name);
  }
});

// Lower case makes two letters of it, in Python as well, and those do not find
// it again. Every other letter finds itself, so the trial does what it says.
test('evidence: other wording refuses a word it could not find, which only a capital dotted i makes', () => {
  const [{ frame }] = key('frames').frames;
  const reworded = (map, text) => () =>
    readFrame({ ...frame, inputs: [{ id: 'q', text }], interventions: { ...frame.interventions, presentation: map } });
  const refusal = { code: 'evidence_unsupported', message: /"İstanbul" with a capital İ/ };
  assert.throws(reworded({ İstanbul: 'Ankara', marked: 'stamped' }, 'May it leave İstanbul?'), refusal);
  assert.throws(reworded({ İstanbul: 'Ankara' }, 'May it leave İstanbul?'), refusal);
  assert.equal(
    rewording(reworded({ istanbul: 'Ankara' }, 'May it leave İstanbul?')().interventions.presentation)(
      'May it leave İstanbul?',
    ),
    'May it leave Ankara?',
  );
  for (let point = 0x41; point <= 0x1e943; point += 1) {
    const word = `a${String.fromCodePoint(point)}b`;
    if (word.toLowerCase() === word || word.includes('İ')) continue;
    assert.notEqual(rewording({ [word]: `${word}!` })(word), word, `U+${point.toString(16)}`);
  }
});

// Work is counted, not timed: twice the input may cost about twice, not four times.
const manySpans = (count, anchors, more = {}) => ({
  ...key('frames').frames[0].frame,
  anchors: Array.from({ length: anchors }, (_, at) => `${at}`),
  body: { spans: Array.from({ length: count }, (_, at) => ({ id: `${at}`, text: 'A line.' })) },
  inputs: [{ id: 'q', text: 'May it leave?' }],
  interventions: { ablation: true },
  allowed: { ablation: ['yes'] },
  ...more,
});
test('evidence: a long document with many anchors is checked and cut in one pass', t => {
  const { includes } = Array.prototype;
  let steps = 0;
  t.after(() => {
    Array.prototype.includes = includes;
  });
  Array.prototype.includes = function count(...args) {
    if (this.length > 50) steps += this.length;
    return Reflect.apply(includes, this, args);
  };
  planTrials(
    readFrame(
      manySpans(400, 200, {
        interventions: { ablation: true, bypass: Array.from({ length: 199 }, (_, at) => `${at}`) },
      }),
    ),
  );
  assert.equal(steps, 0);
});

test('evidence: a sham is drawn among more spans than a call takes arguments', () => {
  const { trials } = planTrials(readFrame(manySpans(130_000, 1, { interventions: { ablation: true, sham: true } })));
  assert.equal(trials.at(-1).cut.length, 1);
});

test('evidence: other wording looks a spelling up once, however often it stands there', t => {
  const { test: original } = RegExp.prototype;
  let tries = 0;
  t.mock.method(RegExp.prototype, 'test', function count(text) {
    tries += this.source.startsWith('^') && this.flags === 'iu' ? 1 : 0;
    return Reflect.apply(original, this, [text]);
  });
  const words = Object.fromEntries(Array.from({ length: 100 }, (_, at) => [`word${at}`, 'other']));
  assert.equal(rewording({ ...words, i: 'j' })('İ '.repeat(100)), 'J '.repeat(100));
  assert.ok(tries <= 101, `${tries} tries`);
});

test('evidence: a body nests a hundred levels and no more', () => {
  const nested = depth => Buffer.from(`${'['.repeat(depth)}${']'.repeat(depth)}`);
  assert.doesNotThrow(() => readStrictJson(nested(100)));
  assert.throws(() => readStrictJson(nested(101)), { code: 'evidence_request', message: /deeper than 100/ });
});
