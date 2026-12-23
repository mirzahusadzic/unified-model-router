# How routing works

What the router does with each request once it is [set up](setup.md): which upstream serves it, what changes on the way, and which models never share a session. Everyday use needs none of this; the [README](../README.md) covers it.

- [Routing and compatibility](#routing-and-compatibility): which upstream serves each model, and how requests are adapted
- [Claude's two routes](#claudes-two-routes): Anthropic's API or OpenRouter, fallback, caching, [effort changes](#effort-changes), and the translation
- [OpenAI's two routes](#openais-two-routes): OpenAI's API or OpenRouter, for programs other than Codex
- [Web search](#web-search): searches the router runs for OpenRouter models and Claude
- [Provider isolation](#provider-isolation): models that never share a session
- [Routing policy](#routing-policy), [router capabilities](#router-capabilities), and [credentials and logging](#credentials-and-logging)

---

### Routing and compatibility

The same catalog serves main threads, spawned agents, and any interface that exposes a model field. The model slug picks the upstream:

| Requested model                                | Upstream service               | Upstream model                                        |
| ---------------------------------------------- | ------------------------------ | ----------------------------------------------------- |
| `gpt-6.3-astra`                                | Native Codex backend           | `gpt-6.3-astra`                                       |
| `deepseek/deepseek-v4.1-flash-1017`            | OpenRouter                     | `deepseek/deepseek-v4.1-flash-1017`                   |
| `deepseek/deepseek-v4.1-flash-1214`            | OpenRouter                     | `deepseek/deepseek-v4.1-flash-1214`                   |
| `ultra-spark-private/deepseek-v4.1-flash-1017` | OpenRouter                     | `deepseek/deepseek-v4.1-flash-1017`                   |
| `ultra-spark/deepseek-v4.1-flash-1017`         | OpenRouter                     | `deepseek/deepseek-v4.1-flash-1017`                   |
| `ultra-spark-private/deepseek-v4.1-flash-1214` | OpenRouter                     | `deepseek/deepseek-v4.1-flash-1214`                   |
| `ultra-spark/deepseek-v4.1-flash-1214`         | OpenRouter                     | `deepseek/deepseek-v4.1-flash-1214`                   |
| `openrouter/meta/muse-spark-1.3`               | OpenRouter                     | `meta/muse-spark-1.3`                                 |
| `openrouter/meta/muse-ember-1.1`               | OpenRouter                     | `meta/muse-ember-1.1`                                 |
| `openrouter/openai/gpt-6.2-sol`                | OpenRouter                     | `openai/gpt-6.2-sol`                                  |
| `openrouter/openai/gpt-6.3-astra`              | OpenRouter                     | `openai/gpt-6.3-astra`                                |
| `openrouter/openai/gpt-6.1-terra`              | OpenRouter                     | `openai/gpt-6.1-terra`                                |
| `openrouter/openai/gpt-6-luna`                 | OpenRouter                     | `openai/gpt-6-luna`                                   |
| `anthropic/claude-fable-5-2`                   | Anthropic's API, or OpenRouter | `claude-fable-5-2`, or `anthropic/claude-fable-5.2`   |
| `anthropic/claude-opus-5-6`                    | Anthropic's API, or OpenRouter | `claude-opus-5-6`, or `anthropic/claude-opus-5.6`     |
| `anthropic/claude-sonnet-5-6`                  | Anthropic's API, or OpenRouter | `claude-sonnet-5-6`, or `anthropic/claude-sonnet-5.6` |
| `openrouter/vendor/model`                      | OpenRouter                     | `vendor/model`                                        |

On the way, the router adapts each request to its upstream:

- **DeepSeek's effort:** It accepts only `low`, `high`, `max`, and `none`, so `minimal` becomes `low`, `medium` becomes `high`, and `xhigh` or `ultra` becomes `max`.
- **Claude's effort:** On Anthropic's API, `none` and `minimal` become `low`, except that `none` turns thinking off on Claude Sonnet 5.5, for callers that still name it. On OpenRouter, only `none` becomes `low`, on the Claude models that always think there: Fable, Mythos, and Opus and Sonnet from 5.5.
- **Other models' effort:** Goes out as sent, `none` included; OpenRouter translates it for each provider.
- **Reasoning in history:** Messages, tool calls, and tool results always pass. OpenAI gets encrypted reasoning but not OpenRouter's plaintext reasoning; Claude's signed thinking goes only to Anthropic's API, which gets no other provider's reasoning.
- **Native tool declarations:** Left out of OpenRouter requests, which reject them: Codex 0.164 records `additional_tools` items in history for Responses Lite models such as GPT-6, and the request's `tools` field already lists the model's tools.
- **Untrusted context:** Codex 0.170 sends context it does not trust, such as a thread goal's objective, as a named tool output without a call ID, which only OpenAI's API reads. OpenRouter and Claude get the user message Codex sends without that form, `<external_goal_objective>…</external_goal_objective>`; native OpenAI requests keep it.
- **Prompt caching:** Claude requests get a top-level `cache_control`, unless the caller sets one (on OpenRouter) or picks another breakpoint with a header; see [Claude's two routes](#claudes-two-routes). Other models keep their providers' own caching, which a caller can turn off for OpenAI's.
- **Tool arguments:** Codex rejects a float where it expects an integer, so for OpenRouter models, whole numbers such as DeepSeek's `"timeout_ms": 60000.0` become integers in the finished arguments Codex parses. Strings, other numbers, and the streamed deltas stay as sent.
- **Response state:** OpenRouter keeps none, so the router removes `previous_response_id` and turns off `store: true`; Codex sends the full history in `input` anyway.
- **Rejected steps:** A pre-stream 400 from OpenRouter or Anthropic's API never reaches Codex as HTTP 400. An overflow, HTTP 413, or a request over the router's 64 MiB limit ends with `context_length_exceeded`, so Codex compacts. Any other 400 gets one retry with less history, where that changes the request, then a completed `[router diagnostic]`; see [Rejected steps](operations.md#rejected-steps).
- **OpenAI's errors:** Pass through as sent, from the native backend and from OpenAI's API. The exceptions are the refusals under [OpenAI's two routes](#openais-two-routes).
- **OpenRouter 401, 402, 403, 404:** End with a `[router diagnostic]`: Codex would answer a 401 by refreshing its ChatGPT sign-in, and retry the others unchanged. The diagnostic says so when your OpenRouter guardrails block the model itself.
- **Retired models:** A request for a model its provider retired, such as `openrouter/meta/muse-spark-1.3-contributor`, is not forwarded. It ends with a `[router diagnostic]` naming the replacements, `openrouter/meta/muse-ember-1.1` and `openrouter/meta/muse-spark-1.3`, and `model.retired` logs it.
- **Structured output:** Stays on the selected model; see [Routing policy](#routing-policy).
- **Streaming:** Responses pass through as they arrive, and a client disconnect cancels the unfinished upstream request.

---

### Claude's two routes

With `ANTHROPIC_API_KEY` set, Claude runs on Anthropic's Messages API, and the router translates between it and Codex's Responses API; without the key, Claude runs on OpenRouter's copy of the same model. The entries and the key are described in [Claude Fable 5.2, Opus 5.6 and Sonnet 5.6](setup.md#claude-fable-52-opus-56-and-sonnet-56).

Add the key to `~/.codex/unified-router/openrouter.env`:

```sh
ANTHROPIC_API_KEY=<Anthropic API key>
```

| Situation                                                           | Claude runs on                                                                                                                            |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| A new thread                                                        | Anthropic's API with `ANTHROPIC_API_KEY`, otherwise OpenRouter                                                                            |
| A thread that already ran                                           | The same route; adding the key does not move a thread off OpenRouter                                                                      |
| Anthropic refuses the key, the credits, a spend limit, or the model | OpenRouter, for that thread from then on, and for the next hour for every Claude request, or only that model's when the model was refused |
| Anthropic rate-limits or is overloaded                              | Anthropic's API; Codex retries                                                                                                            |
| An `openrouter/anthropic/…` slug                                    | OpenRouter                                                                                                                                |
| Web search, on either route                                         | OpenRouter, with its key                                                                                                                  |

Each route keeps its own cache and signed thinking:

- **Why threads stay put:** Prompt caches and signed thinking belong to the route that made them, so a move costs a full cache write and the earlier reasoning.
- **Route records:** Each session's route, without content, in `unified-router/claude-routes.json` for 30 days after its last request, so routes survive restarts.
- **Progress notes:** The notes Claude writes between tool calls reach Codex inside its reasoning summaries, on both routes, since Anthropic's API is asked for summarized thinking and OpenRouter summarizes by default. With `model_reasoning_summary = "none"`, Anthropic's API returns none, and the notes stay hidden too.
- **Fallback:** A refusal no retry fixes sends the same request to OpenRouter, or returns a `[router diagnostic]` without an OpenRouter key; `anthropic.refused` logs it. For the next hour, or until the router restarts, every Claude request goes to OpenRouter, and threads that move stay there. A refusal that may concern the model alone (HTTP 403 or 404) holds only that model's requests. A caller can opt out with `X-Codex-Router-Fallback: none`, under Routing policy.
- **The same model:** The router never uses Anthropic's server-side `fallbacks`, which can answer with another model.
- **Prompt caching:** A top-level `cache_control` keeps the cache breakpoint on the last cacheable block as the thread grows. Cache writes cost 1.25 times the input price, and reads 5% of it, or 2.5% on Claude Fable 5.2; the cache expires after 5 idle minutes.
- **A caller's breakpoint:** A caller other than Codex can send `X-Codex-Router-Prompt-Cache`: `instructions` puts the only breakpoint at the end of the system prompt, so one-shot calls that share it read it back, and `none` sets none.
- **That header on OpenRouter:** OpenRouter takes only a breakpoint over the whole prompt, so there either value sends no breakpoint, and removes one the caller set in its own request body. An unknown value gets HTTP 400, and the header never reaches a provider.
- **OpenRouter's cache:** Codex's `prompt_cache_key` keeps a thread on one endpoint while its cache is warm.

The breakpoint the router adds to Claude requests:

```json
{ "cache_control": { "type": "ephemeral" } }
```

#### Effort changes

A new top-level effort restarts Claude's cache. So when Codex changes the effort in the middle of a thread, the router keeps the top-level effort the thread started with. The change goes into the conversation instead, just before the user message whose request first carried it, and later requests place it there again, so the cache holds.

- **What carries the change:** On Anthropic's API, an effort-only system message, sent with the `mid-conversation-output-config-2026-07-01` beta. On OpenRouter, a `configuration_update` item.
- **Models that take a change in the conversation:** On Anthropic's API, Claude Fable 5.2 and 5.1, Mythos 5.2 and 5.1, Opus 5.6, 5.5 and 5, Sonnet 5.6 and 5.5, and Haiku 5.5. OpenRouter lists only Claude Fable 5.2 and 5.1 and Opus 5, so there a change on Opus 5.6 or Sonnet 5.6 still restarts the cache. Other models get the current effort at the top level.
- **Requests sent without one:** A thread whose effort never changed, a request without a session ID, and a declared thinking budget. On Anthropic's API, so does a move between `none`, `minimal`, and `low`, which Claude runs alike, except where `none` turns thinking off.
- **Thinking off:** On Anthropic's API, `none` on Claude Sonnet 5.5 sends `thinking: {"type": "between_tools"}` at effort `low`: Claude does not think before answering, and the short notes it writes between tool calls still come back. Other Claude models, Sonnet 5.6 included, OpenRouter's copy, and a declared thinking budget keep thinking on; `/health` lists the models under `thinkingOff`.
- **After thinking was off:** The thread sets each later effort at the top level, so each move restarts the cache once.

The router records each thread's starting effort and its changes in `unified-router/claude-efforts.json`, for 30 days after the thread's last request:

- **What a record holds:** Each effort, at the count of the thread's user messages, with a SHA-256 fingerprint of the user messages up to it, not their text. Only Codex's effort names are recorded. Spawned agents share their parent's session ID but keep their own records.
- **When a change goes in again:** Only while the history holds the same messages. A request that resends an older part of the thread leaves the later changes in place.
- **After a rewind:** The changes recorded before the replaced messages stay. A different current effort goes in before its new message, so the cached prefix holds.
- **When a thread starts again:** When even the first recorded message no longer matches, as after compaction, or past 64 changes. The current effort then goes to the top level, as it does in a retry with trimmed history.

#### On Anthropic's API

The translation keeps each request a prefix of the next, which keeps Claude's cache and signed thinking valid:

- **System prompt:** Codex's opening developer messages join it; a later developer message becomes a system message just before Claude's next turn.
- **Turns:** Each step's thinking, text, and calls form one assistant turn, with their results in the next user turn.
- **Thinking:** Claude's thinking blocks, signatures included, travel in the reasoning items' `encrypted_content`, which Codex sends back.
- **Changed conversations:** Anthropic is asked to drop, rather than reject, a thinking block whose conversation changed, such as after compaction; `anthropic.thinking_dropped` counts them.
- **Thinking on OpenRouter:** OpenRouter returns the signature in a field Codex does not keep, so on that route earlier thinking may not reach Claude.
- **Tool names:** Grouped tools such as `multi_agent_v1.spawn_agent` reach Claude as `multi_agent_v1__spawn_agent` and return under their own names.
- **Tool choice:** The entries declare parallel tool calls. Claude models from 5.5 reject a forced tool choice, so `required` asks without forcing.
- **Web search:** Not offered without an OpenRouter key; see [Web search](#web-search).
- **Rejected steps:** A request over the context window ends with `context_length_exceeded`, so Codex compacts; another 400 gets one retry without Claude's thinking and with a long history trimmed, then a `[router diagnostic]`.
- **Usage:** Claude's thinking tokens, part of `output_tokens`, arrive as `output_tokens_details.reasoning_tokens` when Anthropic reports them.

---

### OpenAI's two routes

With `OPENAI_API_KEY` set, programs other than Codex reach OpenAI's models on OpenAI's own Responses API: a request for `openrouter/openai/<model ID>` goes there as `<model ID>`, with the key in place of the caller's authorization. Codex's own requests stay on OpenRouter, since Codex has its own OpenAI sign-in. Without the key, every OpenAI request runs on OpenRouter.

Add the key to `~/.codex/unified-router/openrouter.env`:

```sh
OPENAI_API_KEY=<OpenAI API key>
```

| Situation                                                                             | An OpenAI model runs on                                                                                                                                                |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A new thread from another program                                                     | OpenAI's API with `OPENAI_API_KEY`, otherwise OpenRouter                                                                                                               |
| A request from Codex, which sends an `originator` header                              | OpenRouter                                                                                                                                                             |
| A request that pins OpenRouter endpoints or sends OpenRouter's `provider` preferences | OpenRouter                                                                                                                                                             |
| A thread that already ran                                                             | The same route; adding the key does not move a thread off OpenRouter                                                                                                   |
| A request from Codex, a pin or `provider` in a thread on OpenAI's API                 | OpenRouter, for that thread from then on                                                                                                                               |
| OpenAI refuses the key, the credits, or the model                                     | OpenRouter, for that thread from then on, and for the next hour, or until the router restarts, for every such request, or only that model's when the model was refused |
| OpenAI rate-limits                                                                    | OpenAI's API; the 429 passes through with its `retry-after`                                                                                                            |

The request is already in OpenAI's format, so little changes on the way:

- **Why threads stay put:** Prompt caches and OpenAI's encrypted reasoning belong to the route that made them. Each session's route, without content, stays in `unified-router/openai-routes.json` for 30 days after its last request.
- **The request:** It goes as sent, apart from what native models also lose: Claude's thinking and plaintext reasoning. `store` is `false` unless the caller sets it, so OpenAI keeps no stored response, and OpenAI's own `web_search` tool runs there, at OpenAI's price.
- **Prompt caching:** OpenAI caches each prompt by itself, and GPT-5.6 and later bill that write at 1.25 times the input price, read back or not. A long thread earns it back; a one-shot call does not.
- **Turning it off:** With `X-Codex-Router-Prompt-Cache: none`, the router sends `prompt_cache_options` with `mode` set to `explicit`, and removes the caller's own breakpoints, on both routes. OpenAI's and OpenRouter's guides say such a request neither reads nor writes the cache.
- **Where that header does nothing:** On models before GPT-5.6, which write for free, and on the native Codex backend. `instructions` places Claude's breakpoint only.
- **Fallback:** A refusal no retry fixes sends the same request to OpenRouter, and `openai.refused` logs it. With `X-Codex-Router-Fallback: none`, or without an OpenRouter key, it ends in HTTP 502 with `error.code` `openai_refused` instead; other errors pass through as OpenAI sent them.
- **Cost:** OpenAI's API names no cost, so the router adds `usage.cost`, in US dollars, to a streamed response's final event, as OpenRouter's responses carry. It prices cached input, cache writes, web searches, and the higher rates for long prompts. A response gets no cost when it is not streamed, ran on another service tier, used another hosted tool, or the list lacks its model.
- **Where the prices come from:** OpenRouter lists OpenAI's models at OpenAI's own prices, and the router reads that public list, without a key, once a day. The first use waits up to 15 seconds for it; a later refresh runs while the held prices keep answering.
- **Training:** OpenAI does not train on API inputs unless the organization opts in to sharing them. A session that uses an OpenAI model counts as an OpenAI session on either route, and the deny data policy adds nothing on OpenAI's API.
- **Codex's header:** The `originator` header is Codex's own declaration, so it keeps Codex off the key by default; it does not stop a program that leaves it out.

---

### Web search

Native OpenAI models keep Codex's hosted search, and requests on OpenAI's API run OpenAI's own `web_search`. For models on OpenRouter and for Claude, on either route, the router runs search itself through OpenRouter, so it needs the OpenRouter key; a search costs about one to two cents, depending on the model.

How a search runs, from the call to later turns:

- **Why the router runs it:** OpenRouter's own search returns results only as citations, which models do not treat as their own results in later turns, and for some models it fails the step.
- **The call:** Codex's hosted tool becomes a `web_search` function. Each call runs through OpenRouter's web plugin on the selected model with the Exa engine, five results whose excerpts share 10,000 characters, and Codex sees a native `web_search_call` item.
- **Limit:** At most eight searches per step. A call past them runs no search; its result tells the model to answer from what it found. If the model asks again with no other call pending, the step ends with a `[router diagnostic]`; beside another call, the search gets the notice again and Codex runs its call.
- **The answer:** When the model has no other call pending, the router continues the same response with the results; otherwise Codex runs its calls first, and the next request carries the search.
- **Later turns:** Requests from the same session carry each search back as a function call with its output, round by round as the model made them. So the model sees what it found, and an earlier search reads the same each time.
- **Storage:** `unified-router/web-search-results.json`, up to 1,000 searches, for 30 days after the session last sends them; a request without a session ID gets its results within the response, and none are kept.
- **A refused continuation:** Ends as a first request would: Codex compacts after `context_length_exceeded`, retries after a rate limit or server error (`response.failed` with `rate_limit_exceeded` or `server_error`), and retries on OpenRouter after an Anthropic refusal no retry fixes. Other refusals, or a continuation that breaks off or answers nothing (no call and no message with text), end with a `[router diagnostic]`.

---

### Provider isolation

OpenAI models, Claude models, and Ultra Spark never share a tracked Codex session with the training tier; they may share one with each other. The training tier is the models an operator lists in `CODEX_ROUTER_TRAINING_MODELS`: none by default, since Meta retired its Contributor models, which trained on inputs. Anthropic's terms bar using Claude's output to train competing models, so Claude is kept from the training tier as OpenAI is.

Once a tracked session uses one side, the router refuses the other:

> [!IMPORTANT]
> A refused request gets HTTP 409 (`provider_isolation`) and a message to start a new thread; nothing is sent upstream.

| A session that has used                         | Cannot use                                      |
| ----------------------------------------------- | ----------------------------------------------- |
| An OpenAI model, a Claude model, or Ultra Spark | A training-tier model                           |
| A training-tier model                           | An OpenAI model, a Claude model, or Ultra Spark |

The rule covers models on either route, and whole agent trees:

- **OpenAI:** Counts on either route, `openrouter/openai/…` slugs included.
- **Claude:** Counts on either route, `openrouter/anthropic/…` slugs included.
- **Ultra Spark:** Both modes, Ultra Spark and Ultra Spark Ember, count with OpenAI and Claude, and their leads' requests stay off collecting endpoints even without a session ID.
- **The deny data policy:** A request with `X-Codex-Router-Data-Policy: deny` counts with them too, with or without a session ID; see Routing policy.
- **Spawned agents:** Share their parent's session, so the rule covers whole agent trees: a training-tier worker spawned by an OpenAI thread is refused.
- **Ultra Spark's workers:** A lead pins spawned threads to its worker model: `ultra-spark/` to `openrouter/meta/muse-ember-1.1`, and `ultra-spark-private/` to `openrouter/meta/muse-spark-1.3`. Another worker model gets HTTP 409 before forwarding: `provider_isolation` when isolation already refuses it, as for a training-tier worker, and `subagent_model_mismatch` otherwise. The pin follows the main thread's model: switching it off Ultra Spark lifts the pin, and switching back sets it again.
- **DeepSeek and other OpenRouter models:** Work with either side. After an OpenAI or Claude model or Ultra Spark, a session's OpenRouter requests, the router's own searches included, carry `provider.data_collection: "deny"`. They reach only the endpoints OpenRouter's own records count as not collecting data, whatever the router's list says; today that leaves out DeepSeek's own endpoint.
- **Collecting and training:** The endpoints the deny leaves out are those that may store prompts and train on them. OpenRouter keeps that record to its best knowledge, not as a guarantee.
- **No such endpoint:** Codex receives a `[router diagnostic]` instead of OpenRouter's HTTP 404: allow such an endpoint in your OpenRouter settings, or start a new thread. A new thread does not help when your guardrails block the model itself, and the diagnostic then says that instead. `request.forwarded` logs `dataCollection`.
- **Records:** Each session's side, without content, in `unified-router/session-sides.json` for 30 days after its last request, so the rule survives restarts.
- **Records that never expire:** Those of `private` sessions, so their threads stay off the training tier however long they sit idle. A session becomes `private` when it uses Ultra Spark, or when a request in it asks for the deny data policy on a model with no side of its own, such as DeepSeek.
- **Records that cannot be read:** Any session without a record may then have been protected, so it counts as protected: its OpenRouter requests carry the deny, and a training-tier model gets HTTP 409 (`isolation_unknown`). `/health` says `lost` until the file is restored or removed and the router restarted.
- **Opt-out:** None; `CODEX_ROUTER_TRAINING_MODELS` can only add models to the training tier, and never moves an OpenAI or Claude model or Ultra Spark into it.

The rule follows session IDs, not content, so three cases start a new record:

- **Forked sessions:** `codex fork` copies a thread's history into a new session, which starts without a side, so its OpenRouter requests no longer carry the deny. Fork a thread that used OpenAI, Claude or Ultra Spark models only onto an Ultra Spark lead, whose requests always carry it, or start a new thread. An endpoint order in `CODEX_ROUTER_PROVIDER_ORDER` is not enough, since it keeps fallbacks.
- **Sessions from before this router version:** Their first request after the upgrade decides their side. A thread whose Ultra Spark lead had Contributor workers keeps its training-tier record, so continuing it on Ultra Spark Ember gets HTTP 409; start a new thread.
- **Requests without a session ID:** Such as from clients other than Codex: not tracked.

---

### Routing policy

The router always forwards the model you selected and never substitutes another, structured output included. Callers other than Codex steer the rest with request headers, which never reach a provider.

| Structured output for                          | What the router sends                                                                                                                                   |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DeepSeek, with a `json_schema` response format | JSON mode, with the schema as the final developer instruction, so the history keeps its cache hits; `request.forwarded` logs `structuredOutputAdapted`. |
| Every other model                              | The schema as sent.                                                                                                                                     |

DeepSeek's replies follow the schema, but the provider does not enforce it. The instruction asks for the object at the top level and leaves out the format's name, which DeepSeek took as a key to wrap some answers in.

On Anthropic's API, Claude 5.6 can fail to match a schema. The response then ends in `response.failed` with `schema_enforcement_failed`: discard what arrived, and send the request again.

The headers a caller can send. An unknown or invalid value gets HTTP 400, or 401 for the token:

| Header                           | Values                                                                                    | Effect                                                                                                                          |
| -------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `X-Codex-Router-Token`           | The local token                                                                           | Required on every request except `GET /health`.                                                                                 |
| `X-Codex-Routing-Policy`         | `preserve-model-v1`                                                                       | Matches the default; sent by the OpenRouter-only profile.                                                                       |
| `X-Codex-Router-Prompt-Cache`    | `instructions`, `none`                                                                    | Places Claude's cache breakpoint; `none` also turns caching off for OpenAI's models. See Claude's and OpenAI's two routes.      |
| `X-Codex-Router-Revision`        | A SHA-256 from `/health`                                                                  | Holds the router's revision, as described under Router capabilities.                                                            |
| `X-Codex-Router-Data-Policy`     | `deny`                                                                                    | Keeps the request off the training tier, and off endpoints that collect data.                                                   |
| `X-Codex-Router-Endpoints`       | Up to 16 OpenRouter endpoint tags, separated by commas, such as `deepinfra/fp8,fireworks` | Sends OpenRouter requests to those endpoints in that order, with no fallbacks.                                                  |
| `X-Codex-Router-Fallback`        | `none`                                                                                    | Keeps an `anthropic/` request on Anthropic's API, and an `openrouter/openai/` one on OpenAI's API while the router has its key. |
| `X-Codex-Router-Thinking-Budget` | Tokens, from 1,024 to below the request's `max_tokens`                                    | Makes Claude think on every response, within that budget.                                                                       |
| `X-Codex-Router-Report`          | `provider`                                                                                | Names the provider and the route in a streamed response's final event.                                                          |

An effect is one of three kinds. The router enforces the token, the revision, `X-Codex-Router-Fallback`, and the training-tier half of the data policy. It can only request the rest from a provider: endpoints that do not collect data, pinned endpoints, a thinking budget and a cache breakpoint. The report repeats what a provider or OpenRouter says.

What five of them do in full:

- **Data policy:** A training-tier model gets HTTP 409 (`data_policy`). OpenRouter requests, searches included, go only to endpoints that do not collect data, in the router's endpoint order when the request has no `provider` field. On a model with no side of its own, it makes the session `private`; an OpenAI or Claude model keeps its own side.
- **Endpoints:** The pins take the place of the router's endpoint order, and hold for the router's own searches too. On Anthropic's API, only the searches use them. A request that also sets `provider.order` gets HTTP 400.
- **Fallback:** Holds after a refusal and in the hour after one. Without an OpenAI key, it changes nothing for an `openrouter/openai/` request, which runs on OpenRouter. The router's searches still run through OpenRouter.
- **Refusals under `none`:** A refusal no retry fixes gets HTTP 502, with `error.code` `anthropic_refused` or `openai_refused` and the cause in `error.reason`; without an Anthropic key, the reason is `no_api_key`. On the step after a router search, it ends in `response.failed` with `anthropic_refused` instead. A session already on OpenRouter gets HTTP 409 (`route`).
- **Thinking budget:** On an `anthropic/` model, sends `thinking: {"type": "enabled", "budget_tokens": N}` in place of adaptive thinking and `reasoning.effort`, and implies `X-Codex-Router-Fallback: none`. The request's `max_tokens` is its `max_output_tokens` up to 128,000, or 64,000 when unset. Any other model gets HTTP 400.
- **Models that take a budget:** Only those that still accept one, such as Claude Sonnet 4.6, Opus 4.6 and Haiku 4.5. Later ones answer 400, which ends in a `[router diagnostic]`.
- **Report:** `provider` is `Anthropic` or `OpenAI` on those routes, and `unknown` on OpenRouter, which records the provider only some seconds after the stream ends. `route` names the upstream the request went to: `anthropic`, `openrouter`, `openai` (Codex's backend) or `openai-api` (OpenAI's API).
- **More in a report:** On `anthropic`, `thinking` says how Claude was asked to think: `adaptive`, `off` or `budget`. A request pinned to one endpoint also gets `endpoint`, its tag, when an upstream produced the final event.
- **Reports on the router's own events:** A final event the router writes after its search, a `[router diagnostic]` included, carries `provider` `unknown` beside `route`. A diagnostic it answers with before any upstream streams, such as after a rejected step, carries neither.

`GET /v1/generations/<id>`, with the router token, names the provider later, for the final response's `id` of a call made with the report in the last day. It answers `{"id", "status", "provider"}`, or HTTP 404 for a generation the router no longer holds:

| `status`   | Meaning                                            |
| ---------- | -------------------------------------------------- |
| `resolved` | `provider` is the provider's name.                 |
| `pending`  | OpenRouter has no record yet.                      |
| `unknown`  | OpenRouter still had no record after half an hour. |

The router asks OpenRouter only then, with its own key, at most once every few seconds per generation. It keeps only the ID, the provider and a time, in memory: the last 50,000 generations, for a day.

A one-shot client that shares its instructions across calls, and must keep its inputs off endpoints that train, sends:

```http
X-Codex-Router-Prompt-Cache: instructions
X-Codex-Router-Data-Policy: deny
```

---

### Router capabilities

`GET /health` (also `/v1/health`) reports the running router's capabilities, whether its OpenRouter, Anthropic and OpenAI API keys are set (`openrouter`, `anthropic`, `openaiApi`), and `revision`, a SHA-256 over its source files. Clients can check compatibility and spot outdated installed copies without an inference request.

```sh
curl -s http://127.0.0.1:18766/health
```

| Field                                      | Meaning                                                                                                                                                                                                                                                               |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `capabilities.routingPolicies`             | Supported routing policies (`preserve-model-v1`).                                                                                                                                                                                                                     |
| `capabilities.openrouterRejectionRecovery` | The bounded OpenRouter 400 recovery contract (`completed-diagnostic-v1`).                                                                                                                                                                                             |
| `capabilities.providerIsolation`           | The [provider isolation](#provider-isolation) rule (`session-v3`: `session-v2` added Claude to the protected side, and `session-v3` sends OpenRouter requests in protected sessions only to endpoints that do not collect data).                                      |
| `isolationRecords`                         | Whether the records behind that rule hold: `ok`; `unsaved`, when the last write failed, so a restart would forget the newest; or `lost`, when they could not be read.                                                                                                 |
| `capabilities.dataPolicies`                | Values of `X-Codex-Router-Data-Policy` (`deny`).                                                                                                                                                                                                                      |
| `capabilities.endpointPins`                | Support for `X-Codex-Router-Endpoints`.                                                                                                                                                                                                                               |
| `capabilities.fallbackPolicies`            | Values of `X-Codex-Router-Fallback` (`none`).                                                                                                                                                                                                                         |
| `capabilities.thinkingBudgets`             | Support for `X-Codex-Router-Thinking-Budget`.                                                                                                                                                                                                                         |
| `capabilities.thinkingOff`                 | The `reasoning.effort` that turns Claude's thinking off on Anthropic's API (`none`), and the `models` it does so for (`anthropic/claude-sonnet-5-5`).                                                                                                                 |
| `capabilities.reports`                     | Values of `X-Codex-Router-Report` (`provider`).                                                                                                                                                                                                                       |
| `capabilities.generationLookup`            | Support for `GET /v1/generations/<id>`.                                                                                                                                                                                                                               |
| `capabilities.promptCacheModes`            | Values of `X-Codex-Router-Prompt-Cache` (`instructions`, `none`), which places Claude's cache breakpoint or, with `none`, turns OpenAI's caching off.                                                                                                                 |
| `capabilities.revisionPrecondition`        | Support for the `X-Codex-Router-Revision` header below.                                                                                                                                                                                                               |
| `capabilities.trainingDeclarations`        | Values of `training` in `GET /v1/models`, below (`declared-training`, `endpoint`, `provider-terms`, `unknown`).                                                                                                                                                       |
| `capabilities.modelTraining`               | The meaning of those values (`training-v1`). A later version may change what a value means; a new value alone does not.                                                                                                                                               |
| `capabilities.evidenceModes`               | Modes of `POST /v1/evidence`, the [evidence gate](evidence.md) (`check`, `judge`, `records`, `point`).                                                                                                                                                                |
| `revision`                                 | SHA-256 over the running router's entry file and the modules beside it.                                                                                                                                                                                               |
| `pid`                                      | The router's process ID, self-reported. The installer and the verifier accept it only from the service's process or one that process started, such as the real node under a version manager's shim. This catches a stray copy of the router, not a process that lies. |

These fields do not attest upstream model identity, account access, or the whole runtime configuration. To hold a revision across requests, a client can send:

```http
X-Codex-Router-Revision: <lowercase-sha256-from-health>
```

| Header               | Result                                                                |
| -------------------- | --------------------------------------------------------------------- |
| Malformed digest     | HTTP 400, after local authentication                                  |
| A different revision | HTTP 409 (`router_revision_mismatch`), before contacting any upstream |
| Matching, or absent  | Routing unchanged; the header is never forwarded                      |

- **Check the capability first:** older routers may ignore the header.
- **Scope:** the precondition detects a changed source, not a restart of identical code or a service configuration change.

`GET /v1/models`, with the router token, lists the catalog's models as `{"id", "object": "model", "training"}`. `training` is a string, never a boolean: what the router itself declares about the model's training, for the weakest route a request for it can take, also without a session ID. A client treats a value it does not know as `unknown` and fails closed.

| `training`          | Meaning                                                                                                                                                          | Models                                                                                                                                                                                       |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `declared-training` | The router counts it as training-tier.                                                                                                                           | Each `CODEX_ROUTER_TRAINING_MODELS` entry other than an OpenAI or Claude model or Ultra Spark; none in the shipped catalog                                                                   |
| `endpoint`          | OpenRouter picks the endpoint, and the router does not restrict it to endpoints that do not collect data; `X-Codex-Router-Report` names the provider afterwards. | DeepSeek, Muse Spark 1.3, Muse Ember 1.1, other OpenRouter models, Claude through OpenRouter, and `anthropic/` models whenever an OpenRouter key is set, since a refusal can move them there |
| `provider-terms`    | One provider, or endpoints restricted to those that do not collect data, so that provider's terms decide.                                                        | Native OpenAI models, both Ultra Spark modes, and `anthropic/` models without an OpenRouter key                                                                                              |
| `unknown`           | A route the router does not classify.                                                                                                                            | None in the shipped catalog                                                                                                                                                                  |

The listing follows the router's configuration: its training-tier list and its keys. Headers only make a request stricter: `X-Codex-Router-Data-Policy: deny` restricts OpenRouter requests to endpoints that do not collect data, and `X-Codex-Router-Fallback: none` keeps Claude on Anthropic's API, and OpenAI's models on OpenAI's API while the router has its key.

---

### Credentials and logging

The router binds only to `127.0.0.1`, and Codex's ChatGPT credentials go only to Codex's own backend, never to OpenRouter, Anthropic or OpenAI's API. Logs never include request or response bodies, authorization headers, or API keys; see [Structured logs](operations.md#structured-logs).

| Requests to                                                         | Endpoint                                          | Credential                 |
| ------------------------------------------------------------------- | ------------------------------------------------- | -------------------------- |
| Native OpenAI models                                                | `https://chatgpt.com/backend-api/codex/responses` | Codex's own authentication |
| OpenRouter                                                          | `https://openrouter.ai/api/v1/responses`          | The OpenRouter key         |
| Claude on Anthropic's API                                           | `https://api.anthropic.com/v1/messages`           | The Anthropic key          |
| OpenAI's models on OpenAI's API                                     | `https://api.openai.com/v1/responses`             | The OpenAI API key         |
| OpenRouter's price list, for those responses' cost                  | `https://openrouter.ai/api/v1/models`             | None                       |
| OpenRouter's record of a generation, for `GET /v1/generations/<id>` | `https://openrouter.ai/api/v1/generation`         | The OpenRouter key         |

The keys and the token stay in private files:

- **Storage:** The OpenRouter key, the optional Anthropic and OpenAI API keys, and the local token live in `unified-router/openrouter.env` under your Codex home, outside this repository. The name predates the Anthropic route and stays for existing installs; each key goes only to its own provider's host.
- **Unix:** Credential-bearing files, the OpenRouter-only profile included, get mode `600` in a private router directory.
- **Windows:** The installer replaces inherited and explicit access rules with a current-user-only list before writing or reusing credentials.
- **Backups:** Backups and temporary installation directories are private too.

> [!NOTE]
> These permissions do not isolate the files from software running as your own user or an administrator.

Requests are checked before anything is forwarded:

- **Local token:** Codex sends it through its provider `http_headers` setting, and the router removes it before forwarding. Model requests and model listings need it; the health endpoint does not.
- **Origin and headers:** The router rejects browser origins, unexpected Host headers, non-JSON model requests, and model names over 256 characters; per-provider header allowlists keep unrelated credentials from being forwarded.
- **Size:** Request bodies are limited to 64 MiB; a larger one ends with `context_length_exceeded`, so Codex compacts the thread. The evidence gate takes up to 4 MiB. This is a local single-user service, not a shared network gateway.

The verifier checks the installation against this repository:

- **Configuration:** Both configurations against the stored token, their managed settings, and private ownership and permissions.
- **Router:** The installed router and every module beside it must match this repository, and reinstalling removes modules it no longer has. Readiness requires the current capabilities, including `providerIsolation: "session-v3"`, and the installed source's SHA-256, so a reachable older router does not pass, and the process answering must be the service's own or one it started; health redirects are rejected.
