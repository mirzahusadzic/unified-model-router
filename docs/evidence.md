# The evidence gate

A program sends a question, its evidence, and the line the answer should rest on. The router asks a model several times, with that line cut and with other things changed. It hands the answer over only when fixed rules find that the answer rested on the line.

> [!IMPORTANT]
> The router does not serve this yet. This page states the promise first, and the code follows it.

- [When to use it](#when-to-use-it): the three modes, and which one holds an answer back
- [What it promises](#what-it-promises): what the router enforces, what it requests from a provider, and what it only reports
- [How a program learns whether it held](#how-a-program-learns-whether-it-held): the verdict, the conditions, and an older router
- [When the router cannot keep it](#when-the-router-cannot-keep-it): failed calls, refusals, and a reply that breaks off
- [What it does not promise](#what-it-does-not-promise): what a released answer still leaves open

---

### When to use it

Use it where a program is about to act on a model's answer. Everywhere else, `POST /v1/responses` carries the answer as before, and nothing about it changes. The gate has an address of its own, `POST /v1/evidence`, and three modes:

| Mode | Gives | For |
| --- | --- | --- |
| `check` | Whether the request can be tested, and the calls it would make; no model is asked | Writing a request |
| `judge` | `released` with the answer, or `held` with a reason | A program about to act |
| `records` | Every answer as it arrives, then the verdict and the rule behind it | Seeing why |

Only `judge` is a gate. `records` shows the first answer before any test has run, so a program that acts on it has skipped the test.

---

### What it promises

The router keeps the first part itself, since it makes every call and holds every answer until the last one is read. A provider keeps the second. The program keeps one part too: it has to ask at this address, and the gate binds no program that asks elsewhere.

**The router enforces:**

- **The answer is held.** Under `judge`, an answer that did not pass is not handed over. The reply gives one of two reasons, and nothing that could give the answer away: output tokens and cost differ with the answer, so it names neither.
- **Fixed rules decide.** Models answer the trials, and no model reads the results. The same results always give the same verdict.
- **Nothing left open passes.** A trial that is missing, or has no agreed answer, holds the answer.
- **No answer ends a test early.** `judge` makes every planned call, since a shorter test would tell which trial failed.
- **One change at a time.** Each trial differs from the first question by its own change alone. The router compares what it would send before the first call.
- **One model, one route.** Every call of a test goes to the same model on the same route. No refusal moves it to another.
- **No training tier.** A model that an operator lists as training on its inputs is refused.
- **The program's limits.** The number of calls, the size of the input, the output tokens and the total time.

**The router requests from a provider:**

- **Endpoints that do not collect data,** on OpenRouter.
- **The one endpoint the program names,** on OpenRouter.
- **The model and its level of thinking,** as the program named them.

**The router only reports** who answered, as the provider or OpenRouter names it.

---

### How a program learns whether it held

- **Before it asks:** `GET /health` lists the modes under `capabilities.evidenceModes`. An older router has no such key, and answers HTTP 404 at the address, so a program that relies on the gate stops there.
- **From the verdict:** `released` comes with the answer. `held` comes with its reason: the answer was not steady, or it was not shown to rest on its evidence.
- **From the failed calls:** `held` also counts the calls that brought no response. Where there are some, the same request is worth sending again.
- **From the conditions:** Every reply repeats the request and its hash. It names the model, the level of thinking, the route, who answered, the data policy, and the router's revision.

---

### When the router cannot keep it

The gate fails closed: whatever goes wrong, no answer is released.

- **A call fails or breaks off,** a rate limit included. The call counts as no answer, and the router does not repair or repeat it. A trial with too few answers alike stays open, and an open trial holds the answer.
- **A refusal no retry fixes,** such as a bad key or no credit. The test ends there with an error that names the cause.
- **A limit is reached.** The test ends there with an error that names the limit.
- **The reply ends without a verdict.** The program counts it as `held`.
- **The program hangs up.** The router stops the calls that are running, and the provider may still bill them.

---

### What it does not promise

- **`released` is not "yes".** It means the answer rests on its evidence. The answer may be "no" or "unclear", and the program decides what each one leads to.
- **The permission stays with the program.** Whether an action is allowed at all is its own rule, tested or not.
- **The evidence may be wrong.** The gate tests whether the answer rests on the line, never whether the line is true. A line that someone planted passes.
- **The answer may be wrong.** A model can misread the evidence the same way every time.
- **One test is one run.** Another run of the same request can come out differently.
