import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { agreed, alwaysOpen, judgeAnswers } from '../router/evidence-rules.mjs';

// Holds the evidence gate's rules to tests/evidence-key/.
const key = name => JSON.parse(readFileSync(new URL(`evidence-key/${name}.json`, import.meta.url), 'utf8'));
const codes = key('verdicts').codes;
const verdict = ({ category, steady }) => ({
  category, judge: category === 'carried' ? 'released' : `held, not ${steady ? 'shown' : 'steady'}`,
});
const expected = code => ({ category: codes[code].category, judge: codes[code].judge });

test('evidence key: a trial has the one answer enough of its calls gave', () => {
  for (const { quorum, agree, yes, no, none, gives } of key('agreed').cases) {
    const answers = [...Array(yes).fill('yes'), ...Array(no).fill('no'), ...Array(none).fill(null)];
    assert.equal(agreed(answers, { quorum, agree }), gives);
  }
  // Fewer calls than the quorum give no answer, however they agree.
  assert.equal(agreed(['yes', 'yes'], { quorum: 3, agree: 2 }), null);
});

test('evidence key: every combination of agreed answers gets its verdict', () => {
  for (const { frame, trials, answers, combinations, verdicts } of key('verdicts').frames) {
    const wanted = verdicts.split(' ').flatMap(run => Array(Number(run.slice(0, -1))).fill(run.at(-1)));
    assert.equal(wanted.length, combinations);
    const { quorum } = frame.standing;
    const given = answers.map(answer => Array(quorum).fill(answer));
    for (let at = 0; at < combinations; at += 1) {
      let rest = at;
      const picked = [];
      for (let digit = trials.length; digit > 0; digit -= 1) {
        picked.unshift(given[rest % answers.length]);
        rest = Math.floor(rest / answers.length);
      }
      const read = verdict(judgeAnswers(frame, Object.fromEntries(trials.map((trial, index) => [trial, picked[index]]))));
      const { category, judge } = codes[wanted[at]];
      if (read.category !== category || read.judge !== judge) assert.fail(`${frame.name}, combination ${at}: ${JSON.stringify(read)}, not ${wanted[at]}`);
    }
  }
});

test('evidence key: the first answers are read against the repeat, answer by answer', () => {
  const { repeats, rows, 'one failed call in': failed } = key('steady');
  const [{ frame }] = key('frames').frames;
  const { control, ...interventions } = frame.interventions;
  const five = answer => Array(5).fill(answer);
  const judge = (others, given, stable) => verdict(judgeAnswers(
    { ...frame, interventions, allowed: { ablation: ['unclear'] }, standing: { quorum: 5, agree: 4, stable } },
    { baseline: five(others), repeat: five(others), ablation: five('unclear'), 'sham-1': five(others), 'sham-2': five(others),
      presentation: five(others), bypass: five('unclear'), ...given },
  ));
  for (const { stable, baseline, others, verdicts } of rows) {
    for (const [index, repeat] of repeats.entries()) {
      assert.deepEqual(judge(others, { baseline, repeat }, stable), expected(verdicts[index]), `${stable} ${JSON.stringify([baseline, repeat])}`);
    }
  }
  // One failed call is harmless in any trial, but for the first ones under `stable`.
  for (const [trial, code] of Object.entries(failed)) {
    const usual = ['ablation', 'bypass'].includes(trial) ? 'unclear' : 'yes';
    const once = { [trial]: [null, ...Array(4).fill(usual)] };
    assert.deepEqual(judge('yes', once, false), expected(code), trial);
    assert.deepEqual(judge('yes', once, true), expected(['baseline', 'repeat'].includes(trial) ? 'b' : code), trial);
  }
});

test('evidence key: kept runs get the verdict, the lines and the open checks', () => {
  const frames = new Map(key('frames').frames.map(({ frame }) => [frame.name, frame]));
  for (const { from, frame: name, results, levels, verdict: code, 'gadfly says': says, 'open checks': open } of key('kept').runs) {
    const read = judgeAnswers(frames.get(name), results);
    assert.deepEqual(verdict(read), expected(code), from);
    assert.deepEqual({ levels: read.levels, evidence: read.evidence, obligations: read.obligations }, { levels, evidence: says, obligations: open }, from);
  }
});

test('evidence: a frame with a check no answer can settle is never carried', () => {
  let never = 0;
  for (const { frame, trials, verdicts } of key('verdicts').frames) {
    const open = alwaysOpen(frame, trials);
    assert.equal(/\dC/.test(verdicts), open.length === 0, `${frame.name}: ${open}`);
    if (open.length > 0) never += 1;
  }
  assert.ok(never > 0);
});
