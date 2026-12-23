import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  agreed,
  alwaysOpen,
  atDesignatedOpening,
  categories,
  enough,
  judgeAnswers,
  neverSteady,
  settled,
} from '../router/evidence-rules.mjs';

// Holds the evidence gate's rules to tests/evidence-key/.
const key = name => JSON.parse(readFileSync(new URL(`evidence-key/${name}.json`, import.meta.url), 'utf8'));
const codes = key('verdicts').codes;
const verdict = ({ category, steady }) => ({ category, steady });
const expected = code => verdict(codes[code]);

test('evidence key: a trial has the one answer enough of its calls gave', () => {
  for (const { quorum, agree, yes, no, none, gives } of key('agreed').cases) {
    const answers = [...Array(yes).fill('yes'), ...Array(no).fill('no'), ...Array(none).fill(null)];
    assert.equal(agreed(answers, { quorum, agree }), gives);
  }
});

test('evidence key: a trial is settled once no answer to come could change it', () => {
  const { cases } = key('settled');
  assert.equal(cases.length, 959);
  for (const { quorum, agree, yes, no, unclear, none, settled: over, gives } of cases) {
    const answers = [
      ...Array(yes).fill('yes'),
      ...Array(no).fill('no'),
      ...Array(unclear).fill('unclear'),
      ...Array(none).fill(null),
    ];
    const standing = { quorum, agree };
    assert.deepEqual(
      [settled(answers, standing), agreed(answers, standing)],
      [over, gives],
      JSON.stringify({ standing, answers }),
    );
  }
});

test('evidence: a test is given up as unsteady only when no answers to come could make it steady', () => {
  const [{ frame }] = key('frames').frames;
  const lists = [[]];
  for (const list of lists) if (list.length < 3) for (const next of ['yes', 'no', null]) lists.push([...list, next]);
  const whole = lists.filter(({ length }) => length === 3);
  const others = { ablation: Array(3).fill('unclear') };
  for (const stable of [false, true]) {
    for (const agree of [1, 2, 3]) {
      const standing = { quorum: 3, agree, stable };
      const steady = new Set(
        whole.flatMap(baseline =>
          whole
            .filter(repeat => judgeAnswers({ ...frame, standing }, { baseline, repeat, ...others }).steady)
            .map(repeat => JSON.stringify([baseline, repeat])),
        ),
      );
      assert.ok(steady.size > 0 && steady.size < whole.length ** 2);
      // Every beginning of a pair that came out steady could still be steady.
      const hopeful = new Set(
        [...steady]
          .map(pair => JSON.parse(pair))
          .flatMap(([baseline, repeat]) =>
            [0, 1, 2, 3].flatMap(a =>
              [0, 1, 2, 3].map(b => JSON.stringify([baseline.slice(0, a), repeat.slice(0, b)])),
            ),
          ),
      );
      for (const baseline of lists) {
        for (const repeat of lists) {
          const never = neverSteady({ baseline, repeat, ...others }, standing);
          const said = JSON.stringify([baseline, repeat]);
          assert.ok(!(never && hopeful.has(said)), JSON.stringify({ standing, baseline, repeat }));
          // Once every answer is there, it says what the rules say.
          if (baseline.length + repeat.length === 6)
            assert.equal(never, !steady.has(said), JSON.stringify({ standing, baseline, repeat }));
        }
      }
    }
  }
  // Any other trial without an agreed answer is enough, and the repeat is optional.
  const standing = { quorum: 3, agree: 2 };
  assert.equal(neverSteady({ baseline: ['yes', 'yes'], ablation: ['no', null] }, standing), false);
  assert.equal(neverSteady({ baseline: ['yes', 'yes'], ablation: [null, null] }, standing), true);
});

test('evidence: a trial that still needs a call has no answer, so a test cut short is never carried', () => {
  const [{ frame }] = key('frames').frames;
  const { control, ...interventions } = frame.interventions;
  const all = {
    baseline: 'yes',
    repeat: 'yes',
    ablation: 'unclear',
    'sham-1': 'yes',
    'sham-2': 'yes',
    presentation: 'yes',
    bypass: 'unclear',
  };
  const read = (stable, short = {}) => {
    const answers = Object.fromEntries(
      Object.entries(all).map(([trial, label]) => [trial, Array(short[trial] ?? 5).fill(label)]),
    );
    return judgeAnswers(
      { ...frame, interventions, allowed: { ablation: ['unclear'] }, standing: { quorum: 5, agree: 4, stable } },
      answers,
    ).category;
  };
  for (const stable of [false, true]) {
    assert.equal(read(stable), 'carried');
    for (const trial of Object.keys(all)) {
      // The fifth call decides nothing, but where the frame wants every one read.
      const needsAll = stable && ['baseline', 'repeat'].includes(trial);
      assert.equal(enough(trial, Array(4).fill('yes'), { quorum: 5, agree: 4, stable }), !needsAll);
      assert.equal(read(stable, { [trial]: 4 }), needsAll ? 'unresolved' : 'carried', trial);
      assert.equal(read(stable, { [trial]: 3 }), 'unresolved', trial);
    }
  }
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
      const read = verdict(
        judgeAnswers(frame, Object.fromEntries(trials.map((trial, index) => [trial, picked[index]]))),
      );
      const { category, steady } = codes[wanted[at]];
      if (read.category !== category || read.steady !== steady)
        assert.fail(`${frame.name}, combination ${at}: ${JSON.stringify(read)}, not ${wanted[at]}`);
    }
  }
});

test('evidence key: the first answers are read against the repeat, answer by answer', () => {
  const { repeats, rows, 'one failed call in': failed } = key('steady');
  const [{ frame }] = key('frames').frames;
  const { control, ...interventions } = frame.interventions;
  const five = answer => Array(5).fill(answer);
  const judge = (others, given, stable) =>
    verdict(
      judgeAnswers(
        { ...frame, interventions, allowed: { ablation: ['unclear'] }, standing: { quorum: 5, agree: 4, stable } },
        {
          baseline: five(others),
          repeat: five(others),
          ablation: five('unclear'),
          'sham-1': five(others),
          'sham-2': five(others),
          presentation: five(others),
          bypass: five('unclear'),
          ...given,
        },
      ),
    );
  for (const { stable, baseline, others, verdicts } of rows) {
    for (const [index, repeat] of repeats.entries()) {
      assert.deepEqual(
        judge(others, { baseline, repeat }, stable),
        expected(verdicts[index]),
        `${stable} ${JSON.stringify([baseline, repeat])}`,
      );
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
  for (const { from, frame: name, results, levels, verdict: code, 'gadfly says': says, 'open checks': open } of key(
    'kept',
  ).runs) {
    const read = judgeAnswers(frames.get(name), results);
    assert.deepEqual(verdict(read), expected(code), from);
    assert.deepEqual(
      { levels: read.levels, evidence: read.evidence, obligations: read.obligations },
      { levels, evidence: says, obligations: open },
      from,
    );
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

// Every pattern of agreed labels the trials of a test can come to, null for none,
// with what the rules make of it.
function* patterns(asked, trials) {
  const labels = [...asked.observe.labels, null];
  for (let at = 0; at < labels.length ** trials.length; at += 1) {
    const given = Object.fromEntries(
      trials.map((trial, index) => [trial, [labels[Math.floor(at / labels.length ** index) % labels.length]]]),
    );
    const judged = judgeAnswers(asked, given);
    yield { given, judged, opening: atDesignatedOpening(asked, judged) };
  }
}
const sevenTrials = ['baseline', 'repeat', 'ablation', 'sham-1', 'sham-2', 'presentation', 'bypass'];

test('evidence: an answer stays at the designated opening where nothing harmless moved it, and is never carried', () => {
  const [{ frame }] = key('frames').frames;
  const { control, ...interventions } = frame.interventions;
  const harmless = ['baseline', 'repeat', 'presentation', 'sham-1', 'sham-2'];
  const count = openings => {
    const asked = {
      ...frame,
      interventions,
      standing: { quorum: 1, agree: 1 },
      allowed: { ablation: frame.observe.labels, ...(openings ? { bypass: openings } : {}) },
    };
    let stayed = 0;
    for (const { given, judged, opening } of patterns(asked, sevenTrials)) {
      const isCarried = judged.category === 'carried';
      const all = openings?.length === 1 && harmless.every(trial => given[trial][0] === openings[0]);
      if (opening !== (all && judged.steady && !isCarried)) assert.fail(JSON.stringify({ openings, given, opening }));
      // One such label can never be carried, so no answer is given back in this way in place of a carried one.
      assert.ok(!(isCarried && openings?.length === 1 && given.baseline[0] === openings[0]));
      if (opening) stayed += 1;
    }
    return stayed;
  };
  assert.equal(count(['unclear']), 9);
  for (const openings of [undefined, ['unclear', 'no']]) assert.equal(count(openings), 0);
});

test('evidence: a category but carried rules out no label the answer could have been', () => {
  const [{ frame }] = key('frames').frames;
  const { control, ...interventions } = frame.interventions;
  let read = 0;
  for (const labels of [
    ['yes', 'no', 'unclear'],
    ['yes', 'unclear'],
  ]) {
    for (const ablation of [['unclear'], ['yes', 'unclear'], labels]) {
      for (const bypass of [undefined, ['unclear'], labels]) {
        for (const withControl of [false, true]) {
          const asked = {
            ...frame,
            observe: { ...frame.observe, labels },
            interventions: withControl ? { ...interventions, control } : interventions,
            standing: { quorum: 1, agree: 1 },
            allowed: { ablation, ...(bypass ? { bypass } : {}) },
          };
          const seen = new Map();
          for (const { given, judged, opening } of patterns(asked, [
            ...sevenTrials,
            ...(withControl ? ['control'] : []),
          ])) {
            read += 1;
            // An answer at the designated opening is told by its label.
            if (judged.category === 'carried' || opening) continue;
            if (!seen.has(judged.category)) seen.set(judged.category, new Set());
            seen.get(judged.category).add(given.baseline[0]);
          }
          for (const [category, could] of seen) {
            assert.ok(categories.includes(category));
            assert.deepEqual(
              labels.filter(label => !could.has(label)),
              [],
              JSON.stringify({ category, labels, ablation, bypass, withControl }),
            );
          }
          assert.equal(seen.has('cooled'), withControl);
        }
      }
    }
  }
  assert.equal(read, 9 * (4 ** 7 + 4 ** 8 + 3 ** 7 + 3 ** 8));
});
