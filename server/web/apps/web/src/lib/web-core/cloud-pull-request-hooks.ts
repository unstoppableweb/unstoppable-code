import 'server-only';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { HookTriggerName } from '@canopy/protocol/hook-triggers';
import type { CloudHookEvent } from './cloud-hooks';

export interface CloudPullRequestObservation {
  readonly repository: string;
  readonly number: number;
  readonly url: string;
  readonly state: 'open' | 'draft' | 'closed' | 'merged';
  readonly headSha: string;
  readonly openedAt: string;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly checks: readonly CloudPullRequestCheck[];
  readonly checksComplete: boolean;
  readonly hasConflicts: boolean | null;
}

export interface CloudPullRequestCheck {
  readonly key: string;
  readonly name: string;
  readonly status: 'success' | 'failure' | 'pending' | 'neutral' | 'attention';
  readonly run: string | null;
}

const CheckSchema = z.strictObject({
  key: z.string().max(1100),
  name: z.string().max(1024),
  status: z.enum(['success', 'failure', 'pending', 'neutral', 'attention']),
  run: z.string().max(1024).nullable(),
});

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
  finished: z.string().max(64).nullable(),
  passed: z.string().max(64).nullable(),
  hasConflicts: z.boolean().nullable(),
});

export const CloudPullRequestHookStateSchema = z.strictObject({
  v: z.literal(1),
  generation: z.int().min(0),
  pull: PullSchema.nullable(),
});
export type CloudPullRequestHookState = z.output<
  typeof CloudPullRequestHookStateSchema
>;

type Pull = NonNullable<CloudPullRequestHookState['pull']>;

export function parseCloudPullRequestHookState(
  value: unknown,
): CloudPullRequestHookState | null {
  const parsed = CloudPullRequestHookStateSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function isOpen(pull: Pick<Pull, 'state'>): boolean {
  return pull.state === 'open' || pull.state === 'draft';
}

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

export function cloudPullRequestHookPull(
  previous: CloudPullRequestHookState | null,
  observed: CloudPullRequestObservation | null,
): Pull | null {
  if (observed === null) return null;
  const before = samePull(previous, observed);
  const sameHead = before !== null && before.headSha === observed.headSha;
  const seen = new Set(observed.checks.map((check) => check.key));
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

function finishedSetSignature(
  checks: readonly CloudPullRequestCheck[],
): string {
  return digest(
    [...checks]
      .map((check) => [check.key, check.status, check.run ?? ''])
      .sort((left, right) => left.join('\0').localeCompare(right.join('\0'))),
  );
}

interface CheckSet {
  readonly checks: readonly CloudPullRequestCheck[];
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

interface Trigger {
  readonly name: HookTriggerName;
  readonly checks?: readonly CloudPullRequestCheck[];
}

function newMatches(
  previous: readonly CloudPullRequestCheck[],
  current: readonly CloudPullRequestCheck[],
  matches: (check: CloudPullRequestCheck) => boolean,
): CloudPullRequestCheck[] {
  const before = new Set(previous.filter(matches).map((check) => check.key));
  return current.filter((check) => matches(check) && !before.has(check.key));
}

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

export const CLOUD_PULL_REQUEST_NEW_WINDOW_MS = 60 * 60_000;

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

export interface CloudPullRequestHookStateStore {
  read(repositoryExternalId: string): Promise<unknown>;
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

export interface CloudPullRequestHookCheckpoint {
  readonly repositoryExternalId: string;
  readonly stored: unknown;
}

export interface CloudPullRequestHookLook {
  readonly worktreeExternalId: string;
  readonly checkpoint: CloudPullRequestHookCheckpoint;
  readonly observed: CloudPullRequestObservation | null;
  readonly signal?: AbortSignal;
}

export interface CloudPullRequestHookObserver {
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

export function createCloudPullRequestHookObserver(deps: {
  readonly store: CloudPullRequestHookStateStore;
  readonly now?: () => Date;
}): CloudPullRequestHookObserver {
  const now = deps.now ?? ((): Date => new Date());
  async function observe(look: CloudPullRequestHookLook): Promise<boolean> {
    const { repositoryExternalId } = look.checkpoint;
    const pastDeadline = (): boolean => look.signal?.aborted === true;
    let stored = look.checkpoint.stored;
    const previous = parseCloudPullRequestHookState(stored);
    if (look.observed !== null && look.observed.checks.length > CHECKS_MAX)
      return true;
    let changes = cloudPullRequestHookChanges(previous, look.observed, now());
    const pull = cloudPullRequestHookPull(previous, look.observed);
    if (pastDeadline()) return false;
    if (previous === null && changes.length > 0) {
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
    if (kept !== null && changes.length === 0 && sameState(kept.pull, pull))
      return true;
    return deps.store.commit(repositoryExternalId, {
      state: {
        v: 1,
        generation:
          kept === null && changes.length === 0
            ? 0
            : (kept?.generation ?? 0) + 1,
        pull,
      },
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
