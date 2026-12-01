// ---------------------------------------------------------------------------
// A cloud worktree's pull request hooks (CAN-6882, plan CP-48): the PR sweep
// (`cloud-pull-requests.ts`, REG-3026) fires them from what changed since
// its last look, as desktop's PR poller fires a local worktree's
// (`github-pr-hook-state.ts`).
//
// - The sweep keeps, per worktree repository, the pull request state the
//   hooks last fired from (`pullRequestHookState`). The first look at a
//   repository only records it: nothing that happened before fires.
// - A pull request it hadn't seen open fires `pr:create`, then what its
//   checks and mergeability already show, as a first desktop snapshot does.
//   One that merges or closes fires `pr:merged` or `pr:closed`. While it is
//   open, its checks fire as desktop's do: a check that newly fails
//   (`pr:checks:fail`) or passes (`pr:checks:pass`), a new finished set of
//   checks, a rerun's included (`pr:checks:finished`, with `:has-fail` when
//   one failed), all passing (`pr:checks:pass:all`), and conflicts that
//   appear (`pr:merge-conflicts`). A new head starts its checks afresh, and
//   an unknown mergeability keeps the last known one.
// - Checks are told apart by their app and name (a status by its context),
//   never by display name alone. A finished set, or one all passing, fires
//   once per set of runs: the state keeps the last one's signature, so a
//   partly read list, which never finishes, doesn't make it fire again.
// - Each change's occurrence key names the pull request, the trigger, the
//   head and the state's generation, which advances with every write of the
//   state, and a check change the checks' runs too. A look's events are
//   accepted into the hooks' inbox (`cloud-hooks.ts`) in the transaction
//   that writes its state, only over the state read before the look sampled
//   GitHub: a look retried after a failure names the same occurrences, an
//   overlapping one accepts nothing, and any later change is a new one.
// - Reviews, comments, labels and the merge queue aren't read by the sweep,
//   so their triggers don't fire from it.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { HookTriggerName } from '@canopy/protocol/hook-triggers';
import type { CloudHookEvent } from './cloud-hooks';

/** What one sweep saw of a repository's pull request. */
export interface CloudPullRequestObservation {
  /** `owner/name` on GitHub. */
  readonly repository: string;
  readonly number: number;
  readonly url: string;
  readonly state: 'open' | 'draft' | 'closed' | 'merged';
  readonly headSha: string;
  /** When it was opened (ISO). */
  readonly openedAt: string;
  readonly headBranch: string;
  readonly baseBranch: string;
  /** The head's checks that were read. */
  readonly checks: readonly CloudPullRequestCheck[];
  /** Every check of the head was read: only then can all be finished. */
  readonly checksComplete: boolean;
  /** Null while GitHub hasn't computed mergeability. */
  readonly hasConflicts: boolean | null;
}

export interface CloudPullRequestCheck {
  /** The check across its runs (`PullRequestCheckIdentity.key`). */
  readonly key: string;
  readonly name: string;
  /**
   * `attention`: finished, but neither passing nor failing (action
   * required, stale), as desktop counts them.
   */
  readonly status: 'success' | 'failure' | 'pending' | 'neutral' | 'attention';
  /**
   * The check run's (or status's) own identity and time, so a rerun with
   * the same outcome reads as a new run; null when GitHub gave none.
   */
  readonly run: string | null;
}

const CheckSchema = z.strictObject({
  key: z.string().max(1100),
  name: z.string().max(1024),
  status: z.enum(['success', 'failure', 'pending', 'neutral', 'attention']),
  run: z.string().max(1024).nullable(),
});

/** The most checks a state keeps; a pull request with more isn't tracked. */
const CHECKS_MAX = 5000;

const PullSchema = z.strictObject({
  repository: z.string().min(3).max(201),
  number: z.int().min(1),
  url: z.string().max(2048),
  state: z.enum(['open', 'draft', 'closed', 'merged']),
  headSha: z.string().max(64),
  headBranch: z.string().max(512),
  baseBranch: z.string().max(512),
  checks: z.array(CheckSchema).max(CHECKS_MAX),
  checksComplete: z.boolean(),
  /** The signature of the head's last finished set of checks. */
  finished: z.string().max(64).nullable(),
  /** The signature of the head's last set of checks all passing. */
  passed: z.string().max(64).nullable(),
  hasConflicts: z.boolean().nullable(),
});

/** `CloudWorktreeRepository.pullRequestHookState`, version 1. */
export const CloudPullRequestHookStateSchema = z.strictObject({
  v: z.literal(1),
  /** Advances with every write of the state. */
  generation: z.int().min(0),
  pull: PullSchema.nullable(),
});
export type CloudPullRequestHookState = z.output<
  typeof CloudPullRequestHookStateSchema
>;

type Pull = NonNullable<CloudPullRequestHookState['pull']>;

/** A stored state, or null when it was never written or can't be read. */
export function parseCloudPullRequestHookState(
  value: unknown,
): CloudPullRequestHookState | null {
  const parsed = CloudPullRequestHookStateSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function isOpen(pull: Pick<Pull, 'state'>): boolean {
  return pull.state === 'open' || pull.state === 'draft';
}

/** The earlier look at the same pull request, if the state holds one. */
function samePull(
  previous: CloudPullRequestHookState | null,
  observed: CloudPullRequestObservation,
): Pull | null {
  const before = previous?.pull ?? null;
  return before !== null &&
    before.repository === observed.repository &&
    before.number === observed.number
    ? before
    : null;
}

/**
 * What a look leaves for the next: its pull request, with the last known
 * mergeability kept while GitHub recomputes it, as desktop keeps it.
 */
export function cloudPullRequestHookPull(
  previous: CloudPullRequestHookState | null,
  observed: CloudPullRequestObservation | null,
): Pull | null {
  if (observed === null) return null;
  const before = samePull(previous, observed);
  const sameHead = before !== null && before.headSha === observed.headSha;
  const seen = new Set(observed.checks.map((check) => check.key));
  // A partly read list updates the checks it read and keeps the others the
  // head showed before.
  const checks = [
    ...observed.checks,
    ...(sameHead && !observed.checksComplete
      ? before.checks.filter((check) => !seen.has(check.key))
      : []),
  ].map((check) => ({
    key: check.key,
    name: check.name,
    status: check.status,
    run: check.run,
  }));
  const set: CheckSet = { checks, complete: observed.checksComplete };
  const signature = finishedSetSignature(checks);
  return {
    repository: observed.repository,
    number: observed.number,
    url: observed.url,
    state: observed.state,
    headSha: observed.headSha,
    headBranch: observed.headBranch,
    baseBranch: observed.baseBranch,
    checks,
    checksComplete: observed.checksComplete,
    finished: allFinished(set) ? signature : sameHead ? before.finished : null,
    passed: allPassed(set) ? signature : sameHead ? before.passed : null,
    hasConflicts:
      observed.hasConflicts === null && before !== null && isOpen(observed)
        ? before.hasConflicts
        : observed.hasConflicts,
  };
}

/** One change a look fires. */
export interface CloudPullRequestHookChange {
  readonly triggerName: HookTriggerName;
  readonly occurrenceKey: string;
}

function isFailing(check: CloudPullRequestCheck): boolean {
  return check.status === 'failure';
}
function isPassing(check: CloudPullRequestCheck): boolean {
  return check.status === 'success';
}
function isFinished(check: CloudPullRequestCheck): boolean {
  return check.status !== 'pending';
}
function isPassAllEligible(check: CloudPullRequestCheck): boolean {
  return check.status === 'success' || check.status === 'neutral';
}

function digest(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(value), 'utf8')
    .digest('hex');
}

/** A set's identity: every check's key, outcome and run. */
function finishedSetSignature(
  checks: readonly CloudPullRequestCheck[],
): string {
  return digest(
    [...checks]
      .map((check) => [check.key, check.status, check.run ?? ''])
      .sort((left, right) => left.join('\0').localeCompare(right.join('\0'))),
  );
}

/** A head's checks as one look saw them. */
interface CheckSet {
  readonly checks: readonly CloudPullRequestCheck[];
  /** Every check was read; an unread one may still be running. */
  readonly complete: boolean;
}

function allFinished(set: CheckSet): boolean {
  return set.complete && set.checks.length > 0 && set.checks.every(isFinished);
}

function allPassed(set: CheckSet): boolean {
  return (
    set.complete && set.checks.length > 0 && set.checks.every(isPassAllEligible)
  );
}

/** A check change, with the checks that make it: what names it once. */
interface Trigger {
  readonly name: HookTriggerName;
  readonly checks?: readonly CloudPullRequestCheck[];
}

/** Checks that match now and didn't before, by key. */
function newMatches(
  previous: readonly CloudPullRequestCheck[],
  current: readonly CloudPullRequestCheck[],
  matches: (check: CloudPullRequestCheck) => boolean,
): CloudPullRequestCheck[] {
  const before = new Set(previous.filter(matches).map((check) => check.key));
  return current.filter((check) => matches(check) && !before.has(check.key));
}

/** What the head's checks were before a look, as the state keeps them. */
interface ChecksBefore {
  readonly checks: readonly CloudPullRequestCheck[];
  readonly finished: string | null;
  readonly passed: string | null;
}

const NO_CHECKS_BEFORE: ChecksBefore = {
  checks: [],
  finished: null,
  passed: null,
};

/** The check and conflict triggers between two looks at an open pull request. */
function checkAndConflictTriggers(
  was: ChecksBefore,
  wasConflicted: boolean,
  next: Pull,
): Trigger[] {
  const triggers: Trigger[] = [];
  const failing = newMatches(was.checks, next.checks, isFailing);
  if (failing.length > 0)
    triggers.push({ name: 'pr:checks:fail', checks: failing });
  const passing = newMatches(was.checks, next.checks, isPassing);
  if (passing.length > 0)
    triggers.push({ name: 'pr:checks:pass', checks: passing });
  // A set fires once by its runs: a rerun that finishes between looks is a
  // new set, a list read again is not.
  if (next.passed !== null && next.passed !== was.passed)
    triggers.push({ name: 'pr:checks:pass:all', checks: next.checks });
  if (next.finished !== null && next.finished !== was.finished) {
    triggers.push({ name: 'pr:checks:finished', checks: next.checks });
    if (next.checks.some(isFailing))
      triggers.push({
        name: 'pr:checks:finished:has-fail',
        checks: next.checks,
      });
  }
  if (!wasConflicted && next.hasConflicts === true)
    triggers.push({ name: 'pr:merge-conflicts' });
  return triggers;
}

/**
 * How long after it was opened a pull request the hooks have no state for
 * yet counts as new: the sweep first sees a worktree once its pull request
 * is recorded, so a just-opened one still fires `pr:create`, while one that
 * was open long before the hooks tracked it is only recorded.
 */
export const CLOUD_PULL_REQUEST_NEW_WINDOW_MS = 60 * 60_000;

/**
 * What changed between the stored state and a look, in desktop's dispatch
 * order, keyed by the generation the look's write will take. With no state
 * yet, a pull request opened within the new window is new; anything else
 * is only recorded.
 */
export function cloudPullRequestHookChanges(
  previous: CloudPullRequestHookState | null,
  observed: CloudPullRequestObservation | null,
  now: Date,
): CloudPullRequestHookChange[] {
  const next = cloudPullRequestHookPull(previous, observed);
  if (next === null || observed === null) return [];
  const opened = Date.parse(observed.openedAt);
  const isNew =
    Number.isFinite(opened) &&
    now.getTime() - opened <= CLOUD_PULL_REQUEST_NEW_WINDOW_MS;
  if (previous === null && !isNew) return [];
  const generation = (previous?.generation ?? 0) + 1;
  // A check change names the checks that make it, by their runs: a retried
  // look names the same, a rerun new ones, whatever else changed.
  const change = (trigger: Trigger): CloudPullRequestHookChange => ({
    triggerName: trigger.name,
    occurrenceKey: `github:${next.repository}#${next.number}:${trigger.name}:${next.headSha}:${generation}${
      trigger.checks === undefined
        ? ''
        : `:${finishedSetSignature(trigger.checks).slice(0, 16)}`
    }`,
  });
  const before = samePull(previous, observed);
  if (before === null) {
    // A pull request it hadn't seen: it was opened since, with what its
    // checks already show.
    if (!isOpen(next)) return [];
    return [
      change({ name: 'pr:create' }),
      ...checkAndConflictTriggers(NO_CHECKS_BEFORE, false, next).map(change),
    ];
  }
  const triggers: Trigger[] = [];
  if (isOpen(before) && isOpen(next))
    triggers.push(
      ...checkAndConflictTriggers(
        // A new head's checks start afresh.
        before.headSha === next.headSha ? before : NO_CHECKS_BEFORE,
        before.hasConflicts === true,
        next,
      ),
    );
  if (before.state !== 'merged' && next.state === 'merged')
    triggers.push({ name: 'pr:merged' });
  if (isOpen(before) && next.state === 'closed')
    triggers.push({ name: 'pr:closed' });
  return triggers.map(change);
}

/** Where the sweep keeps a repository's hook state. */
export interface CloudPullRequestHookStateStore {
  read(repositoryExternalId: string): Promise<unknown>;
  /**
   * In one transaction, while the stored value is still `expected` (as
   * read): writes the state and accepts the events into the hooks' inbox,
   * each once by its occurrence. Answers false, with nothing written or
   * accepted, when another look wrote the state since. Past `signal`'s
   * deadline, even inside the transaction, it throws and rolls back.
   */
  commit(
    repositoryExternalId: string,
    change: {
      readonly state: CloudPullRequestHookState;
      readonly expected: unknown;
      readonly events: readonly CloudHookEvent[];
      readonly signal?: AbortSignal;
    },
  ): Promise<boolean>;
}

/**
 * A repository's stored state, read before its look samples GitHub: the
 * look keeps its state only over this one, so a look that sampled earlier
 * never replaces what a later one kept.
 */
export interface CloudPullRequestHookCheckpoint {
  readonly repositoryExternalId: string;
  readonly stored: unknown;
}

/** What the sweep's refresh of one worktree repository observed. */
export interface CloudPullRequestHookLook {
  readonly worktreeExternalId: string;
  readonly checkpoint: CloudPullRequestHookCheckpoint;
  readonly observed: CloudPullRequestObservation | null;
  /** The sweep's deadline: nothing more is accepted or written past it. */
  readonly signal?: AbortSignal;
}

/**
 * The sweep's hooks: `checkpoint` before a look samples GitHub, then
 * `observe` accepts the look's changes with its state, answering whether
 * the state now holds the look (false when it didn't).
 */
export interface CloudPullRequestHookObserver {
  /** Null when the state can't be read: the look then keeps none. */
  checkpoint(
    repositoryExternalId: string,
  ): Promise<CloudPullRequestHookCheckpoint | null>;
  observe(look: CloudPullRequestHookLook): Promise<boolean>;
}

function sameState(
  left: CloudPullRequestHookState['pull'],
  right: CloudPullRequestHookState['pull'],
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Accepts the hook events of a look's changes with its state, in one
 * commit. A look that couldn't commit leaves the earlier state, so the next
 * look accepts its changes under the same occurrences, which the hooks take
 * once; the worker fires the accepted events.
 */
export function createCloudPullRequestHookObserver(deps: {
  readonly store: CloudPullRequestHookStateStore;
  readonly now?: () => Date;
}): CloudPullRequestHookObserver {
  const now = deps.now ?? ((): Date => new Date());
  async function observe(look: CloudPullRequestHookLook): Promise<boolean> {
    const { repositoryExternalId } = look.checkpoint;
    // Read at each step: the deadline passes while the look waits.
    const pastDeadline = (): boolean => look.signal?.aborted === true;
    let stored = look.checkpoint.stored;
    const previous = parseCloudPullRequestHookState(stored);
    if (look.observed !== null && look.observed.checks.length > CHECKS_MAX)
      // Too many checks to keep: the pull request isn't tracked.
      return true;
    let changes = cloudPullRequestHookChanges(previous, look.observed, now());
    const pull = cloudPullRequestHookPull(previous, look.observed);
    if (pastDeadline()) return false;
    if (previous === null && changes.length > 0) {
      // A new pull request on the first look: mark the repository tracked
      // first, so a retry past the new window still takes it as new.
      const tracked: CloudPullRequestHookState = {
        v: 1,
        generation: 0,
        pull: null,
      };
      if (
        !(await deps.store.commit(repositoryExternalId, {
          state: tracked,
          expected: stored,
          events: [],
          ...(look.signal === undefined ? {} : { signal: look.signal }),
        }))
      )
        return false;
      stored = tracked;
      changes = cloudPullRequestHookChanges(tracked, look.observed, now());
      if (pastDeadline()) return false;
    }
    const kept = parseCloudPullRequestHookState(stored);
    // Every write takes a new generation, so a change after it is a new
    // occurrence; an unchanged look writes nothing.
    if (kept !== null && changes.length === 0 && sameState(kept.pull, pull))
      return true;
    return deps.store.commit(repositoryExternalId, {
      state: {
        v: 1,
        // The generation the look's changes were keyed by; a silent first
        // look starts at 0.
        generation:
          kept === null && changes.length === 0
            ? 0
            : (kept?.generation ?? 0) + 1,
        pull,
      },
      // Only over the state read before the look sampled GitHub: a look
      // that sampled earlier leaves a later one's state, and its events.
      expected: stored,
      ...(look.signal === undefined ? {} : { signal: look.signal }),
      events:
        pull === null
          ? []
          : changes.map(({ triggerName, occurrenceKey }) => ({
              worktreeId: look.worktreeExternalId,
              triggerName,
              occurrenceKey,
              pullRequest: {
                repository: pull.repository,
                number: pull.number,
                url: pull.url,
                branch: pull.headBranch,
                baseBranch: pull.baseBranch,
              },
            })),
    });
  }
  return {
    async checkpoint(repositoryExternalId) {
      return {
        repositoryExternalId,
        stored: await deps.store.read(repositoryExternalId),
      };
    },
    observe,
  };
}
