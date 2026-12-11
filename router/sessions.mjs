// What the router remembers per Codex session: its provider-isolation side,
// its Claude route, a Claude thread's effort changes, and an Ultra Spark lead's
// tool call IDs.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { anthropicApiKey, envFile, fileEnvironment, logEvent, openrouterApiKey, persistJson } from './config.mjs';

// OpenAI models and models that train on their inputs never share a
// Codex session. Spawned agents reuse their parent's session ID, so the rule
// covers whole agent trees: OpenAI output never reaches a training tier, and
// training-tier output never reaches OpenAI. Claude models are kept apart from
// the training tier the same way, since Anthropic's terms bar using Claude's
// output to train competing models; Claude and OpenAI may share a session.
// Ultra Spark counts as training because its workers run on Muse Contributor;
// non-training Ultra Spark (`ultra-spark-private/`), and any request under the
// deny data policy, is a protected side of its own (`private`), so its session
// never reaches the training tier or an endpoint that collects data. The list
// can be extended, not disabled, and only with models that have no protected
// side: an OpenAI or Claude model, or non-training Ultra Spark, keeps its own.
const trainingModels = new Set(['meta/muse-spark-1.3-contributor', ...String(
  process.env.CODEX_ROUTER_TRAINING_MODELS || fileEnvironment.CODEX_ROUTER_TRAINING_MODELS || '',
).split(',').map(model => model.trim()).filter(Boolean)]);
const sessionSidesFile = join(dirname(envFile), 'session-sides.json');
const sessionSideRetentionMs = 30 * 24 * 60 * 60 * 1000;
// Requests refresh a session's record at most daily, so active sessions never expire.
const sessionSideRefreshMs = 24 * 60 * 60 * 1000;
// A record older than the retention counts as absent, also in a router that has
// run for longer than that; the next write prunes it. A non-training Ultra Spark
// session never expires: its thread holds code that must not reach an endpoint
// that trains, however long it sits idle.
const lasting = entry => entry?.side === 'private';
const current = entry => (entry && (lasting(entry) || Date.now() - entry.at < sessionSideRetentionMs) ? entry : undefined);
const ultraSparkWorkerModels = {
  'ultra-spark/': 'openrouter/meta/muse-spark-1.3-contributor',
  'ultra-spark-private/': 'openrouter/meta/muse-spark-1.3',
};
const workerModelFor = requestedModel => Object.entries(ultraSparkWorkerModels)
  .find(([prefix]) => requestedModel.startsWith(prefix))?.[1] ?? null;

function loadSessionSides() {
  try {
    const stored = JSON.parse(readFileSync(sessionSidesFile, 'utf8'));
    const cutoff = Date.now() - sessionSideRetentionMs;
    return new Map(Object.entries(stored).filter(([, entry]) => Object.hasOwn(sideNames, entry?.side)
      && (lasting(entry) || entry.at > cutoff)));
  } catch (error) {
    // A missing record is a first start. An unreadable one forgets every
    // session's side, so isolation starts over and the loss is logged.
    if (error.code !== 'ENOENT') logEvent('error', 'session.isolation_load_failed', { errorCode: error.code || null });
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
  // OpenAI's models on OpenRouter count with the native ones.
  if (provider === 'openai' || upstreamModel.startsWith('openai/')) return 'openai';
  if (requestedModel.startsWith('ultra-spark-private/')) return 'private';
  if (provider === 'anthropic' || upstreamModel.startsWith('anthropic/')) return 'anthropic';
  if (requestedModel.startsWith('ultra-spark/') || trainingModels.has(upstreamModel)) return 'training';
  return null;
}

// What the router itself declares about a model's training, for each entry of
// GET /v1/models: the weakest route a request for it can take, also without a
// session ID. Caller headers only ever make a request stricter. A route not
// classified here is `unknown`; values are added, never renamed or reused.
export const trainingDeclarations = ['declared-training', 'endpoint', 'provider-terms', 'unknown'];

export function trainingDeclaration(requestedModel, provider, upstreamModel, { openrouterFallback = Boolean(openrouterApiKey) } = {}) {
  if (typeof requestedModel !== 'string' || typeof upstreamModel !== 'string') return 'unknown';
  const side = sessionSide(requestedModel, provider, upstreamModel);
  if (side === 'training') return 'declared-training';
  // Non-training Ultra Spark's lead always carries the deny, and its workers share its session.
  if (provider === 'openai' || side === 'private') return 'provider-terms';
  // A refusal Anthropic's API gives can move Claude to OpenRouter, without the deny when there is no session.
  if (provider === 'anthropic') return openrouterFallback ? 'endpoint' : 'provider-terms';
  if (provider === 'openrouter') return 'endpoint';
  return 'unknown';
}

// A session that used an OpenAI or Claude model, or non-training Ultra
// Spark: its OpenRouter requests go only to endpoints that do not collect data
// (see adaptForUpstream).
export function protectedSession(sessionId) {
  return ['openai', 'anthropic', 'private'].includes(sessionId ? current(sessionSides.get(sessionId))?.side : undefined);
}

function recordSessionSide(sessionId, side) {
  const cutoff = Date.now() - sessionSideRetentionMs;
  for (const [id, entry] of sessionSides) if (!lasting(entry) && entry.at <= cutoff) sessionSides.delete(id);
  sessionSides.set(sessionId, { ...sessionSides.get(sessionId), side, at: Date.now() });
  persistJson(sessionSidesFile, Object.fromEntries(sessionSides), 'session.isolation_persist_failed');
}

function recordWorkerModel(sessionId, requestedModel, workerModel) {
  const recorded = current(sessionSides.get(sessionId));
  if (!recorded || (recorded.leadModel === requestedModel && recorded.workerModel === workerModel
      && Date.now() - recorded.at < sessionSideRefreshMs)) return;
  sessionSides.set(sessionId, { ...recorded, leadModel: requestedModel, workerModel, at: Date.now() });
  persistJson(sessionSidesFile, Object.fromEntries(sessionSides), 'session.isolation_persist_failed');
}

// A main thread that leaves Ultra Spark spawns its own workers again; isolation still applies.
function clearWorkerModel(sessionId) {
  const recorded = sessionSides.get(sessionId);
  if (!recorded?.workerModel) return;
  const { leadModel, workerModel, ...rest } = recorded;
  sessionSides.set(sessionId, rest);
  persistJson(sessionSidesFile, Object.fromEntries(sessionSides), 'session.isolation_persist_failed');
}

// A session keeps the route its first Claude request took. Prompt caches and
// Claude's signed thinking stay with the route that made them, so moving a
// thread costs a full cache write and its earlier reasoning. Records follow the
// isolation records' retention and survive restarts.
const claudeRoutesFile = join(dirname(envFile), 'claude-routes.json');
const claudeRoutes = loadClaudeRoutes();
// After a refusal no retry can fix, such as spent credits, Anthropic's API is
// tried again for new sessions an hour later.
const anthropicRetryMs = 60 * 60 * 1000;
let anthropicUnavailableUntil = 0;

export function holdAnthropicRoute() {
  anthropicUnavailableUntil = Date.now() + anthropicRetryMs;
}

function loadClaudeRoutes() {
  try {
    const stored = JSON.parse(readFileSync(claudeRoutesFile, 'utf8'));
    const cutoff = Date.now() - sessionSideRetentionMs;
    return new Map(Object.entries(stored).filter(([, entry]) => ['anthropic', 'openrouter'].includes(entry?.route)
      && entry.at > cutoff));
  } catch (error) {
    if (error.code !== 'ENOENT') logEvent('error', 'claude.routes_load_failed', { errorCode: error.code || null });
    return new Map();
  }
}

export function recordClaudeRoute(sessionId, route) {
  if (!sessionId) return;
  const recorded = current(claudeRoutes.get(sessionId));
  if (recorded?.route === route && Date.now() - recorded.at < sessionSideRefreshMs) return;
  const cutoff = Date.now() - sessionSideRetentionMs;
  for (const [id, entry] of claudeRoutes) if (entry.at <= cutoff) claudeRoutes.delete(id);
  claudeRoutes.set(sessionId, { route, at: Date.now() });
  persistJson(claudeRoutesFile, Object.fromEntries(claudeRoutes), 'claude.routes_persist_failed');
}

// The session's route while it can still be used; otherwise Anthropic's API
// when it has a key and has not refused recently, and OpenRouter after that.
// Without the fallback, Anthropic's API unless the session already moved.
export function claudeRoute(sessionId, { fallback = true } = {}) {
  const recorded = sessionId ? current(claudeRoutes.get(sessionId))?.route : undefined;
  if (recorded === 'openrouter' && openrouterApiKey) return 'openrouter';
  if (!fallback) return 'anthropic';
  if ((anthropicApiKey && Date.now() >= anthropicUnavailableUntil) || !openrouterApiKey) return 'anthropic';
  return 'openrouter';
}

// A Claude thread's effort changes, so a change can go into the conversation
// instead of the top-level effort, which would restart the prompt cache. Each
// record lists [user message count, effort, fingerprint] triples: the effort
// the thread started with, then each change at the count of Codex user
// messages its request held. The fingerprint is a SHA-256 over those user
// messages, not their text, so a change is placed again only while the
// history still holds the same messages. Records are kept per thread, since
// spawned agents share their parent's session ID, and follow the isolation
// records' retention.
const claudeEffortsFile = join(dirname(envFile), 'claude-efforts.json');
const effortNames = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const maxEffortChanges = 64;
const isEffortRecord = record => Array.isArray(record) && Number.isInteger(record[0]) && record[0] > 0
  && effortNames.has(record[1]) && typeof record[2] === 'string' && /^[0-9a-f]{64}$/.test(record[2]);
const claudeEfforts = loadClaudeEfforts();

function loadClaudeEfforts() {
  try {
    const stored = JSON.parse(readFileSync(claudeEffortsFile, 'utf8'));
    const cutoff = Date.now() - sessionSideRetentionMs;
    return new Map(Object.entries(stored).filter(([, entry]) => entry?.at > cutoff && Array.isArray(entry.efforts)
      && entry.efforts.length > 0 && entry.efforts.length <= maxEffortChanges && entry.efforts.every(isEffortRecord)));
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

// Ultra Spark workers must start with fork_context: false, but only the prompt
// asks for that. Codex gives a session's main thread a thread ID equal to the
// session ID, and each spawned agent its own thread ID. The router remembers
// the tool call IDs in Ultra Spark requests from a main thread and refuses a
// Muse or other training-tier request from a spawned agent in the same session
// that carries one of them: that request holds the lead's forked history. A
// fork before the lead's first tool call carries no known ID and is not
// detected. Records are in memory only and keep each session's most recent
// IDs; after a restart the check resumes with the lead's next request.
// Requests without a session or thread ID are not checked.
const leadCallIds = new Map();
const maxLeadSessions = 256;
const maxLeadCallIdsPerSession = 4096;
const maxCallIdLength = 256;

// Function and custom tool calls carry a call ID; Codex keeps a router search
// as a web_search_call whose ID is the call ID.
const callIdTypes = new Set(['function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output']);

function callIdsIn(input) {
  if (!Array.isArray(input)) return [];
  return input
    .map(item => (callIdTypes.has(item?.type) ? item.call_id : item?.type === 'web_search_call' ? item.id : undefined))
    .filter(id => typeof id === 'string' && id.length > 0 && id.length <= maxCallIdLength);
}

function recordLeadCallIds(sessionId, input) {
  const ids = leadCallIds.get(sessionId) ?? new Set();
  leadCallIds.delete(sessionId);
  leadCallIds.set(sessionId, ids);
  for (const id of callIdsIn(input)) {
    ids.delete(id);
    ids.add(id);
  }
  for (const id of ids) {
    if (ids.size <= maxLeadCallIdsPerSession) break;
    ids.delete(id);
  }
  for (const id of leadCallIds.keys()) {
    if (leadCallIds.size <= maxLeadSessions) break;
    leadCallIds.delete(id);
  }
}

function forkedLeadCallIds(sessionId, input) {
  const ids = leadCallIds.get(sessionId);
  if (!ids) return 0;
  return new Set(callIdsIn(input).filter(id => ids.has(id))).size;
}

// The session rules, checked before anything is forwarded: OpenAI and
// Claude models never share a session with the training tier, and a spawned
// training-tier worker may not carry an Ultra Spark lead's forked history.
// Returns the refusal to send, or null after recording what the request shows.
export function sessionRefusal({ requestId, sessionId, threadId, requestedModel, side, input }) {
  const recorded = sessionId ? current(sessionSides.get(sessionId)) : undefined;
  if (side && sessionId) {
    if (recorded && (recorded.side === 'training') !== (side === 'training')) {
      logEvent('error', 'session.provider_isolation', {
        requestId, sessionId, model: requestedModel, recordedSide: recorded.side, side,
      });
      return {
        code: 'provider_isolation',
        message: side === 'training'
          ? `This session already used ${sideNames[recorded.side]}, and this model's provider trains on its inputs. Start a new thread to use it.`
          : `This session already used ${sideNames.training}. Start a new thread to use ${sideNames[side]}.`,
      };
    }
    if (!recorded) recordSessionSide(sessionId, side);
    // Non-training Ultra Spark makes a shared OpenAI or Claude session private for good.
    else if (side === 'private' && recorded.side !== 'private') recordSessionSide(sessionId, side);
  }
  const latest = recorded && current(sessionSides.get(sessionId));
  if (latest && Date.now() - latest.at > sessionSideRefreshMs) recordSessionSide(sessionId, latest.side);
  if (sessionId && threadId) {
    const workerModel = workerModelFor(requestedModel);
    if (threadId === sessionId) {
      if (workerModel) {
        recordWorkerModel(sessionId, requestedModel, workerModel);
        recordLeadCallIds(sessionId, input);
      } else clearWorkerModel(sessionId);
    } else {
      const active = current(sessionSides.get(sessionId));
      if (active?.workerModel && requestedModel !== active.workerModel) {
        logEvent('error', 'session.subagent_model_mismatch', {
          requestId, sessionId, leadModel: active.leadModel, expected: active.workerModel, model: requestedModel,
        });
        return {
          code: 'subagent_model_mismatch',
          message: `This Ultra Spark thread can only spawn ${active.workerModel} workers.`,
        };
      }
      if (side === 'training') {
        const forkedCallIds = forkedLeadCallIds(sessionId, input);
        if (forkedCallIds > 0) {
          logEvent('error', 'session.forked_lead_context', { requestId, sessionId, model: requestedModel, forkedCallIds });
          return {
            code: 'forked_lead_context',
            message: 'This worker request carries the Ultra Spark lead thread\'s history, and its provider trains on its inputs. Spawn workers with fork_context: false.',
          };
        }
      }
    }
  }
  return null;
}
