# Contributing

Thanks for helping improve the router. It is deliberately small: a local compatibility layer that fits Codex's existing model picker and thread workflow. Read [AGENTS.md](AGENTS.md) first; it lists where each kind of change belongs and the behaviors every change must preserve.

---

### Development

Node.js 20 or later is the only requirement; there are no dependencies to install and no build step. `npx` fetches the formatter when you run it.

| To                                                                     | Run                                                  |
| ---------------------------------------------------------------------- | ---------------------------------------------------- |
| Run all tests, offline and without credentials                         | `node --test`                                        |
| Format the code and the docs, as CI checks them                        | `npx prettier@3.10.3 --write .`                      |
| Check shell syntax                                                     | `for f in platform/unix/*.sh; do bash -n "$f"; done` |
| Render the catalog entries after editing `prompts/` or adding an entry | `node scripts/render-openrouter-entries.mjs`         |

The installed router is a separate copy under your Codex home directory. Run `node install.mjs` to try a change in Codex, and `node install.mjs --verify` afterward.

---

### Project layout

| Path                        | Contents                                                                                                                                                                                                                                              |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `router/unified-router.mjs` | The router's entry: the local HTTP server, request handling, the recovery flow, and diagnostics. The installers copy it as `router.mjs`, with the modules below beside it.                                                                            |
| `router/routing.mjs`        | What a caller's request headers ask, and the route a request takes: the direct APIs, OpenRouter, retired models, the data policy and the session rules.                                                                                               |
| `router/decisions.mjs`      | One plain call to a decision model at `POST /v1/decisions`: its request, the models it takes, and OpenRouter's reply as it came.                                                                                                                      |
| `router/evidence.mjs`       | The evidence gate at `POST /v1/evidence`: its request and route, its calls and their queue, and its replies.                                                                                                                                          |
| `router/evidence-frame.mjs` | The gate's format: a frame is checked, hashed, and turned into the texts a model is asked, for its trials or for pointing. It imports Node's hash alone, so another program can take it as it is, if it reads its frames with `readStrictJson` first. |
| `router/evidence-rules.mjs` | The fixed rules that say whether an answer rested on its evidence, and when a test needs no further call. It imports nothing.                                                                                                                         |
| `router/upstream.mjs`       | Routes from model slugs, retired models, upstream headers, the shared request opener, error bodies, and the usage tap.                                                                                                                                |
| `router/adapt.mjs`          | Request shaping for each upstream (history normalization, reasoning, structured output, caching) and the bounded recovery payload.                                                                                                                    |
| `router/web-search.mjs`     | Router-run web search and the stream rewriter that runs it and normalizes tool arguments.                                                                                                                                                             |
| `router/sessions.mjs`       | Per-session state: provider isolation sides, the routes of Claude's and OpenAI's models, Claude threads' effort changes, and Ultra Spark worker pins.                                                                                                 |
| `router/refusals.mjs`       | What a refused request means, judged from its status and body, and the texts and errors a caller gets for it.                                                                                                                                         |
| `router/served-by.mjs`      | The served-by report: marks the final event with the provider, and looks up OpenRouter's record of a generation when a caller asks.                                                                                                                   |
| `router/openai-pricing.mjs` | The cost of a response from OpenAI's API, from OpenRouter's price list, added to its final event.                                                                                                                                                     |
| `router/model-prices.mjs`   | What each catalog model costs, for `GET /v1/prices`: the list's prices in whole picodollars, whose price it is, and what the output limit holds for.                                                                                                  |
| `router/config.mjs`         | Router settings from `openrouter.env` and the environment, keys, logging, and private state writes.                                                                                                                                                   |
| `router/anthropic.mjs`      | Claude on Anthropic's API: Responses-to-Messages request translation, the streamed-event translation back, and refusals that move Claude to OpenRouter.                                                                                               |
| `router/common.mjs`         | Helpers shared by the router's modules and the health verifier, including the source revision.                                                                                                                                                        |
| `catalog/`                  | Router model entries for the Codex catalog (OpenRouter models and Claude), in folders by vendor. Their license notice is in `REUSE.toml`.                                                                                                             |
| `prompts/`                  | Shared OpenRouter instructions and the two Ultra Spark delegation policies.                                                                                                                                                                           |
| `install.mjs`               | Cross-platform entry point that runs the installer or verifier for the current OS.                                                                                                                                                                    |
| `platform/`                 | Per-OS installers and verifiers in `unix/` and `windows/`, plus the Windows access-control helper; see the [platform index](platform/README.md).                                                                                                      |
| `scripts/`                  | Verifiers, installer helpers, and development tools; see [Scripts](#scripts).                                                                                                                                                                         |
| `tests/`                    | `node --test` suites, plus a Windows access-control test; see [Tests](#tests).                                                                                                                                                                        |
| `docs/`                     | [Setup and configuration](docs/setup.md), [how routing works](docs/routing.md), [the API](docs/api.md), [services and troubleshooting](docs/operations.md), [the evidence gate](docs/evidence.md), and [test posture](docs/test-posture.md).          |

#### Scripts

Scripts you run:

| Script                                                                   | Purpose                                                                                                                                                                                                             |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node install.mjs [--verify]`                                            | Install, or with `--verify` check, through the platform scripts below. `--help` lists every option and setting; keep it in step with [Installer settings](docs/setup.md#installer-settings), which a test enforces. |
| `platform/unix/verify-install.sh`, `platform/windows/verify-install.ps1` | Verify an installation: configuration, tokens, permissions, catalog prompts, router health, and the service. Pass `--no-service` (Windows: `-NoService`) after an install without a service.                        |
| `scripts/render-openrouter-entries.mjs`                                  | Render the maintained prompts into the checked-in catalog entries. Run it after editing `prompts/` or adding an entry.                                                                                              |
| `scripts/chatgpt-plan.mjs <codex-home>`                                  | Print `active`, `inactive`, or `unknown` for the ChatGPT plan in Codex's login, as the installer's `CODEX_ROUTER_NATIVE_MODELS=auto` check sees it.                                                                 |

Helpers the installers and verifiers call:

| Script                                                               | Purpose                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scripts/build-catalog.mjs`                                          | Build `models.json` from Codex's bundled models and `catalog/`, applying prompts, hiding native models on request, and rejecting duplicate or colliding slugs.                                                                                          |
| `scripts/catalog-files.mjs`                                          | List the catalog entry files in their vendor folders, in the order the catalog build reads them.                                                                                                                                                        |
| `scripts/merge-config.mjs`                                           | Merge the managed settings into `config.toml` and the OpenRouter-only profile, preserving everything else.                                                                                                                                              |
| `scripts/prepare-credentials.mjs`                                    | Write `unified-router/openrouter.env`, keeping the local token and any extra router settings.                                                                                                                                                           |
| `scripts/config-managed.mjs`                                         | Report through its exit status whether a configuration already has the managed marker, which decides whether the installer asks before merging into it.                                                                                                 |
| `scripts/verify-credentials.mjs`                                     | Check the managed blocks, local tokens, and private permissions.                                                                                                                                                                                        |
| `scripts/verify-health.mjs`                                          | Check the running router's health, capabilities, and source revision.                                                                                                                                                                                   |
| `scripts/verify-router.mjs`                                          | Check that the installed router and every module beside it match this repository.                                                                                                                                                                       |
| `scripts/codex-daemon.mjs [--verify] <codex-home>`                   | Restart Codex's app-server daemon after an installation and pin it to the CLI's Codex, or with `--verify`, check that it follows the CLI. Both installers and verifiers use it.                                                                         |
| `scripts/verify-catalog.mjs [--report] <models.json>`                | Check that a generated or installed catalog carries every router entry with the repository's context limits and prompts, and no router entry the repository lacks, or with `--report`, print what `/model` lists. Both installers and verifiers use it. |
| `platform/windows/private-path.ps1`                                  | On Windows, restrict a file or directory to the current user.                                                                                                                                                                                           |
| `platform/unix/service-pids.sh`, `platform/windows/service-pids.ps1` | Find the service's router process and the processes it started, which the installers' readiness wait and the verifiers pass to `verify-health.mjs`.                                                                                                     |

Shared modules:

- **`scripts/openrouter-prompts.mjs`** holds the prompt rules for OpenRouter entries.
- **`scripts/toml-lines.mjs`** reads TOML line by line, without mistaking strings or comments for keys, tables, or markers.
- **`scripts/repository-root.mjs`** finds the repository the scripts read, which tests can point at a temporary one.

#### Tests

`node --test` runs every `.test.mjs` file on macOS, Linux, and Windows. The tests use synthetic upstreams and need no credentials or network. `tests/prompt-budget.test.mjs` also needs the tested Codex CLI and skips without it in the main matrix; the compatibility workflow installs that CLI.

[CI](.github/workflows/ci.yml) runs on pushes, pull requests, and manual dispatch, for Node.js 20, 22, and 24 on Ubuntu, macOS, and Windows. Node.js 20 runs plain tests; 22 and 24 add coverage, with a floor of 100% on Ubuntu and macOS. JavaScript, Bash, and Windows PowerShell syntax checks, the formatting check, catalog JSON validation, and the Windows access-control test run beside them.

[Test posture](docs/test-posture.md) has the caller contract, the coverage rules, the environment matrix, the live checks CI cannot do, and an inventory of every test file.

---

### Making changes

- **Router behavior:** add a focused regression test in `tests/unified-router.test.mjs`.
- **New OpenRouter model:** copy `catalog/deepseek/deepseek.json` into its vendor's folder, use `openrouter/<upstream-model-slug>`, and review every capability: context limits, reasoning levels, tool support, and prompts. A catalog entry alone does not prove compatibility, so try the model in Codex before proposing it.
- **Installers:** keep `platform/unix/install.sh` and `platform/windows/install.ps1` aligned, including backups and preservation of unrelated configuration.
- **Documentation:** keep the README brief and put details in `docs/`.

---

### Pull requests

- Keep each pull request to one focused change, with a [Conventional Commits](https://www.conventionalcommits.org/) message such as `fix:`, `feat:`, or `docs:`.
- Describe how you verified the change, including any live run.
- Never include credentials, router tokens, Codex session files, or captured request bodies.

Report security issues privately as described in [SECURITY.md](SECURITY.md).
