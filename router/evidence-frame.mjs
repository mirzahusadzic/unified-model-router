// The format of the evidence gate, and the trials made from it: what a program
// sends, checked, hashed, and turned into the texts a model is asked. Nothing
// here calls a model. This module imports only Node's own hash, so another
// program can take it as it is.
//
// A frame is Gadfly's (https://github.com/mirzahusadzic/gadfly), as far as the gate
// takes it: the same frame has the same hash and gives the same trials there.
// The key in tests/evidence-key/ holds this copy to that. Pointing, at the end,
// is the router's own.
import { createHash } from 'node:crypto';

// A frame the gate does not test: `code` is `evidence_frame` for one that says
// something wrong, and `evidence_unsupported` for one that is right elsewhere.
export class FrameRefusal extends Error {
  constructor(message, code = 'evidence_frame') {
    super(message);
    this.code = code;
  }
}
const refuse = (message, code) => {
  throw new FrameRefusal(message, code);
};
const check = (holds, message) => {
  if (!holds) refuse(message);
};
const notTaken = message => refuse(`${message}, which the evidence gate does not take`, 'evidence_unsupported');

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = value => typeof value === 'string' && value.length > 0;
// Python's white space, which differs from JavaScript's by six characters.
const space = '[\\t-\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';
const blank = new RegExp(`^${space}*$`, 'u');
// One line, with no colon that would end a label where the name is printed.
const isName = value => isText(value) && !value.includes(': ') && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);
// Where a text goes on in a new line, for any reader.
const lineBreak = /[\n-\r\x1c-\x1e\x85\u2028\u2029]/;
const distinct = values => new Set(values).size === values.length;
const only = (value, keys) => Object.keys(value).every(key => keys.includes(key));

// By code point, as Python sorts; JavaScript's own order is by UTF-16 unit.
function byCodePoint(left, right) {
  const [a, b] = [left, right].map(text => Array.from(text, character => character.codePointAt(0)));
  const at = a.findIndex((point, index) => point !== b[index]);
  return at === -1 ? a.length - b.length : a[at] - (b[at] ?? -1);
}

// The one text a hash is taken of: keys in order, no spaces.
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (!isObject(value)) return JSON.stringify(value);
  return `{${Object.keys(value)
    .sort(byCodePoint)
    .map(key => `${JSON.stringify(key)}:${canonical(value[key])}`)
    .join(',')}}`;
}
export const digest = value => createHash('sha256').update(canonical(value)).digest('hex');

const maxDepth = 100;

// Reads JSON that every language reads alike. Numbers with a point, an exponent
// or more than 53 bits, -0, a key written twice, half characters and broken
// UTF-8 are refused, since two readers could hash them differently.
export function readStrictJson(bytes) {
  let text;
  let value;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    value = JSON.parse(text);
  } catch (error) {
    refuse(
      text === undefined ? 'The body is not valid UTF-8' : `The body is not valid JSON: ${error.message}`,
      'evidence_request',
    );
  }
  const open = [];
  for (const [, string, colon, number, bracket] of text.matchAll(
    /("[^"\\]*(?:\\[^][^"\\]*)*")(\s*:)?|(-?\d[\d.eE+-]*)|([[\]{}])/g,
  )) {
    if (string && /\\u[dD][89a-fA-F]/.test(string) && /[\ud800-\udfff]/u.test(JSON.parse(string))) {
      refuse('A text in the body holds half a character (a lone surrogate)', 'evidence_request');
    } else if (colon) {
      const key = JSON.parse(string);
      if (open.at(-1).has(key))
        refuse(`The body writes the key ${JSON.stringify(key)} twice in one object`, 'evidence_request');
      open.at(-1).add(key);
    } else if (number && (!/^-?\d+$/.test(number) || number === '-0' || !Number.isSafeInteger(Number(number)))) {
      refuse(
        `The number ${number.slice(0, 40)} is -0, has a point or an exponent, or is beyond 2^53-1: send it as a text`,
        'evidence_request',
      );
    } else if (bracket === '[' || bracket === '{') {
      if (open.push(new Set()) > maxDepth) refuse(`The body nests deeper than ${maxDepth} levels`, 'evidence_request');
    } else if (bracket) open.pop();
  }
  return value;
}

// ---------------------------------------------------------------------------
// The checks of a frame.

const situation = ['relation', 'locus', 'role', 'grain', 'purpose', 'trajectory', 'crossing', 'promise'];
const frameKeys = [
  'name',
  ...situation,
  'baseline',
  'body',
  'anchors',
  'inputs',
  'observe',
  'interventions',
  'allowed',
  'standing',
  'battery',
  'materialized',
  'outsideScope',
  'carriage',
  'scopeCheck',
  'holes',
  'offers',
  'expected',
];
const interventionKeys = [
  'repeat',
  'ablation',
  'eachAnchor',
  'cumulative',
  'sham',
  'presentation',
  'placement',
  'inversion',
  'inputInversion',
  'bypass',
  'control',
];
// What Gadfly tests as well and the gate does not, by its key and what it is.
const otherTrials = {
  eachAnchor: 'each anchor cut alone',
  cumulative: 'a cumulative cut',
  placement: 'moved evidence',
  inversion: 'turned evidence',
  inputInversion: 'a turned question',
};

function checkSpan(span) {
  check(
    isObject(span) && only(span, ['id', 'text', 'kind', 'source']),
    'A span is {id, text}, with an optional kind and source',
  );
  check(
    isText(span.id) && isText(span.text) && (span.kind === undefined || isText(span.kind)),
    "A span's id, text and kind are texts, none empty",
  );
  check(
    isName(span.id),
    `The span id ${JSON.stringify(span.id)} is not one plain name: no line break, and no colon before a space`,
  );
  if (span.source === undefined) return;
  const { source } = span;
  check(
    isObject(source) &&
      only(source, ['sha256', 'from']) &&
      typeof source.sha256 === 'string' &&
      /^[0-9a-f]{64}$/.test(source.sha256) &&
      (source.from === undefined || isText(source.from)),
    `The source of span "${span.id}" is {sha256, from}, sha256 in 64 lowercase hex digits`,
  );
  check(
    createHash('sha256').update(span.text).digest('hex') === source.sha256,
    `The text of span "${span.id}" does not hash to its source`,
  );
}

function checkSpans({ body }) {
  check(
    isObject(body) && only(body, ['spans']) && Array.isArray(body.spans),
    'body holds a list of spans, and nothing else',
  );
  body.spans.forEach(checkSpan);
  check(distinct(body.spans.map(span => span.id)), 'Two spans share an id');
}

function checkAnchors(frame) {
  const ids = new Set(frame.body.spans.map(span => span.id));
  check(
    Array.isArray(frame.anchors) && frame.anchors.length > 0,
    'anchors lists one span or more: the evidence that is cut',
  );
  const missing = frame.anchors.find(anchor => !ids.has(anchor));
  check(missing === undefined, `anchors names ${JSON.stringify(missing)}, which is no span of the body`);
  check(distinct(frame.anchors), 'anchors names a span twice');
}

function checkQuestion({ inputs }) {
  check(
    Array.isArray(inputs) &&
      inputs.length > 0 &&
      inputs.every(
        input => isObject(input) && Object.keys(input).length === 2 && isName(input.id) && isText(input.text),
      ),
    'inputs lists {id, text}, both texts, none empty',
  );
  check(distinct(inputs.map(input => input.id)), 'Two inputs share an id');
  if (inputs.length > 1) notTaken('This frame asks several questions: send one a frame');
}

function checkLabels(frame) {
  const { observe } = frame;
  check(
    isObject(observe) &&
      Array.isArray(observe.labels) &&
      observe.labels.length > 1 &&
      observe.labels.every(isName) &&
      distinct(observe.labels),
    'observe.labels lists two labels or more, each one plain name',
  );
  check(
    typeof observe.instruction === 'string' && !blank.test(observe.instruction),
    'observe.instruction is a text that is not empty',
  );
  if (observe.order !== undefined) notTaken('observe.order gives the labels an order');
  if (frame.expected === undefined) return;
  const { expected } = frame;
  check(
    isObject(expected) && Object.keys(expected).length > 0,
    'expected names the question, with the labels its first answer may be',
  );
  for (const [input, labels] of Object.entries(expected)) {
    check(input === frame.inputs[0].id, `expected names ${JSON.stringify(input)}, which is not this frame's question`);
    check(isLabels(labels, observe.labels), "expected lists one or more of the frame's labels, each once");
  }
}
const isLabels = (value, labels) =>
  Array.isArray(value) && value.length > 0 && value.every(label => labels.includes(label)) && distinct(value);

function checkInterventions(frame) {
  const {
    interventions,
    anchors,
    body: { spans },
  } = frame;
  check(isObject(interventions), 'interventions names the trials');
  const unknown = Object.keys(interventions).find(key => !interventionKeys.includes(key));
  check(unknown === undefined, `interventions names ${JSON.stringify(unknown)}, which is no trial`);
  for (const [key, what] of Object.entries(otherTrials)) {
    // Gadfly reads false as a trial left out for this one alone.
    if (interventions[key] !== undefined && !(key === 'eachAnchor' && interventions[key] === false))
      notTaken(`interventions.${key} asks for ${what}`);
  }
  check(interventions.ablation === true, 'interventions.ablation is true: the cut is what tests the evidence');
  check([undefined, true, false].includes(interventions.repeat), 'interventions.repeat is true or false');
  const kinds = new Map(spans.map(span => [span.id, kindOf(span)]));
  const anchored = new Set(anchors);
  for (const key of ['bypass', 'control']) {
    const cut = interventions[key];
    if (cut === undefined) continue;
    check(
      Array.isArray(cut) && cut.length > 0 && distinct(cut),
      `interventions.${key} lists the spans it cuts, each once`,
    );
    const missing = cut.find(id => !kinds.has(id));
    check(missing === undefined, `interventions.${key} names ${JSON.stringify(missing)}, which is no span of the body`);
    check(
      cut.length !== anchors.length || !cut.every(id => anchored.has(id)),
      `interventions.${key} cuts exactly the anchors, so it is the ablation again`,
    );
  }
  checkSham(interventions.sham, kinds, anchored);
  const { presentation } = interventions;
  if (presentation === undefined) return;
  check(
    isObject(presentation) &&
      Object.keys(presentation).length > 0 &&
      Object.entries(presentation).every(pair => pair.every(isText)),
    'interventions.presentation maps words to other words for them',
  );
  check(
    distinct(Object.keys(presentation).map(word => word.toLowerCase())),
    'interventions.presentation names a word twice, since case makes no difference',
  );
  // Its lower case is two letters, in Python as well, and those do not find it again.
  const dotted = Object.keys(presentation).find(old => old.includes('İ'));
  if (dotted !== undefined)
    notTaken(`interventions.presentation writes ${JSON.stringify(dotted)} with a capital İ (a small i finds both)`);
  const reword = rewording(presentation);
  check(
    [...spans, ...frame.inputs].some(({ text }) => reword(text) !== text),
    'interventions.presentation changes no word of the evidence or the question',
  );
}

function checkSham(sham, kinds, anchored) {
  if ([undefined, true, false].includes(sham)) return;
  check(
    isObject(sham) && only(sham, ['draws', 'kind']) && Number.isInteger(sham.draws) && sham.draws > 0,
    'interventions.sham is true, or {draws, kind} with one draw or more',
  );
  if (sham.kind === undefined) return;
  check(
    isObject(sham.kind) && Object.keys(sham.kind).length > 0,
    'interventions.sham.kind maps an anchor to the kind of span cut in its place',
  );
  const known = new Set(kinds.values());
  for (const [anchor, kind] of Object.entries(sham.kind)) {
    check(anchored.has(anchor), `interventions.sham.kind names ${JSON.stringify(anchor)}, which is no anchor`);
    check(known.has(kind), `interventions.sham.kind names a kind no span has, for "${anchor}"`);
    check(kinds.get(anchor) !== kind, `interventions.sham.kind gives "${anchor}" its own kind, which it has anyway`);
  }
}
const kindOf = span => span.kind ?? 'text';

function checkReading(frame) {
  const {
    allowed,
    standing,
    battery,
    interventions,
    observe: { labels },
  } = frame;
  check(
    isObject(allowed) &&
      allowed.ablation !== undefined &&
      only(allowed, ['ablation', 'bypass', 'inversion', 'inputInversion']),
    'allowed says what the answer may become when the evidence is cut, under ablation, and optionally under bypass',
  );
  for (const [key, value] of Object.entries(allowed)) {
    if (value === 'lower' || value === 'higher') notTaken(`allowed.${key} reads the labels by an order`);
    check(isLabels(value, labels), `allowed.${key} lists one or more of the frame's labels, each once`);
    check(interventions[key] !== undefined, `allowed.${key} has no such trial under interventions`);
  }
  check(
    isObject(standing) &&
      only(standing, ['quorum', 'agree', 'stable', 'most']) &&
      Number.isInteger(standing.quorum) &&
      Number.isInteger(standing.agree),
    'standing says quorum, the calls of a trial, and agree, how many must give the same answer',
  );
  check(standing.agree >= 1 && standing.agree <= standing.quorum, 'standing.agree is from 1 to standing.quorum');
  check([undefined, true, false].includes(standing.stable), 'standing.stable is true or false');
  check(
    standing.most === undefined || (Number.isInteger(standing.most) && standing.most > 0),
    'standing.most is a whole number from 1',
  );
  check(
    !standing.stable || interventions.repeat === true,
    'standing.stable reads the repeat as well, and interventions.repeat is not true',
  );
  checkAsked(battery);
}
const checkAsked = battery => check(isObject(battery) && isText(battery.kind), 'battery.kind names what is asked');

// Checks a frame, and gives it back as its hash names it: in canonical order,
// so two frames with one hash can never be asked differently.
export function readFrame(value) {
  check(isObject(value), 'frame is a JSON object');
  const unknown = Object.keys(value).find(key => !frameKeys.includes(key));
  check(unknown === undefined, `The frame has the key ${JSON.stringify(unknown)}, which is none of a frame's`);
  check(isName(value.name), 'name is one plain name: no line break, and no colon before a space');
  for (const key of situation)
    check(typeof value[key] === 'string' && !blank.test(value[key]), `${key} is a text that is not empty`);
  check(
    isText(value.baseline) || (isObject(value.baseline) && Object.keys(value.baseline).length > 0),
    'baseline says what stays as it is, in a text or an object',
  );
  check([undefined, true, false].includes(value.materialized), 'materialized is true or false');
  if (value.outsideScope !== undefined || value.scopeCheck !== undefined)
    notTaken('The frame declares itself outside scope');
  for (const key of ['holes', 'offers']) if (value[key] !== undefined) notTaken(`${key} belongs to a chain of frames`);
  if (value.carriage === 'listed') notTaken('carriage "listed" names a verdict while checks are open');
  check([undefined, 'all-checks'].includes(value.carriage), 'carriage is "all-checks" or left out');
  checkSpans(value);
  checkAnchors(value);
  checkQuestion(value);
  checkLabels(value);
  checkInterventions(value);
  checkReading(value);
  return JSON.parse(canonical(value));
}

// ---------------------------------------------------------------------------
// The trials.

// Python's random.Random(seed).random() for a 64-bit seed: MT19937, seeded by
// array. A frame's sham cuts are drawn with it, so they are Gadfly's.
export function seededRandom(seed) {
  const key = [Number(seed & 0xffffffffn), Number(seed >> 32n)].slice(0, seed >> 32n ? 2 : 1);
  const state = new Uint32Array(624);
  state[0] = 19650218;
  for (let i = 1; i < 624; i += 1) state[i] = Math.imul(1812433253, state[i - 1] ^ (state[i - 1] >>> 30)) + i;
  let i = 1;
  const step = (factor, add) => {
    state[i] = (state[i] ^ Math.imul(state[i - 1] ^ (state[i - 1] >>> 30), factor)) + add;
    i += 1;
    if (i === 624) {
      state[0] = state[623];
      i = 1;
    }
  };
  for (let k = 0; k < 624; k += 1) step(1664525, key[k % key.length] + (k % key.length));
  for (let k = 0; k < 623; k += 1) step(1566083941, -i);
  state[0] = 0x80000000;
  let at = 624;
  const next = () => {
    if (at === 624) {
      for (let k = 0; k < 624; k += 1) {
        const joined = (state[k] & 0x80000000) | (state[(k + 1) % 624] & 0x7fffffff);
        state[k] = state[(k + 397) % 624] ^ (joined >>> 1) ^ (joined & 1 ? 0x9908b0df : 0);
      }
      at = 0;
    }
    let value = state[at];
    at += 1;
    value ^= value >>> 11;
    value ^= (value << 7) & 0x9d2c5680;
    value ^= (value << 15) & 0xefc60000;
    return (value ^ (value >>> 18)) >>> 0;
  };
  return () => ((next() >>> 5) * 67108864 + (next() >>> 6)) / 9007199254740992;
}

const word = '[\\p{L}\\p{N}_]';
const escaped = text =>
  text
    .replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')
    // Python reads the dotted and the dotless i as one letter, whatever the case.
    .replace(/[iIİı]/g, '[iIİı]');

// Other words for the same, whole words only and in one pass: a longer phrase
// wins over a word inside it, and a capital stays a capital. A word may begin
// or end in a sign, such as C++, and is never part of a longer run of it.
export function rewording(mapping) {
  const table = new Map(
    Object.keys(mapping)
      .sort(byCodePoint)
      .map(old => [old.toLowerCase(), mapping[old]]),
  );
  const words = [...table.keys()].sort((a, b) => [...b].length - [...a].length);
  const pattern = new RegExp(`(?<!${word})(?:${words.map(escaped).join('|')})(?!${word})`, 'giu');
  const sign = new RegExp(`^(?!${word}|${space})[^]$`, 'u');
  // The pattern folds case wider than lower case does, as with `ſ` for `s`; such
  // a spelling is looked up among all the words, once.
  const spelled = new Map();
  const wordsFor = found => {
    if (!spelled.has(found)) {
      spelled.set(
        found,
        table.get(found.toLowerCase()) ??
          table.get(words.find(old => new RegExp(`^${escaped(old)}$`, 'iu').test(found))),
      );
    }
    return spelled.get(found);
  };
  return text =>
    text.replace(pattern, (found, at) => {
      const letters = [...found];
      const before = [...text.slice(Math.max(0, at - 2), at)].at(-1);
      const [after] = text.slice(at + found.length, at + found.length + 2);
      if ((sign.test(letters.at(-1)) && after === letters.at(-1)) || (sign.test(letters[0]) && before === letters[0]))
        return found;
      const other = wordsFor(found);
      const upper = letter => /\p{Uppercase}/u.test(letter);
      if (
        letters.some(upper) &&
        !/[\p{Lowercase}\p{Lt}]/u.test(found) &&
        letters.filter(letter => /\p{L}/u.test(letter)).length > 1
      ) {
        return other.toUpperCase();
      }
      const [first, ...rest] = other;
      return upper(letters[0]) ? first.toUpperCase() + rest.join('') : other;
    });
}

// Sham cuts: as many spans as the anchors, of the same kinds, none of them
// evidence or cut by the bypass, and none cut twice. Each is the closest in
// length still free; the seed draws among spans equally close. A cut that has
// no span left is not made, and the rules say so.
function shamCuts(frame, seed) {
  const {
    interventions: { sham, bypass = [] },
    anchors,
    body: { spans },
  } = frame;
  if (!sham) return [];
  const length = span => [...span.text].length;
  const anchored = new Set(anchors);
  const spared = new Set([...anchors, ...bypass]);
  const pools = new Map();
  for (const [at, span] of spans.entries()) {
    if (spared.has(span.id)) continue;
    if (!pools.has(kindOf(span))) pools.set(kindOf(span), []);
    pools.get(kindOf(span)).push({ id: span.id, length: length(span), at });
  }
  for (const pool of pools.values()) pool.sort((a, b) => a.length - b.length || a.at - b.at);
  const random = seededRandom(seed);
  const cuts = [];
  for (let draw = 0; draw < (sham === true ? 1 : sham.draws); draw += 1) {
    const cut = [];
    for (const anchor of spans.filter(span => anchored.has(span.id))) {
      const pool =
        pools.get((sham.kind && Object.hasOwn(sham.kind, anchor.id) ? sham.kind[anchor.id] : null) ?? kindOf(anchor)) ??
        [];
      if (pool.length === 0) return cuts;
      const wanted = length(anchor);
      let best = Infinity;
      let close = [];
      for (const span of pool) {
        const away = Math.abs(span.length - wanted);
        if (away < best) [best, close] = [away, []];
        if (away === best) close.push(span);
      }
      let [drawn] = close;
      let least = Infinity;
      // One number for each span equally close, whatever it costs: the draws after it depend on it.
      for (const span of close.length > 1 ? close : []) {
        const by = random();
        if (by < least) [least, drawn] = [by, span];
      }
      pool.splice(pool.indexOf(drawn), 1);
      cut.push(drawn.id);
    }
    cuts.push(cut.sort(byCodePoint));
  }
  return cuts;
}

// The hash of a frame, and where its draws start: the hash without `expected`,
// so that a prediction changes no trial.
export function hashFrame(frame) {
  const { expected, ...asked } = frame;
  return { hash: digest(frame), seed: BigInt(`0x${digest(asked).slice(0, 16)}`) };
}

// The bytes a text takes inside a request.
const jsonBytes = text => Buffer.byteLength(JSON.stringify(text)) - 2;

const asWritten = text => text;
// What parts the lines of a trial's text from its question.
const dashes = '\n\n---\n\n';

// The bytes of each trial's text in a request, told from what it cuts. The text
// is every line it keeps with a line break after it, then the dashes and the
// question; where it keeps none, one break is left.
function trialBytes({ inputs: [question], body: { spans } }, trials) {
  const lineEnd = jsonBytes('\n');
  const sizes = new Map();
  const sized = reword => {
    if (!sizes.has(reword)) {
      const lines = new Map(spans.map(({ id, text }) => [id, jsonBytes(reword(text)) + lineEnd]));
      const whole = [...lines.values()].reduce(
        (sum, bytes) => sum + bytes,
        jsonBytes(`${dashes}${reword(question.text)}`) - lineEnd,
      );
      sizes.set(reword, { lines, whole });
    }
    return sizes.get(reword);
  };
  return trials.map(({ cut, reword }) => {
    const { lines, whole } = sized(reword);
    return cut.reduce((bytes, id) => bytes - lines.get(id), whole) + (cut.length === spans.length ? lineEnd : 0);
  });
}

// The trials of a checked frame, in their order. Each has its id, what it cuts,
// and the text a model is asked; `body` and `prompt` are the hashes Gadfly's
// records name them by. `accept` sees the bytes of each text before one is
// built, and may refuse them.
export function planTrials(frame, accept = () => {}) {
  const { hash, seed } = hashFrame(frame);
  const {
    interventions,
    anchors,
    inputs: [question],
    body: { spans },
  } = frame;
  const trial = (id, { cut = [], reword = asWritten } = {}) => ({ id, cut, reword });
  const declared = [
    trial('baseline'),
    ...(interventions.repeat ? [trial('repeat')] : []),
    trial('ablation', { cut: anchors }),
    ...shamCuts(frame, seed).map((cut, index) => trial(`sham-${index + 1}`, { cut })),
    ...(interventions.presentation ? [trial('presentation', { reword: rewording(interventions.presentation) })] : []),
    ...(interventions.bypass ? [trial('bypass', { cut: interventions.bypass })] : []),
    ...(interventions.control ? [trial('control', { cut: interventions.control })] : []),
  ];
  accept(trialBytes(frame, declared));
  const trials = declared.map(({ id, cut, reword }) => {
    const gone = new Set(cut);
    const kept = spans.filter(span => !gone.has(span.id)).map(span => [span.id, reword(span.text)]);
    const text = `${kept.map(([, line]) => line).join('\n')}${dashes}${reword(question.text)}`;
    return { id, cut, body: digest(kept), prompt: digest(text), text };
  });
  return { hash, trials };
}

// The two parts of a trial's text, for a model that takes them apart: the lines,
// and the question with the dashes before it.
export function partTrial({ interventions, inputs: [question] }, { id, text }) {
  const reword = id === 'presentation' ? rewording(interventions.presentation) : asWritten;
  const asked = `${dashes}${reword(question.text)}`;
  return { lines: text.slice(0, -asked.length), asked };
}

// ---------------------------------------------------------------------------
// The answers.

// The answer format a frame asks for: its own, or one label.
export function answerFormat(frame) {
  return (
    frame.battery.output ?? {
      schema: {
        type: 'object',
        properties: { label: { type: 'string', enum: frame.observe.labels } },
        required: ['label'],
        additionalProperties: false,
      },
      label: '/label',
    }
  );
}

// The label an answer gives, read exactly where the format says it is, never
// found in a longer text. Returns { label }, or { opening } that says why
// there is none.
export function readLabel(text, frame) {
  const { label: pointer } = answerFormat(frame);
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { opening: 'the answer is not JSON' };
  }
  for (const part of pointer.split('/').slice(1)) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    const holds = Array.isArray(value)
      ? /^\d+$/.test(key) && Number(key) < value.length
      : isObject(value) && Object.hasOwn(value, key);
    if (!holds) return { opening: `the answer has nothing at '${pointer}'` };
    value = value[Array.isArray(value) ? Number(key) : key];
  }
  return frame.observe.labels.includes(value)
    ? { label: value }
    : { opening: `the answer's '${pointer}' is not one of this frame's labels` };
}

// The label a decision model chose, and the probability it gave each label, in
// the frame's order: null where the provider sent none. Returns { label,
// probabilities }, or { opening } that says why there is none.
export function readChoice(answer, { observe: { labels } }) {
  if (answer.type === 'refusal') return { opening: 'the model declined the question' };
  if (answer.type !== 'choice' || !labels.includes(answer.choice))
    return { opening: "the model's choice is not one of this frame's labels" };
  const { choice: label, probabilities: sent } = answer;
  const given = labels.filter(name => isObject(sent) && Object.hasOwn(sent, name) && Number.isFinite(sent[name]));
  return { label, probabilities: given.length > 0 ? Object.fromEntries(given.map(name => [name, sent[name]])) : null };
}

// ---------------------------------------------------------------------------
// Pointing: which lines bear on a question, asked before a frame names its
// evidence. The model says true or false for each number, and the names stay
// here. Asked for a list of numbers instead, it can write on past the end.

export const pointingInstruction =
  'You are given numbered lines, then a question, parted by a line of dashes. Someone will answer the question from the lines that are kept, ' +
  'and from no others. Say for each numbered line whether it could bear on the answer, whichever way it goes: conditions, uses, exceptions, ' +
  'limits of scope, and what another such line refers to or leans on. The answer format has the number of every line you are asked about; a ' +
  'line it does not have is kept anyway. When in doubt, say true; say false for what plainly cannot matter to this question. Do not answer the ' +
  'question.';

// Checks what `point` sends: a frame with its lines, its question and its
// battery alone, and beside it which kinds of line may be named and the
// program's own instruction. Gives the text a model is asked, the instruction,
// and each line that may be named, by its number.
export function readPointing(frame, point = {}) {
  check(isObject(frame), 'frame is a JSON object');
  const unknown = Object.keys(frame).find(key => !['body', 'inputs', 'battery'].includes(key));
  check(
    unknown === undefined,
    `Under point, a frame holds body, inputs and battery alone, and this one has ${JSON.stringify(unknown)}`,
  );
  checkSpans(frame);
  checkQuestion(frame);
  checkAsked(frame.battery);
  const {
    body: { spans },
    inputs: [question],
  } = frame;
  check(spans.length > 0, 'body.spans lists one line or more');
  // A second line could begin with the number of another span, and take its place.
  const broken = spans.find(({ text }) => lineBreak.test(text));
  check(
    broken === undefined,
    `Under point a span is one line, and ${JSON.stringify(broken?.id)} has a line break: send each line as a span of its own, or put a space for the break`,
  );
  const checkPoint = (holds, message) => {
    if (!holds) refuse(message, 'evidence_request');
  };
  checkPoint(
    isObject(point) && only(point, ['kinds', 'instruction']),
    'point holds kinds and instruction, each optional',
  );
  const { kinds, instruction = pointingInstruction } = point;
  checkPoint(
    kinds === undefined || (Array.isArray(kinds) && kinds.length > 0 && kinds.every(isText) && distinct(kinds)),
    'point.kinds lists one or more kinds of line, each once',
  );
  const missing = kinds?.find(kind => !spans.some(span => kindOf(span) === kind));
  checkPoint(missing === undefined, `point.kinds names ${JSON.stringify(missing)}, a kind no line has`);
  checkPoint(
    typeof instruction === 'string' && !blank.test(instruction),
    'point.instruction is a text that is not empty',
  );
  const lines = spans.map(({ text }, index) => `[${index + 1}] ${text}`);
  const pointable = new Map(
    spans
      .map((span, index) => [index + 1, span])
      .filter(([, span]) => !kinds || kinds.includes(kindOf(span)))
      .map(([number, { id }]) => [number, id]),
  );
  return { text: `${lines.join('\n')}\n\n---\n\n${question.text}`, instruction, pointable };
}

export const pointingSchema = pointable => ({
  type: 'object',
  properties: Object.fromEntries([...pointable.keys()].map(number => [number, { type: 'boolean' }])),
  required: [...pointable.keys()].map(String),
  additionalProperties: false,
});

// The lines an answer names, read as strictly as a request: whatever is not
// exactly a true or a false for each is an opening, never a shorter list.
export function readPointed(text, pointable) {
  let value;
  try {
    value = readStrictJson(Buffer.from(text));
  } catch {
    return { opening: 'the answer is not JSON, or not strictly so' };
  }
  const decided = [...pointable].map(([number, id]) => ({ id, named: value?.[number] }));
  if (!decided.every(({ named }) => typeof named === 'boolean') || Object.keys(value).length !== pointable.size) {
    return { opening: 'the answer is not a true or a false for each line that may be named, and nothing else' };
  }
  return { named: decided.filter(({ named }) => named).map(({ id }) => id) };
}
