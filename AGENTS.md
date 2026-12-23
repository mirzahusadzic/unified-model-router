# Repository guide

Small loopback Responses API router for local clients; Codex is the first one, set up by the installer and replayed by the tests. Prefer catalog changes and focused compatibility fixes; add no CLI commands, frameworks, or runtime dependencies. Options for other clients are opt-in request headers, never forwarded, that leave Codex's requests byte-identical. The router carries answers and never judges them, with one exception at an address of its own: the evidence gate, `POST /v1/evidence`.

---

### Map

- Docs: `README.md` (install, use), `docs/setup.md` (configuration, models, limits), `docs/routing.md` (routing, Claude's routes, web search, isolation, credentials), `docs/operations.md` (services, logs, troubleshooting, rollback), `docs/evidence.md` (the evidence gate's promise), `docs/evidence-format.md` (its request, trials, rules and replies), `CONTRIBUTING.md` (layout, scripts).
- Dev: Node.js 20+, no dependencies, no build. `node --test` runs offline, without credentials, against fake upstreams.

| Task | Source |
| --- | --- |
| Request handling, recovery flow, diagnostics, health | `router/unified-router.mjs` |
| Caller headers, choice of a request's route | `router/routing.mjs` |
| Evidence gate: its address, calls and queue | `router/evidence.mjs` |
| Evidence gate: the frame's format and its trials | `router/evidence-frame.mjs` |
| Evidence gate: the rules that judge, and when a test needs no further call | `router/evidence-rules.mjs` |
| Routes, upstream headers and transport, error bodies, usage tap | `router/upstream.mjs` |
| History normalization, request shaping per upstream, recovery payloads | `router/adapt.mjs` |
| Router-run web search, stream rewriter | `router/web-search.mjs` |
| Served-by report: final-event step, generation lookup on request | `router/served-by.mjs` |
| Cost of OpenAI API responses, from OpenRouter's price list | `router/openai-pricing.mjs` |
| What a refusal means and what the caller gets | `router/refusals.mjs` |
| Provider isolation, Claude routes, Ultra Spark worker pins | `router/sessions.mjs` |
| Router settings, keys, logging | `router/config.mjs` |
| Helpers the router's modules share, source revision | `router/common.mjs` |
| Claude on Anthropic's API: Messages translation, refusals | `router/anthropic.mjs` |
| OpenRouter models | `catalog/<vendor>/*.json`; their license notice in `REUSE.toml` |
| Shared OpenRouter prompts | `prompts/openrouter-instructions.md`, `prompts/openrouter-persistent.md` |
| Ultra Spark delegation policies | `prompts/ultra-spark-private.md` (Muse Spark 1.3 workers), `prompts/ultra-spark.md` (Muse Ember 1.1 workers, Ultra Spark Ember) |
| Catalog generation, prompt rendering | `scripts/build-catalog.mjs`, `scripts/openrouter-prompts.mjs` |
| Managed Codex settings, TOML handling | `scripts/merge-config.mjs`, `scripts/toml-lines.mjs` |
| Installation, service startup | `install.mjs` (entry), `platform/unix/install.sh`, `platform/windows/install.ps1`; the service's process lookup in `platform/*/service-pids.*` |
| Codex daemon restart and pinning | `scripts/codex-daemon.mjs` |
| Tested Codex version | `testedCodexVersion` in `install.mjs`, plus the docs' references; see [Upgrade Codex](#upgrade-codex) |

---

### Catalog

- Slugs: `openrouter/` is stripped; `deepseek/` is kept; `ultra-spark-private/` and `ultra-spark/` forward as `deepseek/` with their Ultra Spark prompts (workers on Muse Spark 1.3, or on Muse Ember 1.1); `anthropic/<model ID>` goes to Anthropic's API with `ANTHROPIC_API_KEY`, else to OpenRouter, and a session keeps its first route; `openrouter/openai/<model ID>` goes to OpenAI's API as `<model ID>` with `OPENAI_API_KEY`, except Codex's own requests (an `originator` header) and requests that pin OpenRouter endpoints or send `provider`, and a session keeps its first route there too; anything else goes to the native Codex backend and its bundled models.
- New OpenRouter entry: copy `catalog/deepseek/deepseek.json` into its vendor's folder, slug `openrouter/<upstream-model-slug>`, review context limits, effective context percentage, reasoning levels, tool support, and prompts. An entry does not prove upstream compatibility.
- After editing prompts or adding an entry: `node scripts/render-openrouter-entries.mjs`, and commit the updated entries. `router_instructions_suffix` appends one more `prompts/` file; the generated Codex catalog omits that field.
- Model context settings live in the catalog; native models keep their bundled limits.

---

### Preserve these behaviors

- Loopback only. No credentials or request and response bodies in logs or commits.
- Names: the project was Codex Unified Model Router. Installed and wire names keep the `codex` prefix and never change: `CODEX_ROUTER_*`, `X-Codex-Router-*`, `X-Codex-Routing-Policy`, the `codex-unified-router` service label and logs, `Codex Unified Router.vbs`, `unified-router/` under the Codex home, and the `unified` provider ID.
- Caller contract: other programs rely on the request headers and their values (`X-Codex-Router-*`, `X-Codex-Routing-Policy`) and on the `/health` capability keys (`routingPolicies`, `openrouterRejectionRecovery`, `providerIsolation`, `revisionPrecondition`, `promptCacheModes`, `dataPolicies`, `endpointPins`, `reports`, `generationLookup`, `fallbackPolicies`, `thinkingBudgets`, `thinkingOff`, `trainingDeclarations`, `modelTraining`, `evidenceModes`) and its `isolationRecords`, `GET /v1/generations/<id>`, the `training` value of each `GET /v1/models` entry, and the body, replies and error codes of `POST /v1/evidence`. Add keys and values; never rename or remove them. `tests/caller-contract.test.mjs` holds the instructions' first tests to their text.
- A new promise to callers says four things in its docs: whether the router enforces it, requests it from a provider or only reports it; who can keep it; how a caller learns whether it held; and what happens when the router can no longer keep it.
- Evidence gate (`docs/evidence.md` states its promise, and the code follows it): fixed rules judge, never a model, and no verdict passes with a trial open. `judge` hands over a released answer only; a held one gives one of two reasons and nothing that could give the answer away: no output tokens and no cost. A call is skipped only where no answer could change the verdict, its reason or what the last line of `records` says of the answers. What skips it compares labels and never asks which one it has, so the number of calls stays safe to show; `check` and the limits count the whole plan. `point` gives names and never an answer, and shows the model numbers, never a name or a kind; a span with a line break is refused, since its second line could carry another one's number. It asks for true or false on each line, since a list of numbers runs on past its end, and answers a call it cannot read with `null` lists and an `opening`, never an empty list. A test never repairs or repeats a call, changes model or route, reaches the training tier or Codex's backend, or logs evidence, labels or answers. Its calls wait in a queue of their own, and `/v1/responses` never passes through it.
- Auth: OpenRouter requests replace Codex authentication with the OpenRouter key, Claude requests on Anthropic's API replace it with the Anthropic API key, never a Claude sign-in token, and OpenAI requests on OpenAI's API with the OpenAI API key; native OpenAI requests keep Codex's authentication.
- History: keep messages, tool calls and results, and encrypted reasoning. Strip unsupported plaintext reasoning from OpenAI requests, `additional_tools` items from OpenRouter requests, and Claude's signed thinking from every request outside Anthropic's API. Outside OpenAI's API, untrusted context sent as a named output without a call ID becomes Codex's `<external_name>` user message.
- Messages translation is append-only, each request a prefix of the next, so Claude's cache and signed thinking stay valid. Claude's breakpoint is a top-level `cache_control` that moves with the thread; only a caller's `X-Codex-Router-Prompt-Cache` (`instructions`: end of the system prompt; `none`) replaces it, on both routes. For OpenAI models from GPT-5.6, `none` sends `prompt_cache_options` in explicit mode and removes the caller's breakpoints, on OpenAI's API and OpenRouter; earlier models' requests stay as sent.
- Pre-stream OpenRouter or Anthropic 400: at most one bounded recovery, never HTTP 400 to Codex. Context overflow: streamed `response.failed` with `context_length_exceeded`, so Codex compacts. Failed recovery: completed router diagnostic; the real rejection is logged, bodies only with capture enabled.
- Anthropic refusals no retry fixes (credits, spend limits, the key, model access) go to OpenRouter, or end in a router diagnostic without an OpenRouter key. A caller's `X-Codex-Router-Fallback: none` or `X-Codex-Router-Thinking-Budget` keeps its request on Anthropic's API instead, ending a refusal in HTTP 502 `anthropic_refused`, or after a router search in a streamed `response.failed` with that code. A refusal holds the API's other sessions on OpenRouter for an hour: every model's, or after a 403 or 404 only that model's. A 401 never reaches Codex, which would refresh its ChatGPT sign-in.
- OpenAI's API answers only callers other than Codex: a refusal no retry fixes (the key, model access, `insufficient_quota`) goes to OpenRouter, or ends in HTTP 502 `openai_refused` with `X-Codex-Router-Fallback: none` or no OpenRouter key; other errors pass through, and `store` is `false` unless the caller sets it. A streamed response gets `usage.cost` at OpenRouter's listed price for the model, or none where the list cannot price it.
- Never substitute a model, across Claude's routes included; never send Anthropic's `fallbacks`. Structured output stays on the selected model; DeepSeek, which rejects JSON schemas, gets JSON mode plus the schema as the final developer instruction: object at the top level, response format's name left out.
- Stream chunks as they arrive; cancel unfinished upstream requests on client disconnect.
- Training tier: only the models an operator lists in `CODEX_ROUTER_TRAINING_MODELS`; Meta retired the Contributor models the catalog used to carry, and a request for one gets the router's `model-retired` diagnostic, nothing forwarded. Both Ultra Sparks spawn workers with `fork_context: false`. Pin each lead's spawned threads to its worker model (`ultra-spark/` to Muse Ember 1.1, `ultra-spark-private/` to Muse Spark 1.3) while the main thread stays on that lead, and refuse another worker model.
- Isolation: OpenAI models on either route, Claude models, and both Ultra Sparks (`ultra-spark-private/` and `ultra-spark/`, side `private`) never share a session with the training tier. A request with `X-Codex-Router-Data-Policy: deny` is protected the same way, with or without a session: training-tier models get 409 `data_policy`, and a session with no side becomes `private`. After any of them, the session's OpenRouter requests, router searches included, carry `provider.data_collection: "deny"`, keeping their output off endpoints that may train, such as DeepSeek's own; Ultra Spark's lead carries the deny even without a session ID, and its `private` side never expires. When `session-sides.json` cannot be read, every session without a record counts as protected, across restarts, until someone restores or removes the file.
- Web search for OpenRouter models and Claude: Codex's hosted `web_search` becomes a router function run through OpenRouter's web plugin; Codex sees a native `web_search_call`; later requests carry the stored results as its output. Keep a step's calls ahead of their outputs, so DeepSeek sees one assistant turn. Never log the query.
- Defaults: Codex analytics and the OpenAI-hosted guardian reviewer off; no router data to third parties; the sandbox's network setting left to Codex unless `CODEX_ROUTER_SANDBOX_NETWORK=1`.
- Unix and Windows installers stay aligned, backups and preservation of unrelated configuration included.
- The Codex app-server daemon is pinned to the CLI's Codex by default, and never restarted when Codex runs the installer or restarts are turned off.

---

### Upgrade Codex

The tested version is `testedCodexVersion` in `install.mjs`. An unpinned daemon can run a newer release than the CLI: compare `codex --version` with `codex app-server daemon version`.

1. Diff `rust-v<old>..rust-v<new>` in `openai/codex` for: the `session-id` and `thread-id` headers (a main thread's ID equals its session ID), the `upstreamHeaders` allowlist, request fields, input item types, `spawn_agent`'s `fork_context`, the keys `scripts/merge-config.mjs` writes, guardian gating, and the `codex app-server daemon` `version`, `restart`, and `update --from-cli` commands with the `auto-update-version` marker `scripts/codex-daemon.mjs` checks.
2. Compare `codex debug models --bundled` from both versions, in a scratch `CODEX_HOME`. Template changes: update the catalog entries, `REUSE.toml`, and `NOTICE`.
3. In a scratch `CODEX_HOME`, point a provider at a local capture server and compare both versions' requests for a fresh OpenRouter thread and a native-to-OpenRouter switch. Replay the turns through the installed router with `codex exec -c model_provider=...`, resuming by session ID with the recording provider: `resume --last` misses other providers' sessions, and since 0.166.0 Codex refuses another provider. Pass `-m`; keep test traffic off Muse and Ultra Spark.
4. Fix incompatibilities with regression tests. Update every tested-version reference, escaped regex forms such as `0\.179\.0` included (`git grep -n 179` finds both), but keep statements about the version that introduced a behavior. With the new CLI, run `node --test` (`tests/prompt-budget.test.mjs` flags changed tools, request size, or features for router models; review each change before updating expectations), the installer, and `node install.mjs --verify`.
5. `git tag -a codex-<new>` on the verified commit; it is the fallback in `docs/operations.md`, "Return to an earlier Codex version". Move it with `git tag -f -a` when a later commit passes the same checks. Before raising the pin, `codex-<old>` must mark the last commit verified with the old version. Tags stay local until pushed.

---

### Validate and document

- Router behavior change: focused regression test in `tests/unified-router.test.mjs`, then `node --test`, which also checks the rendered prompts in catalog entries.
- Test posture: [test posture](docs/test-posture.md) maps contracts, platform checks, and live gaps. The Ubuntu and macOS legs on Node 22 and 24 enforce 100% line, branch, and function coverage over `install.mjs`, `router/*.mjs`, and `scripts/*.mjs`, and the Ubuntu Node 24 leg fails if one of those files is missing from the report; Node 20 runs plain tests.
- Code edits: `npx prettier@3.10.3 --write .`, which the Ubuntu Node 24 leg checks. `.prettierignore` keeps it to `.mjs` files, since the catalog, the answer key and the docs have layouts of their own.
- Shell edits: `bash -n` on each changed script. CI (`.github/workflows/ci.yml`) also checks JavaScript and PowerShell syntax and the model JSON.
- Docs: README brief, details in `docs/`; docs-only changes need link and fact checks, not a full test run. Shape: top-level sections are `###` headings under a `---` rule, since GitHub underlines `#` and `##`; section leads of two or three sentences at most; tables only for tabular data, run-in lists otherwise; explanation before a code block, no comments inside; at most one alert per section; each link once per page.
- Commits: a Conventional Commits subject of at most 72 characters, a blank line, then a body hard-wrapped at 72; check with `git log --format=%B origin/main..main | awk 'length > 72'`. Messages stay objective and about this project: they describe the router's change, not the programs that call it.
- Deploy only when the task includes it. Edit sources first; the running router is an installed copy under the Codex home. Installing changes live configuration and restarts the router and a running Codex daemon, interrupting active requests. Then run `node install.mjs --verify`; local health does not prove upstream model access.
