// What the router remembers per Codex session: its provider-isolation side,
// its route for Claude and for OpenAI's models, a Claude thread's effort
// changes, and an Ultra Spark lead's worker model.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isObject } from './common.mjs';
import { anthropicApiKey, envFile, fileEnvironment, logEvent, openrouterApiKey, persistJson } from './config.mjs';

// OpenAI models and models that train on their inputs never share a
// Codex session. Spawned agents reuse their parent's session ID, so the rule
// covers whole agent trees: OpenAI output never reaches a training tier, and
// training-tier output never reaches OpenAI. Claude models are kept apart from
// the training tier the same way, since Anthropic's terms bar using Claude's
// output to train competing models; Claude and OpenAI may share a session.
// Both Ultra Sparks (`ultra-spark-private/` with Muse Spark 1.3 workers,
// `ultra-spark/` with Muse Ember 1.1 workers), and any request under the deny
// data policy, are a protected side of their own (`private`), so their sessions
// never reach the training tier or an endpoint that collects data. The
// training tier holds only the models an operator lists, and only models that
// have no protected side: an OpenAI or Claude model, or Ultra Spark, keeps its own.
const trainingModels = new Set(
  String(process.env.CODEX_ROUTER_TRAINING_MODELS || fileEnvironment.CODEX_ROUTER_TRAINING_MODELS || '')
    .split(',')
    .map(model => model.trim())
    .filter(Boolean),
);
const sessionSidesFile = join(dirname(envFile), 'session-sides.json');
const sessionSideRetentionMs = 30 * 24 * 60 * 60 * 1000;
// Requests refresh a session's record at most daily, so active sessions never expire.
const sessionSideRefreshMs = 24 * 60 * 60 * 1000;
// A record older than the retention counts as absent, also in a router that has
// run for longer than that; the next write prunes it. A protected session never
// expires: its thread holds what must not reach an endpoint that trains, however
// long it sits idle. Of the sides, only `training` expires; the route and effort
// records, which have no side, all do.
const lasting = entry => Boolean(entry?.side) && entry.side !== 'training';
const current = entry =>
  entry && (lasting(entry) || Date.now() - entry.at < sessionSideRetentionMs) ? entry : undefined;
const ultraSparkWorkerModels = {
  'ultra-spark/': 'openrouter/meta/muse-ember-1.1',
  'ultra-spark-private/': 'openrouter/meta/muse-spark-1.3',
};
const workerModelFor = requestedModel =>
  Object.entries(ultraSparkWorkerModels).find(([prefix]) => requestedModel.startsWith(prefix))?.[1] ?? null;

// An unreadable file leaves nobody knowing which sessions were protected, so
// every session without a record then counts as one: its OpenRouter requests
// carry the deny, and the training tier is refused. The mark is saved among the
// records under a key whose value no session's record has, so it outlives the
// file it stands for, until someone restores or removes that file.
const lostKey = '*';
let sidesLost = false;
let sidesSaved = true;

// For GET /health: `ok`; `unsaved` while the last write failed, so a restart
// would forget what memory holds; or `lost`.
export const isolationRecords = () => (sidesLost ? 'lost' : sidesSaved ? 'ok' : 'unsaved');

function loadSessionSides() {
  try {
    const stored = JSON.parse(readFileSync(sessionSidesFile, 'utf8'));
    if (!isObject(stored)) throw new Error('The file holds no records');
    const cutoff = Date.now() - sessionSideRetentionMs;
    if (stored[lostKey]?.lost === true) {
      sidesLost = true;
      delete stored[lostKey];
      logEvent('error', 'session.isolation_lost', {});
    }
    // A side this version does not know, as a later one may have written, says
    // only that the session had one, so it counts as `private`.
    const known = entry => (Object.hasOwn(sideNames, entry?.side) ? entry : { side: 'private', at: Date.now() });
    return new Map(
      Object.entries(stored)
        .map(([id, entry]) => [id, known(entry)])
        .filter(([, entry]) => lasting(entry) || entry.at > cutoff),
    );
  } catch (error) {
    // A missing file is a first start.
    if (error.code !== 'ENOENT') {
      sidesLost = true;
      logEvent('error', 'session.isolation_load_failed', { errorCode: error.code || null });
    }
    return new Map();
  }
}
// Sides other than `training` are protected from it; they may share a session.
const sideNames = {
  openai: 'an OpenAI model',
  anthropic: 'a Claude model',
  private: 'the non-training tier',
  training: 'a model whose provider trains on its inputs',
};
const sessionSides = loadSessionSides();

export function sessionSide(requestedModel, provider, upstreamModel) {
  // OpenAI's models on OpenRouter and on OpenAI's API count with the native ones.
  if (provider === 'openai' || provider === 'openai-api' || upstreamModel.startsWith('openai/')) return 'openai';
  if (requestedModel.startsWith('ultra-spark-private/') || requestedModel.startsWith('ultra-spark/')) return 'private';
  if (provider === 'anthropic' || upstreamModel.startsWith('anthropic/')) return 'anthropic';
  if (trainingModels.has(upstreamModel)) return 'training';
  return null;
}

// What the router itself declares about a model's training, for each entry of
// GET /v1/models: the weakest route a request for it can take, also without a
// session ID. Caller headers only ever make a request stricter. A route not
// classified here is `unknown`; values are added, never renamed or reused.
export const trainingDeclarations = ['declared-training', 'endpoint', 'provider-terms', 'unknown'];

export function trainingDeclaration(
  requestedModel,
  provider,
  upstreamModel,
  { openrouterFallback = Boolean(openrouterApiKey) } = {},
) {
  if (typeof requestedModel !== 'string' || typeof upstreamModel !== 'string') return 'unknown';
  const side = sessionSide(requestedModel, provider, upstreamModel);
  if (side === 'training') return 'declared-training';
  // An Ultra Spark lead always carries the deny, and its workers share its session.
  if (provider === 'openai' || side === 'private') return 'provider-terms';
  // A refusal Anthropic's API gives can move Claude to OpenRouter, without the deny when there is no session.
  if (provider === 'anthropic') return openrouterFallback ? 'endpoint' : 'provider-terms';
  if (provider === 'openrouter') return 'endpoint';
  return 'unknown';
}

// A session that used an OpenAI or Claude model, or Ultra Spark: its
// OpenRouter requests go only to endpoints that do not collect data
// (see adaptForUpstream). So do those of a session whose record may be lost.
export function protectedSession(sessionId) {
  if (!sessionId) return false;
  const recorded = current(sessionSides.get(sessionId));
  return recorded ? recorded.side !== 'training' : sidesLost;
}

// The record helpers change the map and say whether they did; sessionRefusal
// writes the file once per request, after all of a request's changes.
function persistSessionSides() {
  const records = Object.fromEntries(sessionSides);
  if (sidesLost) records[lostKey] = { lost: true };
  sidesSaved = persistJson(sessionSidesFile, records, 'session.isolation_persist_failed');
}

function recordSessionSide(sessionId, side) {
  const cutoff = Date.now() - sessionSideRetentionMs;
  for (const [id, entry] of sessionSides) if (!lasting(entry) && entry.at <= cutoff) sessionSides.delete(id);
  sessionSides.set(sessionId, { ...sessionSides.get(sessionId), side, at: Date.now() });
  return true;
}

function recordWorkerModel(sessionId, requestedModel, workerModel) {
  const recorded = current(sessionSides.get(sessionId));
  if (
    !recorded ||
    (recorded.leadModel === requestedModel &&
      recorded.workerModel === workerModel &&
      Date.now() - recorded.at < sessionSideRefreshMs)
  )
    return false;
  sessionSides.set(sessionId, { ...recorded, leadModel: requestedModel, workerModel, at: Date.now() });
  return true;
}

// A main thread that leaves Ultra Spark spawns its own workers again; isolation still applies.
function clearWorkerModel(sessionId) {
  const recorded = sessionSides.get(sessionId);
  if (!recorded?.workerModel) return false;
  const { leadModel, workerModel, ...rest } = recorded;
  sessionSides.set(sessionId, rest);
  return true;
}

// A session keeps the route its first request for a model with its own API
// took: Claude on Anthropic's, or an OpenAI model on OpenAI's. Prompt caches,
// Claude's signed thinking and OpenAI's encrypted reasoning stay with the route
// that made them, so moving a thread costs a full cache write and its earlier
// reasoning. Records expire 30 days after a session's last request and survive
// restarts. After a refusal no retry can fix, the API is tried again for new
// sessions an hour later: for every model when the refusal was the account's,
// such as spent credits, and otherwise for the refused model alone.
const directRouteRetryMs = 60 * 60 * 1000;

function routeRecords(name, direct, file) {
  const load = () => {
    try {
      const stored = JSON.parse(readFileSync(file, 'utf8'));
      const cutoff = Date.now() - sessionSideRetentionMs;
      return new Map(
        Object.entries(stored).filter(
          ([, entry]) => [direct, 'openrouter'].includes(entry?.route) && entry.at > cutoff,
        ),
      );
    } catch (error) {
      if (error.code !== 'ENOENT') logEvent('error', `${name}.routes_load_failed`, { errorCode: error.code || null });
      return new Map();
    }
  };
  const routes = load();
  // When each hold ends, by model; `null` holds every model.
  const holds = new Map();
  const held = model => [null, model].some(key => Date.now() < holds.get(key));
  return {
    hold(model) {
      for (const [key, until] of holds) if (Date.now() >= until) holds.delete(key);
      holds.set(model, Date.now() + directRouteRetryMs);
    },
    record(sessionId, route) {
      if (!sessionId) return;
      const recorded = current(routes.get(sessionId));
      if (recorded?.route === route && Date.now() - recorded.at < sessionSideRefreshMs) return;
      const cutoff = Date.now() - sessionSideRetentionMs;
      for (const [id, entry] of routes) if (entry.at <= cutoff) routes.delete(id);
      routes.set(sessionId, { route, at: Date.now() });
      persistJson(file, Object.fromEntries(routes), `${name}.routes_persist_failed`);
    },
    // The session's route while it can still be used; otherwise the API when
    // it has a key and has not refused recently, and OpenRouter after that.
    // Without the fallback, the API unless the session moved and OpenRouter
    // can still take it; without an OpenRouter key, a moved session returns
    // to the API either way.
    route(sessionId, { model, fallback, directKey, openrouterKey }) {
      const recorded = sessionId ? current(routes.get(sessionId))?.route : undefined;
      if (recorded === 'openrouter' && openrouterKey) return 'openrouter';
      if (!fallback) return direct;
      if ((directKey && !held(model)) || !openrouterKey) return direct;
      return 'openrouter';
    },
  };
}

const claudeRoutes = routeRecords('claude', 'anthropic', join(dirname(envFile), 'claude-routes.json'));
const openaiRoutes = routeRecords('openai', 'openai-api', join(dirname(envFile), 'openai-routes.json'));

export function holdAnthropicRoute(model = null) {
  claudeRoutes.hold(model);
}

export function recordClaudeRoute(sessionId, route) {
  claudeRoutes.record(sessionId, route);
}

export function claudeRoute(sessionId, { model, fallback = true } = {}) {
  return claudeRoutes.route(sessionId, {
    model,
    fallback,
    directKey: anthropicApiKey,
    openrouterKey: openrouterApiKey,
  });
}

// OpenAI's API: only for requests that may take it (openaiApiCandidate) while
// the router has the key. Every request for an OpenAI model on OpenRouter
// records where it ran, so a session that ran on OpenRouter stays there.
export function holdOpenaiRoute(model = null) {
  openaiRoutes.hold(model);
}

export function recordOpenaiRoute(sessionId, route) {
  openaiRoutes.record(sessionId, route);
}

export function openaiRoute(sessionId, { model, fallback = true, directKey, openrouterKey }) {
  return openaiRoutes.route(sessionId, { model, fallback, directKey, openrouterKey });
}

// A Claude thread's effort changes, so a change can go into the conversation
// instead of the top-level effort, which would restart the prompt cache. Each
// record lists [user message count, effort, fingerprint] triples: the effort
// the thread started with, then each change at the count of Codex user
// messages its request held. The fingerprint is a SHA-256 over those user
// messages, not their text, so a change is placed again only while the
// history still holds the same messages. Records are kept per thread, since
// spawned agents share their parent's session ID, and expire 30 days after
// their thread's last request.
const claudeEffortsFile = join(dirname(envFile), 'claude-efforts.json');
const effortNames = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const maxEffortChanges = 64;
const isEffortRecord = record =>
  Array.isArray(record) &&
  Number.isInteger(record[0]) &&
  record[0] > 0 &&
  effortNames.has(record[1]) &&
  typeof record[2] === 'string' &&
  /^[0-9a-f]{64}$/.test(record[2]);
const claudeEfforts = loadClaudeEfforts();

function loadClaudeEfforts() {
  try {
    const stored = JSON.parse(readFileSync(claudeEffortsFile, 'utf8'));
    const cutoff = Date.now() - sessionSideRetentionMs;
    return new Map(
      Object.entries(stored).filter(
        ([, entry]) =>
          entry?.at > cutoff &&
          Array.isArray(entry.efforts) &&
          entry.efforts.length > 0 &&
          entry.efforts.length <= maxEffortChanges &&
          entry.efforts.every(isEffortRecord),
      ),
    );
  } catch (error) {
    if (error.code !== 'ENOENT') logEvent('error', 'claude.efforts_load_failed', { errorCode: error.code || null });
    return new Map();
  }
}

// Records this request's effort for its thread and returns the triples that
// apply to it, the first being the effort the thread's history started with.
// `fingerprints` holds one fingerprint per user message in the request, each
// over the messages up to it. A triple applies while the request still holds
// the messages it was recorded at. One that no longer matches, after
// compaction or a rewind, ends the record there, and with no triple left the
// record starts again at the current effort, at the top level. Triples past
// the end of a shorter history stay, unapplied, for a request that resends an
// older part of the thread. A second effort for the same user message
// replaces the first, and past the cap the record starts again. Efforts
// outside Codex's names are passed on unrecorded.
export function claudeEffortChanges(thread, fingerprints, effort) {
  if (!thread || !Array.isArray(fingerprints) || fingerprints.length < 1 || !effortNames.has(effort)) return null;
  const userMessages = fingerprints.length;
  const recorded = current(claudeEfforts.get(thread));
  const stored = recorded?.efforts ?? [];
  let efforts = [];
  let later = [];
  for (const [index, record] of stored.entries()) {
    if (record[0] > userMessages) {
      later = stored.slice(index);
      break;
    }
    if (record[2] !== fingerprints[record[0] - 1]) break;
    efforts.push(record);
  }
  const here = [userMessages, effort, fingerprints[userMessages - 1]];
  const last = efforts.at(-1);
  if (!last) {
    // A request older than the thread's first: it goes out as sent.
    if (later.length > 0) return null;
    efforts = [here];
  } else if (last[1] !== effort) {
    if (last[0] === userMessages) efforts.pop();
    if (efforts.at(-1)?.[1] !== effort) efforts.push(here);
    later = [];
  }
  if (efforts.length > maxEffortChanges) {
    efforts = [here];
    later = [];
  }
  const record = [...efforts, ...later];
  const unchanged = recorded && JSON.stringify(recorded.efforts) === JSON.stringify(record);
  if (!unchanged || Date.now() - recorded.at >= sessionSideRefreshMs) {
    const cutoff = Date.now() - sessionSideRetentionMs;
    for (const [id, entry] of claudeEfforts) if (entry.at <= cutoff) claudeEfforts.delete(id);
    claudeEfforts.set(thread, { efforts: record, at: Date.now() });
    persistJson(claudeEffortsFile, Object.fromEntries(claudeEfforts), 'claude.efforts_persist_failed');
  }
  return efforts;
}

// The session rules, checked before anything is forwarded: OpenAI and
// Claude models never share a session with the training tier, and an Ultra
// Spark lead's spawned threads run only on its worker model.
// Returns the refusal to send, or null after recording what the request shows.
export function sessionRefusal({ requestId, sessionId, threadId, requestedModel, side }) {
  const recorded = sessionId ? current(sessionSides.get(sessionId)) : undefined;
  let changed = false;
  if (side && sessionId) {
    if (recorded && (recorded.side === 'training') !== (side === 'training')) {
      logEvent('error', 'session.provider_isolation', {
        requestId,
        sessionId,
        model: requestedModel,
        recordedSide: recorded.side,
        side,
      });
      return {
        code: 'provider_isolation',
        message:
          side === 'training'
            ? `This session already used ${sideNames[recorded.side]}, and this model's provider trains on its inputs. Start a new thread to use it.`
            : `This session already used ${sideNames.training}. Start a new thread to use ${sideNames[side]}.`,
      };
    }
    if (!recorded && side === 'training' && sidesLost) {
      logEvent('error', 'session.isolation_unknown', { requestId, sessionId, model: requestedModel });
      return {
        code: 'isolation_unknown',
        message:
          "The router could not read its isolation records, so this session may have used a protected model, and this model's provider trains on its inputs. Restore or remove session-sides.json in the router's folder and restart the router.",
      };
    }
    if (!recorded) changed = recordSessionSide(sessionId, side);
    // Ultra Spark makes a shared OpenAI or Claude session private for good.
    else if (side === 'private' && recorded.side !== 'private') changed = recordSessionSide(sessionId, side);
  }
  const latest = recorded && current(sessionSides.get(sessionId));
  if (latest && Date.now() - latest.at > sessionSideRefreshMs) changed = recordSessionSide(sessionId, latest.side);
  if (sessionId && threadId) {
    const workerModel = workerModelFor(requestedModel);
    if (threadId === sessionId) {
      const pinned = workerModel
        ? recordWorkerModel(sessionId, requestedModel, workerModel)
        : clearWorkerModel(sessionId);
      changed = pinned || changed;
    } else {
      const active = current(sessionSides.get(sessionId));
      if (active?.workerModel && requestedModel !== active.workerModel) {
        if (changed) persistSessionSides();
        logEvent('error', 'session.subagent_model_mismatch', {
          requestId,
          sessionId,
          leadModel: active.leadModel,
          expected: active.workerModel,
          model: requestedModel,
        });
        return {
          code: 'subagent_model_mismatch',
          message: `This Ultra Spark thread can only spawn ${active.workerModel} workers.`,
        };
      }
    }
  }
  if (changed) persistSessionSides();
  return null;
}
