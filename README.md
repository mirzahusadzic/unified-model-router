# Unified Model Router

[![CI](https://github.com/mirzahusadzic/unified-model-router/actions/workflows/ci.yml/badge.svg)](https://github.com/mirzahusadzic/unified-model-router/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)
![Node.js 20+](https://img.shields.io/badge/node-%E2%89%A520-339933?logo=node.js&logoColor=white)
![Codex CLI 0.179.0](https://img.shields.io/badge/Codex%20CLI-0.179.0-111111)
![macOS · Linux · Windows](https://img.shields.io/badge/platform-macOS%20%C2%B7%20Linux%20%C2%B7%20Windows-lightgrey)
[![DOI](https://zenodo.org/badge/DOI/10.5281/zenodo.24014211.svg)](https://doi.org/10.5281/zenodo.24014211)

A loopback-only Responses API router: local programs get one endpoint for OpenAI, DeepSeek, Claude, Muse Spark and other OpenRouter models, with each session's history and privacy boundaries kept across model switches. Codex is its first client: the installer sets Codex up to switch models from its own picker within one thread, and Codex's requests are what the tests replay.

- **Claude on Anthropic's API:** With `ANTHROPIC_API_KEY`, Claude runs on the Messages API with prompt caching and signed thinking; without it, on OpenRouter. If the key, credits, spend limit or model access fail, it moves to OpenRouter, unless the caller sends `X-Codex-Router-Fallback: none` ([details](docs/api.md#request-headers)).
- **OpenAI's models on OpenAI's API:** With `OPENAI_API_KEY`, programs other than Codex reach the `openrouter/openai/` models on OpenAI's own API; Codex's own requests stay on OpenRouter. If the key, credits or model access fail, those programs move to OpenRouter too ([details](docs/routing.md#openais-two-routes)).
- **Agent orchestration:** Ultra Spark lets DeepSeek coordinate up to 10 Muse workers with `fork_context: false`, on endpoints that do not train: Muse Spark 1.3, or the cheaper Muse Ember 1.1 as Ultra Spark Ember. The router pins each lead's worker model.
- **Privacy boundaries:** After an OpenAI, Claude, or Ultra Spark model, a session reaches only the OpenRouter endpoints that OpenRouter's records count as not collecting data, and a model an operator lists as training-tier cannot join it.
- **Provider compatibility:** Repairs reasoning and tool history, handles DeepSeek JSON-mode structured output, normalizes problematic tool arguments, and never silently substitutes models.
- **Resilient streaming:** Bounded recovery for OpenRouter and Anthropic, context-overflow signaling for Codex compaction, router diagnostics, and disconnect cancellation.
- **Router-run web search:** Models on OpenRouter and Claude search through OpenRouter, and the results stay in the thread for later turns; native OpenAI models and requests on OpenAI's API keep OpenAI's own search.
- **An evidence gate:** `POST /v1/evidence` hands a model's answer over only when tests show that it rests on the evidence a program names. It can also point out the lines that may be that evidence. For programs that act on an answer ([when to use it](docs/evidence.md)).
- **One question to a decision model:** `POST /v1/decisions` returns the option it picks, with a probability for each and nothing tested ([how to ask](docs/api.md#decisions)).
- **Local operations:** Loopback binding, token authentication, private credential storage, launchd/systemd/Windows startup, backups, verifiers, and daemon version pinning.
- **Minimal footprint:** Node.js 20+, zero npm runtime dependencies.

---

### How it works

Codex talks to the router as one model provider, and other programs on the same machine call it too ([the API](docs/api.md#every-request)). The router picks the upstream from the model slug and adapts each request to that provider. A program can ask a model at three addresses:

- **`/v1/responses`** streams the answer back as it comes. Codex uses this one alone.
- **`/v1/evidence`** asks several times, and hands over only an answer that rests on its evidence.
- **`/v1/decisions`** asks a decision model once, and tests nothing.

The last two never use the ChatGPT login. A refused request at `/v1/evidence` or `/v1/decisions` ends there, and never falls back to another route.

**What runs on OpenRouter:** DeepSeek, Ultra Spark, Muse, decision models and any other model without an API of its own here, and the router's web search. OpenAI's models run there from Codex, and from other programs without an OpenAI key; Claude runs there without an Anthropic key.

**What a session keeps:** Once it has used an OpenAI or Claude model, it never reaches a model an operator lists as training on its inputs. Its OpenRouter requests then go only to endpoints that do not collect data ([details](docs/routing.md#routing-and-compatibility)).

**Key:** 🟢 router · 🔵 OpenRouter, for Astra, Sol, Terra, Luna, DeepSeek, Ultra Spark, Muse and other models · 🟡 OpenRouter's endpoints · 🟠 Anthropic · ⚪ callers and OpenAI · 🔴 refused or excluded; dashed lines are conditional.

```mermaid
---
config:
    layout: elk
    look: neo
    themeVariables:
        fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif'
    flowchart:
        wrappingWidth: 220
        padding: 20
        diagramPadding: 8
    themeCSS: >-
        foreignObject { overflow: visible; }
        [data-look="neo"] * { filter: none !important; }
        .node foreignObject, .node foreignObject *, .edgeLabel, .edgeLabel *,
        .cluster-label, .cluster-label * {
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif !important; line-height: 1.5 !important; }
        .node foreignObject, .node foreignObject * { white-space: nowrap !important; }
        code { font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo,
        Consolas, monospace; font-size: 0.9em; line-height: inherit;
        color: inherit !important; text-shadow: none !important;
        padding: 0 4px; border-radius: 4px;
        background: color-mix(in srgb, currentColor 14%, transparent)
        !important; }
        .edgeLabel, .edgeLabel p, .edgeLabel span {
        background: transparent !important; }
        .edgeLabel rect { fill: transparent !important; }
        .labelBkg { --knock: var(--vscode-editor-background,
        var(--bgColor-default, rgb(from currentColor
        clamp(30, (128 - r) * 100, 255) clamp(30, (128 - r) * 100, 255)
        clamp(30, (128 - r) * 100, 255)))); --ring: var(--knock);
        --fill: color-mix(in srgb, var(--ring) 30%, var(--knock));
        background: var(--fill) !important; border-radius: 4px;
        box-shadow: 0 0 0 5px var(--fill), 0 0 0 7px var(--ring); }
        .label[data-id^="L_TOP_ORB_"] .labelBkg {
        --ring: #4d6bfe; }
        .label[data-id^="L_TOP_AN_"] .labelBkg {
        --ring: #d97757; }
        .label[data-id^="L_TOP_OA_"] .labelBkg,
        .label[data-id^="L_TOP_OAPI_"] .labelBkg {
        --ring: #b5bcc6; }
        .edgeLabel p, .edgeLabel span, .edgeLabel text {
        --halo: var(--fill, var(--vscode-editor-background,
        var(--bgColor-default,
        rgb(from currentColor clamp(0, (128 - r) * 100, 255)
        clamp(0, (128 - r) * 100, 255) clamp(0, (128 - r) * 100, 255)))));
        text-shadow: 1px 0 var(--halo), -1px 0 var(--halo),
        0 1px var(--halo), 0 -1px var(--halo), 1px 1px var(--halo),
        -1px -1px var(--halo), 1px -1px var(--halo), -1px 1px var(--halo),
        0 0 3px var(--halo), 0 0 4px var(--halo); }
---
flowchart TB
    CX["<b>Codex and other programs</b><br/>on this machine; Codex uses<br/><code>/v1/responses</code> alone"]
    subgraph TOP["<b>Unified Model Router</b>, 127.0.0.1 only, with a local token"]
        direction LR
        R1["<code>/v1/responses</code><br/>the model's answer,<br/>streamed as it comes;<br/>names what served<br/>on request"]
        R2["<code>/v1/evidence</code><br/>asks several times,<br/>then hands over the<br/>answer, or does not"]
        R3["<code>/v1/decisions</code><br/>asks a decision<br/>model once,<br/>tests nothing"]
        NO["<b>HTTP 409, nothing sent</b><br/>refused by isolation: a<br/>model declared training-tier,<br/>in a protected session<br/>or under deny"]
    end
    OAPI["<b>OpenAI API</b><br/>OpenAI's models,<br/>with a key, for callers<br/>other than Codex"]
    AN["<b>Anthropic API</b><br/>Claude, with a key"]
    FB("<b>Fallback to OpenRouter</b><br/>Claude or an OpenAI model<br/>when its API refuses the key,<br/>credits or a limit; only at<br/><code>/v1/responses</code>, and never<br/>with Fallback:#160;none")
    subgraph ORB["OpenRouter and its endpoints, each with its recorded data policy"]
        direction LR
        OR["<b>OpenRouter</b><br/>under <code>data_collection: deny</code>,<br/>only endpoints recorded as<br/>not collecting data"]
        CD["<b>Recorded as collecting data</b><br/>reached only without deny;<br/>excluded by OpenRouter's<br/>records, never by name"]
    end
    OA["<b>ChatGPT Codex</b><br/><b>backend</b><br/>with the ChatGPT login"]
    CX --> TOP
    TOP -->|"<b>Decision models</b><br/>at <code>/v1/decisions</code>,<br/>one direct call"| ORB
    TOP -->|"<b>Models on OpenRouter</b><br/>DeepSeek, Muse, others"| ORB
    TOP -->|"<b>openrouter/openai/</b><br/>with an OpenAI key;<br/>not for Codex"| OAPI
    TOP -->|"<b>anthropic/</b><br/>with an Anthropic key"| AN
    TOP -->|"<b>Native models</b><br/>at <code>/v1/responses</code> only"| OA
    OAPI -.- FB
    AN -.- FB
    FB -.-> ORB
    OR -.-> CD
    R3 ~~~ R1 ~~~ R2 ~~~ NO

    classDef default fill:#8a96a82e,stroke:#8a96a8,stroke-width:1px
    classDef row fill:#2e9e5b14,stroke:#2e9e5b,stroke-width:2px
    classDef router fill:#2e9e5b4d,stroke:#2e9e5b,stroke-width:2px
    classDef openrouter fill:#4d6bfe4d,stroke:#4d6bfe,stroke-width:2px
    classDef endpoints fill:#e3a0080d,stroke:#e3a008,stroke-width:1px
    classDef openai fill:#b5bcc633,stroke:#b5bcc6,stroke-width:2px
    classDef anthropic fill:#d977574d,stroke:#d97757,stroke-width:2px
    classDef fallback fill:#4d6bfe4d,stroke:#4d6bfe,stroke-width:2px
    classDef refused fill:#c94a4a4d,stroke:#c94a4a,stroke-width:2px
    classDef excluded fill:#c94a4a14,stroke:#c94a4a,stroke-width:2px,stroke-dasharray:6 4
    class TOP row
    class R1,R2,R3 router
    class OR openrouter
    class ORB endpoints
    class CX,OA,OAPI openai
    class AN anthropic
    class FB fallback
    class NO refused
    class CD excluded
```

<p align="center"><em>All requests go through the router; labels show the route. A dotted line is a path taken only on that condition, and the red box in the router is a refusal that sends nothing on.</em></p>

---

### Install

Requires Codex CLI (tested with **0.179.0**), **Node.js 20+**, and an **OpenRouter API key**. Windows also needs PowerShell 5.1 or later.

Skip the first command if you already have Codex 0.179.0. The first install asks for your OpenRouter API key:

```sh
npm install -g @openai/codex@0.179.0
git clone https://github.com/mirzahusadzic/unified-model-router.git
cd unified-model-router
node install.mjs
node install.mjs --verify
```

#### Keys

| Key                   | Serves                                                                                                                                                            |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OpenRouter (required) | DeepSeek, Ultra Spark, Muse, and other OpenRouter models; Claude without an Anthropic key, or as its fallback; web search for models on OpenRouter and for Claude |
| Anthropic (optional)  | Claude on Anthropic's API first; a thread keeps the route it started on ([which key when](docs/routing.md#claudes-two-routes))                                    |
| OpenAI API (optional) | OpenAI's models on OpenAI's API for programs other than Codex, which stays on OpenRouter                                                                          |
| ChatGPT login         | Native OpenAI models                                                                                                                                              |

To add the Anthropic key, create one at [platform.claude.com](https://platform.claude.com/), put `ANTHROPIC_API_KEY=<the key>` in `~/.codex/unified-router/openrouter.env`, and rerun `node install.mjs`, which keeps it. An OpenAI API key goes in the same way, as `OPENAI_API_KEY`. Despite its name, the file holds every provider's key, and the router sends each key only to its own provider.

`install.mjs` runs the installer for your platform from [`platform/`](platform/README.md). Common variations:

| To                                                         | Run                                                 |
| ---------------------------------------------------------- | --------------------------------------------------- |
| Replace the stored OpenRouter key; it asks for the new one | `node install.mjs --change-api-key`                 |
| Read the key from a file instead of asking                 | `node install.mjs --api-key-file ~/openrouter.key`  |
| Hide native OpenAI models from `/model`                    | `CODEX_ROUTER_NATIVE_MODELS=hide node install.mjs`  |
| Keep Codex analytics on                                    | `CODEX_ROUTER_DISABLE_ANALYTICS=0 node install.mjs` |
| Let shell commands reach the network without asking        | `CODEX_ROUTER_SANDBOX_NETWORK=1 node install.mjs`   |

On an existing Codex configuration, the installer asks before merging into it and backs it up first. By default, it also hides native OpenAI models when Codex's login shows no active ChatGPT plan, turns off Codex analytics, ChatGPT connector tools, and the guardian that sends transcripts to OpenAI for review, and allows 10 parallel agents. `node install.mjs --help` summarizes the options; [Installer settings](docs/setup.md#installer-settings) explains each one with its default.

**Start a new thread after installation.** The installer restarts a running Codex app-server daemon and pins it to the CLI's Codex, so it no longer updates itself to versions the router has not been tested with ([why](docs/setup.md#daemon-updates)). Restart other open Codex windows yourself ([details](docs/setup.md#activate-the-provider)).

---

### Use

Start Codex with the default, DeepSeek V4.1 Flash 1017, or pick another model with `-m`:

```sh
codex
codex -m deepseek/deepseek-v4.1-flash-1214
codex -m ultra-spark-private/deepseek-v4.1-flash-1017
codex -m ultra-spark/deepseek-v4.1-flash-1017
codex -m ultra-spark-private/deepseek-v4.1-flash-1214
codex -m ultra-spark/deepseek-v4.1-flash-1214
codex -m openrouter/meta/muse-spark-1.3
codex -m openrouter/meta/muse-ember-1.1
codex -m openrouter/openai/gpt-6.2-sol
codex -m openrouter/openai/gpt-6.3-astra
codex -m openrouter/openai/gpt-6.1-terra
codex -m openrouter/openai/gpt-6-luna
codex -m anthropic/claude-fable-5-2
codex -m anthropic/claude-opus-5-6
codex -m anthropic/claude-sonnet-5-6
```

| Model                                                      | Best for                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **DeepSeek V4.1 Flash 1017** (default)                     | Everyday agentic coding with a long context. [Details](docs/setup.md#deepseek-context-window)                                                                                                                                                                                                       |
| **DeepSeek V4.1 Flash 1214**                               | DeepSeek's newer Flash release, beside the default 1017. [Details](docs/setup.md#deepseek-v41-flash-1214)                                                                                                                                                                                           |
| **DeepSeek · Ultra Spark**                                 | Strong for code audits, deep reviews, and changes across many files. No endpoint in its session trains on inputs, so it fits private code. [Details](docs/setup.md#ultra-spark-mode)                                                                                                                |
| **DeepSeek · Ultra Spark Ember**                           | The same with Muse Ember 1.1 workers, for lighter chores at a lower price; no endpoint in its session trains on inputs either. [Details](docs/setup.md#ultra-spark-ember)                                                                                                                           |
| **DeepSeek 1214 · Ultra Spark, Ultra Spark Ember**         | Both Ultra Spark modes with DeepSeek V4.1 Flash 1214 as the lead. [Details](docs/setup.md#ultra-spark-with-deepseek-1214)                                                                                                                                                                           |
| **Muse Spark 1.3**                                         | Muse on private code: its endpoint does not train on inputs, at a higher price. [Details](docs/setup.md#muse-spark-13)                                                                                                                                                                              |
| **Muse Ember 1.1**                                         | Fast, inexpensive coding subtasks and agent chores, on an endpoint that does not train on inputs. [Details](docs/setup.md#muse-ember-11)                                                                                                                                                            |
| **GPT-6.2 Sol (OpenRouter)**                               | Strong for text comprehension and rewriting at `xhigh`. Runs on OpenRouter credit, without a ChatGPT plan; the native model keeps its own name. [Details](docs/setup.md#gpt-62-sol)                                                                                                                 |
| **GPT-6.3 Astra (OpenRouter)**                             | OpenAI's flagship, for the hardest work, such as agentic coding. Runs on OpenRouter credit, without a ChatGPT plan; the native model keeps its own name. [Details](docs/setup.md#gpt-63-astra)                                                                                                      |
| **GPT-6.1 Terra (OpenRouter)**                             | Everyday coding and writing, and reading screenshots; `none` turns its reasoning off. Runs on OpenRouter credit, without a ChatGPT plan. [Details](docs/setup.md#gpt-61-terra)                                                                                                                      |
| **GPT-6 Luna (OpenRouter)**                                | Fast, inexpensive reading, such as short answers to a strict schema; `none` turns its reasoning off. Runs on OpenRouter credit, without a ChatGPT plan. [Details](docs/setup.md#gpt-6-luna)                                                                                                         |
| **Claude Fable 5.2 · Claude Opus 5.6 · Claude Sonnet 5.6** | Hard problems that need Anthropic's models; prompt caching keeps long threads affordable. Runs on Anthropic's API when you add `ANTHROPIC_API_KEY` to the [router settings](docs/setup.md#router-settings), otherwise on OpenRouter. [Details](docs/setup.md#claude-fable-52-opus-56-and-sonnet-56) |
| **Any `openrouter/<vendor>/<model>`**                      | Trying another model; [add a catalog entry](docs/setup.md#add-a-model) to list it in `/model`.                                                                                                                                                                                                      |
| **Native OpenAI**, such as `gpt-6.3-astra`                 | Requires a ChatGPT plan.                                                                                                                                                                                                                                                                            |

DeepSeek's own endpoint may train on prompts. After an OpenAI or Claude model, or in an Ultra Spark session, a session's OpenRouter requests go only to endpoints that do not collect data, so your OpenRouter settings must allow one for DeepSeek. A model an operator lists as training-tier never shares a tracked Codex session with them; requests without a session ID are not tracked ([details](docs/routing.md#provider-isolation)).

Without a ChatGPT login, add `--profile unified-openrouter` to any of the commands above, Ultra Spark included ([details](docs/setup.md#openrouter-only-profile)). To prefer specific OpenRouter endpoints, set [`CODEX_ROUTER_PROVIDER_ORDER`](docs/setup.md#openrouter-endpoint-preferences).

---

### Cite

The working paper on Zenodo describes the router as a narrow waist: one protocol and one policy point between local clients and their providers. The paper is under CC BY 4.0 and the code under Apache-2.0; the paper's DOI always resolves to its latest version:

```bibtex
@misc{husadzic2026junction,
  author    = {Husadzic, Mirza},
  title     = {Policy at the Junction: The Unified Model Router
               as a Narrow Waist},
  year      = {2026},
  publisher = {Zenodo},
  note      = {Working paper},
  doi       = {10.5281/zenodo.24014211},
  url       = {https://doi.org/10.5281/zenodo.24014211}
}
```

---

### Develop

```sh
node --test
```

CI tests Linux, macOS, and Windows, checks script syntax, and validates the model catalog. Tests need no API keys or network access.

---

[Configuration](docs/setup.md) · [How routing works](docs/routing.md) · [API](docs/api.md) · [Evidence gate](docs/evidence.md) · [Services & troubleshooting](docs/operations.md) · [Test posture](docs/test-posture.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Apache-2.0](LICENSE) · [Notices](NOTICE)
