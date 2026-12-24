// The evidence gate, `POST /v1/evidence`: asks a model a frame's question
// several times, with the evidence cut and with other things changed, and
// hands the answer over only when fixed rules find that it rested on that
// evidence. Under `point` it asks once instead, which lines bear on a question.
// evidence-frame.mjs has the format and the trials, and evidence-rules.mjs the
// rules; this module chooses the route, makes the calls and answers.
// docs/evidence.md states what it promises.
import { readFileSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { adaptForUpstream } from './adapt.mjs';
import { messagesRequest } from './anthropic.mjs';
import { sendJson, sseEvents } from './common.mjs';
import { logEvent, modelCatalogFile } from './config.mjs';
import {
  answerFormat,
  FrameRefusal,
  partTrial,
  planTrials,
  pointingSchema,
  readChoice,
  readFrame,
  readLabel,
  readPointed,
  readPointing,
  readStrictJson,
} from './evidence-frame.mjs';
import {
  alwaysOpen,
  atDesignatedOpening,
  carried,
  categories,
  enough,
  judgeAnswers,
  neverSteady,
  wanted,
} from './evidence-rules.mjs';
import { openaiPrices, responseCost } from './openai-pricing.mjs';
import { judgeRefusal, providerSaid, refusalReason } from './refusals.mjs';
import { callerInstructions, chooseRoute, parseEndpoints } from './routing.mjs';
import { finalEvent } from './served-by.mjs';
import { decisionsTarget, openUpstream, readUpstreamBody, upstreamHeaders, upstreamTrace } from './upstream.mjs';

export const evidenceModes = ['check', 'judge', 'records', 'point'];
// What battery.kind may name: a model that writes its answer, or a decision
// model, which picks one of the frame's labels and writes nothing.
export const evidenceKinds = ['unified', 'decision'];
// What a test can come to, in Gadfly's words. The answer comes with the first alone.
export const evidenceCategories = categories;
// What a request's `provider` may ask of OpenRouter.
export const evidenceProvider = ['zdr'];
export const maxEvidenceBytes = 4 * 1024 * 1024;

// Each limit a program may set, and what holds when it sets none.
const limitRanges = {
  calls: { least: 1, most: 1000, unset: 100 },
  inputBytes: { least: 1, most: 64 * 1024 * 1024, unset: 2_000_000 },
  outputTokens: { least: 16, most: 128_000, unset: 512 },
  seconds: { least: 1, most: 3600, unset: 600 },
};
// Pointing thinks about every line, and thinking counts as output.
const pointingOutputTokens = 16_000;
// Each line that may be named is a field of the answer. OpenAI takes 5,000, and
// the answers for this many still leave the default room to think.
const maxPointable = 1000;
const batteryKeys = ['kind', 'model', 'reasoning', 'thinkingBudget', 'output', 'endpoints', 'fallback'];
const efforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
// Headers that would change what is asked without the frame's hash naming it.
const refusedHeaders = ['x-codex-router-prompt-cache', 'x-codex-router-endpoints', 'x-codex-router-thinking-budget'];

const callsAtOnce = 8;
const callTimeoutMs = 120_000;
const signOfLifeMs = 15_000;
// What a call may stream: each token comes as an event of some 250 bytes.
const maxAnswerBytes = ({ outputTokens }) => Math.max(1_000_000, 500 * outputTokens);
const overCap = 'the answer exceeded the size cap';
const maxRawCharacters = 2_000;

const isDecision = ({ battery }) => battery.kind === 'decision';
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Half of a character that takes two would make the reply unreadable.
const wellFormed = text => text.replace(/[\ud800-\udfff]/gu, '\ufffd');

class Refusal extends Error {
  constructor(status, error) {
    super(error.message);
    this.status = status;
    this.error = error;
  }
}
const refuse = (code, message, { status = 400, ...more } = {}) => {
  throw new Refusal(status, { code, message, ...more });
};

// ---------------------------------------------------------------------------
// The request, and the route its calls take.

function readRequest(rawBody) {
  const body = readStrictJson(rawBody);
  const pointing = body?.mode === 'point';
  const keys = ['mode', 'frame', 'limits', 'provider', ...(pointing ? ['point'] : [])];
  if (!isObject(body) || !Object.keys(body).every(key => keys.includes(key))) {
    refuse(
      'evidence_request',
      'The body is {mode, frame, limits, provider}, with point beside them under the mode point, and nothing else',
    );
  }
  if (!evidenceModes.includes(body.mode)) refuse('evidence_request', `mode is one of ${evidenceModes.join(', ')}`);
  const { limits: asked = {} } = body;
  if (!isObject(asked) || !Object.keys(asked).every(key => Object.hasOwn(limitRanges, key))) {
    refuse('evidence_request', `limits holds ${Object.keys(limitRanges).join(', ')}, each optional`);
  }
  const limits = Object.fromEntries(
    Object.entries(limitRanges).map(([name, { least, most, unset }]) => {
      const { [name]: value = pointing && name === 'outputTokens' ? pointingOutputTokens : unset } = asked;
      if (!Number.isInteger(value) || value < least || value > most) {
        refuse('evidence_request', `limits.${name} is a whole number from ${least} to ${most}`);
      }
      return [name, value];
    }),
  );
  const provider = body.provider ?? {};
  if (
    !isObject(provider) ||
    !Object.keys(provider).every(key => evidenceProvider.includes(key)) ||
    !['boolean', 'undefined'].includes(typeof provider.zdr)
  ) {
    refuse(
      'evidence_request',
      'provider holds zdr alone, true or false. The endpoint goes under battery.endpoints, and no collecting of data is always asked for',
    );
  }
  const read = { mode: body.mode, limits, zdr: provider.zdr === true };
  if (pointing) return { ...read, frame: body.frame, pointed: readPointing(body.frame, body.point) };
  return { ...read, frame: readFrame(body.frame) };
}

// JavaScript moves a key such as "10" to the front of its object, so a field of
// that name would not go out where the frame's hash has it.
const isNumbered = key => /^(?:0|[1-9]\d*)$/.test(key);
function numberedKey(value) {
  if (value === null || typeof value !== 'object') return undefined;
  const own = isObject(value) ? Object.keys(value).find(isNumbered) : undefined;
  return (
    own ??
    Object.values(value)
      .map(numberedKey)
      .find(key => key !== undefined)
  );
}

// The frame's battery line: what is asked, and how. Whatever would leave the
// test open to another model, provider or tool is refused by name. Null counts
// as left out where it does in Gadfly: a thinking budget, the level of thinking,
// the answer format and the fallback.
function checkBattery({ battery }) {
  const refuseFrame = message => refuse('evidence_frame', message);
  const notTaken = message => refuse('evidence_unsupported', message);
  if (!evidenceKinds.includes(battery.kind))
    notTaken(
      `battery.kind is "unified" or "decision" here: the router asks the model itself, not ${JSON.stringify(battery.kind)}`,
    );
  if (battery.tools !== undefined)
    notTaken('battery.tools: the gate sends no tools, since what they return is not in the frame');
  if (battery.trainsOnInputs !== undefined)
    notTaken('battery.trainsOnInputs: the gate never asks a model that may train on what it reads');
  if ((battery.thinkingBudget ?? null) !== null)
    notTaken('battery.thinkingBudget: the gate takes a level of thinking, under battery.reasoning');
  const unknown = Object.keys(battery).find(key => !batteryKeys.includes(key));
  if (unknown !== undefined)
    refuseFrame(`battery has the key ${JSON.stringify(unknown)}, which is none of a battery's`);
  const { model, endpoints } = battery;
  const [reasoning, output, fallback] = [battery.reasoning, battery.output, battery.fallback].map(
    value => value ?? undefined,
  );
  if (typeof model !== 'string' || model.trim() === '' || model.length > 256)
    refuseFrame('battery.model is a model the router serves (GET /v1/models)');
  if (reasoning !== undefined && !efforts.includes(reasoning))
    refuseFrame(`battery.reasoning is one of ${efforts.join(', ')}`);
  if (
    output !== undefined &&
    !(
      isObject(output) &&
      Object.keys(output).length === 2 &&
      isObject(output.schema) &&
      typeof output.label === 'string' &&
      output.label.startsWith('/')
    )
  ) {
    refuseFrame('battery.output is {schema, label}, label a JSON pointer such as /verdict');
  }
  const numbered = numberedKey(output?.schema);
  if (numbered !== undefined)
    notTaken(
      `battery.output.schema has the name ${JSON.stringify(numbered)}: a name that is a whole number would not keep its place in the request`,
    );
  if (
    endpoints !== undefined &&
    !(
      Array.isArray(endpoints) &&
      endpoints.every(tag => typeof tag === 'string' && !tag.includes(',')) &&
      parseEndpoints(endpoints.join(','))
    )
  )
    refuseFrame('battery.endpoints lists OpenRouter endpoint tags');
  if (fallback !== undefined && !(fallback === 'none' && model.startsWith('anthropic/'))) {
    refuseFrame('battery.fallback is "none", for an anthropic/ model, or left out: the gate never falls back');
  }
}

// A decision model is asked once for each form of the question, and picks a
// label. Whatever it could not follow is refused by name, never left out.
function checkDecision({ battery, standing, observe: { labels } }) {
  const notTaken = message => refuse('evidence_unsupported', message);
  if ((battery.reasoning ?? null) !== null)
    notTaken('battery.reasoning: a decision model takes no level of thinking, so leave it out');
  if ((battery.output ?? null) !== null)
    notTaken('battery.output: a decision model picks a label and writes nothing, so leave it out');
  if (standing.quorum !== 1)
    notTaken(
      'standing.quorum: a decision model is asked once for each form of the question, so quorum and agree are 1',
    );
  const numbered = labels.find(isNumbered);
  if (numbered !== undefined)
    notTaken(
      `observe.labels has ${JSON.stringify(numbered)}: a label that is a whole number would not keep its place in the request`,
    );
}

// Pointing has no hash to name a level of thinking by, and an answer format of
// its own.
function checkPointingBattery({ battery }) {
  if (isDecision({ battery })) {
    refuse(
      'evidence_unsupported',
      'battery.kind "decision": a decision model picks one label, and point asks about every line. Point with a "unified" model.',
    );
  }
  if ((battery.reasoning ?? null) === null) {
    refuse(
      'evidence_frame',
      'battery.reasoning is named under point, with no default: how much the model thinks decides which lines it finds',
    );
  }
  if ((battery.output ?? null) !== null)
    refuse(
      'evidence_unsupported',
      "battery.output: under point the answer is a list of lines, in the gate's own format",
    );
}

// Chooses the route once, for every call: no falling back, always the deny
// data policy, and one endpoint where OpenRouter would pick one a call. Only
// OpenRouter can be asked for an endpoint that keeps no data, so a test that
// asks for one runs nowhere else.
function chooseTestRoute({ requestId, headers, frame, zdr }) {
  const { model, endpoints = null } = frame.battery;
  const route = chooseRoute({
    requestId,
    sessionId: null,
    threadId: null,
    headers,
    body: { model },
    instructions: { dataPolicy: 'deny', endpoints, directFallback: false },
  });
  if (route.retired) refuse('evidence_model', `${model} was retired by its provider. Use ${route.retired}.`);
  if (route.error?.reason === 'no_api_key')
    refuse('evidence_model', 'ANTHROPIC_API_KEY is not configured for the Unified Model Router', { status: 503 });
  if (route.error) refuse(route.error.code, route.error.message, { ...route.error, status: route.status });
  const { provider } = route.target;
  if (isDecision(frame) && provider !== 'openrouter') {
    refuse(
      'evidence_model',
      `A decision model is asked through OpenRouter. Name it as openrouter/<vendor>/<model>, with exactly one endpoint under battery.endpoints, not ${model} alone.`,
    );
  }
  if (provider === 'openai') {
    refuse(
      'evidence_model',
      `${model} runs on Codex's own service, which needs Codex's sign-in. Use openrouter/openai/<model>, which takes the router's key.`,
    );
  }
  if (provider === 'openrouter' && endpoints?.length !== 1) {
    refuse(
      'evidence_model',
      `${model} runs on OpenRouter, which picks an endpoint for each call. Name exactly one under battery.endpoints, so that it is always the same.`,
    );
  }
  if (provider === 'anthropic' && endpoints)
    refuse('evidence_model', "battery.endpoints names OpenRouter endpoints, and this model runs on Anthropic's API");
  if (zdr && provider !== 'openrouter') {
    const [api, instead] =
      provider === 'anthropic'
        ? ["Anthropic's API", 'Ask another model']
        : ["OpenAI's API", 'Name one OpenRouter endpoint under battery.endpoints'];
    refuse(
      'evidence_model',
      `provider.zdr asks OpenRouter for an endpoint that keeps no data, and ${model} would run on ${api}, which takes no such request. ${instead}, or leave provider.zdr out.`,
    );
  }
  return { ...route, ...(isDecision(frame) ? { target: decisionsTarget } : {}), endpoint: endpoints?.[0] ?? null, zdr };
}

// What a test that asks for an endpoint without data retention adds to each call.
const retention = ({ zdr }) => (zdr ? { zdr } : {});

// The request a decision model is sent: the trial's lines as the state it
// judges, and one question whose options are the frame's labels, by name alone.
function decisionBody({ frame, route, instruction }, trial) {
  const { lines, asked } = partTrial(frame, trial);
  const { labels } = frame.observe;
  return Buffer.from(
    JSON.stringify({
      model: route.upstreamModel,
      state: lines,
      questions: {
        label: {
          type: 'choice',
          instructions: `${instruction}${asked}`,
          criteria: Object.fromEntries(labels.map(label => [label, null])),
        },
      },
      provider: { ...retention(route), order: [route.endpoint], allow_fallbacks: false, data_collection: 'deny' },
    }),
  );
}

// The request a trial's calls send, shaped as the router shapes any other.
function trialBody(test, trial) {
  if (isDecision(test.frame)) return decisionBody(test, trial);
  const {
    frame: { battery },
    limits,
    route,
    instruction,
    schema,
  } = test;
  const body = {
    model: battery.model,
    instructions: instruction,
    input: [{ role: 'user', content: [{ type: 'input_text', text: trial.text }] }],
    text: { format: { type: 'json_schema', name: 'observation', schema, strict: true } },
    max_output_tokens: limits.outputTokens,
    store: false,
    stream: true,
    ...(battery.reasoning ? { reasoning: { effort: battery.reasoning } } : {}),
    ...(route.zdr ? { provider: retention(route) } : {}),
  };
  adaptForUpstream(body, route.target.provider, route.upstreamModel, null, {
    protectedSession: route.sessionProtected,
    endpoints: battery.endpoints ?? null,
  });
  body.model = route.upstreamModel;
  return Buffer.from(JSON.stringify(body));
}

function catalogEfforts(model) {
  try {
    const entry = JSON.parse(readFileSync(modelCatalogFile, 'utf8')).models.find(({ slug }) => slug === model);
    return entry.supported_reasoning_levels.map(({ effort }) => effort);
  } catch {
    return null; // A model outside the catalog gets the level as sent.
  }
}

// What the wire carries for a body, and the level of thinking in it.
function onTheWire(body, { target }) {
  const request = JSON.parse(body.toString('utf8'));
  if (target.provider !== 'anthropic') return { text: body.toString('utf8'), effort: request.reasoning?.effort };
  const { body: message, thinking } = messagesRequest(request);
  return { text: JSON.stringify(message), effort: thinking === 'off' ? 'none' : message.output_config?.effort };
}

// A trial's text as its request holds it, in one piece, or for a decision model
// in two: its lines, and its question.
const wholeText = ({ text }) => [JSON.stringify(text).slice(1, -1)];
const textInParts = frame => trial => {
  const { lines, asked } = partTrial(frame, trial);
  return [`"state":${JSON.stringify(lines)}`, JSON.stringify(asked).slice(1)];
};

// Refuses a plan in which a trial's request differs from the first question's by
// anything but the trial's own text, or the repeat's by anything at all.
export function checkOneChange(trials, sent, piecesOf = wholeText) {
  const around = trials.map((trial, index) => {
    const pieces = piecesOf(trial);
    const rest = pieces.reduce((parts, piece) => parts.flatMap(part => part.split(piece)), [sent[index]]);
    return rest.length > pieces.length ? JSON.stringify(rest) : null;
  });
  const holds = trials.every(
    ({ id, text }, index) =>
      around[index] !== null &&
      around[index] === around[0] &&
      (text === trials[0].text) === ['baseline', 'repeat'].includes(id),
  );
  if (!holds)
    refuse(
      'evidence_unsupported',
      'The router would send a trial that differs from the first question by more, or less, than its own change',
    );
}

// Holds the plan to its word before the first call: the router sends the level
// of thinking the frame names, and one change at a time. Returns the bytes its
// calls send if every one is made.
function checkSent({ mode, frame, trials, route, standing }) {
  const { model, reasoning } = frame.battery;
  const listed = catalogEfforts(model);
  if (reasoning && listed?.length > 0 && !listed.includes(reasoning)) {
    refuse('evidence_model', `${model} takes the levels ${listed.join(', ')}, not ${reasoning}`);
  }
  const sent = trials.map(trial => {
    const { text, effort } = onTheWire(trial.sent, route);
    if (effort !== (reasoning ?? undefined)) {
      refuse(
        'evidence_model',
        `The router would ask ${model} at the level ${effort}, not ${reasoning}. Name a level it takes.`,
      );
    }
    return text;
  });
  if (mode !== 'point') checkOneChange(trials, sent, isDecision(frame) ? textInParts(frame) : wholeText);
  return standing.quorum * sent.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
}

function checkCalls(needed, { calls }) {
  if (needed > calls)
    refuse('evidence_limit', `The test needs ${needed} calls, and limits.calls allows ${calls}`, {
      limit: 'calls',
      needed,
    });
}

function checkBytes(needed, { inputBytes }) {
  if (needed > inputBytes)
    refuse('evidence_limit', `The test sends ${needed} bytes, and limits.inputBytes allows ${inputBytes}`, {
      limit: 'inputBytes',
      needed,
    });
}

// What a frame's test asks: the calls of every trial, each read for its label.
// `calls` is the most it could need, and the limits are held against that, so
// that no test is refused, or runs into them, by the luck of its answers.
function planJudging(frame, limits, route) {
  const {
    standing,
    interventions: { sham },
    observe: { instruction },
  } = frame;
  const { quorum } = standing;
  const { schema } = answerFormat(frame);
  // A frame that declares too many shams is refused before they are drawn, and
  // one too large to send before its texts are built: a hundred trials of a long
  // document would fill the memory every other request shares.
  checkCalls(quorum * (sham?.draws ?? 0), limits);
  const { hash, trials } = planTrials(frame, sizes => {
    checkCalls(sizes.length * quorum, limits);
    // A trial that keeps no line, less the bytes of its text.
    const { asked: text } = partTrial(frame, { text: '' });
    const around =
      Buffer.byteLength(onTheWire(trialBody({ frame, limits, route, instruction, schema }, { text }), route).text) -
      Buffer.byteLength(JSON.stringify(text).slice(1, -1));
    checkBytes(quorum * sizes.reduce((sum, bytes) => sum + around + bytes, 0), limits);
  });
  return {
    hash,
    trials,
    standing,
    calls: trials.length * quorum,
    instruction,
    schema,
    read: text => readLabel(text, frame),
    obligations: alwaysOpen(
      frame,
      trials.map(({ id }) => id),
    ),
    about: { hash, frame },
  };
}

// What pointing asks: one call, read for the lines it names.
function planPointing({ text, instruction, pointable }) {
  if (pointable.size > maxPointable) {
    refuse(
      'evidence_limit',
      `${pointable.size} lines may be named, and point takes ${maxPointable}. Send part of them, or fewer kinds under point.kinds.`,
      { limit: 'lines', needed: pointable.size },
    );
  }
  return {
    trials: [{ id: 'point', text }],
    standing: { quorum: 1, agree: 1 },
    calls: 1,
    instruction,
    schema: pointingSchema(pointable),
    read: answer => readPointed(answer, pointable),
    obligations: [],
    about: { instruction },
    pointable: [...pointable.values()],
  };
}

function prepareTest({ requestId, headers, rawBody, revision, requestInfo }) {
  const { mode, frame, limits, zdr, pointed } = readRequest(rawBody);
  checkBattery(frame);
  if (pointed) checkPointingBattery(frame);
  else if (isDecision(frame)) checkDecision(frame);
  requestInfo.model = frame.battery.model;
  const asked = callerInstructions(headers, frame.battery);
  if (asked.error) refuse('evidence_request', asked.error.message);
  const header = refusedHeaders.find(name => headers[name] !== undefined);
  if (header)
    refuse(
      'evidence_request',
      `${header} would change what is asked without the frame saying so. Say it in the frame's battery.`,
    );
  const route = chooseTestRoute({ requestId, headers, frame, zdr });
  const test = { mode, frame, limits, route, ...(pointed ? planPointing(pointed) : planJudging(frame, limits, route)) };
  for (const trial of test.trials) trial.sent = trialBody(test, trial);
  test.inputBytes = checkSent(test);
  checkBytes(test.inputBytes, limits);
  try {
    const accept = isDecision(frame) ? 'application/json' : 'text/event-stream';
    test.headers = length => upstreamHeaders({ accept }, route.target.provider, length);
    test.headers(0);
  } catch (error) {
    refuse('evidence_model', error.message, { status: error.statusCode });
  }
  test.about = {
    ...test.about,
    limits,
    conditions: {
      model: frame.battery.model,
      upstreamModel: route.upstreamModel,
      reasoning: frame.battery.reasoning ?? null,
      route: route.target.provider,
      endpoint: route.endpoint,
      dataPolicy: 'deny',
      zdr,
      revision,
    },
  };
  return test;
}

// ---------------------------------------------------------------------------
// One call.

// Whole numbers alone, a provider's breakdown under its own names.
function wholeCounts(usage) {
  const counts = {};
  for (const [name, value] of Object.entries(isObject(usage) ? usage : {})) {
    if (Number.isInteger(value)) counts[name] = value;
    else if (name.endsWith('_details') && isObject(value)) {
      for (const [part, count] of Object.entries(value)) if (Number.isInteger(count)) counts[part] ??= count;
    }
  }
  return counts;
}

async function costOf({ route: { target, upstreamModel } }, answered) {
  if (target.provider === 'openai-api')
    return responseCost((await openaiPrices())?.get(`openai/${upstreamModel}`), answered);
  return Number.isFinite(answered.usage?.cost) ? answered.usage.cost : null;
}

const nameIn = value => (typeof value === 'string' && value ? value : null);

// What a reply says of who answered: the model it names, and the same in words.
// OpenRouter's part there is the endpoint the frame asked for, since a stream
// names no provider. A decision model's reply does, and that name stands beside it.
function servedBy({ route: { target, endpoint } }, reply, thinking) {
  const model = nameIn(reply.model);
  const asked = { anthropic: 'Anthropic', 'openai-api': 'OpenAI' }[target.provider] ?? endpoint;
  const provider = nameIn(reply.provider);
  const how = [`route ${target.provider}`, thinking && `thinking ${thinking}`, provider && `provider ${provider}`];
  return { model, served: `${model ? `${model} via ` : ''}${asked} (${how.filter(Boolean).join('; ')})` };
}

// A refused call: the same request would be refused again, which ends the test,
// or the upstream was busy or broken, which leaves this call without an answer.
function readRefusal(test, status, body) {
  const { provider } = test.route.target;
  const judged = judgeRefusal({ provider, status, body, stay: true, openrouterKey: false, denied: true });
  if (judged.verdict === 'pass' || [408, 409, 425].includes(status))
    return { opening: `the provider answered HTTP ${status}`, failed: true };
  return {
    refusal: {
      code: 'evidence_refused',
      reason: refusalReason(judged, status, body),
      status,
      route: provider,
      message: `The provider refused the test, and asking again would not change that${providerSaid(body)}`,
    },
  };
}

function textDelta(block) {
  try {
    const event = JSON.parse(/^data:(.*)$/m.exec(block)[1]);
    return event.type === 'response.output_text.delta' ? String(event.delta) : '';
  } catch {
    return ''; // A comment, or an event no reader could read.
  }
}

// What a decision model's reply comes to: one JSON object, with no stream. A
// reply without an answer to the question brought nothing the model said.
async function readDecision(test, body) {
  let reply;
  try {
    reply = JSON.parse(body.toString('utf8'));
  } catch {
    return { opening: 'the reply is not JSON', failed: true };
  }
  const { model, provider, usage, answers } = isObject(reply) ? reply : {};
  // What a call cost is no count, though a price of nothing is a whole number.
  const { cost, cost_details: parts, ...counts } = isObject(usage) ? usage : {};
  const seen = {
    usage: wholeCounts(counts),
    ...servedBy(test, { model, provider }),
    cost: await costOf(test, { usage: { cost } }),
  };
  const answer = answers?.label;
  if (!isObject(answer)) return { ...seen, opening: 'the reply has no answer to the question', failed: true };
  return { ...seen, raw: JSON.stringify(answer), ...readChoice(answer, test.frame) };
}

// Asks once. `done` resolves with { label }, or { named } under `point`, or
// { opening }, what was read and spent beside it, `billed` where the provider may
// charge for it, and `failed` where the call brought no whole response, so that
// what the model said has no part in it; or with { refusal }. `stop` ends the
// call.
function askOnce(test, trial, log) {
  let stop;
  const done = new Promise(resolve => {
    const { target } = test.route;
    let upstream;
    let text = '';
    const settle = result => {
      clearTimeout(timer);
      upstream?.destroy();
      resolve({ raw: text, usage: {}, served: '', cost: null, billed: true, ...result });
    };
    const broken = opening => settle({ opening, failed: true });
    // Pointing's one call has the whole time of its request.
    const timer = test.mode === 'point' ? null : setTimeout(() => broken('the call passed its timeout'), callTimeoutMs);
    stop = () => broken('the call was stopped');
    const read = async (event, thinking) => {
      const answered = event.response;
      const status = event.type.slice('response.'.length);
      const said = (Array.isArray(answered.output) ? answered.output : [])
        .flatMap(item => (Array.isArray(item?.content) ? item.content : []))
        .filter(part => part?.type === 'output_text')
        .map(part => part.text)
        .join('');
      // The finished answer counts, and the pieces only where it is left out: a
      // refusal after half an answer shows in the finished one alone.
      text = said || text;
      const seen = {
        raw: text,
        usage: wholeCounts(answered.usage),
        ...servedBy(test, { model: answered.model }, thinking),
        cost: await costOf(test, answered),
      };
      if (status === 'completed') return settle({ ...seen, ...test.read(text) });
      // A provider that broke off says nothing about the answer; one that was
      // cut at its limit, or did not keep to the format, does.
      const failed =
        status === 'failed' &&
        ['server_error', 'rate_limit_exceeded', 'server_is_overloaded'].includes(answered.error?.code);
      const spent =
        answered.incomplete_details?.reason === 'max_output_tokens'
          ? `: it reached the ${test.limits.outputTokens} output tokens of limits.outputTokens`
          : '';
      return settle({ ...seen, opening: `the call ended ${status}${spent}`, failed });
    };
    const answer = (upstreamResponse, { thinking = null } = {}) => {
      const status = upstreamResponse.statusCode;
      const decision = isDecision(test.frame);
      const streamed = /^text\/event-stream/i.test(upstreamResponse.headers?.['content-type'] ?? '');
      if (status !== 200 || decision || !streamed) {
        const given = status === 200 && decision;
        readUpstreamBody(upstreamResponse, given ? maxAnswerBytes(test.limits) : undefined).then(
          async ({ body, truncated }) => {
            if (given) {
              settle(truncated ? { opening: overCap } : await readDecision(test, body));
              return;
            }
            log('error', 'evidence.call_refused', {
              status,
              trial: trial.id,
              ...upstreamTrace(upstreamResponse.headers),
            });
            settle(
              status === 200
                ? { opening: 'the provider answered with no stream', failed: true }
                : { ...readRefusal(test, status, body), billed: false },
            );
          },
          () => broken('the connection failed'),
        );
        return;
      }
      const decoder = new StringDecoder('utf8');
      const buffered = { pending: '' };
      let bytes = 0;
      let final = null;
      let reading = false;
      upstreamResponse.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > maxAnswerBytes(test.limits)) settle({ opening: overCap });
        for (const block of sseEvents(buffered, decoder.write(chunk))) {
          final ??= finalEvent(block);
          text += textDelta(block);
        }
        if (final && !reading) {
          reading = true;
          void read(final, thinking);
        }
      });
      upstreamResponse.on('error', () => broken('the connection failed'));
      upstreamResponse.on('close', () => {
        if (!final) broken('the stream ended without a final event');
      });
    };
    try {
      upstream = openUpstream(
        {
          target,
          headers: test.headers(trial.sent.length),
          body: trial.sent,
          onError: () => broken('the connection failed'),
          log,
        },
        answer,
      );
    } catch {
      settle({ opening: 'the call could not be made', failed: true, billed: false });
    }
  });
  return { done, stop };
}

// ---------------------------------------------------------------------------
// The queue. Every test's calls pass through it, at most `callsAtOnce` out at
// a time, and an earlier test never waits for a later one. No other request of
// the router's waits here.

const queue = [];
let out = 0;

function fillQueue() {
  if (out >= callsAtOnce) return;
  for (const test of [...queue]) {
    for (let call = out < callsAtOnce && test.next(); call; call = out < callsAtOnce && test.next()) {
      out += 1;
      void call().finally(() => {
        out -= 1;
        fillQueue();
      });
    }
  }
}

// Runs the calls a test needs, and no more. A trial makes none after its last
// answer that could change it, and under `judge` nothing starts once the test can
// only come to `unresolved`. `done` resolves with `calls`, how many were
// made, and { records, costs, whole }, or { error } when the test broke off, or nothing
// more when it was stopped.
function runTest(test, { log, onRecord }) {
  const { mode, frame, trials, hash, limits, standing } = test;
  const states = trials.map(trial => ({
    trial,
    answers: [],
    made: 0,
    out: 0,
    room: wanted([], standing),
    over: false,
  }));
  const answers = Object.fromEntries(states.map(state => [state.trial.id, state.answers]));
  // The first call of each text goes alone, so the provider's cache is written
  // once and read by the rest.
  const asked = new Set();
  const answered = new Set();
  const running = new Set();
  const records = [];
  const costs = [];
  // The models the replies name. A test compares one model's answers.
  const models = new Set();
  // What the first question's calls said, whole: a record holds only its beginning.
  const whole = [];
  let calls = 0;
  let decided = false;
  let timer = null;
  let finish;
  let ended = false;
  const done = new Promise(resolve => {
    finish = outcome => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      queue.splice(queue.indexOf(entry), 1);
      for (const call of running) call.stop();
      resolve({ calls, ...outcome });
    };
  });
  const passed = (limit, message) => finish({ error: { code: 'evidence_limit', limit, message } });
  const ask = async (state, run) => {
    const { trial } = state;
    const call = askOnce(test, trial, log);
    running.add(call);
    const {
      label = null,
      named = label,
      opening = null,
      probabilities = null,
      raw,
      usage,
      model = null,
      served,
      cost,
      billed,
      failed = false,
      refusal,
    } = await call.done;
    running.delete(call);
    if (ended) return;
    if (refusal) {
      finish({ error: refusal });
      return;
    }
    answered.add(trial.prompt);
    const record = {
      frame: hash,
      input: frame.inputs[0].id,
      trial: trial.id,
      run,
      body: trial.body,
      prompt: trial.prompt,
      battery: frame.battery.kind,
      observation: named,
      opening,
      ...(isDecision(frame) ? { probabilities } : {}),
      raw: wellFormed([...raw].slice(0, maxRawCharacters).join('')),
      usage,
      served,
    };
    records.push(record);
    if (trial === trials[0]) whole[run] = wellFormed(raw);
    costs.push({ cost, failed, billed });
    onRecord(record);
    state.out -= 1;
    state.answers.push(named);
    state.room = wanted(state.answers, standing);
    state.over = enough(trial.id, state.answers, standing);
    decided ||= mode === 'judge' && neverSteady(answers, standing);
    if (model) models.add(model);
    if (models.size > 1) {
      const names = [...models].sort();
      finish({
        error: {
          code: 'evidence_served',
          models: names,
          message: `The replies name two models, ${names.join(' and ')}, so their answers do not compare`,
        },
      });
    } else if (usage.output_tokens > limits.outputTokens) {
      passed(
        'outputTokens',
        `The provider spent more output tokens on a call than the ${limits.outputTokens} limits.outputTokens allows`,
      );
    } else if (running.size === 0 && (decided || states.every(({ over }) => over))) finish({ records, costs, whole });
  };
  const mayAsk = ({ trial: { prompt }, made, out: now, room, over }) =>
    !over && made < standing.quorum && now < room && (!asked.has(prompt) || answered.has(prompt));
  const entry = {
    next() {
      if (ended || decided) return null;
      // The first question's answers come before any other, so whoever reads them
      // as they arrive can stop there; then each trial's first call before any
      // trial's second.
      const [baseline] = states;
      let state = null;
      for (const other of baseline.over && baseline.out === 0 ? states : [baseline]) {
        if (mayAsk(other) && !(state?.made <= other.made)) state = other;
      }
      if (!state) return null;
      asked.add(state.trial.prompt);
      const run = state.made;
      state.made += 1;
      state.out += 1;
      calls += 1;
      timer ??= setTimeout(
        () => passed('seconds', `The test passed the ${limits.seconds} seconds of limits.seconds`),
        limits.seconds * 1000,
      );
      return () => ask(state, run);
    },
  };
  const ahead = queue.push(entry) - 1;
  fillQueue();
  return { ahead, done, stop: () => finish({}) };
}

// ---------------------------------------------------------------------------
// The answers.

function summed(records) {
  const usage = {};
  for (const record of records)
    for (const [name, count] of Object.entries(record.usage)) usage[name] = (usage[name] ?? 0) + count;
  return usage;
}

// What the calls came to, whatever they were asked.
function tallied({ records, costs }, { conditions }) {
  // No cost rather than a low one: a call at no known price leaves the sum out,
  // and one that broke off may be billed all the same. Only a call the provider
  // turned away, or that was never made, cost nothing.
  const paid = costs.filter(({ billed }) => billed);
  const known = paid.length > 0 && paid.every(({ cost }) => cost !== null);
  return {
    spent: {
      usage: summed(records),
      cost: known ? Math.round(paid.reduce((sum, { cost }) => sum + cost, 0) * 1e12) / 1e12 : null,
    },
    failedCalls: costs.filter(({ failed }) => failed).length,
    conditions: { ...conditions, served: [...new Set(records.map(({ served }) => served).filter(Boolean))].sort() },
  };
}

// The reply under `point`: every line that may be named, in one of two lists. A
// call that brought no list says so, since an empty one would read as "none".
function concludePointing({ mode, pointable, about }, outcome) {
  const { spent, failedCalls, conditions } = tallied(outcome, about);
  const [{ observation: names, opening }] = outcome.records;
  const chosen = new Set(names);
  const lists = names
    ? { named: names, notNamed: pointable.filter(id => !chosen.has(id)) }
    : { named: null, notNamed: null, opening };
  return {
    answer: { mode, ...lists, calls: outcome.calls, failedCalls, ...spent, ...about, conditions },
    summary: { named: lists.named?.length ?? null, failedCalls, ...spent },
  };
}

// The last line of a reply: under `judge`, the category, and the answer when it is
// carried. For any other, nothing more that could tell the answer, unless it stayed
// at the frame's designated opening: that label comes with what the model wrote.
// Under `records`, what the rules saw. How many calls were skipped shows how evenly the
// answers fell, and never which they were: the rules that skip a call compare
// labels, and read none.
function conclude({ mode, frame, trials, calls: planned, about }, outcome) {
  const { records, calls, whole } = outcome;
  const skippedCalls = planned - calls;
  const answers = Object.fromEntries(
    trials.map(({ id }) => [
      id,
      records
        .filter(record => record.trial === id)
        .sort((a, b) => a.run - b.run)
        .map(record => record.observation),
    ]),
  );
  const judged = judgeAnswers(frame, answers);
  const { category, levels, evidence, obligations } = judged;
  const { spent, failedCalls, conditions } = tallied(outcome, about);
  const isCarried = category === carried;
  const atOpening = atDesignatedOpening(frame, judged);
  const opening = atOpening ? { designatedOpening: levels.baseline } : {};
  // How sure a decision model was, and what any other wrote, would tell an answer
  // that is not handed over, so nothing but these two cases brings it.
  const said = isCarried ? { answer: levels.baseline } : { ...opening };
  if (isCarried || atOpening) {
    const [first] = records
      .filter(({ trial, observation }) => trial === 'baseline' && observation === levels.baseline)
      .sort((a, b) => a.run - b.run);
    if (isDecision(frame)) said.probabilities = first.probabilities;
    else if (atOpening) said.raw = whole[first.run];
  }
  const answer =
    mode === 'records'
      ? { mode, category, ...opening, levels, evidence, obligations, calls, skippedCalls, failedCalls, ...spent }
      : {
          mode,
          category,
          ...said,
          calls,
          skippedCalls,
          failedCalls,
        };
  return {
    answer: { ...answer, ...about, conditions },
    // The log says that it stayed at the opening, and never the label.
    summary: { category, atDesignatedOpening: atOpening, skippedCalls, failedCalls, ...spent },
  };
}

const trialView = ({ id, cut, body, prompt, text }) => ({ id, cut, body, prompt, text });

// What a frame's author may not have meant.
function warnings({ frame, trials }) {
  const reworded = trials.find(({ id }) => id === 'presentation');
  return reworded?.body === trials[0].body
    ? ['presentation rewords the question alone, so its trial says nothing about the evidence']
    : [];
}

// Answers one request at the gate. A test that cannot run gets an HTTP error
// before any call. One that runs is answered in lines: blank ones as signs of
// life, each answer under `records`, and last the category or an error.
export async function serveEvidence({ request, response, requestId, requestInfo, rawBody, revision }) {
  let test;
  try {
    test = prepareTest({ requestId, headers: request.headers, rawBody, revision, requestInfo });
    if (test.mode === 'judge' && test.obligations.length > 0) {
      refuse(
        'evidence_open',
        `This frame can never be carried, so no call was made. Open whatever the answers are: ${test.obligations.join('; ')}`,
        { obligations: test.obligations },
      );
    }
  } catch (error) {
    if (error instanceof FrameRefusal) sendJson(response, 400, { error: { code: error.code, message: error.message } });
    else if (error instanceof Refusal) sendJson(response, error.status, { error: error.error });
    else {
      logEvent('error', 'evidence.failed', { requestId, model: requestInfo.model, errorName: error.name });
      sendJson(response, 500, {
        error: { code: 'evidence_failed', message: 'The router could not prepare this test' },
      });
    }
    return;
  }
  const { mode, trials, calls, inputBytes, obligations, about } = test;
  if (mode === 'check') {
    sendJson(response, 200, {
      mode,
      obligations,
      warnings: warnings(test),
      calls,
      inputBytes,
      trials: trials.map(trialView),
      ...about,
    });
    return;
  }
  const startedAt = Date.now();
  const log = (level, event, fields) =>
    logEvent(level, event, {
      requestId,
      model: test.frame.battery.model,
      provider: test.route.target.provider,
      ...fields,
    });
  const writeLine = value => response.write(`${JSON.stringify(value)}\n`);
  const run = runTest(test, {
    log,
    onRecord: record => {
      if (mode === 'records') writeLine(record);
    },
  });
  response.once('close', run.stop);
  response.writeHead(200, {
    'content-type': mode === 'records' ? 'application/x-ndjson' : 'application/json',
    'cache-control': 'no-store',
    'x-codex-router-evidence-ahead': String(run.ahead),
  });
  response.write('\n');
  const signs = setInterval(() => response.write('\n'), signOfLifeMs);
  const outcome = await run.done;
  clearInterval(signs);
  const finished = (level, fields) =>
    log(level, 'evidence.finished', {
      mode,
      frameSha256: about.hash,
      calls: outcome.calls,
      durationMs: Date.now() - startedAt,
      ...fields,
    });
  if (outcome.records) {
    const { answer, summary } = (mode === 'point' ? concludePointing : conclude)(test, outcome);
    finished('info', summary);
    writeLine(answer);
  } else if (outcome.error) {
    finished('error', { reason: outcome.error.reason ?? outcome.error.limit ?? outcome.error.code });
    writeLine({ mode, error: outcome.error, ...about });
  } else finished('info', { reason: 'stopped' });
  response.end();
}
