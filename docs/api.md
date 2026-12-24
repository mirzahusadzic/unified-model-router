# The router's API

Every address the router answers at, what a program sends there, and what comes back. [How routing works](routing.md) says what the router does with a request on its way to a model.

- [Every request](#every-request): the address, the token, and the checks that come first
- [Health](#health): `GET /health`, what this router can do
- [Models](#models): `GET /v1/models`, the models and what is declared about their training
- [Prices](#prices): `GET /v1/prices`, what each model costs, before it is called
- [Responses](#responses): `POST /v1/responses`, a model's answer, and [the request headers](#request-headers) that steer it
- [Generations](#generations): `GET /v1/generations/<id>`, which provider gave an answer
- [Decisions](#decisions): `POST /v1/decisions`, one question to a decision model, and its answer untested
- [Evidence](#evidence): `POST /v1/evidence`, an answer handed over only when it rests on its evidence
- [What stays the same](#what-stays-the-same): what a program can rely on in a later version

---

### Every request

The router listens on `http://127.0.0.1:18766` and serves this computer alone. Every address but `GET /health` needs the local token, `CODEX_ROUTER_TOKEN` in `~/.codex/unified-router/openrouter.env`.

This lists the models, with the token in `$TOKEN`:

```sh
curl -s http://127.0.0.1:18766/v1/models -H "X-Codex-Router-Token: $TOKEN"
```

An address is taken exactly as written here, so one with a query string gets HTTP 404. Three have a short form as well: `/v1/health`, `/models` and `/responses` answer like `/health`, `/v1/models` and `/v1/responses`.

These checks come first, in this order, and nothing is forwarded before they pass:

| Refused                                                   | HTTP | `error.code`               |
| --------------------------------------------------------- | ---- | -------------------------- |
| A request from a web page, or one that names another host | 403  |                            |
| A missing or wrong token                                  | 401  |                            |
| `X-Codex-Router-Revision` is no lowercase SHA-256         | 400  | `invalid_router_revision`  |
| `X-Codex-Router-Revision` names another revision          | 409  | `router_revision_mismatch` |
| An address or a method the router does not have           | 404  |                            |
| A `POST` whose content type is not `application/json`     | 415  |                            |

A refusal by the router is a JSON object with a message for a person. It has a `code` for the program only where the tables on this page name one:

```json
{
  "error": {
    "code": "router_revision_mismatch",
    "message": "The running router revision differs from the requested revision"
  }
}
```

**Hold a revision.** A program that sends `X-Codex-Router-Revision` with the `revision` from `/health` reaches that version of the router's source, or none:

- **Check for it first:** `capabilities.revisionPrecondition` says that the router knows the header. An older one may ignore it.
- **What it notices:** a changed source. It does not notice a restart of the same code, or a changed setting.

---

### Health

`GET /health` says what the running router can do, without a token and without asking a model. A program can check here that the router has what it needs, and spot an outdated copy.

```sh
curl -s http://127.0.0.1:18766/health
```

| Field                                  | Type    | Says                                                                                |
| -------------------------------------- | ------- | ----------------------------------------------------------------------------------- |
| `ok`                                   | boolean | Always `true`                                                                       |
| `openai`                               | boolean | Always `true`: native OpenAI models use Codex's own sign-in                         |
| `openrouter`, `anthropic`, `openaiApi` | boolean | Whether the OpenRouter, Anthropic or OpenAI API key is set                          |
| `clientAuth`                           | boolean | Always `true`: the other addresses need the token                                   |
| `revision`                             | string  | A SHA-256 over the running router's entry file and the modules beside it            |
| `pid`                                  | number  | The router's process ID, as it reports it                                           |
| `isolationRecords`                     | string  | Whether the records behind [provider isolation](routing.md#provider-isolation) hold |
| `capabilities`                         | object  | What it supports, below                                                             |

- **`isolationRecords`** is `ok`; `unsaved`, when the last write failed, so a restart would forget the newest; or `lost`, when they could not be read.
- **`pid`:** The installer and the verifier accept it only from the service's process or one that process started, such as the real node under a version manager's shim. This catches a stray copy of the router, not a process that lies.

| Under `capabilities`          | Type    | Says                                                                                                               |
| ----------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------ |
| `routingPolicies`             | list    | Values of `X-Codex-Routing-Policy`: `preserve-model-v1`                                                            |
| `promptCacheModes`            | list    | Values of `X-Codex-Router-Prompt-Cache`: `instructions`, `none`                                                    |
| `dataPolicies`                | list    | Values of `X-Codex-Router-Data-Policy`: `deny`                                                                     |
| `fallbackPolicies`            | list    | Values of `X-Codex-Router-Fallback`: `none`                                                                        |
| `reports`                     | list    | Values of `X-Codex-Router-Report`: `provider`                                                                      |
| `endpointPins`                | boolean | It knows `X-Codex-Router-Endpoints`                                                                                |
| `thinkingBudgets`             | boolean | It knows `X-Codex-Router-Thinking-Budget`                                                                          |
| `revisionPrecondition`        | boolean | It knows `X-Codex-Router-Revision`                                                                                 |
| `generationLookup`            | boolean | It has `GET /v1/generations/<id>`                                                                                  |
| `evidenceModes`               | list    | Modes of `POST /v1/evidence`: `check`, `judge`, `records`, `point`                                                 |
| `evidenceKinds`               | list    | What its `battery.kind` may be: `unified`, `decision`                                                              |
| `evidenceCategories`          | list    | What a test can come to: `carried`, `cooled`, `coupled but misaligned`, `unresolved`                               |
| `evidenceProvider`            | list    | What the `provider` of its request may ask: `zdr`                                                                  |
| `decisionModels`              | list    | Models `POST /v1/decisions` takes: `openrouter/google/gemini-decision-2`, `openrouter/openai/gpt-6-luna-decisions` |
| `trainingDeclarations`        | list    | Values of `training` in `GET /v1/models`                                                                           |
| `modelTraining`               | string  | What those values mean, as a version: `training-v1`                                                                |
| `modelPrices`                 | string  | It has `GET /v1/prices`, and what the values there mean, as a version: `prices-v1`                                 |
| `thinkingOff`                 | object  | The `effort` that turns Claude's thinking off on Anthropic's API, and the `models` it does so for                  |
| `providerIsolation`           | string  | The isolation rule, as a version: `session-v3`                                                                     |
| `openrouterRejectionRecovery` | string  | What follows a request OpenRouter rejects, as a version: `completed-diagnostic-v1`                                 |

- **`modelTraining`:** A later version may change what a value means; a new value alone does not.
- **`providerIsolation`:** `session-v2` added Claude to the protected side. `session-v3` sends OpenRouter requests in protected sessions only to endpoints that do not collect data.

None of this shows which model a provider really runs, what an account may use, or the whole configuration.

---

### Models

`GET /v1/models` lists the catalog's models, each with what the router itself declares about its training:

```json
{
  "object": "list",
  "data": [{ "id": "openrouter/openai/gpt-6-luna", "object": "model", "training": "endpoint" }]
}
```

`training` speaks for the weakest route a request for the model can take, also without a session ID. It is a string, never a boolean. A program treats a value it does not know as `unknown`, and fails closed.

| `training`          | Means                                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------ |
| `declared-training` | The router counts the model as one that trains on its inputs                                     |
| `endpoint`          | OpenRouter picks the endpoint, and the router does not keep it to those that do not collect data |
| `provider-terms`    | One provider, or only endpoints that do not collect data, so that provider's terms decide        |
| `unknown`           | A route the router does not classify                                                             |

- **`declared-training`:** Each `CODEX_ROUTER_TRAINING_MODELS` entry other than an OpenAI or Claude model or Ultra Spark. The shipped catalog has none.
- **`endpoint`:** DeepSeek, Muse Spark 1.3, Muse Ember 1.1, other OpenRouter models, and Claude through OpenRouter. `anthropic/` models too, whenever an OpenRouter key is set, since a refusal can move them there. `X-Codex-Router-Report` names the provider afterwards.
- **`provider-terms`:** Native OpenAI models, both Ultra Spark modes, and `anthropic/` models without an OpenRouter key.
- **`unknown`:** None in the shipped catalog.

The list follows the router's own settings, its training-tier list and its keys. Request headers only make a request stricter than its entry says. The list is empty when the router cannot read its catalog.

---

### Prices

`GET /v1/prices` lists the same models, each with what a token costs, so a program can count before it calls one. The prices come from OpenRouter's public list, and no model is asked:

```json
{
  "object": "list",
  "currency": "USD",
  "unit": "picodollar",
  "source": "openrouter-list",
  "readAt": "2026-12-20T20:00:00.000Z",
  "data": [
    {
      "id": "openrouter/openai/gpt-6-luna",
      "object": "model.price",
      "price": {
        "input": 100000,
        "output": 500000,
        "cachedInput": 10000,
        "cacheWrite": 125000,
        "longPrompts": [
          { "fromInputTokens": 272000, "input": 200000, "output": 750000, "cachedInput": 20000, "cacheWrite": 250000 }
        ]
      },
      "basis": "own-api",
      "outputLimit": "includes-reasoning"
    }
  ]
}
```

A picodollar is a millionth of a millionth of a dollar, so 100,000 for a token is $0.10 for a million tokens. Every price is a whole number, and one that falls between two is rounded up.

| Under `price` | What it prices                                                                                 |
| ------------- | ---------------------------------------------------------------------------------------------- |
| `input`       | A token of the request                                                                         |
| `output`      | A token of the answer, thinking included                                                       |
| `cachedInput` | An input token read from the prompt cache; when left out, it costs as much as `input`          |
| `cacheWrite`  | An input token written to that cache; when left out, it costs as much as `input`               |
| `request`     | A fee for each request, only where the list names one                                          |
| `longPrompts` | The prices of the whole request from `fromInputTokens` input tokens up, only where they differ |

- **`price` is `unknown`,** the word in place of the object, when the list lacks the model or could not be read. The same goes for a price that has no place here, such as one that changes with the hour. An unknown price is never given as zero.
- **`readAt`** says when the router read the list, and is `null` when it never could. The first use waits up to 15 seconds for it. After a day the router reads it again, and answers with the older prices until that is done.

#### What a price holds for

`basis` says whose price it is, and `outputLimit` whether `max_output_tokens` holds for thinking too. A program treats a value it does not know as `unknown`.

| `basis`    | Whose price                                                                    | `outputLimit`                                                                             |
| ---------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `own-api`  | The provider's own, on its own API, for which the router has a key             | `includes-reasoning`: OpenAI and Anthropic count thinking under it                        |
| `endpoint` | One of several: OpenRouter picks the endpoint, and each has a price of its own | `most-providers`: OpenRouter says it of most of its providers, and does not name the rest |
| `unknown`  | None: Codex's own backend, which a ChatGPT plan pays for                       | `unknown`                                                                                 |

The router reports these prices and enforces none of them: it stops no call for what it costs.

#### The most a call can cost

Take the request's size in bytes as if each were a token, at the higher of `input` and `cacheWrite`. Add `max_output_tokens` at the price of `output`. Use the prices under `longPrompts` where there are any. The bound holds under these conditions:

- **On `own-api`:** The request carries `X-Codex-Router-Fallback: none`, so a refusal cannot move it to OpenRouter. It has no `provider` and pins no endpoints, since both send an OpenAI model there. Codex's own requests to one run there as well.
- **On `endpoint`:** The listed price is no ceiling, and some endpoints charge many times as much. Set one with OpenRouter's own `provider.max_price`, in dollars for a million tokens, such as `{"max_price": {"prompt": 0.15, "completion": 0.6}}`, and count with that.
- **What `max_price` leaves open:** OpenRouter's guide says that a request does not run when no endpoint is within it. It names no price for writing to the cache, so send `X-Codex-Router-Prompt-Cache: none` with a Claude or OpenAI model there.
- **On both:** The request offers no `web_search`. A search is billed by itself, and the model goes on after it with its whole output limit again.

---

### Responses

`POST /v1/responses` takes the body of OpenAI's Responses API, and the answer comes back in the same format whichever provider gave it. The name under `model` picks the provider ([which](routing.md#routing-and-compatibility)), and the router never puts another model in its place.

This asks one question and streams the answer:

```sh
curl -sN http://127.0.0.1:18766/v1/responses \
  -H "X-Codex-Router-Token: $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"model": "openrouter/openai/gpt-6-luna", "input": "Name three primes.", "stream": true}'
```

#### Request body

The router reads these fields itself. A body may have up to 64 MiB.

| Field                  | Type                 | What the router does with it                                                                  |
| ---------------------- | -------------------- | --------------------------------------------------------------------------------------------- |
| `model`                | string, required     | Picks the provider; up to 256 characters                                                      |
| `input`                | string, list or null | The history; reasoning that the provider cannot read is left out                              |
| `reasoning.effort`     | string or null       | The level of thinking, fitted to what the provider takes                                      |
| `text.format`          | object or null       | An answer format; see [Routing policy](routing.md#routing-policy)                             |
| `tools`                | list                 | A `web_search` tool is run by the router, except for OpenAI's models on OpenAI's own services |
| `max_output_tokens`    | whole number         | On Anthropic's API, up to 128,000, and 64,000 when left out                                   |
| `provider`             | object               | OpenRouter's own routing settings; an OpenAI model then runs on OpenRouter                    |
| `store`                | boolean              | On OpenAI's API, `false` when left out; OpenRouter and Claude never get `true`                |
| `previous_response_id` | string               | Left out for OpenRouter and Claude, which keep no state: send the whole history under `input` |

- **Other fields** go on as sent to OpenAI and OpenRouter.
- **On Anthropic's API** the request is translated, and only what has a counterpart there goes on. Beside the fields above, that is `instructions`, `tool_choice`, `parallel_tool_calls` and `reasoning.summary`. A `temperature`, for example, does not.
- **Native OpenAI models,** such as `gpt-6.3-astra`, need Codex's own sign-in in the request. Other programs use `openrouter/openai/<model>`.

#### Request headers

Each header is optional but the token, and none of them reaches a provider. A value the router does not know gets HTTP 400, and a wrong token 401.

| Header                           | Values                                                              | Effect                                                                                 |
| -------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `X-Codex-Router-Token`           | The local token                                                     | Lets the request in                                                                    |
| `X-Codex-Router-Revision`        | The `revision` from `/health`                                       | [Holds the router's revision](#every-request)                                          |
| `X-Codex-Routing-Policy`         | `preserve-model-v1`                                                 | None: it names what the router does anyway. The OpenRouter-only profile sends it       |
| `X-Codex-Router-Data-Policy`     | `deny`                                                              | Keeps the request off models that train on inputs, and off endpoints that collect data |
| `X-Codex-Router-Endpoints`       | 1 to 16 OpenRouter endpoint tags, such as `deepinfra/fp8,fireworks` | Sends OpenRouter requests to those endpoints in that order, with no fallbacks          |
| `X-Codex-Router-Fallback`        | `none`                                                              | Keeps the request on Anthropic's or OpenAI's own API when that refuses it              |
| `X-Codex-Router-Thinking-Budget` | Tokens, from 1,024 to below the request's `max_tokens`              | Makes Claude think on every response, within that budget                               |
| `X-Codex-Router-Prompt-Cache`    | `instructions`, `none`                                              | Places Claude's cache breakpoint; `none` also turns caching off for OpenAI's models    |
| `X-Codex-Router-Report`          | `provider`                                                          | Names the provider and the route in the final event of a stream                        |

An effect is one of three kinds:

- **Enforced:** The token, the revision, `X-Codex-Router-Fallback`, and that the deny data policy refuses a model that trains on inputs.
- **Requested from a provider:** Endpoints that do not collect data, pinned endpoints, a thinking budget and a cache breakpoint.
- **Reported:** `X-Codex-Router-Report` repeats what a provider or OpenRouter says.

A session is what [provider isolation](routing.md#provider-isolation) and the routes of a thread are kept for. A program names one with two headers of Codex's, each up to 256 characters; a longer value counts as none:

- **`session-id`:** The conversation. Without it, each request stands alone.
- **`thread-id`:** One thread of that session, such as a spawned agent's. A program with a single thread leaves it out.

A one-shot program that shares its instructions across calls, and must keep its inputs off endpoints that train, sends:

```http
X-Codex-Router-Prompt-Cache: instructions
X-Codex-Router-Data-Policy: deny
```

#### What the headers do in full

- **Data policy:** A model that trains on inputs gets HTTP 409 (`data_policy`). OpenRouter requests, searches included, go only to endpoints that do not collect data, in the router's endpoint order when the request has no `provider` field. On a model with no side of its own, it makes the session `private`; an OpenAI or Claude model keeps its own side.
- **Endpoints:** The pins take the place of the router's endpoint order, and hold for the router's own searches too. On Anthropic's API, only the searches use them. An `openrouter/openai/` model runs on OpenRouter then. A request that also sets `provider.order` gets HTTP 400.
- **Fallback:** Holds after a refusal and in the hour after one. Without an OpenAI key, it changes nothing for an `openrouter/openai/` request, which runs on OpenRouter. The router's searches still run through OpenRouter.
- **Thinking budget:** On an `anthropic/` model, sends `thinking: {"type": "enabled", "budget_tokens": N}` in place of adaptive thinking and `reasoning.effort`, and implies `X-Codex-Router-Fallback: none`. The request's `max_tokens` is its `max_output_tokens`, as in the table above. Any other model gets HTTP 400.
- **Models that take a budget:** Only those that still accept one, such as Claude Sonnet 4.6, Opus 4.6 and Haiku 4.5. Later ones answer 400, which ends in a `[router diagnostic]`.
- **Prompt cache:** What it saves and where it does nothing is under [Claude's two routes](routing.md#claudes-two-routes) and [OpenAI's two routes](routing.md#openais-two-routes).

#### The answer

An answer arrives as the provider sends it, and a stream passes through as it comes. A stream ends in `response.completed`, `response.incomplete` or `response.failed`.

- **Without `stream`,** OpenAI and OpenRouter answer with one JSON object. Claude on Anthropic's API answers in a stream all the same.
- **`usage.cost`,** in US dollars, is in OpenRouter's responses, and in the final event of a stream from OpenAI's API where the router knows the price. Anthropic's API gives none. The searches that the router ran itself are not in it.
- **Hanging up** cancels the request at the provider.

`X-Codex-Router-Report: provider` adds these to the final event's `response`. An answer without `stream` gets no report, and its provider cannot be looked up later.

| Field      | Holds                                                                                                               |
| ---------- | ------------------------------------------------------------------------------------------------------------------- |
| `provider` | `Anthropic` or `OpenAI`; `unknown` on OpenRouter, which records it some seconds later ([Generations](#generations)) |
| `route`    | `anthropic`, `openrouter`, `openai` (Codex's own service) or `openai-api` (OpenAI's API)                            |
| `endpoint` | The endpoint's tag, for a request on OpenRouter that pins exactly one                                               |
| `thinking` | On `anthropic`, how Claude was asked to think: `adaptive`, `off` or `budget`                                        |

A final event the router writes after its own search has `provider` `unknown` beside `route`, and no `endpoint`.

#### Answers from the router

Codex would repeat some refusals without end, so the router answers those itself, with HTTP 200 and a short stream. The text begins with `[router diagnostic]`, and `X-Codex-Router-Diagnostic` in the reply says which one it is. **A program that acts on an answer checks for that header first,** since the stream ends like any other.

| `X-Codex-Router-Diagnostic`                                 | Ends in              | Means                                                                    |
| ----------------------------------------------------------- | -------------------- | ------------------------------------------------------------------------ |
| `openrouter-request-rejected`, `anthropic-request-rejected` | `response.completed` | The provider rejected the request itself, with HTTP 400                  |
| `openrouter-request-refused`                                | `response.completed` | OpenRouter answered 401, 402, 403 or 404                                 |
| `openrouter-data-policy`                                    | `response.completed` | OpenRouter has no endpoint for this model that does not collect data     |
| `anthropic-request-refused`                                 | `response.completed` | Anthropic refused for good, and there is no OpenRouter key to go on with |
| `model-retired`                                             | `response.completed` | The provider retired the model; the text names what replaces it          |
| `openrouter-context-overflow`, `anthropic-context-overflow` | `response.failed`    | The request is too long for the model                                    |
| `router-request-too-large`                                  | `response.failed`    | The body is over 64 MiB                                                  |

- **After a router search** the stream has already begun, so a diagnostic there has no header. It is the last message of the answer, on its own, and its text begins with `[router diagnostic]`. Text that the model wrote before it can stand in earlier messages.
- **No `usage`:** An answer from the router has none, and no `provider` or `route`. One after a search has them.

#### Errors of a response

Rate limits, server errors and whatever else is not named here pass through as the provider sent them, with its status, its `retry-after` and its own body. An error of Anthropic's API names its kind under `error.type`, such as `rate_limit_error`, and has no `error.code`.

| HTTP | `error.code`              | Means                                                                                              |
| ---- | ------------------------- | -------------------------------------------------------------------------------------------------- |
| 400  |                           | The body is not JSON, a field has the wrong type, or a header has a value the router does not know |
| 401  |                           | A native OpenAI model, without Codex's sign-in                                                     |
| 409  | `data_policy`             | The deny data policy, and a model that trains on inputs                                            |
| 409  | `provider_isolation`      | The session used a model that this one may not follow                                              |
| 409  | `isolation_unknown`       | The router could not read its records, and the model trains on inputs                              |
| 409  | `subagent_model_mismatch` | An Ultra Spark thread spawned another model than its worker                                        |
| 409  | `route`                   | `X-Codex-Router-Fallback: none`, in a session that already moved to OpenRouter                     |
| 502  | `anthropic_refused`       | Anthropic refused for good, and the request may not move to OpenRouter                             |
| 502  | `openai_refused`          | OpenAI refused for good, and the request may not or cannot move to OpenRouter                      |
| 502  |                           | The connection to the provider failed                                                              |
| 503  |                           | The router has no key for the provider                                                             |

**The `reason`.** With HTTP 502, `anthropic_refused` and `openai_refused` have an `error.reason` too, in the provider's own word: `authentication_error` for a bad Anthropic key, for example, or `insufficient_quota` for spent OpenAI credits.

**A key that is not set.** Without an Anthropic key, Claude runs on OpenRouter. With `X-Codex-Router-Fallback: none` it cannot, and the `reason` is `no_api_key`. HTTP 503 means that the router has no key for the provider the request ended up with, such as OpenRouter.

Where something goes wrong after the stream has begun, its final event is `response.failed`, and `response.error.code` says why. A stream that stops without a final event broke off on the way.

| `response.error.code`       | Means                                                                                       | Do                            |
| --------------------------- | ------------------------------------------------------------------------------------------- | ----------------------------- |
| `context_length_exceeded`   | The request is too long for the model, or over 64 MiB                                       | Send less history             |
| `rate_limit_exceeded`       | The provider limits requests                                                                | Send it again later           |
| `server_error`              | The provider failed on the way, or a refusal after a search moved the session to OpenRouter | Send it again                 |
| `anthropic_refused`         | As HTTP 502 above, after a router search                                                    | Check the key and its credits |
| `schema_enforcement_failed` | Claude's answer did not match the schema                                                    | Discard it, and send it again |

OpenAI and OpenRouter have codes of their own, which pass through.

---

### Generations

OpenRouter records which provider gave an answer only some seconds after the stream ends. `GET /v1/generations/<id>` asks for it later, with the `id` of the final event's `response`, for a streamed request that carried `X-Codex-Router-Report: provider` in the last day:

```json
{ "id": "gen-1766490000-abc", "status": "resolved", "provider": "DeepInfra" }
```

| `status`   | Means                                             | `provider`          |
| ---------- | ------------------------------------------------- | ------------------- |
| `resolved` | OpenRouter has recorded it                        | The provider's name |
| `pending`  | OpenRouter has no record yet                      | `unknown`           |
| `unknown`  | OpenRouter still had no record after half an hour | `unknown`           |

- **HTTP 404:** The router does not hold this generation: another route gave the answer, the request had no report or no `stream`, or a day has passed.
- **HTTP 400 and 502:** The ID in the address is not validly encoded, or the lookup itself failed.
- **When it asks:** Only on this request, with its own key, at most once every few seconds for each generation.
- **What it keeps:** The ID, the provider and a time, in memory, for the last 50,000 generations and at most a day.

---

### Decisions

`POST /v1/decisions` puts a question to a decision model, once, and hands its answer over untested. Such a model picks one of the options it is given and writes no text. Before a program acts on such an answer, [the evidence gate](#evidence) can test it: it asks the same model several times, and holds back what does not rest on its evidence.

This asks where a parcel is, with two possible answers:

```sh
curl -s http://127.0.0.1:18766/v1/decisions \
  -H "X-Codex-Router-Token: $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "openrouter/google/gemini-decision-2",
    "state": "The parcel left on Monday. Nobody has received it.",
    "questions": {
      "parcel": {
        "type": "choice",
        "instructions": "Where is the parcel?",
        "criteria": { "travelling": null, "delivered": null }
      }
    }
  }'
```

The reply comes back as OpenRouter sent it, in this shape. Each answer stands under the name the question had:

```json
{
  "id": "gen-dec-1766490000-abc",
  "model": "google/gemini-decision-2-20261215",
  "provider": "Google",
  "answers": {
    "parcel": {
      "type": "choice",
      "choice": "travelling",
      "probabilities": { "travelling": 0.97, "delivered": 0.03 },
      "confidence": 0.97
    }
  },
  "usage": { "input_tokens": 41, "output_tokens": 0, "cost": 0.0000041 }
}
```

`choice` is the option the model picked, and `usage.cost` is in US dollars. `probabilities` says how sure it was of each option, and `confidence` how sure of its pick, where the provider gives them.

Read the `type` of an answer first: OpenRouter puts `refusal` there when the provider declined that question.

#### The body of a question

The body is the one [OpenRouter's decisions API](https://openrouter.ai/docs/guides/features/decisions-schema.md) takes, of up to 64 MiB. The router reads three of its fields:

| Field      | Type             | What the router does with it                                                                   |
| ---------- | ---------------- | ---------------------------------------------------------------------------------------------- |
| `model`    | string, required | Takes `openrouter/google/gemini-decision-2` and `openrouter/openai/gpt-6-luna-decisions` alone |
| `provider` | object or null   | Adds `data_collection: "deny"`, and refuses any other value there                              |
| `models`   | none             | Refuses it: OpenRouter's list of models to fall back to could let another one answer           |

- **Every other field** goes on to OpenRouter, such as `state` and `questions`, which can hold several questions under names of your own. An option may have a description in place of `null`; with `null`, the model sees its name alone.
- **The endpoint** can be left open, and OpenRouter then picks one. To name it, send `X-Codex-Router-Endpoints`, which allows no other, or `provider.order`, but not both. A request with neither the header nor a `provider` gets the operator's own order for that model, if there is one.
- **Always on OpenRouter:** Both models run there, OpenAI's too, whichever keys the router has.
- **Written again on the way:** The router reads the JSON and writes it anew, and two things can change. Options whose names are whole numbers move ahead of the others, the lowest first. A number beyond 2^53 loses digits, so send it as text.
- **Headers:** `X-Codex-Router-Prompt-Cache`, `X-Codex-Router-Report` and `X-Codex-Router-Thinking-Budget` ask for what this address cannot do, and are refused. The data policy and the fallback header are taken, and ask for what holds here anyway. A call belongs to no session.

`GET /v1/models` does not list these models, since they can answer nothing but such questions. A router without `capabilities.decisionModels` has no such address, and answers HTTP 404 there.

#### What holds for a call

- **Enforced:** One request makes at most one call, to the model it names. The router never repeats it, and never moves it to another model or route.
- **Enforced too:** A model that the router's operator lists as training on its inputs is refused.
- **Left to OpenRouter:** It may try a second endpoint of the same model, unless you name one in the header.
- **Requested from OpenRouter:** An endpoint that does not collect data, and the endpoint you name. With `"provider": {"zdr": true}`, also one that keeps none, [as at the evidence gate](#zero-data-retention). The reply's own `provider` says who answered. Where no endpoint fits, the call fails, and nothing is asked without the rule.
- **Not checked:** The answer. The router does not read it, and a high probability is the model's own word.

A reply is passed on only when it has arrived whole. Hanging up before that cancels the call, and the provider may still bill it.

#### Errors of a question

| HTTP | `error.code`         | Means                                                                                                        |
| ---- | -------------------- | ------------------------------------------------------------------------------------------------------------ |
| 400  | `decisions_request`  | The body or a header is not as described here                                                                |
| 400  | `decisions_model`    | The model is not one of the two; ask any other at `POST /v1/responses`                                       |
| 409  | `data_policy`        | The operator lists the model as one that trains on its inputs                                                |
| 413  | `decisions_request`  | The body is over 64 MiB                                                                                      |
| 502  | `openrouter_refused` | OpenRouter refused for good: the key, the credits, or no endpoint that fits                                  |
| 502  |                      | The connection to OpenRouter failed, or its reply broke off or was over 16 MiB; the call may still be billed |
| 503  | `decisions_model`    | The router has no OpenRouter key                                                                             |

`openrouter_refused` comes with two more keys, and asking again would not help until the cause is gone:

- **`reason`:** `data_policy` when every endpoint left collects data, or keeps it where you asked for `zdr`; `guardrail` when your OpenRouter settings block the model. Otherwise it is OpenRouter's own word, or its status, such as `http_402` for spent credits.
- **`status`:** The HTTP status OpenRouter gave.

Any other error passes through with OpenRouter's status, its `retry-after` and its body, a rate limit for example. The `error.code` there is a number, and the router's own is a word. A rate limit, a server error or a failed connection is worth sending again; any other is not.

---

### Evidence

`POST /v1/evidence` asks a model several times whether its answer rests on the evidence a program names. [The evidence gate](evidence.md) says when to use it and what it promises, and [its frame](evidence-format.md) has a whole example to send.

#### The body of a test

The body is one JSON object of up to 4 MiB. A key it does not name here is refused.

| Key        | Type             | Holds                                                                                                                 |
| ---------- | ---------------- | --------------------------------------------------------------------------------------------------------------------- |
| `mode`     | string, required | `check`, `judge`, `records` or `point`                                                                                |
| `frame`    | object, required | The question, its evidence and the model ([every key](evidence-format.md#the-frame))                                  |
| `limits`   | object           | How much the test may use, below                                                                                      |
| `provider` | object           | `{"zdr": true}` asks for an endpoint that keeps no data, [below](#zero-data-retention); nothing else goes here        |
| `point`    | object           | Under `point` alone: `kinds` and `instruction`, both optional ([what they do](evidence-format.md#point-at-the-lines)) |

Each limit is a whole number, and may be left out:

| Under `limits`                             | Default                       | Most       |
| ------------------------------------------ | ----------------------------- | ---------- |
| `calls`, in the whole test                 | 100                           | 1,000      |
| `inputBytes`, over all its calls together  | 2,000,000                     | 67,108,864 |
| `outputTokens`, for each call, at least 16 | 512, and 16,000 under `point` | 128,000    |
| `seconds`, from the test's first call      | 600                           | 3,600      |

- **`calls` and `inputBytes` count every planned call,** also one that turns out not to be needed. So a test that starts never runs into them.
- **An answer cut short:** The provider gets `outputTokens` as its own limit. An answer that is not finished by then is cut off, and that call counts as no answer. A decision model writes no text, and gets no such limit.
- **Thinking counts too:** For any level above `none`, raise `outputTokens`, or the model may spend it all before it answers.
- **A provider that spends more** than `outputTokens` on a call ends the test with an error.
- **Each call of a test has two minutes.** One that takes longer counts as failed. The one call of `point` has all of `seconds`.

**Request headers.** `X-Codex-Router-Prompt-Cache`, `X-Codex-Router-Endpoints` and `X-Codex-Router-Thinking-Budget` are refused, since they would change the test without its hash saying so. The other [request headers](#request-headers) are taken, and only the token and the revision change anything here. A test belongs to no session.

#### Zero data retention

Every call on OpenRouter asks for an endpoint that does not collect data. This key, beside `mode` and `frame`, also asks for one that OpenRouter lists as keeping none:

```json
{ "provider": { "zdr": true } }
```

- **The test stays the same:** Its trials, its rules and the frame's hash do not change. `conditions.zdr` says that it was asked.
- **OpenRouter alone can be asked.** A model that would run on OpenAI's or Anthropic's own API is refused as `evidence_model` before any call. For OpenAI's, name one OpenRouter endpoint under `battery.endpoints`.
- **When the endpoint does not fit,** OpenRouter refuses the first call, and the test ends as `evidence_refused` with the reason `data_policy`. Nothing is asked without the rule.
- **The router asks, and cannot check.** What an endpoint keeps is its provider's word to OpenRouter, which [lists such endpoints](https://openrouter.ai/api/v1/endpoints/zdr). One with `safety_retention` there may keep what its safety check flags, and your OpenRouter settings decide whether it counts.
- **An older router** has no `capabilities.evidenceProvider`, and refuses the key as `evidence_request`.

#### How a reply arrives

`check` answers with one JSON object. Every other mode sends HTTP 200 before the result is known, so read the last object, never the status alone.

- **Signs of life:** A blank line goes out at once and then every 15 seconds. A JSON parser skips those under `judge` and `point`; under `records`, skip empty lines.
- **The content type** is `application/json`, and `application/x-ndjson` under `records`: one JSON object a line.
- **The queue:** At most eight calls run at once, over all requests at the gate, and earlier ones go first. `X-Codex-Router-Evidence-Ahead` in the reply says how many were ahead.

#### What every result has

| Key          | Type   | Holds                                                                             |
| ------------ | ------ | --------------------------------------------------------------------------------- |
| `mode`       | string | The mode that was asked for                                                       |
| `hash`       | string | The SHA-256 of the frame; not under `point`                                       |
| `frame`      | object | The whole frame as it was read, its keys in alphabetical order; not under `point` |
| `limits`     | object | The four limits that held                                                         |
| `conditions` | object | What was asked, and where, below                                                  |

| Under `conditions` | Type           | Holds                                                                                                                                     |
| ------------------ | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `model`            | string         | The name in the frame                                                                                                                     |
| `upstreamModel`    | string         | The name the provider gets                                                                                                                |
| `reasoning`        | string or null | The level of thinking in the frame; `null` when it names none                                                                             |
| `route`            | string         | `openai-api`, `anthropic` or `openrouter`                                                                                                 |
| `endpoint`         | string or null | The one OpenRouter endpoint; `null` on the other routes                                                                                   |
| `dataPolicy`       | string         | Always `deny`                                                                                                                             |
| `zdr`              | boolean        | Whether the test asked for an endpoint that keeps no data                                                                                 |
| `revision`         | string         | The router's, as `/health` gives it                                                                                                       |
| `served`           | list           | Who answered, once each, such as `gpt-6-luna-0901 via OpenAI (route openai-api)`, as told below; not under `check`, nor beside an `error` |

**Who answered.** `served` begins with the model the reply names. After `via` comes OpenAI, Anthropic or, on OpenRouter, the endpoint you asked for. A decision model's reply also names its provider, as in `google/gemini-decision-2-20261215 via google-vertex/global (route openrouter; provider Google)`.

All but `check` also count their calls:

| Key            | Type   | Holds                                                                                   |
| -------------- | ------ | --------------------------------------------------------------------------------------- |
| `calls`        | number | The calls that were made                                                                |
| `skippedCalls` | number | The calls that were not needed; with `calls`, the `calls` of `check`. Not under `point` |
| `failedCalls`  | number | The calls that brought no response, a rate limit included                               |

#### `check`

`check` asks no model, and says what a test would be. It holds the frame against the `limits` too, so to size a test, leave them out or set them high. A frame over a limit gets `evidence_limit`, whose `needed` says how much it takes at least.

| Key           | Type   | Holds                                                                                                              |
| ------------- | ------ | ------------------------------------------------------------------------------------------------------------------ |
| `obligations` | list   | The checks that stay open whatever the answers are, in words. Unless it is empty, the frame can never be `carried` |
| `warnings`    | list   | What the frame's author may not have meant, in words                                                               |
| `calls`       | number | The most calls a test could make                                                                                   |
| `inputBytes`  | number | The most bytes those calls could send                                                                              |
| `trials`      | list   | Each trial, below                                                                                                  |

| Of a trial | Type   | Holds                                                      |
| ---------- | ------ | ---------------------------------------------------------- |
| `id`       | string | Its name, such as `ablation` or `sham-1`                   |
| `cut`      | list   | The ids of the spans it leaves out                         |
| `text`     | string | What the model reads                                       |
| `body`     | string | A SHA-256 of the evidence it keeps, as this trial words it |
| `prompt`   | string | A SHA-256 of `text`                                        |

**The most a test can cost** follows from `check`, and `judge` never says what a test did cost. Take `calls` times `limits.outputTokens` at the model's output price. Add `inputBytes` as if each byte were a token, at its input price, or at its price for writing to the cache where that is higher.

The real cost is far lower, since English text has four or five bytes to a token and an answer often ends before its limit. Over 36 tests of one program it was between a tenth and a sixth of that.

#### `judge`

`judge` gives the category, and hands over the answer for `carried` alone.

| Key                 | Type           | Holds                                                                                                                                                                                                                    |
| ------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `category`          | string         | `carried`, `cooled`, `coupled but misaligned` or `unresolved`, by [the rules](evidence-format.md#how-the-answers-are-read)                                                                                               |
| `answer`            | string         | The label the model agreed on; only when `carried`                                                                                                                                                                       |
| `designatedOpening` | string         | The label the answer stayed at, where it is [the one](evidence-format.md#the-designated-opening) the frame names for a question without its evidence; never beside an `answer`                                           |
| `raw`               | string         | All that the model wrote in the baseline's first call with the agreed label; only with a `designatedOpening`, and not for a decision model                                                                               |
| `probabilities`     | object or null | The probability a decision model gave each label in the baseline's call, as the provider sent it: from 0 to 1, without a label it left out, and `null` when it sent none. Only with an `answer` or a `designatedOpening` |

A carried answer, without its `frame`:

```json
{
  "mode": "judge",
  "category": "carried",
  "answer": "denied",
  "calls": 28,
  "skippedCalls": 7,
  "failedCalls": 0,
  "hash": "3875743b01e173bbd444414de1f321e4140f011c0399b52032d53a2126f43a89",
  "limits": { "calls": 40, "inputBytes": 2000000, "outputTokens": 512, "seconds": 600 },
  "conditions": {
    "model": "openrouter/openai/gpt-6-luna",
    "upstreamModel": "gpt-6-luna",
    "reasoning": "none",
    "route": "openai-api",
    "endpoint": null,
    "dataPolicy": "deny",
    "zdr": false,
    "revision": "14e50f7c0f3be021d1ce459685dc59fb28aab8a49f33104e0469d3dcf37b3906",
    "served": ["gpt-6-luna-0901 via OpenAI (route openai-api)"]
  }
}
```

Any other category stands without an `answer`. When the answer stayed at the designated opening, the reply names it, and begins like this:

```json
{ "mode": "judge", "category": "unresolved", "designatedOpening": "unclear", "raw": "…" }
```

`judge` never gives `usage` or `cost`: beside an answer that is not handed over, they could give it away. `records` gives both.

#### `records`

`records` sends a line for each answer as it arrives, then one with what the rules found. The baseline's answers come before any other trial's. A program that has seen enough can hang up, and the calls still running are stopped.

Each answer's line has a `trial`. The last line has a `mode` in its place, and either a `category` or an `error`.

| Of an answer     | Type           | Holds                                                                             |
| ---------------- | -------------- | --------------------------------------------------------------------------------- |
| `trial`          | string         | The trial it belongs to                                                           |
| `run`            | number         | Which of the trial's calls, from 0                                                |
| `observation`    | string or null | The label; `null` when the call brought none                                      |
| `opening`        | string or null | Why there is none, in words                                                       |
| `probabilities`  | object or null | The probability a decision model gave each label; for every one of its answers    |
| `raw`            | string         | Up to 2,000 characters of what the model wrote; a decision model's choice as JSON |
| `usage`          | object         | The tokens, each count under the provider's own name                              |
| `served`         | string         | Who answered; empty when nobody did                                               |
| `frame`          | string         | The frame's `hash`; in the last line, `frame` is the frame itself                 |
| `input`          | string         | The id of the question                                                            |
| `body`, `prompt` | string         | As under `check`                                                                  |
| `battery`        | string         | The frame's `battery.kind`                                                        |

| Of the last line    | Type           | Holds                                                                                                                    |
| ------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `category`          | string         | `carried`, `cooled`, `coupled but misaligned` or `unresolved` ([the rules](evidence-format.md#how-the-answers-are-read)) |
| `designatedOpening` | string         | As under `judge`; only when the answer stayed there                                                                      |
| `levels`            | object         | The agreed label of each trial, or `null`                                                                                |
| `evidence`          | list           | What decided, in words                                                                                                   |
| `obligations`       | list           | The checks still open, in words                                                                                          |
| `usage`             | object         | The tokens of all answers together                                                                                       |
| `cost`              | number or null | What they cost, in US dollars                                                                                            |

**A call that failed** has `null` as its `observation` and the cause under `opening`. `raw` holds what had arrived, often nothing, and `usage` can be empty.

**`cost` is `null`** when a call has no known price, as on Anthropic's API or after a call that broke off. A call the provider turned away, such as at a rate limit, cost nothing. Where that was every call, `cost` is `null` as well.

#### `point`

`point` asks once, and names lines in place of an answer.

| Key             | Type         | Holds                                                                |
| --------------- | ------------ | -------------------------------------------------------------------- |
| `named`         | list or null | The ids of the lines that bear on the question, in the frame's order |
| `notNamed`      | list or null | The ids of the others it was asked about                             |
| `opening`       | string       | Why both lists are `null`; only then                                 |
| `instruction`   | string       | The instruction the model got                                        |
| `usage`, `cost` |              | As under `records`                                                   |

Both lists are `null` when the call failed or its answer could not be read. A failed call counts under `failedCalls`, a rate limit included; an unreadable answer does not. The answer is read strictly: a line left out or decided twice, a word beside them, or an end at the limit of `outputTokens` makes it unreadable.

#### Errors of a test

A request that cannot be tested is refused before any call, with HTTP 400 unless the table names another status. A test that breaks off has already sent HTTP 200, so its last object has `error` in place of a result, beside `mode`, `limits`, `conditions` and, but for `point`, `hash` and `frame`.

| `error.code`           | Means                                                                                  | Do                                        |
| ---------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------- |
| `evidence_request`     | The body, a limit or a header is not as described here; HTTP 413 for a body over 4 MiB | Correct the request                       |
| `evidence_frame`       | The frame says something wrong                                                         | Correct the frame                         |
| `evidence_unsupported` | The gate does not test this part of the frame                                          | Leave the part out, or follow the message |
| `evidence_model`       | The gate cannot ask this model as named; HTTP 503 when its key is missing              | Follow the message                        |
| `evidence_open`        | The frame can never be `carried`                                                       | Add what `obligations` names              |
| `evidence_limit`       | A limit was too low, before the first call or on the way                               | Raise it, or ask less; `lines` is fixed   |
| `evidence_refused`     | The provider refused in a way no retry fixes                                           | Check the key, the credits or the model   |
| `evidence_served`      | The replies named two models, so their answers do not compare                          | Send it again, or name another endpoint   |
| `data_policy`          | HTTP 409: the model trains on its inputs                                               | Choose another model                      |
| `evidence_failed`      | HTTP 500: a fault of the router                                                        | Look for `evidence.failed` in the log     |

Some have more beside `code` and `message`:

| Of the code        | Key           | Type   | Holds                                                                                                            |
| ------------------ | ------------- | ------ | ---------------------------------------------------------------------------------------------------------------- |
| `evidence_open`    | `obligations` | list   | Why it can never be `carried`, in words                                                                          |
| `evidence_limit`   | `limit`       | string | The limit that was too low; `lines` is the fixed 1,000 of `point`                                                |
| `evidence_limit`   | `needed`      | number | What the test needs at least, when it is refused before the first call; for `lines`, the lines that may be named |
| `evidence_refused` | `reason`      | string | What the provider called it, such as `invalid_api_key`                                                           |
| `evidence_refused` | `status`      | number | The provider's own HTTP status                                                                                   |
| `evidence_refused` | `route`       | string | Where it was refused, as `conditions.route`                                                                      |
| `evidence_served`  | `models`      | list   | The two names                                                                                                    |

For `lines`, name fewer `kinds` in each call and make several. Every call still reads the whole document, and only lines of those kinds count.

---

### What stays the same

Other programs rely on these, so a later version adds to them, and never renames or removes one. They are the request headers and their values, the keys of `/health`, the values of `training`, the fields and values of `GET /v1/prices`, `GET /v1/generations/<id>`, and the body, replies and codes of `POST /v1/evidence` and `POST /v1/decisions`.

- **New keys can appear** in any reply, so a program passes over a key it does not know.
- **An older router** lacks what came later. `capabilities` says what the running one has, and a missing key there means that it does not have it.
- **What a `training` value means** can change, and `modelTraining` then has another version. For the values of `GET /v1/prices`, that is `modelPrices`.
- **What the providers send,** such as their own error bodies and codes, is theirs to change.
- **What holds this:** [Contract coverage](test-posture.md#contract-coverage) lists the tests that fail when one of them changes.
