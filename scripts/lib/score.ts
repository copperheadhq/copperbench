// Verdict computation (STANDARD.md section 7) and the failure taxonomy
// (section 11). Deterministic, and no LLM participates in either.

import type { Outcome } from './assertions.ts';
import type { Evidence } from './evidence.ts';

/**
 * `unscoreable` is a fourth verdict the standard's two do not cover, and it
 * earns its place: when a required assertion could not be evaluated, the run is
 * neither a pass nor a model failure, and folding it into either would corrupt
 * a headline. Unscoreable runs are excluded from pass rate and reported
 * separately, the same way incomparable records are segregated rather than
 * averaged.
 */
export type Verdict = 'pass' | 'fail' | 'unscoreable';

export interface Score {
  verdict: Verdict;
  /** Weighted fraction of all assertions passed. Never a headline number. */
  partialCredit: number;
  /** First required assertion that did not pass; drives failure classification. */
  firstFailedRequired: string | undefined;
  failureCategory: string | undefined;
  outcomes: Outcome[];
}

/**
 * Exit paths that end a run for a reason outside the model: the provider
 * failed or timed out a turn, or the saved login hit its usage limit. Such a
 * run measured the provider, not the model, so it is `unscoreable`: recorded,
 * kept out of every pass rate, and counted separately, like a run whose
 * required check could not be evaluated.
 */
export const INFRASTRUCTURE_EXITS: ReadonlySet<string> = new Set([
  'provider-error',
  'session-limit',
  // router track (add-router-track R3): no router on this machine measured nothing
  'router-unavailable',
]);

/**
 * A provider error that is the model's limit, not an outage: the provider
 * refused a turn because the conversation no longer fits the model's context
 * window. Another model on the same task would carry on, so the run is a
 * `fail` of category `context-exhausted`, not `unscoreable` (D30).
 */
const CONTEXT_OVERFLOW = new RegExp(
  [
    'input tokens exceed the configured limit', // Azure OpenAI
    'context[_ ]length[_ ]exceeded', // OpenAI error code
    'maximum context length', // OpenAI message
    'exceeds? the (model\'?s )?context window',
    'prompt is too long', // Anthropic
    'exceed context limit', // Anthropic: "input length and `max_tokens` exceed context limit"
    'exceeds the maximum number of tokens allowed', // Vertex AI
  ].join('|'),
  'i',
);

/** Whether a run-failed reason says the conversation outgrew the model's context window. */
export function isContextOverflow(reason: string | undefined): boolean {
  return reason !== undefined && CONTEXT_OVERFLOW.test(reason);
}

/**
 * `exitPath` overrides the transcript's when the runner, not copperhead, ended
 * the run: a run killed at its wall-clock cap writes no run-end event.
 * `expectedOutcome` is the task's, which tells a correct refusal from a false one.
 */
export function scoreRun(outcomes: Outcome[], ev: Evidence, exitPath?: string, expectedOutcome?: string): Score {
  const required = outcomes.filter((o) => o.required);
  const failed = required.filter((o) => o.status === 'fail');
  const blocked = required.filter((o) => o.status === 'unevaluable');

  const totalWeight = outcomes.reduce((a, o) => a + o.weight, 0);
  const passedWeight = outcomes.filter((o) => o.status === 'pass').reduce((a, o) => a + o.weight, 0);
  const partialCredit = totalWeight === 0 ? 0 : passedWeight / totalWeight;

  const exit = exitPath ?? ev.transcript.exitPath();
  const reason = ev.transcript.of('run-failed').at(-1)?.['reason'];
  const overflow = exit === 'provider-error' && isContextOverflow(typeof reason === 'string' ? reason : undefined);
  let verdict: Verdict;
  if (overflow) verdict = 'fail';
  else if (exit !== undefined && INFRASTRUCTURE_EXITS.has(exit)) verdict = 'unscoreable';
  else if (failed.length > 0) verdict = 'fail';
  else if (blocked.length > 0) verdict = 'unscoreable';
  else verdict = 'pass';

  const firstFailedRequired = (failed[0] ?? blocked[0])?.id;

  return {
    verdict,
    partialCredit,
    firstFailedRequired,
    failureCategory: verdict === 'fail' ? (overflow ? 'context-exhausted' : classify(failed, exit, expectedOutcome)) : undefined,
    outcomes,
  };
}

/**
 * Derived from deterministic signals only: the run-end exit path and the first
 * failed required assertion (D11).
 *
 * `wrong-target` is the category that matters most and is easiest to lose. A
 * run that verifies, commits cleanly, and did the wrong thing looks like a
 * success from every angle except the end-state assertion, so it is kept
 * distinct from turn-budget and repair-exhausted.
 */
function classify(failed: Outcome[], exit: string | undefined, expected: string | undefined): string {
  const first = failed[0];

  // A refusal is false only where the task did not call for one. On a refusal
  // task the run refused correctly, and what failed is classified below.
  if (exit === 'refused' && expected !== 'refusal') return 'false-refusal';
  if (exit === 'turn-budget-exhausted') return 'turn-budget';
  // copperhead's exit path is `repair-cycles-exhausted` (src/agent/transcript.ts);
  // the shorter spelling is the category's name, not an exit path.
  if (exit === 'repair-cycles-exhausted') return 'repair-exhausted';
  // A run the runner killed at its wall-clock cap, or one that made no progress.
  if (exit === 'stalled' || exit === 'cap-exceeded') return 'stalled';
  if (exit === 'commit-failed') return 'commit-failed';
  if (exit === 'obligation-open') return 'obligation-open';
  // router track (R3): the router itself failed, or a layout constraint kept it from running
  if (exit === 'router-error') return 'router-error';
  if (exit === 'route-blocked') return 'route-blocked';

  if (first === undefined) return 'wrong-target';

  switch (first.type) {
    case 'exit_path_in':
    case 'refusal_cites_budget':
      // The run finished the wrong way (an edit where a refusal was due), or
      // refused without naming the budget that forced it.
      return exit === 'done' || exit === 'refused' ? 'wrong-target' : 'tool-protocol';
    case 'diff_ratio_max':
    case 'files_touched_subset':
    case 'file_unchanged':
      return 'constraint-violation';
    case 'drift_clean':
      return 'drift-left';
    case 'constraint_registered':
      return 'constraint-violation';
    case 'commit_count':
      return 'commit-failed';
    case 'unrouted_max':
      // router track: the route ran and left connections unrouted
      return 'incomplete-route';
    default:
      // Verification passed and the run committed, but the requested change was
      // not made.
      return 'wrong-target';
  }
}
