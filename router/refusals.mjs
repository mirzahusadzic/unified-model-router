// What a refused request means, and what a caller gets for it. A refusal is
// judged here from its values alone; the request handler acts on the verdict.
import { anthropicRefusal } from './anthropic.mjs';
import { openaiRefusal, parseUpstreamError } from './upstream.mjs';

// The statuses whose bodies the router reads before the caller sees them: a
// 401 would make Codex refresh its ChatGPT sign-in, and a 413 would be retried
// with the same bytes.
const judgedStatuses = {
  openrouter: [400, 401, 402, 403, 404, 413],
  anthropic: [400, 401, 402, 403, 404, 413, 429],
  'openai-api': [401, 403, 404, 429],
};
export const judgesStatus = (provider, status) => Boolean(judgedStatuses[provider]?.includes(status));

const openrouterRefusedDiagnostic = status =>
  `[router diagnostic] OpenRouter refused this request (HTTP ${status}). Check OPENROUTER_API_KEY, your OpenRouter credits, and your OpenRouter settings for this model.`;
const openrouterBlockedDiagnostic =
  '[router diagnostic] OpenRouter refused this request (HTTP 404): your OpenRouter guardrails block this model. Allow it in your OpenRouter settings; a new thread does not change this.';
const openrouterDataPolicyDiagnostic =
  '[router diagnostic] This session used an OpenAI or Claude model or Ultra Spark, or this request asked for the deny data policy, so its OpenRouter requests go only to endpoints that do not collect data, and your OpenRouter settings allow none for this model. Pin it to such an endpoint (CODEX_ROUTER_PROVIDER_ORDER and your OpenRouter guardrails), or start a new thread.';
const anthropicRefusedDiagnostic = reason =>
  `[router diagnostic] Anthropic's API refused this request (${reason}), and no OpenRouter key is configured to fall back to. Check ANTHROPIC_API_KEY and its organization's credits and limits.`;
export const anthropicRefusedError = reason => ({
  code: 'anthropic_refused',
  reason,
  message: `Anthropic's API refused this request (${reason}), and X-Codex-Router-Fallback: none keeps it off OpenRouter. Check ANTHROPIC_API_KEY and its organization's credits and limits.`,
});
const openaiRefusedError = (reason, stay) => ({
  code: 'openai_refused',
  reason,
  message: `OpenAI's API refused this request (${reason}), and ${stay ? 'X-Codex-Router-Fallback: none keeps it off OpenRouter' : 'no OpenRouter key is configured to fall back to'}. Check OPENAI_API_KEY and its organization's credits and model access.`,
});

// OpenRouter's 404 speaks of guardrails and data policy together; its reasons
// say whether a guardrail blocks the model itself, on every endpoint. A block
// on providers alone can still come from the deny, which left the others out.
// Without both counts nothing says how many endpoints it covers.
function guardrailBlocksModel(body) {
  try {
    const { input_endpoint_count: endpoints, ineligibility_reasons: reasons } = JSON.parse(body.toString('utf8')).error
      .metadata;
    return reasons.some(
      ({ reason, endpoint_count: excluded }) =>
        reason === 'model-ignored-by-guardrail' && Number.isInteger(excluded) && excluded === endpoints,
    );
  } catch {
    return false;
  }
}

// Whether a refusal no retry fixes may concern the requested model alone: a
// 404 names it, and a 403 can mean the key lacks access to it. Where a 403
// speaks for the whole account, each other model is refused once itself, which
// costs a request and sends nothing elsewhere that its own API would have taken.
export const refusesModelAlone = status => status === 403 || status === 404;

// Returns { verdict }, one of:
// - fallback: no retry fixes it, and OpenRouter takes the request;
// - error: it ends in `error`, for a caller other than Codex or one that asked to stay;
// - diagnostic: it ends in the router diagnostic `text`, named `name`;
// - overflow: the request is too large, so Codex compacts;
// - pass: a rate limit or server error, which the caller retries;
// - rejected: the upstream rejected the step itself.
// `reason` is set when OpenAI's or Anthropic's API refused in a way no retry
// fixes. `stay` keeps the request off OpenRouter, `denied` marks one that
// carries the deny data policy, and `searched` one whose answer already
// streams, after a router search.
export function judgeRefusal({ provider, status, body, stay, openrouterKey, denied, searched = false }) {
  // A refused key, spent credits or a rate limit can speak of tokens as well, and a smaller thread would lift none of them.
  const overflow =
    status === 413 || (![401, 402, 403, 429].includes(status) && parseUpstreamError(body).contextOverflow);
  if (searched && overflow) return { verdict: 'overflow' };
  const openai = provider === 'openai-api';
  const reason = openai
    ? openaiRefusal(status, body)
    : provider === 'anthropic'
      ? anthropicRefusal(status, body)
      : null;
  if (reason) {
    if (!stay && openrouterKey) return { verdict: 'fallback', reason };
    if (openai) return { verdict: 'error', reason, error: openaiRefusedError(reason, stay) };
    if (stay) return { verdict: 'error', reason, error: anthropicRefusedError(reason) };
    return {
      verdict: 'diagnostic',
      reason,
      name: 'anthropic-request-refused',
      text: anthropicRefusedDiagnostic(reason),
    };
  }
  if (status === 429 || status >= 500) return { verdict: 'pass' };
  if (provider === 'openrouter' && [401, 402, 403, 404].includes(status)) {
    // OpenRouter finds no endpoint for a protected session when every allowed one collects data.
    const modelBlocked = status === 404 && guardrailBlocksModel(body);
    const dataPolicy = status === 404 && !modelBlocked && denied && /data policy/i.test(body.toString('utf8'));
    return {
      verdict: 'diagnostic',
      dataPolicy,
      modelBlocked,
      name: dataPolicy ? 'openrouter-data-policy' : 'openrouter-request-refused',
      text: modelBlocked
        ? openrouterBlockedDiagnostic
        : dataPolicy
          ? openrouterDataPolicyDiagnostic
          : openrouterRefusedDiagnostic(status),
    };
  }
  return { verdict: overflow ? 'overflow' : 'rejected' };
}

// Why a refusal no retry fixes was one, in a word a program can read: the
// provider's own where it gave one.
export function refusalReason({ reason, dataPolicy, modelBlocked, verdict }, status, body) {
  if (reason) return reason;
  if (dataPolicy) return 'data_policy';
  if (modelBlocked) return 'guardrail';
  if (verdict === 'overflow') return 'context_length_exceeded';
  const { errorCode } = parseUpstreamError(body);
  return typeof errorCode === 'string' ? errorCode : `http_${status}`;
}

// The provider's own message, to end the router's with; nothing where it gave none.
export function providerSaid(body) {
  try {
    const { message } = JSON.parse(body.toString('utf8')).error;
    return typeof message === 'string' ? `: ${message.slice(0, 300)}` : '';
  } catch {
    return '';
  }
}

// The end of an answer that already streams, after a router search: a context
// or size limit compacts the thread, a fallback fails the response so Codex
// retries it on OpenRouter, rate limits and server errors fail it so Codex
// retries, and anything else gets the provider's diagnostic.
export function streamedRefusal({ verdict, reason, error, text }, provider, status) {
  const failure = (code, message) => ({ failure: { code, message } });
  if (verdict === 'overflow') return { contextOverflow: true };
  if (verdict === 'fallback')
    return failure(
      'server_error',
      `Anthropic's API refused the request (${reason}); the thread continues on OpenRouter.`,
    );
  if (verdict === 'error') return failure(error.code, error.message);
  if (verdict === 'diagnostic') return { diagnostic: text };
  if (verdict === 'rejected')
    return {
      diagnostic: `[router diagnostic] The web search ran, but ${provider === 'anthropic' ? 'Anthropic' : 'OpenRouter'} rejected the next step. The thread is intact; retry or start a new thread.`,
    };
  return status === 429
    ? failure('rate_limit_exceeded', 'The upstream is limiting requests; try again shortly.')
    : failure('server_error', `The upstream answered HTTP ${status}.`);
}
