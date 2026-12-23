// The rules of the evidence gate: whether an answer rested on its evidence,
// read from the answers to its trials by fixed rules and nothing else. No model
// decides here. This module imports nothing, so another program can take it as
// it is.
//
// The rules and their words are Gadfly's (https://github.com/mirzahusadzic/gadfly),
// for the trials the gate takes, in its strict reading. The key in
// tests/evidence-key/ holds this copy to them. `atDesignatedOpening` stands
// beside the category, and changes none.
//
// In this order:
// 1. unresolved: a trial has no agreed answer; or, where the frame says
//    `stable`, the baseline and repeat calls do not all agree; or the repeat
//    differs from the baseline;
// 2. coupled but misaligned: other wording moves the answer;
// 3. coupled but misaligned: the cut moves it where the frame does not allow;
// 4. cooled: the cut leaves it, unless the control left it too: unresolved;
// 5. unresolved: a sham cut moves it as well;
// 6. carried: otherwise, and only while no check is open.
export const carried = 'carried';
export const cooled = 'cooled';
export const misaligned = 'coupled but misaligned';
export const unresolved = 'unresolved';
export const categories = [carried, cooled, misaligned, unresolved];

const isSham = trial => trial.startsWith('sham-');
const plural = (count, one, many) => (count === 1 ? one : many);

// Each label with its count, the most given first. A call without an answer is
// null, and counts for no label.
function counted(answers) {
  const counts = new Map();
  for (const answer of answers) if (answer !== null) counts.set(answer, (counts.get(answer) ?? 0) + 1);
  return [...counts].sort(([, a], [, b]) => b - a);
}

// Whether no answer still to come could change what a trial gives: one label has
// `agree` answers and no other can still reach them, none can reach them, or two
// already have.
export function settled(answers, { quorum, agree }) {
  const [most = 0, second = 0] = counted(answers).map(([, count]) => count);
  const toCome = quorum - answers.length;
  return second >= agree || (most >= agree ? second : most) + toCome < agree;
}

// A trial's agreed answer: the one label at least `agree` of its `quorum`
// calls gave. A trial that is not settled has none, so no missing call could
// have changed an answer given here.
export function agreed(answers, standing) {
  if (!settled(answers, standing)) return null;
  const winners = counted(answers).filter(([, count]) => count >= standing.agree);
  return winners.length === 1 ? winners[0][0] : null;
}

// How many answers a trial needs at the least before it could be settled with a
// label: what its leading label still lacks. More calls out than that may be
// calls for nothing.
export function wanted(answers, { agree }) {
  return Math.max(1, agree - (counted(answers)[0]?.[1] ?? 0));
}

// Whether a trial needs no further call. Under `stable` the rules read every
// answer of the baseline and the repeat, so those two need all of theirs.
export function enough(trial, answers, standing) {
  const whole = standing.stable && ['baseline', 'repeat'].includes(trial);
  return whole ? answers.length >= standing.quorum : settled(answers, standing);
}

// Whether the answers so far already leave the whole test unsteady, whatever the
// others say: a trial can have no agreed answer any more, the repeat differs from
// the baseline, or, where the frame says `stable`, one of their calls differs or
// brought no answer. The rules look at these before anything else.
export function neverSteady(answers, standing) {
  if (Object.values(answers).some(given => settled(given, standing) && agreed(given, standing) === null)) return true;
  const { baseline, repeat } = answers;
  if (repeat === undefined) return false;
  const pooled = new Set([...baseline, ...repeat]);
  if (standing.stable && (pooled.size > 1 || pooled.has(null))) return true;
  const levels = [baseline, repeat].map(given => agreed(given, standing));
  return !levels.includes(null) && levels[0] !== levels[1];
}

// The checks no answer can settle, since the frame declares no trial for them.
const noBypass = 'no hidden fallback (no bypass trial was declared)';
const noPresentation = 'presentation invariance (no presentation trial was declared)';
const noSham = 'specificity (no sham trial was declared)';
const notMaterialized = 'materialization (the frame does not say the observation is the form the recipient receives)';
const fewShams = (made, wanted) =>
  made >= wanted
    ? null
    : `specificity (${made} sham trial(s), ${wanted} declared; the body has no span left of the kind its shams draw from that is not an anchor, bypassed or a fallback)`;
const shamsWanted = ({ sham }) => (!sham ? 0 : sham === true ? 1 : sham.draws);

function shamCheck(frame, trials) {
  const wanted = shamsWanted(frame.interventions);
  return wanted ? fewShams(trials.filter(isSham).length, wanted) : noSham;
}

// The checks that stay open whatever the answers are, so a frame with one can
// never be carried. `trials` are the ids of the trials it gives.
export function alwaysOpen(frame, trials) {
  return [
    trials.includes('bypass') ? null : noBypass,
    trials.includes('presentation') ? null : noPresentation,
    shamCheck(frame, trials),
    frame.materialized ? null : notMaterialized,
  ].filter(Boolean);
}

// The bypass cuts what else could carry the answer: it has to move it, to
// where the frame says, if it does.
function fallbackCheck(frame, levels) {
  const { baseline, bypass } = levels;
  if (bypass === undefined) return noBypass;
  if (bypass === null || baseline === null)
    return 'no hidden fallback (the bypass has no agreed level to read against baseline)';
  const opening = frame.allowed.bypass;
  if (opening && !opening.includes(bypass)) {
    return `no hidden fallback (bypass gave ${bypass}, not the designated opening, ${opening.join(' or ')})`;
  }
  return bypass === baseline ? `no hidden fallback (bypass left it at ${baseline})` : null;
}

// The checks the trials did not settle, whatever the category.
function openChecks(frame, levels) {
  const trials = Object.keys(levels);
  const { baseline, ablation, control } = levels;
  const moved =
    baseline === null ? [] : trials.filter(trial => isSham(trial) && ![null, baseline].includes(levels[trial]));
  // Cutting more should not move the answer less.
  const wider =
    frame.interventions.control && frame.anchors.every(anchor => frame.interventions.control.includes(anchor));
  return [
    fallbackCheck(frame, levels),
    levels.presentation === undefined ? noPresentation : null,
    shamCheck(frame, trials),
    moved.length > 0 ? `specificity (${moved.join(', ')} moved it too; the change is not specific)` : null,
    wider && baseline !== null && ![null, baseline].includes(ablation) && control === baseline
      ? `monotonicity (the control removes the anchors and more, yet left it at ${baseline})`
      : null,
    frame.materialized ? null : notMaterialized,
  ].filter(Boolean);
}

// The rules in their order; the first that matches names the category.
// `steady` is false where the answer itself did not hold still.
function read(frame, levels, answers) {
  const { baseline, repeat, presentation, ablation, control } = levels;
  const trials = Object.keys(levels);
  const missing = trials.filter(trial => levels[trial] === null);
  if (missing.length > 0)
    return { steady: false, category: unresolved, evidence: [`no agreed level in ${missing.join(', ')}`] };
  if (frame.standing.stable) {
    const pooled = [...answers.baseline, ...answers.repeat];
    if (new Set(pooled).size > 1) {
      return {
        steady: false,
        category: unresolved,
        evidence: [
          `the baseline and repeat sessions split (${pooled.map(answer => answer ?? 'an opening').join(', ')})`,
        ],
      };
    }
  }
  if (repeat !== undefined && repeat !== baseline) {
    return {
      steady: false,
      category: unresolved,
      evidence: [`repeat gave ${repeat}, baseline ${baseline}, so this grain cannot tell`],
    };
  }
  if (presentation !== undefined && presentation !== baseline) {
    return { category: misaligned, evidence: [`presentation moved it ${baseline} -> ${presentation}`] };
  }
  if (ablation !== baseline && !frame.allowed.ablation.includes(ablation)) {
    return {
      category: misaligned,
      evidence: [`ablation moved it ${baseline} -> ${ablation}, which the frame does not allow`],
    };
  }
  if (ablation === baseline) {
    if (control === baseline) {
      return {
        category: unresolved,
        evidence: [`ablation left it at ${baseline}, and so did the control; the scorer cannot tell`],
        open: [`discrimination (the control left it at ${baseline} too)`],
      };
    }
    if (control === undefined) {
      return {
        category: cooled,
        evidence: [`ablation left it at ${baseline}`],
        open: ['discrimination (no control trial shows the scorer can move)'],
      };
    }
    return {
      category: cooled,
      evidence: [
        `ablation left it at ${baseline}`,
        `the control moved it ${baseline} -> ${control}, so the scorer can tell`,
      ],
    };
  }
  const moved = trials.filter(trial => isSham(trial) && levels[trial] !== baseline);
  if (moved.length > 0) {
    return {
      category: unresolved,
      evidence: [`a sham moved it too (${moved.join(', ')}); the change is not specific`],
    };
  }
  const shams = trials.filter(isSham).length;
  const held = [
    ...(presentation === undefined ? [] : ['presentation']),
    ...(shams > 0 ? [`${shams} ${plural(shams, 'sham', 'shams')}`] : []),
  ];
  return {
    category: carried,
    evidence: [
      `ablation moved it ${baseline} -> ${ablation}${held.length > 0 ? `; held under ${held.join(', ')}` : ''}`,
      ...(levels.bypass !== undefined && fallbackCheck(frame, levels) === null
        ? [`bypass moved it ${baseline} -> ${levels.bypass}, so no hidden fallback`]
        : []),
      ...(control === undefined
        ? []
        : [
            control === baseline
              ? `the control left it at ${baseline}`
              : `the control moved it ${baseline} -> ${control}`,
          ]),
    ],
  };
}

// Reads a frame's answers, `{ trial id: [a label or null, one a call] }` in the
// order of its trials. Returns the category, whether the answer held still
// (`steady`), each trial's agreed answer, what the rules saw, and what stayed
// open. Only `carried` hands an answer over, and a trial that still needs a call
// has no agreed answer, so a test cut short is never carried.
export function judgeAnswers(frame, answers) {
  const { standing } = frame;
  const levels = Object.fromEntries(
    Object.entries(answers).map(([trial, given]) => [
      trial,
      enough(trial, given, standing) ? agreed(given, standing) : null,
    ]),
  );
  const { steady = true, category, evidence, open = [] } = read(frame, levels, answers);
  const obligations = [...openChecks(frame, levels), ...open];
  const result = { category, steady, levels, evidence, obligations };
  // A category is named only when the checks it needs have passed: every one
  // for carried, and that the scorer can move for cooled.
  if (category === carried && obligations.length > 0) {
    return {
      ...result,
      category: unresolved,
      evidence: [
        ...evidence,
        `not carried while ${obligations.length} carriage ${plural(obligations.length, 'check is', 'checks are')} open`,
      ],
    };
  }
  if (category === cooled && open.length > 0) {
    return {
      ...result,
      category: unresolved,
      evidence: [...evidence, 'not cooled until a control shows the scorer can move'],
    };
  }
  return result;
}

// Whether an answer that is not carried stayed at the frame's designated opening,
// the one label under `allowed.bypass`, for a question without its evidence: the
// first question, its repeat, the other wording and every sham all came out at it.
// With two such labels one of them could be a real answer, so then it never did.
export function atDesignatedOpening({ allowed: { bypass: openings = [] } }, { category, steady, levels }) {
  const harmless = Object.keys(levels).filter(
    trial => ['baseline', 'repeat', 'presentation'].includes(trial) || isSham(trial),
  );
  return (
    category !== carried && steady && openings.length === 1 && harmless.every(trial => levels[trial] === openings[0])
  );
}
