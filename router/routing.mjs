// What a caller's request headers ask of the router, and the route a request
// takes. Both are decided here; the request handler sends what they answer.
import { anthropicMaxTokens, anthropicMaxTokensLimit, messagesMaxTokens } from './anthropic.mjs';
import { logEvent } from './config.mjs';
import { anthropicRefusedError } from './refusals.mjs';
import { reportValues } from './served-by.mjs';
import {
  claudeRoute,
  openaiRoute,
  protectedSession,
  recordClaudeRoute,
  recordOpenaiRoute,
  sessionRefusal,
  sessionSide,
} from './sessions.mjs';
import {
  effectiveAnthropicKey,
  effectiveOpenaiKey,
  effectiveOpenrouterKey,
  openaiApiCandidate,
  openaiApiTarget,
  openaiOnOpenrouter,
  openrouterTarget,
  retiredModels,
  routeFor,
  upstreamModelFor,
} from './upstream.mjs';

// Values of X-Codex-Router-Prompt-Cache, where a caller places Claude's cache
// breakpoint instead of the router; see messagesRequest. `none` also turns
// caching off for OpenAI's models; see turnOffOpenAICaching.
export const promptCacheModes = ['instructions', 'none'];
// Values of X-Codex-Router-Data-Policy: `deny` keeps a request, with or without
// a session, off the training tier and off endpoints that collect data.
export const dataPolicies = ['deny'];
// X-Codex-Router-Endpoints: OpenRouter endpoint tags, tried in that order with
// no fallbacks, such as `deepinfra/fp8,fireworks`.
const maxEndpoints = 16;
const endpointTagPattern = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9._-]+)*$/i;
export function parseEndpoints(value) {
  const tags = String(value)
    .split(',')
    .map(tag => tag.trim());
  return tags.length > 0 && tags.length <= maxEndpoints && tags.every(tag => endpointTagPattern.test(tag))
    ? tags
    : null;
}
// Values of X-Codex-Router-Fallback: `none` keeps a Claude request on
// Anthropic's API, and an OpenAI one on OpenAI's API when the router has its
// key; a refusal there ends it instead of moving it to OpenRouter.
export const fallbackPolicies = ['none'];
// X-Codex-Router-Thinking-Budget: Claude thinks on every response, up to that
// many tokens, and the request stays on Anthropic's API, as with
// X-Codex-Router-Fallback: none. Anthropic's minimum is 1,024, and the budget
// must stay below the request's max_tokens.
const minThinkingBudget = 1024;
const thinkingBudgetPattern = /^[1-9][0-9]{3,5}$/;

// Reads those headers. Returns { error } for a value the router does not take,
// or what they ask. `directFallback` says whether a refusal on Anthropic's or
// OpenAI's own API may move the request to OpenRouter.
export function callerInstructions(headers, body) {
  const refuse = message => ({ error: { message } });
  const routingPolicy = headers['x-codex-routing-policy'];
  if (routingPolicy !== undefined && routingPolicy !== 'preserve-model-v1') return refuse('Unsupported routing policy');
  const promptCache = headers['x-codex-router-prompt-cache'];
  if (promptCache !== undefined && !promptCacheModes.includes(promptCache))
    return refuse('Unsupported prompt cache mode');
  const dataPolicy = headers['x-codex-router-data-policy'];
  if (dataPolicy !== undefined && !dataPolicies.includes(dataPolicy)) return refuse('Unsupported data policy');
  const report = headers['x-codex-router-report'];
  if (report !== undefined && !reportValues.includes(report)) return refuse('Unsupported report');
  const endpointsHeader = headers['x-codex-router-endpoints'];
  const endpoints = endpointsHeader === undefined ? null : parseEndpoints(endpointsHeader);
  if (endpointsHeader !== undefined && !endpoints) {
    return refuse('X-Codex-Router-Endpoints must list 1 to 16 OpenRouter endpoint tags, separated by commas');
  }
  if (endpoints && body.provider?.order !== undefined) {
    return refuse('Pin endpoints with X-Codex-Router-Endpoints or provider.order, not both');
  }
  const fallbackPolicy = headers['x-codex-router-fallback'];
  if (fallbackPolicy !== undefined && !fallbackPolicies.includes(fallbackPolicy))
    return refuse('Unsupported fallback policy');
  const budgetHeader = headers['x-codex-router-thinking-budget'];
  const thinkingBudget = budgetHeader === undefined ? null : Number(budgetHeader);
  if (budgetHeader !== undefined) {
    if (routeFor(body.model).provider !== 'anthropic') {
      return refuse("X-Codex-Router-Thinking-Budget applies only to anthropic/ models on Anthropic's API");
    }
    if (
      !thinkingBudgetPattern.test(budgetHeader) ||
      thinkingBudget < minThinkingBudget ||
      thinkingBudget >= messagesMaxTokens(body)
    ) {
      return refuse(
        `X-Codex-Router-Thinking-Budget must be a whole number of tokens from ${minThinkingBudget} to below this request's max_tokens, ${messagesMaxTokens(body)}: its max_output_tokens up to ${anthropicMaxTokensLimit}, or ${anthropicMaxTokens} when unset`,
      );
    }
  }
  return {
    routingPolicy,
    promptCache,
    dataPolicy,
    report,
    endpoints,
    thinkingBudget,
    // A declared thinking budget cannot be expressed on OpenRouter, so it never falls back either.
    directFallback: fallbackPolicy !== 'none' && thinkingBudget === null,
  };
}

// Chooses the route of a request under those instructions, and records what it
// shows about the session. Returns { target, upstreamModel, sessionProtected },
// or what ends the request before any upstream sees it: { status, error }, or
// { retired }, the models that replace a retired one.
// The router never substitutes another model, including for structured
// output; preserve-model-v1 remains accepted for clients that send it.
export function chooseRoute({ requestId, sessionId, threadId, headers, body, instructions }) {
  const { model } = body;
  const { dataPolicy, endpoints, directFallback } = instructions;
  let target = routeFor(model);
  if (target.provider === 'anthropic' && claudeRoute(sessionId, { model, fallback: directFallback }) === 'openrouter') {
    if (!directFallback) {
      return {
        status: 409,
        error: {
          code: 'route',
          message:
            "This session moved to OpenRouter after Anthropic's API refused it, and this request asks to stay on Anthropic's API. Start a new session.",
        },
      };
    }
    target = openrouterTarget;
  }
  if (target.provider === 'anthropic' && !directFallback && !effectiveAnthropicKey()) {
    return { status: 502, error: anthropicRefusedError('no_api_key') };
  }
  // OpenAI's models run on OpenAI's API the same way while the router has
  // its key, for requests that may take it (openaiApiCandidate).
  const openaiCandidate = Boolean(effectiveOpenaiKey()) && openaiApiCandidate(model, headers, body, endpoints);
  if (openaiCandidate) {
    const route = openaiRoute(sessionId, {
      model,
      fallback: directFallback,
      directKey: effectiveOpenaiKey(),
      openrouterKey: effectiveOpenrouterKey(),
    });
    if (route === 'openrouter' && !directFallback) {
      return {
        status: 409,
        error: {
          code: 'route',
          message:
            "This session moved to OpenRouter after OpenAI's API refused it, and this request asks to stay on OpenAI's API. Start a new session.",
        },
      };
    }
    if (route === 'openai-api') target = openaiApiTarget;
  }

  const upstreamModel = upstreamModelFor(model, target.provider);
  const retired = target.provider === 'openrouter' ? retiredModels.get(upstreamModel) : undefined;
  if (retired) {
    logEvent('error', 'model.retired', { requestId, sessionId, model });
    return { retired };
  }
  // A request under the deny data policy counts as the private side when
  // its model has no side of its own, so its session stays off the training tier.
  const side = sessionSide(model, target.provider, upstreamModel) ?? (dataPolicy === 'deny' ? 'private' : null);
  if (dataPolicy === 'deny' && side === 'training') {
    logEvent('error', 'data_policy.refused', { requestId, sessionId, model });
    return {
      status: 409,
      error: {
        code: 'data_policy',
        message:
          "This request asks for endpoints that do not train on inputs, and this model's provider trains on them. Choose a model outside the training tier.",
      },
    };
  }
  const refusal = sessionRefusal({ requestId, sessionId, threadId, requestedModel: model, side });
  if (refusal) return { status: 409, error: refusal };
  if (side === 'anthropic') recordClaudeRoute(sessionId, target.provider);
  // A session keeps the route its OpenAI model ran on, whichever request
  // chose it: a request that must stay on OpenRouter moves the session there.
  if (openaiOnOpenrouter(model)) recordOpenaiRoute(sessionId, target.provider);
  // Ultra Spark and the deny data policy stay off collecting endpoints even
  // without a session ID.
  const sessionProtected = protectedSession(sessionId) || side === 'private' || dataPolicy === 'deny';
  return { target, upstreamModel, sessionProtected };
}
