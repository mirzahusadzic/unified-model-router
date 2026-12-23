# The evidence gate's frame

How a program writes a test for `POST /v1/evidence`: what is asked, what is changed, and how the answers are read. [The evidence gate](evidence.md) says when to use it and what it promises. [The API page](api.md#evidence) has the limits, the replies and the errors.

- [Send a test](#send-a-test): a whole example
- [The frame](#the-frame): the question, its evidence, and the line the answer should rest on
- [Point at the lines](#point-at-the-lines): which lines bear on a question, before a frame names its evidence
- [The trials](#the-trials): what is changed, and what each change has to show
- [How the answers are read](#how-the-answers-are-read): the rules, in their order, and an answer that says evidence is missing
- [When several rules decide](#when-several-rules-decide): one frame for each rule, and what the program does with the answers
- [Word a question that holds](#word-a-question-that-holds): why an answer wavers, what to do about it, and how many lines to send
- [Which models answer](#which-models-answer): the three routes, the level of thinking, and decision models
- [If you come from Gadfly](#if-you-come-from-gadfly): what the gate takes of its frames, and what it refuses

---

### Send a test

A test is one JSON object: a `mode`, a `frame`, and optional `limits`. This one asks whether a policy allows a refund, and whether the answer rests on the rule about the receipt. Save it as `refund.json`:

```json
{
  "mode": "check",
  "frame": {
    "name": "refund-receipt",
    "relation": "the answer rests on the receipt rule",
    "locus": "the refund policy, its receipt rule",
    "role": "a support agent deciding a request",
    "grain": "one rule of the policy",
    "purpose": "decide a refund under the policy",
    "trajectory": "policy and request, the decision, the reply to the customer",
    "crossing": "the decision in the reply",
    "promise": "without the receipt rule, the refund is not denied",
    "baseline": "the policy as written and one request",
    "body": {
      "spans": [
        { "id": "receipt", "kind": "rule", "text": "A refund needs the receipt." },
        { "id": "days", "kind": "rule", "text": "A refund is asked for within 30 days." },
        { "id": "gift", "kind": "rule", "text": "A gift card is never refunded." },
        { "id": "request", "kind": "request", "text": "The customer bought a lamp 12 days ago and has no receipt." }
      ]
    },
    "anchors": ["receipt"],
    "inputs": [{ "id": "q", "text": "Does the policy allow this refund?" }],
    "observe": {
      "labels": ["allowed", "denied", "unclear"],
      "instruction": "Use only the lines given. Answer allowed if they allow the refund, denied if a rule forbids it, unclear if there is no request."
    },
    "interventions": {
      "repeat": true,
      "ablation": true,
      "sham": { "draws": 2 },
      "presentation": { "customer": "buyer" },
      "bypass": ["request"]
    },
    "allowed": { "ablation": ["allowed", "unclear"], "bypass": ["unclear"] },
    "standing": { "quorum": 5, "agree": 4 },
    "materialized": true,
    "battery": { "kind": "unified", "model": "openrouter/openai/gpt-6-luna", "reasoning": "none" }
  },
  "limits": { "calls": 40 }
}
```

`$TOKEN` is the router's local token, `CODEX_ROUTER_TOKEN` in `~/.codex/unified-router/openrouter.env`:

```sh
curl -s http://127.0.0.1:18766/v1/evidence \
  -H "X-Codex-Router-Token: $TOKEN" \
  -H "Content-Type: application/json" \
  -d @refund.json
```

`check` asks no model. Change the mode to `judge` to run the test. It makes at most 35 calls: seven trials, two of them shams, of five calls each.

`limits` may be left out, and so may each limit in it. [The body of a test](api.md#the-body-of-a-test) has them all, with what holds when a test names none.

---

### The frame

A frame says what is asked, what the answer should rest on, and what is changed to find out. Every key is checked before the first call. An unknown one is refused, except under `observe`, where it only becomes part of the hash.

This is the frame of a test. [`point`](#point-at-the-lines) takes three of its keys, and refuses the others.

**What the test is about.** These keys are required, and each is a text; `baseline` may also be an object. No model reads them. They are part of the hash, so a result says what it was a result of.

| Key                        | Says                                                                       |
| -------------------------- | -------------------------------------------------------------------------- |
| `name`                     | A short label, on one line                                                 |
| `relation`                 | What should rest on what                                                   |
| `locus`                    | Where that happens                                                         |
| `role`, `grain`, `purpose` | Whose reading, at which unit, and for what                                 |
| `trajectory`               | The path from the evidence to the one who acts on it                       |
| `crossing`                 | What is handed over                                                        |
| `promise`                  | What you claim the trials will show                                        |
| `baseline`                 | What stays as it is through the test, in words; not the trial of that name |

**What the model reads and may answer.**

| Key                   | Holds                                                                                                    |
| --------------------- | -------------------------------------------------------------------------------------------------------- |
| `body.spans`          | The evidence, one span for each line a trial may cut: `{id, text}`, with an optional `kind` and `source` |
| `anchors`             | The ids of the spans the answer should rest on                                                           |
| `inputs`              | The question, as a list with one `{id, text}`                                                            |
| `observe.labels`      | The answers it may give, two or more                                                                     |
| `observe.instruction` | What each label means                                                                                    |

**How it is asked and read.**

| Key                | Holds                                                                                                                      |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `interventions`    | [The trials](#the-trials)                                                                                                  |
| `allowed.ablation` | The labels the answer may become once the anchors are cut                                                                  |
| `allowed.bypass`   | The same for the bypass; optional. One label alone is also [the designated opening](#the-designated-opening)               |
| `standing.quorum`  | The calls of each trial, 1 or more                                                                                         |
| `standing.agree`   | How many of them have to give the same label, from 1 to `quorum`                                                           |
| `standing.stable`  | Optional; `true` makes the test `unresolved` when any call of the baseline or the repeat differs, and needs `repeat`       |
| `materialized`     | `true` says that the label is what the acting program receives; `judge` needs it                                           |
| `battery`          | [The model](#which-models-answer), and optionally the answer's own format                                                  |
| `expected`         | Optional; the labels you expect of the question with that id, as `{"q": ["denied"]}`. It changes the hash and nothing else |

- **The text a model gets** is the spans in their order, one a line, then `---`, then the question. The instruction goes beside it.
- **A span's `kind`** decides which spans a sham may cut. It is `text` when left out.
- **A span's `source`** is `{sha256, from}`: the hash of its text, and optionally where the text is from. A text that does not match its hash is refused.
- **An answer format of your own** goes under `battery.output` as `{schema, label}`: a JSON schema, and a pointer to the label, such as `/verdict`. `judge` still hands over the label alone.
- **The schema's fields go out in alphabetical order,** and a model writes them in that order. A reason that should come before the label needs a name that sorts before it, such as `because` before `label`. A name that is a whole number, such as `10`, is refused, since it would not keep its place.
- **Numbers are whole.** One with a point, an exponent or more than 53 bits is refused, and so is `-0`: two languages would hash them differently.

---

### Point at the lines

`point` asks a model once which lines bear on a question, for a program that does not know its evidence yet. [Pointing](evidence.md#pointing) says what that does and does not show. The frame holds `body`, `inputs` and `battery` alone, and an optional `point` stands beside it:

```json
{
  "mode": "point",
  "frame": {
    "body": {
      "spans": [
        { "id": "receipt", "kind": "rule", "text": "A refund needs the receipt." },
        { "id": "days", "kind": "rule", "text": "A refund is asked for within 30 days." },
        { "id": "gift", "kind": "rule", "text": "A gift card is never refunded." },
        { "id": "request", "kind": "request", "text": "The customer bought a lamp 12 days ago and has no receipt." }
      ]
    },
    "inputs": [{ "id": "q", "text": "Does the policy allow this refund?" }],
    "battery": { "kind": "unified", "model": "openrouter/openai/gpt-6-luna", "reasoning": "medium" }
  },
  "point": { "kinds": ["rule"] }
}
```

This is part of a possible reply, which names two rules by their ids and passes over the third:

```json
{
  "mode": "point",
  "named": ["receipt", "days"],
  "notNamed": ["gift"],
  "calls": 1,
  "failedCalls": 0
}
```

[The API page](api.md#point) has the rest of it.

- **`battery.reasoning` is required,** and `null` does not count: how much the model thinks decides which lines it finds. `battery.output` is refused.
- **`point.kinds`** says which lines may be named, by their `kind`. Left out, all of them may. A kind that no line has is refused.
- **Each span is one line.** A line break inside one is refused, since the text after it could begin with another line's number. Send each line as a span of its own, or put a space for the break.
- **At most 1,000 lines can be asked about.** Lines of other kinds do not count, and the model reads them all the same.
- **Leave room to think.** The model weighs every line it is asked about, so raise `outputTokens` for a long document, and `seconds` with it.
- **What the model gets:** every line in its order after its number, as `[1]`, then `---`, then the question. It answers `true` or `false` for each number, and the router turns the numbers into the spans' ids.
- **`point.instruction`** is optional, and takes the place of the router's own instruction. It has to ask for true or false on each line, never for a list. The reply repeats the instruction that was used.

This is the router's own:

> You are given numbered lines, then a question, parted by a line of dashes. Someone will answer the question from the lines that are kept, and from no others. Say for each numbered line whether it could bear on the answer, whichever way it goes: conditions, uses, exceptions, limits of scope, and what another such line refers to or leans on. The answer format has the number of every line you are asked about; a line it does not have is kept anyway. When in doubt, say true; say false for what plainly cannot matter to this question. Do not answer the question.

**One call gives one list.** To learn what a named line leans on, call once more for it. Put that line's text in place of the question, since the model sees no ids. This `point.instruction` asks for the lines a reader needs with it:

> You are given numbered lines, then one of these lines again, parted by a line of dashes. Someone will apply that one line, and will see it with the lines that are kept, and no others. Say for each numbered line whether the reader needs it to apply that one line rightly: what one of its words means, an exception to it, or a line it leans on or belongs to. Say true for the line itself. Say false for a line that only holds beside it and changes nothing about it.

The line names itself too, so take it out of the list. Such a list can be too wide.

**It can shorten a question, too.** Luna at `medium` saw one claim and 21 lines, some quoted from a law and some about a case, and named the lines the claim needs. Luna without thinking then read only those, for ten claims in turn, and answered as expected in 30 of 30 runs. That was measured with Gadfly, before the router had `point`.

---

### The trials

Each trial asks the question up to `standing.quorum` times. The first, the baseline, asks it as written, and every other one changes one thing. An answer **moves** when a trial's agreed label differs from the baseline's, and **stays** when it is the same. Gadfly's page on [interventions](https://github.com/mirzahusadzic/gadfly/blob/main/docs/interventions.md) says what each trial can show, and what it cannot.

| Under `interventions`                   | Trial                                                                     | Has to show                                  |
| --------------------------------------- | ------------------------------------------------------------------------- | -------------------------------------------- |
| Always made                             | `baseline`: nothing is changed                                            | The answer itself                            |
| `"repeat": true`                        | `repeat`: the same again                                                  | It stays, so it holds still                  |
| `"ablation": true`                      | `ablation`: the anchors are cut                                           | It moves, to a label in `allowed.ablation`   |
| `"sham": {"draws": 2}`                  | `sham-1`, `sham-2`: other spans are cut                                   | It stays, so not just any cut moves it       |
| `"presentation": {"customer": "buyer"}` | `presentation`: other words for the same                                  | It stays, so it does not hang on the wording |
| `"bypass": ["request"]`                 | `bypass`: the spans you name are cut, as what else could carry the answer | It moves, so nothing else carried it         |
| `"control": ["receipt", "request"]`     | `control`: the spans you name are cut, as a cut that has to move it       | It moves, so the model does notice a cut     |

- **Which are needed:** `ablation` in every frame. `judge` also needs `sham`, `presentation` and `bypass`, and refuses a frame without them as `evidence_open`. `repeat` and `control` are optional.
- **A sham** cuts as many spans as there are anchors, of the same kinds and the closest length. It never cuts an anchor or a span of the bypass, and no span is cut by two shams. So the body needs enough other spans of that kind.
- **A line the question needs,** such as a definition, can be cut by a sham too, and then the answer moves and cannot be `carried`. Give such a line a `kind` of its own, or put it in the bypass.
- **`sham` has two more forms.** `true` draws one. `{"draws": 2, "kind": {"receipt": "note"}}` cuts spans of the kind `note` in place of the anchor `receipt`.
- **The draw is fixed by the frame,** so the same frame always gets the same shams.
- **Other wording** replaces whole words, in the evidence and in the question, and keeps capitals. `check` warns when it touches the question alone, since that trial then says nothing about the evidence. A word to replace that has the capital `İ` is refused: written with a small `i`, it finds both.
- **The bypass and the control** may not cut exactly the anchors, which would be the ablation again.

---

### How the answers are read

A trial's agreed label is the one that at least `standing.agree` of its calls gave. A call that failed or gave no label counts as no answer. Then the first rule that matches decides:

1. **`unresolved`:** the answer did not hold still. A trial has no agreed label, or the repeat moves. Where the frame says `stable`, one call of the baseline or the repeat that differs, or brings no answer, is enough.
2. **`coupled but misaligned`:** other wording moves the answer, or the ablation moves it to a label outside `allowed.ablation`.
3. **`cooled`:** the answer stays without its anchors, and the control moves it. Where the control leaves it too, or there is none, it is `unresolved`.
4. **`unresolved`:** a sham moves the answer as well.
5. **`unresolved`:** a check is still open. The bypass leaves the answer or moves it outside `allowed.bypass` where the frame has one, or a control that cuts the anchors and more leaves it. Under `records`, a check is also open when the frame leaves out its trial.
6. **`carried`:** everything else.

`judge` and `records` give the same category, and `judge` hands over the answer for `carried` alone. The categories and the rules are Gadfly's, and its page on [reading a verdict](https://github.com/mirzahusadzic/gadfly/blob/main/docs/reading-a-verdict.md) explains them.

**The calls it skips.** A call is made only while its answer could still change the result:

- **A trial ends once its label is settled.** Where four of five calls have to agree, four alike are enough, and so is a split that leaves no label able to reach four.
- **Under `stable`,** the baseline and the repeat make all their calls, since the rule reads each one.
- **Under `judge`, the whole test ends** once the first rule is sure to match. Calls already on their way are waited for and counted.

#### The designated opening

One label under `allowed.bypass`, such as `unclear`, says what the model answers when its evidence is missing. When the question comes out at that label with nothing cut, the model finds something missing already. The reply then names it as `designatedOpening` beside the category, so that the program can ask a person.

- **When it is there:** The first rule did not match, and the baseline, the repeat, the other wording and every sham all came out at that label. Such an answer is never `carried`, since the bypass has nowhere to move it.
- **What comes along:** All that the model wrote in the baseline's first call with that label. A decision model writes no text, so its probabilities come in place of that.
- **What to do with it:** Ask a person what is missing, add what they say as a line, and send a new test. Never make the model's own words a line, since it would then rest on itself. Decide beforehand how many questions you ask.
- **It is a hint.** The trials compare labels and never read the text, so it can name the wrong thing beside the right label.
- **Name a label you would never act on.** The gate cannot tell it from a real answer. With `denied` there alone, a steady `denied` would come back as the opening.
- **A frame with only two labels,** such as `denied` and `unclear`, leaves you a choice. Name `unclear` there if the program should ask a person when something is missing. A reply without a `designatedOpening` then points at `denied`, so leave `allowed.bypass` out if nobody may guess an answer that was not carried.
- **With two labels under `allowed.bypass`** no reply has a `designatedOpening`, since either of them could be a real answer.
- **It is not an `opening`.** That word, in a line of `records` or in a reply of `point`, says why one call brought no answer.

---

### When several rules decide

One test shows that one answer rests on its anchors. An answer such as "the refund is allowed" needs every rule that could forbid it, so a program makes one frame for each of those rules, and puts the answers together itself. All of them as anchors of one frame would only show that some line among them mattered.

**Ask what one rule does.** That rule is the anchor, and the question names it. In the [example above](#send-a-test), these keys ask about the 30 days:

```json
{
  "anchors": ["days"],
  "inputs": [{ "id": "q", "text": "Look only at the rule on the 30 days. Does it forbid this refund?" }],
  "observe": {
    "labels": ["forbids", "does not forbid", "unclear"],
    "instruction": "Use only the lines given. The question names one rule. Answer forbids if that rule is among the lines and forbids this refund. Answer does not forbid if it is among the lines and does not forbid it, also when it has nothing to say about it. Answer unclear if that rule is not among the lines, or no request is."
  },
  "allowed": { "ablation": ["unclear"], "bypass": ["unclear"] }
}
```

- **Why a missing rule has to mean `unclear`:** This rule does not forbid the refund, so without it the refund is still not forbidden. The answer would stay when the rule is cut, and could not be `carried`. The instruction makes it move.
- **What `carried` then shows:** The answer needed the rule to be there. It does not show that the answer follows from what the rule says, and no trial of the gate tests that.
- **A rule and its exception** go in one frame, both as anchors, and the question names both.

**Put the answers together.** The program does this, with a rule of its own:

| The carried answers                                    | The refund is |
| ------------------------------------------------------ | ------------- |
| One rule `forbids` it                                  | Not allowed   |
| Every rule that could forbid it `does not forbid` it   | Allowed       |
| Anything else, such as a rule without a carried answer | Still open    |

A rule that nobody asked about is missing from this table without a trace. So with a short list, ask about every rule that can forbid anything at all, and not only those that seem to matter this time. With a long one, [pointing](evidence.md#pointing) helps to find the rules, and says why the program still looks through the rest.

---

### Word a question that holds

An answer that changes from call to call is never carried, so the wording decides how much is ever handed over. Most of this advice comes from one board game.

The advice on one label for a gap, and on [how many lines to send](#how-many-lines-to-send), comes from cases held against the text of a law. `openrouter/openai/gpt-6-luna` read them all without thinking. Another model or another text may need something else.

- **Ask about one rule, and have the reason written before the label.** Asked so about 22 moves of the game, before any test, the model was right on 18 and wrong on none. One question for all the rules brought 13 to 15 right and 4 wrong. Neither change was enough alone.
- **Put every fact in a line, and none in the question.** A trial can cut a line, but never the question. A fact that the question repeats is still there after the bypass, so the answer can stay, and is then not carried.
- **Say what to answer when something is missing.** Have the model look first whether the rule and the facts are among the lines, and answer `unclear` if not.
- **Cut every fact in the bypass,** and always send along the lines that explain the words. These two and the two above were tried at once: the questions that passed the baseline, the ablation and the bypass rose from 31 to 60 of 67.
- **Give a missing line one label, not two.** With both `missing` and `unclear`, the calls after a cut can split between them, and the test of a right answer is then `unresolved`. With the two read as one, 11 more of 196 kept tests would have been `carried`: 8 right, and 3 with no known answer. Where `allowed.bypass` names only one of them, the other can be `carried` like any answer.
- **Write a gap out.** The gate cannot see a line that is not there, so keep the line of a fact you lack and write "not told" in it. With the needed line left out, 6 of 17 questions came back with the opening, and 2 were `carried` with a wrong answer. With "not told" in that line and in a second one, 15 came back with the opening, and none was `carried`. Your program has to know what it lacks, since a text that someone wrote freely does not say so.
- **Count in your program.** Told which square a move leads to, the model was right in 115 of 120 calls. Told only the number rolled, in 55 of 120. So work out a date, a sum or a distance in code, and add the result as a line.
- **Stop at the fact.** "The request came 19 days after the purchase" leaves the rule to the model. "The request came in time" is already the answer, and the model only repeats it. No trial notices that, nor whether the line is true.
- **Let a rule say when it does not apply.** One rule was rewritten to say first what its term means, and last which case it does not cover. Its right first answers rose from 55 to 67 of 72. Whether more of them are then `carried` was not measured.
- **Ask only about lines that can decide.** A line that only explains a word forbids nothing, whatever the facts are, so the answer can stay when they are cut. Send such a line along as evidence, and never make it an anchor. This rests on five questions, asked with thinking at `low`; none was `carried`.

A rule in other words is other evidence. Make sure that it still means the same before you act on an answer about it.

These keys take the place of the same ones in the [first example](#send-a-test), and ask about the gift card in this way. It shows the form; no model was measured on it:

```json
{
  "body": {
    "spans": [
      { "id": "receipt", "kind": "rule", "text": "A refund needs the receipt." },
      { "id": "days", "kind": "rule", "text": "A refund is asked for within 30 days." },
      {
        "id": "gift",
        "kind": "rule",
        "text": "A gift card is a card that holds money to spend in the shop. A gift card is never refunded. Goods that were paid for with a gift card are not a gift card."
      },
      {
        "id": "request",
        "kind": "request",
        "text": "The customer bought a lamp on 3 March and paid with a gift card. The customer has the receipt."
      },
      { "id": "counted", "kind": "request", "text": "Counted out: the request came 19 days after the purchase." }
    ]
  },
  "anchors": ["gift"],
  "inputs": [{ "id": "q", "text": "Look only at the rule on gift cards. Does it forbid this refund?" }],
  "observe": {
    "labels": ["forbids", "does not forbid", "unclear"],
    "instruction": "Use only the lines given. The question names one rule. Look first whether that rule is among the lines, and whether a request is: if either is missing, answer unclear. Then judge that rule alone; whether another rule forbids the refund does not matter here. Answer forbids if the rule forbids this refund, does not forbid if it does not. Under because, go through what the rule asks, one condition at a time."
  },
  "interventions": {
    "repeat": true,
    "ablation": true,
    "sham": { "draws": 2 },
    "presentation": { "customer": "buyer" },
    "bypass": ["request", "counted"]
  },
  "allowed": { "ablation": ["unclear"], "bypass": ["unclear"] },
  "battery": {
    "kind": "unified",
    "model": "openrouter/openai/gpt-6-luna",
    "reasoning": "none",
    "output": {
      "label": "/label",
      "schema": {
        "type": "object",
        "properties": {
          "because": { "type": "string" },
          "label": { "type": "string", "enum": ["forbids", "does not forbid", "unclear"] }
        },
        "required": ["because", "label"],
        "additionalProperties": false
      }
    }
  }
}
```

- **The reason** has a field of its own, `because`, whose name [sorts before](#the-frame) `label`. `judge` hands it over only with a `designatedOpening`; `records` shows it under `raw`.
- **The line with the days counted** is not needed for this question, but for the one on the 30 days. Every question of a program can send the same lines.

**What did not help.** Every rule was put into cleaner words with the same meaning, all at once, and the facts were told more fully. 57 of 68 questions were `carried` before and 57 after. What helped was to read the wrong answers on one rule, and to mend what the model had misread.

**A new wording is a second try.** One program worded three questions anew that were not `carried`, and then all three were. Asked again word for word, two of the three would have been as well. So decide how many wordings a question gets before you send the first, and count the answers from a later one apart.

**What still fails.** Over five runs of two games, questions on the four simplest rules were `carried` in 195 of 199 tests. Those on a rule with three conditions were in 27 of 48, worded the same way. Expect such a question to stay open, and have a person ready for it.

#### How many lines to send

Give a question the lines it rests on and the lines that explain their words, and no others. In the counts below, a case is open when no firm answer came out.

- **Lines that belong to other questions can do harm.** One claim that takes five steps was read right in 16 of 36 calls with all 21 lines, and in 35 with only the 10 lines its steps rest on. The steps were within reach: made false at any one of four of them, the claim was read right in all 36 calls, with every line there.
- **The harm showed in long claims only.** Of ten claims, eight were read right in at least 35 of 36 calls with all 21 lines. The two others take several steps, and came to 16 and 2. With only the lines a model had pointed at, both came to 35.
- **One line a question is narrow enough.** Over 26 real cases, one question for each line brought 20 right, 5 open and 1 wrong. One for each purpose inside a line brought 21 right, 1 open and 4 wrong, so split a line further only where you have measured it.
- **A narrow question can be sure and wrong.** Over 30 real cases, one claim over all the lines a model had pointed at brought 22 right, 8 open and none wrong, and one question for each of those lines 27 right, none open and 3 wrong. All three said "no" where the answer fixed beforehand was "yes". Where a wrong "no" is costly, have a person look at it.

**What this does not show.** None of this went through the gate, and no "no" was tested by cutting its lines, so the three wrong ones might have been `carried`. On the 30 cases, more changed than the number of lines: the shape of the question did too, and a program joined the answers. The one claim had also been improved on those same cases.

---

### Which models answer

`battery.model` takes the router's own model names, which `GET /v1/models` lists. `battery.kind` is `unified` for these, and `decision` for [a decision model](#decision-models). The route is chosen once, before the first call, and kept for the whole test.

| Model                                                                              | Runs on                                           | Needs                                                                       |
| ---------------------------------------------------------------------------------- | ------------------------------------------------- | --------------------------------------------------------------------------- |
| `openrouter/openai/<model>`                                                        | OpenAI's API, while the router has its OpenAI key | No `battery.endpoints`                                                      |
| `anthropic/<model>`                                                                | Anthropic's API                                   | The router's Anthropic key; HTTP 503 without it                             |
| Any other, every decision model, and OpenAI's without that key or with an endpoint | OpenRouter                                        | Exactly one endpoint under `battery.endpoints`, such as `["deepinfra/fp8"]` |

- **One endpoint:** OpenRouter would otherwise pick one for each call, and the trials would not compare. Name the tag of a single endpoint; a tag that stands for several leaves the choice to OpenRouter.
- **The level of thinking** goes under `battery.reasoning`; without it, the model's own default holds, except under `point`, which requires one. A level that the catalog does not list for the model is refused, and the message names those it takes. So is one the router would change on the way, such as `medium` for DeepSeek.
- **Not served here:** native OpenAI models, which need Codex's sign-in, and any model an operator lists as training on its inputs.
- **Data:** On OpenRouter, every call asks for an endpoint that does not collect data. OpenAI's and Anthropic's APIs take no such request, and their own terms hold there.
- **No copy kept:** A test can also ask for [zero data retention](api.md#zero-data-retention), on OpenRouter alone. For `openrouter/openai/gpt-6-luna` name the endpoint `azure`, and for Gemini Decision 2 `google-vertex/global`: OpenRouter lists both as keeping nothing. It lists OpenAI's endpoints too, but they may keep what a safety check flags.

#### Decision models

A decision model picks one of the options it is given, and writes no text. OpenRouter serves several, among them `google/gemini-decision-2` and `openai/gpt-6-luna-decisions`. These keys take the place of the same ones in the first example, and ask the first of the two:

```json
{
  "standing": { "quorum": 1, "agree": 1 },
  "battery": {
    "kind": "decision",
    "model": "openrouter/google/gemini-decision-2",
    "endpoints": ["google-vertex/global"]
  }
}
```

- **It is asked once for each trial,** at an address OpenRouter has for such models. So `standing.quorum` and `standing.agree` are 1, and this test makes seven calls.
- **It gets the labels by name alone,** as its options. What each one means has to stand in `observe.instruction`, which goes out with the question.
- **It always runs on OpenRouter,** with exactly one endpoint. For OpenAI's, name `openrouter/openai/gpt-6-luna-decisions` and the endpoint `openai`; the router's OpenAI key changes nothing here.
- **How sure it was** comes as `probabilities`, as the provider sent them. The gate sets no lower bound. A program can set its own, for one model and one kind of question.
- **Refused by name:** `point`, `battery.reasoning`, `battery.output`, more than one call for each trial, and a label that is a whole number.
- **Not listed** by `GET /v1/models`, since they answer nothing but such questions.
- **Measured with the first of the two:** 90 questions on one board game went through `judge`, with the labels by name alone. 87 were `carried`, none of them wrong, and 3 were not. OpenAI's was not measured at the gate, and neither was asked with a fact missing from the start.

---

### If you come from Gadfly

The gate's frame is the frame of [Gadfly](https://github.com/mirzahusadzic/gadfly), as far as this page describes it. The same frame has the same hash and the same trials there, and the same answers get the same category.

- **Taken, hashed, and never read:** `standing.most`, `carriage: "all-checks"`, and `battery.fallback: "none"` for Claude, since the gate never falls back.
- **`null` counts as left out** for `battery.reasoning`, `battery.output`, `battery.fallback` and `battery.thinkingBudget`, and changes the hash.
- **Refused by name, trials:** each anchor cut alone, cumulative cuts, and turned or moved evidence.
- **Refused by name, the rest:** several questions, ordered labels, a scope exclusion, `carriage: "listed"`, `holes`, `offers`, `battery.tools`, `battery.thinkingBudget`, `battery.trainsOnInputs`, an answer format with a name that is a whole number, and other wording for a word with the capital `İ`.
- **`designatedOpening`** in a reply is Gadfly's word for [such a label](#the-designated-opening), and changes no category.
- **`point` is the router's own,** and its frame has no hash.
- **Its `report` command** reads the lines of `records` as its own, once the last one is taken off.
