# The evidence gate

A program sends a question, its evidence, and the line the answer should rest on. The router asks a model several times, with that line cut and with other things changed. It hands the answer over only when fixed rules find that the answer rested on the line.

Each change is a **trial**. The part of a request that lists the question, the evidence and the trials is a **frame**. One more mode, [pointing](#pointing), only helps to find the evidence.

The chart shows a test under `judge`, the mode that hands over a tested answer or none:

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
    Q["<b>A question, its evidence,</b><br/><b>and the line that should</b><br/><b>carry the answer</b><br/>from the program"]
    subgraph T["<b>The same model is asked again, with one change at a time</b>"]
        direction LR
        S["<b>The answer should stay</b><br/>the same text again<br/>other words for the same<br/>other lines cut"]
        V["<b>The answer should move</b><br/>that line cut<br/>any other line that could<br/>give the answer cut"]
    end
    F["<b>Fixed rules compare</b><br/><b>the answers</b><br/>no model reads the results"]
    R["<b>carried</b><br/>with the answer, which<br/>rested on that line"]
    H["<b>cooled</b>, <b>unresolved</b> or<br/><b>coupled but misaligned</b><br/>with no answer to act on;<br/>the reply can say that<br/>evidence is missing"]
    Q --> T
    T --> F
    F -->|"it stays and moves<br/>as it should"| R
    F -->|"anything else"| H
    S ~~~ V

    classDef default fill:#8a96a82e,stroke:#8a96a8,stroke-width:1px
    classDef row fill:#2e9e5b14,stroke:#2e9e5b,stroke-width:2px
    classDef router fill:#2e9e5b4d,stroke:#2e9e5b,stroke-width:2px
    classDef caller fill:#b5bcc633,stroke:#b5bcc6,stroke-width:2px
    classDef without fill:#c94a4a1f,stroke:#c94a4a,stroke-width:2px,stroke-dasharray:6 4
    class T row
    class S,V,F,R router
    class Q caller
    class H without
```

[The evidence gate's frame](evidence-format.md) has a whole example and every key of a test. [The API page](api.md#evidence) has the limits, the replies and the errors.

- [When to use it](#when-to-use-it): the four modes, and which one is the gate
- [What it promises](#what-it-promises): what the router enforces, what it requests from a provider, and what it only reports
- [Pointing](#pointing): finding the lines before a frame names them, and what that does not show
- [How a program learns whether it held](#how-a-program-learns-whether-it-held): the category, the conditions, and an older router
- [When the router cannot keep it](#when-the-router-cannot-keep-it): failed calls, refusals, and a reply that breaks off
- [What it does not promise](#what-it-does-not-promise): what a carried answer still leaves open

---

### When to use it

Use it where a program is about to act on a model's answer. Everywhere else one plain call is enough, and nothing about it changes: `POST /v1/responses` for a model that writes, and [`POST /v1/decisions`](api.md#decisions) for one that picks an option.

The gate has an address of its own, `POST /v1/evidence`, and four modes:

| Mode      | Gives                                                                                              | For                    |
| --------- | -------------------------------------------------------------------------------------------------- | ---------------------- |
| `check`   | What no answer could settle in this frame, and the most calls a test could make; no model is asked | Writing a frame        |
| `judge`   | The category, with the answer when it is `carried`                                                 | A program about to act |
| `records` | Every answer as it arrives, then what the rules found in them                                      | Seeing why             |
| `point`   | The names of the lines that bear on a question, from one call, and no answer                       | Finding the evidence   |

**The category** is `carried`, `cooled`, `coupled but misaligned` or `unresolved`. It says whether the answer was shown to rest on its evidence, and never whether it is true. [The rules](evidence-format.md#how-the-answers-are-read) say when each one applies.

The method, its words and its rules come from Gadfly. Its page on [reading a verdict](https://github.com/mirzahusadzic/gadfly/blob/main/docs/reading-a-verdict.md) explains the categories, and the one on [interventions](https://github.com/mirzahusadzic/gadfly/blob/main/docs/interventions.md) says what each trial can show.

Only `judge` is a gate. `records` shows the first answer before any test has run, so a program that acts on it has skipped the test.

A test costs what its calls cost. A frame with seven trials of five calls asks the model at most 35 times, and fewer when some of the calls could not change the result. Each text is asked again and again, so a model's prompt cache lowers the cost for long evidence.

---

### What it promises

The router enforces the first list below, since it makes every call and holds every answer until the last one is read. A provider keeps the second. The program keeps one part too: it has to ask at this address, and the gate binds no program that asks elsewhere.

**The router enforces:**

- **Only a carried answer is handed over.** For any other, `judge` gives the category and no answer. It leaves out the tokens and the cost, which differ with the answer and could give it away. No category rules a label out, though one can make a label likelier.
- **Missing evidence is named.** A frame can name one label for a question without its evidence, such as `unclear`. When the answer stays there through every harmless change, the reply names that label as its [`designatedOpening`](evidence-format.md#the-designated-opening), and what the model wrote comes along.
- **Fixed rules decide.** Models answer the trials, and no model reads the results. The same results always give the same category.
- **Nothing left open passes.** With a trial that has no agreed answer, the test is `unresolved`. A frame that lacks a trial the rules need is refused.
- **Only calls that cannot matter are left out.** A trial ends once no further answer could change its label. `judge` ends the whole test once the answer wavers so much that `unresolved` is certain. The category is the one all the calls would have given.
- **The number of calls gives no answer away.** It shows how evenly the answers fell, and never what they were.
- **One change at a time.** Each trial differs from the first question by its own change alone. The router compares what it would send before the first call.
- **One model, one route.** Every call of a test asks for the same model on the same route. No refusal moves it to another. When the replies name two models, the test ends without an answer.
- **No model that trains on its inputs,** as far as the router's operator lists it ([how](setup.md#router-settings)).
- **The program's limits.** The number of calls, the size of the input, the output tokens and the total time.

**The router requests from a provider:**

- **Endpoints that do not collect data,** on OpenRouter.
- **An endpoint that keeps no data,** on OpenRouter, where the program asks for it with `zdr` ([how](api.md#zero-data-retention)). A test that asks for it runs on no other route.
- **The one endpoint the program names,** on OpenRouter.
- **The model and its level of thinking,** as the program named them.

**The router only reports** the model each reply names, and how sure a [decision model](evidence-format.md#decision-models) says it was. On OpenRouter it adds the endpoint you asked for, which does not prove who ran the model. A decision model's reply also names its provider.

---

### Pointing

`point` comes before a frame, where the document is long and nobody has named the evidence yet. It asks a model once, for each line, whether it bears on a question. The program then makes a frame for each line it wants tested, sends those to `judge`, and [puts the answers together](evidence-format.md#when-several-rules-decide).

With a short list of rules, ten for instance, skip it and make a frame for each rule. That costs more calls, and no rule goes untested.

**The router enforces:**

- **The lines' names come back, and no answer.** Nothing the model wrote is passed on but the lines it chose.
- **The model sees numbers.** It never sees the name or the kind of a line, since a name such as `decoy` would give something away.
- **No line is passed over in silence.** The model says true or false for each line that may be named. The reply lists each one under `named` or `notNamed`.
- **A missing list is never an empty one.** When the call fails or a decision is missing, both lists are `null`, and `opening` says why. An empty `named` means that the model said false for every line.

The rest is as for a test: one model on one route, none that trains on its inputs, the program's limits, and the same requests to a provider. A refusal no retry fixes, or the end of the time, brings an error and no lists.

Where both lists are `null`, the program can send the request again, since no category hangs on it. Where `opening` names `limits.outputTokens`, it raises that first.

**It does not promise:**

- **That the model decides rightly.** It can say false for a line that matters, and no trial notices a line nobody named. An answer such as "allowed" needs every rule that could forbid it. So the program looks through `notNamed` first, and makes a frame for any rule it misses.
- **That a named line is the evidence.** It is a guess to test. Only `judge` shows whether an answer rests on it.
- **That a second call names the same lines.**

---

### How a program learns whether it held

- **Before it asks:** `GET /health` lists the modes it knows under `capabilities.evidenceModes`, and the categories under `evidenceCategories`. An older router has neither, and answers HTTP 404 at the address. A program that relies on the gate must not act then.
- **Before it relies on a decision model or on `zdr`,** it looks for `evidenceKinds` and `evidenceProvider` there. A router without them refuses such a test.
- **From the category,** under `judge`: `carried` comes with the `answer`, and no other category does. Without an `answer` there is nothing to act on. A `designatedOpening` says that evidence is missing, so the program can ask a person for it.
- **From the failed calls:** `failedCalls` counts the calls that brought no response. Only where there are some is a request worth sending again. Repeating one until it is carried would pick the answer by luck. Trying [new wordings](evidence-format.md#word-a-question-that-holds) can do the same.
- **From the error:** `evidence_served` says that the replies named two models, and gives both names. An older router lists both under `conditions.served` and can still hand over the answer.
- **From the conditions:** Every result but that of `point` repeats the frame and its hash. All of them name the model, the level of thinking, the route, the data policy, whether `zdr` was asked, and the router's revision, and after a call who answered.

---

### When the router cannot keep it

The gate fails closed: whatever goes wrong, no answer is handed over.

- **A call fails or breaks off,** a rate limit included. The call counts as no answer, and the router does not repair or repeat it. A trial without enough equal answers has no agreed answer, and the test is then `unresolved`.
- **A refusal no retry fixes,** such as a bad key, no credit, or an endpoint that keeps data where the program asked for none. The test ends there with an error that names the cause.
- **A limit is reached.** Too many calls or bytes are refused before the first call. When the time runs out, or a provider spends more output tokens than a call may, the test ends with an error that names the limit.
- **The reply ends without a category.** The program counts it as not carried.
- **The program hangs up.** The router stops the calls that are running, and the provider may still bill them.

---

### What it does not promise

- **`carried` is not "yes".** It means the answer rests on its evidence. The answer may be "no" or "unclear", and the program decides what each one leads to.
- **The permission stays with the program.** Whether an action is allowed at all is its own rule, tested or not.
- **The evidence may be wrong.** The gate tests whether the answer rests on the line, never whether the line is true. A line that someone planted passes.
- **The answer may be wrong.** A model can misread the evidence the same way every time. `carried` shows that the answer needed the line, and not that it follows from what the line says.
- **What the model wrote may be wrong.** The trials compare labels, and never read the text that comes with a designated opening. It is a hint for what to ask a person, and no evidence.
- **One test is one run.** Another run of the same request can come out differently.
