// One plain call to a decision model, `POST /v1/decisions`. A program's question
// goes to OpenRouter's decisions API once, and the reply comes back as it is:
// nothing is tested, and no rule of the router's reads the answer. The evidence
// gate, which does both, has an address of its own; see evidence.mjs.
import { setProvider } from './adapt.mjs';
import { isObject, sendJson } from './common.mjs';
import { logEvent } from './config.mjs';
import { judgeRefusal, providerSaid, refusalReason } from './refusals.mjs';
import { callerInstructions, chooseRoute } from './routing.mjs';
import {
  decisionsTarget,
  effectiveOpenrouterKey,
  openUpstream,
  readUpstreamBody,
  responseHeaders,
  upstreamHeaders,
  upstreamTrace,
} from './upstream.mjs';

// The models asked here. They stay out of the catalog, where Codex could start one.
export const decisionModels = ['openrouter/google/gemini-decision-2', 'openrouter/openai/gpt-6-luna-decisions'];

// Headers that could change nothing here: a decision model has no prompt cache
// to place, and OpenRouter's reply names its provider already.
const refusedHeaders = ['x-codex-router-prompt-cache', 'x-codex-router-report'];
// The refusals no retry fixes: the key, its credits, and an endpoint that fits.
const refusedStatuses = [401, 402, 403, 404];
const maxReplyBytes = 16 * 1024 * 1024;

// Reads a request into the one call it asks for: { sent }, the bytes that go to
// OpenRouter, or { status, error }, which ends it before any call.
function readCall({ headers, rawBody, requestId, requestInfo }) {
  const refuse = message => ({ status: 400, error: { code: 'decisions_request', message } });
  let body;
  try {
    body = JSON.parse(rawBody.toString('utf8'));
  } catch (error) {
    return refuse(`Invalid JSON request: ${error.message}`);
  }
  if (!isObject(body) || typeof body.model !== 'string')
    return refuse('Expected a JSON object with a model, a state and questions');
  const { model, provider } = body;
  if (!decisionModels.includes(model)) {
    return {
      status: 400,
      error: {
        code: 'decisions_model',
        message: `${JSON.stringify(model.slice(0, 256))} is not asked at this address, which takes ${decisionModels.join(' and ')}. Any other model answers at POST /v1/responses.`,
      },
    };
  }
  requestInfo.model = model;
  // OpenRouter's name for models to fall back to, which some of its addresses follow.
  if (body.models !== undefined)
    return refuse('models could let another model answer, and this address asks the one under model, so leave it out');
  if (provider === null) delete body.provider;
  else if (provider !== undefined && !isObject(provider)) return refuse('provider is an object, or left out');
  const { data_collection: dataCollection = 'deny' } = provider ?? {};
  if (dataCollection !== 'deny') {
    return refuse(
      'provider.data_collection is "deny" or left out: every call from this address asks for endpoints that do not collect data',
    );
  }
  const header = refusedHeaders.find(name => headers[name] !== undefined);
  if (header) return refuse(`${header} changes nothing at this address, so leave it out`);
  const { endpoints, error } = callerInstructions(headers, body);
  if (error) return refuse(error.message);
  // A request with a `provider` runs on OpenRouter, whichever keys the router
  // has. It belongs to no session, and a model the operator lists as training on
  // its inputs is refused.
  const route = chooseRoute({
    requestId,
    sessionId: null,
    threadId: null,
    headers,
    body: { model, provider: {} },
    instructions: { dataPolicy: 'deny', endpoints, directFallback: true },
  });
  if (route.error) return { status: route.status, error: route.error };
  setProvider(body, route.upstreamModel, { endpoints, deny: true });
  body.model = route.upstreamModel;
  try {
    return { sent: Buffer.from(JSON.stringify(body)) };
  } catch (error) {
    return refuse(`Unable to encode request: ${error.message}`);
  }
}

// Answers one request at the address with exactly one call, never repeated and
// never moved to another model or route.
export function serveDecision({ request, response, requestId, requestInfo, rawBody }) {
  const { sent, status, error } = readCall({ headers: request.headers, rawBody, requestId, requestInfo });
  if (error) {
    sendJson(response, status, { error });
    return;
  }
  if (!effectiveOpenrouterKey()) {
    const message = 'OPENROUTER_API_KEY is not configured for the Unified Model Router';
    sendJson(response, 503, { error: { code: 'decisions_model', message } });
    return;
  }
  const startedAt = Date.now();
  const log = (level, event, fields) =>
    logEvent(level, event, { requestId, provider: decisionsTarget.provider, model: requestInfo.model, ...fields });
  const failed = failure => {
    if (response.destroyed || response.headersSent) return;
    log('error', 'upstream.error', { errorCode: failure.code || null, durationMs: Date.now() - startedAt });
    sendJson(response, 502, { error: { message: 'Unified Model Router upstream request failed' } });
  };
  const answer = async reply => {
    const { statusCode, headers } = reply;
    const trace = upstreamTrace(headers);
    log(statusCode >= 400 ? 'error' : 'info', 'upstream.response_started', {
      status: statusCode,
      timeToHeadersMs: Date.now() - startedAt,
      ...trace,
    });
    // Read whole before any of it goes on, so a reply that breaks off is an error and never half an answer.
    const { body, truncated } = await readUpstreamBody(reply, maxReplyBytes);
    if (truncated) throw new Error('The reply is too large');
    if (response.destroyed) return;
    if (!refusedStatuses.includes(statusCode)) {
      response.writeHead(statusCode, responseHeaders(headers));
      response.end(body);
      return;
    }
    // Under the provider's own status a caller would take a refused key for a wrong router token.
    const judged = judgeRefusal({ provider: decisionsTarget.provider, status: statusCode, body, denied: true });
    log('error', 'openrouter.refused', {
      status: statusCode,
      dataPolicy: judged.dataPolicy,
      modelBlocked: judged.modelBlocked,
      ...trace,
    });
    sendJson(response, 502, {
      error: {
        code: 'openrouter_refused',
        reason: refusalReason(judged, statusCode, body),
        status: statusCode,
        message: `OpenRouter refused this request, and asking again would not change that${providerSaid(body)}`,
      },
    });
  };
  try {
    const upstream = openUpstream(
      {
        target: decisionsTarget,
        headers: upstreamHeaders({ accept: 'application/json' }, decisionsTarget.provider, sent.length),
        body: sent,
        onError: failed,
      },
      reply => void answer(reply).catch(failed),
    );
    response.once('close', () => upstream.destroy());
  } catch (error) {
    failed(error);
  }
}
