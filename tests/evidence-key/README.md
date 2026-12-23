# The answer key of the evidence gate

What the gate's format, trials and rules have to give, as plain files. They were made from [Gadfly](https://github.com/mirzahusadzic/gadfly) 0.20.1 (commit `917f751`), the library whose frame the gate takes, without a model or a network.

Each file says what it holds under `about`, and keeps one case a line. The `tests/evidence*.test.mjs` files hold the router to every case. A difference is a fault in the router's copy, until someone shows it is one in the library.

| File             | Holds                                                         |
| ---------------- | ------------------------------------------------------------- |
| `canonical.json` | JSON values, their one text and its hash                      |
| `renames.json`   | What other wording makes of a text                            |
| `draws.json`     | The seeded numbers, and the spans each sham cuts              |
| `frames.json`    | Whole frames with their hash, trials, texts and first request |
| `labels.json`    | The label read from an answer                                 |
| `agreed.json`    | When the calls of a trial agree                               |
| `settled.json`   | When a trial may stop before its last call                    |
| `verdicts.json`  | The verdict for every combination of agreed answers           |
| `steady.json`    | The first question's answers against the repeat's             |
| `kept.json`      | Kept runs of the library's examples, read strictly            |
| `refused.json`   | Requests refused before any call                              |

Lines under `gadfly says` are there to read. The router refuses in words of its own.
