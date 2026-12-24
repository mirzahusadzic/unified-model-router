# Test posture

What CI proves on every push, what it cannot prove, and which manual checks a release needs. The suite runs offline against synthetic upstreams with no credentials; anything touching real services, provider accounts, or a live Codex thread needs the checks in [Live compatibility](#live-compatibility).

- [Contract coverage](#contract-coverage): the caller-facing behavior every change must preserve
- [JavaScript coverage](#javascript-coverage): the built-in coverage and its 100% floor
- [Environment matrix](#environment-matrix): which platforms and Node versions CI runs
- [Live compatibility](#live-compatibility): the manual and release checks CI cannot do
- [Test inventory](#test-inventory): what each suite covers

---

### Contract coverage

Other programs rely on the request headers and their values, the `/health` capability keys, `GET /v1/generations/<id>`, `GET /v1/prices`, and each catalog entry's `training` value. Keys and values are added, never renamed or removed, and the suites below fail if any of them change.

| Contract                                                                                                    | Guarded by                                                                                                                |
| ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Request headers and values (`X-Codex-Router-*`, `X-Codex-Routing-Policy`) and the upstream header allowlist | `tests/unified-router.test.mjs`; `tests/caller-contract.test.mjs` holds the tests of the first instructions to their text |
| Ultra Spark lead and spawned-worker model tiers                                                             | `tests/unified-router.test.mjs`, `tests/router-unit-coverage.test.mjs`                                                    |
| `/health` capability keys, the served-by report, and `GET /v1/generations/<id>`                             | `tests/unified-router.test.mjs`, `tests/verify-health.test.mjs`                                                           |
| `POST /v1/decisions`: its models, its one call, and the replies it passes on                                | `tests/decisions.test.mjs`, `tests/unified-router.test.mjs`                                                               |
| `POST /v1/evidence`: its modes, replies and refusals                                                        | `tests/evidence.test.mjs`                                                                                                 |
| [The API page](api.md) names every header, `/health` key, gate reply key and error code                     | `tests/caller-contract.test.mjs`, `tests/unified-router.test.mjs`, `tests/evidence.test.mjs`                              |
| Catalog entries and their rendered prompts                                                                  | `tests/catalog.test.mjs`                                                                                                  |
| Each model's `training` value in `GET /v1/models`                                                           | `tests/unified-router.test.mjs`, `tests/router-unit-coverage.test.mjs`                                                    |
| `GET /v1/prices`: its fields, its units and its words for what is not known                                 | `tests/model-prices.test.mjs`                                                                                             |
| Installer help text and setting validation, matching the [installer settings](setup.md#installer-settings)  | `tests/install.test.mjs`                                                                                                  |
| Unix and Windows installer/verifier parity                                                                  | `tests/installer-parity.test.mjs`                                                                                         |

---

### JavaScript coverage

Node 22 and 24 legs run the suite once with the test runner's built-in coverage over exactly the files the installer ships; Node 20 runs plain `node --test`. Ubuntu and macOS enforce 100% line, branch, and function thresholds on Node 22 and 24. Windows reports coverage without thresholds because its host-specific branches differ.

Close a gap with a focused regression test, never by narrowing the includes. The canonical Ubuntu Node 24 leg also checks LCOV and fails if any `install.mjs`, `router/*.mjs`, or `scripts/*.mjs` file is absent, so an unloaded file cannot disappear from the denominator.

Each coverage leg runs one such invocation, so tests execute once, not once per report; Windows leaves the thresholds out:

```sh
node --test --experimental-test-coverage \
  --test-coverage-include='router/**/*.mjs' \
  --test-coverage-include='scripts/**/*.mjs' \
  --test-coverage-include='install.mjs' \
  --test-coverage-lines=100 \
  --test-coverage-branches=100 \
  --test-coverage-functions=100
```

> [!NOTE]
> The coverage legs resolve the latest Node 22 and 24 minors, which the include and threshold flags require.

---

### Environment matrix

[CI](../.github/workflows/ci.yml) runs on pushes, pull requests, and manual dispatch. JavaScript syntax, catalog JSON validation, and the shell checks ride along on every leg. The Ubuntu Node 24 leg also checks the formatting of the code and the docs.

| OS      | Node 20             | Node 22                       | Node 24                                               |
| ------- | ------------------- | ----------------------------- | ----------------------------------------------------- |
| Ubuntu  | Plain `node --test` | Coverage with 100% thresholds | Coverage with 100% thresholds (canonical)             |
| macOS   | Plain `node --test` | Coverage with 100% thresholds | Coverage with 100% thresholds                         |
| Windows | Plain `node --test` | Coverage, no thresholds       | Coverage, no thresholds, plus the access-control step |

`tests/prompt-budget.test.mjs` also needs the tested Codex CLI and skips without it. A separate [compatibility workflow](../.github/workflows/compatibility.yml) installs that CLI on macOS and runs both the prompt-budget suite and a smaller request probe. `tests/service-pids.test.mjs` runs with fake service managers, and the installer suite runs `platform/unix/install.sh` on macOS and Linux and `platform/windows/install.ps1` on Windows.

---

### Live compatibility

CI proves the router against synthetic upstreams; it never contacts real provider accounts. The compatibility workflow adds repeatable Codex-version capture, same-provider resume, provider-switch refusal, scratch installation, and ephemeral-router health; its manual multi-version comparison fails on request-shape drift. Run these checks by hand before any release that changes routing, installation, or the tested Codex version:

- **Services:** the scratch lifecycle installs with `--no-service`, starts the installed router on an ephemeral port, and verifies its own process. Separately, install and verify on each OS you ship with `node install.mjs` followed by `node install.mjs --verify`, and confirm the real service owns the process answering health.
- **Providers:** smoke each upstream family with a small prompt on a non-training model: native OpenAI, OpenRouter, Claude on Anthropic's API with `ANTHROPIC_API_KEY`, and Claude on OpenRouter without it. OpenAI's models on OpenAI's API need `OPENAI_API_KEY`, and curl rather than Codex. Confirm the served-by report, usage accounting, refusals, and recovery.
- **Evidence gate:** run a small frame under `records` and `judge` on each route the change touches, and with a decision model where the change touches those, and compare the two categories.
- **Codex upgrades:** follow the [upgrade checklist](../AGENTS.md#upgrade-codex) for the new CLI: changed headers, request fields, and daemon commands, the bundled-model comparison, and the capture and resume comparisons. Review every `prompt-budget` expectation change before updating it. Then run the full suite, the installer, and `node install.mjs --verify`.
- **Rollback:** tag the verified commit `codex-<version>` as the fallback, and roll back through it as described in [Rollback](operations.md#rollback). Installer backups cover configuration and catalog, not the router code or `openrouter.env`, so copy those before upgrading if you may want them back.

> [!WARNING]
> Live checks use small prompts on non-training models only. Logs and commits never carry credentials, router tokens, session files, or request and response bodies.

---

### Test inventory

The inventory below is the full `node --test` suite; keep it in step with the `tests/` directory when adding a suite.

| Test file                                                        | Covers                                                                                                                                                                                                                                                                                                          | Platforms                     |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `tests/unified-router.test.mjs`                                  | Routing, request shaping and history repair, OpenRouter recovery, every refusal by route, provider isolation, header allowlists, streaming, web search, Claude's Messages translation, OpenAI's API route, and logs.                                                                                            | All                           |
| `tests/credentials.test.mjs`                                     | Credential files and configuration merging: tokens, managed apps, analytics, and agent settings, and TOML strings and comments.                                                                                                                                                                                 | All                           |
| `tests/catalog.test.mjs`                                         | Every entry's schema and limits, rendered prompts, Codex-only tool mentions, prompt suffixes, catalog-build validation, and `verify-catalog.mjs`.                                                                                                                                                               | All                           |
| `tests/installer-parity.test.mjs`                                | Shared flags, environment settings, backups, helper calls, verifier checks, user-visible text, and explicit platform-only differences.                                                                                                                                                                          | All                           |
| `tests/native-models.test.mjs`                                   | ChatGPT plan detection and hiding native models.                                                                                                                                                                                                                                                                | All                           |
| `tests/install.test.mjs`                                         | End-to-end installs without a service, through `install.mjs` and the platform's own installer: collision guards, key sources, setting validation, the closing summary, the help text and argument errors, the daemon restart and pin step, and that the Unix scripts need no `jq`.                              | All, per-platform installer   |
| `tests/log-level.test.mjs`                                       | Router startup: log levels, endpoint preferences, corrupt state files, and a taken or invalid port.                                                                                                                                                                                                             | All                           |
| `tests/verify-health.test.mjs`                                   | The health verifier's capability, revision, redirect, and service-process checks.                                                                                                                                                                                                                               | All                           |
| `tests/session-retention.test.mjs`                               | Training sides and Claude routes expiring 30 days after their last request while the router keeps running, protected sides that never expire, and Ultra Spark worker pins across restarts.                                                                                                                      | All                           |
| `tests/isolation-records.test.mjs`                               | A start beside unreadable isolation records: sessions without a record stay protected, and the loss is saved and shown in `/health`.                                                                                                                                                                            | All                           |
| `tests/caller-contract.test.mjs`                                 | That the tests of the callers' instructions, as they stood at commit `3f57e3d`, were not edited but for their formatting, and that the API page names every header, error code and diagnostic.                                                                                                                  | All                           |
| `tests/decisions.test.mjs`                                       | One call to a decision model at its address: what goes on to OpenRouter and what comes back to the byte, the models, the data rule, endpoints, refusals, failed calls, hanging up, and its log.                                                                                                                 | All                           |
| `tests/evidence.test.mjs`                                        | The evidence gate at its address: what it refuses, its calls and their queue, the calls it skips, limits, failed calls, hanging up, what `judge` holds back, decision models, what `point` names, and its log.                                                                                                  | All                           |
| `tests/evidence-frame.test.mjs`, `tests/evidence-rules.test.mjs` | The gate's format, trials and rules against the answer key in [`tests/evidence-key/`](../tests/evidence-key/README.md).                                                                                                                                                                                         | All                           |
| `tests/openai-pricing.test.mjs`                                  | OpenRouter's price list, the cost of a response at its rates, and the step that adds `usage.cost`.                                                                                                                                                                                                              | All                           |
| `tests/model-prices.test.mjs`                                    | What each model costs at its address: whole numbers, long prompts, whose price it is, what stays unknown, and that the model list asks for no prices.                                                                                                                                                           | All                           |
| `tests/service-pids.test.mjs`                                    | The Unix service-process lookup and the installers' readiness wait, with fake `launchctl`, `systemctl`, and `pgrep`.                                                                                                                                                                                            | macOS, Linux                  |
| `tests/prompt-budget.test.mjs`                                   | What the installed Codex sends router models under the installer's configuration, through a local fake upstream: the tool list, request and tool-definition sizes, the features it turns on, and that apps and guardian stay off. Skips without the tested Codex CLI or reviewed expectations for the platform. | macOS (reviewed); others skip |
| `tests/router-unit-coverage.test.mjs`                            | Direct behavioral coverage for request adaptation, Claude translation and streams, config state, served-by lookups, session limits, and web-search recovery.                                                                                                                                                    | All                           |
| `tests/script-coverage.test.mjs`                                 | CLI edges and failure paths in catalog, credential, config, daemon, renderer, health, and verifier scripts.                                                                                                                                                                                                     | All                           |
| `tests/integration/codex-capture.test.mjs`                       | Loopback Codex request capture, same-provider append-only resume, provider-switch refusal, baselines, and public-version comparisons.                                                                                                                                                                           | Codex CLI                     |
| `tests/integration/service-lifecycle.test.mjs`                   | Fake supervisor lookups plus scratch install, verify, ephemeral router, and process-identity health.                                                                                                                                                                                                            | Codex CLI                     |
| `tests/integration/prompt-budget-compat.test.mjs`                | Fast macOS probe of the tested CLI's tools, request budget, apps, and guardian settings.                                                                                                                                                                                                                        | macOS compatibility workflow  |
| `platform/windows/private-path.test.ps1`                         | Current-user-only access control lists on Windows. CI runs it in a separate step.                                                                                                                                                                                                                               | Windows                       |
