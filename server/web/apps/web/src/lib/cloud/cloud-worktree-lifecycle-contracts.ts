// ---------------------------------------------------------------------------
// Cloud worktrees: the lifecycle and recover request bodies (REG-3022 C6).
//
// Browser-safe: zod and the worktree contracts only, so the client can build
// these bodies from the same types the routes parse.
//
// Every body is exactly one action, told apart by its one required key; the
// objects are strict, so a body naming two actions, a caller-supplied
// repository, owner or ref, or anything unknown is refused before a service
// runs.
//
// `POST /api/cloud/worktrees/[worktreeId]/lifecycle`:
// - `{ state, expectedRevision, wake?, cancelProvisioning? }` moves the
//   worktree's lifecycle, fenced by the `lifecycleRevision` the caller saw:
//   restore (`active`), archive (`archived`; a READY worktree goes through its
//   archive job, and `wake` is the user's billable consent to wake a sleeping
//   sandbox to save it), delete (`deleted`) and purge (`purged`).
//   `cancelProvisioning` (archived or deleted only, never with `wake`) is the
//   explicit cancel of an unfinished setup into retention, with no checkpoint.
// - `{ choice, expectedArchiveAttempt }` is the user's choice on a blocked
//   archive (`retry`, `discard`, `cancel`, `wake`), fenced by the
//   `archive.attempt` the caller saw.
// - `{ continueArchive: true, expectedArchiveAttempt, expectedRevision }`
//   continues that exact unblocked archive; it cannot start or choose.
// `DELETE /api/cloud/worktrees/[worktreeId]?mode=archive|delete&
// expectedRevision=` is the lifecycle body `{ state: 'archived' | 'deleted' }`
// (its query is parsed server-side, `cloud-worktree-route.ts`).
//
// `POST /api/cloud/worktrees/[worktreeId]/recover`:
// - `{ source, expectedRevision, branchName? }` starts an explicit rebuild
//   from the source the user chose; a branch only for `pushed-branch`.
// - `{ choice, expectedRevision }` is the user's choice on the running
//   recovery (`retry`, `cancel`).
// - `{ verify: true, wake? }` verifies the current sandbox; `wake` is the
//   explicit (billable) resume a restored worktree whose verification is
//   deferred needs before it runs again.
// ---------------------------------------------------------------------------

import { z } from 'zod';
import {
  isGitBranchName,
  type CloudWorktreeErrorCode,
} from './cloud-worktree-contracts';

/** The lifecycle states a worktree can be moved to. */
export const CLOUD_WORKTREE_LIFECYCLE_STATES = [
  'active',
  'archived',
  'deleted',
  'purged',
] as const;
export type CloudWorktreeLifecycleTarget =
  (typeof CLOUD_WORKTREE_LIFECYCLE_STATES)[number];

/** The choices a blocked archive can offer (`archive.block.choices`). */
export const CLOUD_WORKTREE_ARCHIVE_CHOICE_NAMES = [
  'retry',
  'discard',
  'cancel',
  'wake',
] as const;
export type CloudWorktreeArchiveChoiceName =
  (typeof CLOUD_WORKTREE_ARCHIVE_CHOICE_NAMES)[number];

/** The sources a rebuild can start from; never a silent default. */
export const CLOUD_WORKTREE_RECOVER_SOURCES = [
  'checkpoint',
  'pushed-branch',
  'base',
] as const;
export type CloudWorktreeRecoverSourceName =
  (typeof CLOUD_WORKTREE_RECOVER_SOURCES)[number];

/** The choices a running recovery can offer (`recovery.block.choices`). */
export const CLOUD_WORKTREE_RECOVERY_CHOICE_NAMES = [
  'retry',
  'cancel',
] as const;
export type CloudWorktreeRecoveryChoiceName =
  (typeof CLOUD_WORKTREE_RECOVERY_CHOICE_NAMES)[number];

const revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const archiveAttempt = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

const transitionBodySchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('active'), expectedRevision: revision }),
  z.strictObject({
    state: z.literal('archived'),
    expectedRevision: revision,
    wake: z.boolean().optional(),
    cancelProvisioning: z.boolean().optional(),
  }),
  z.strictObject({
    state: z.literal('deleted'),
    expectedRevision: revision,
    cancelProvisioning: z.boolean().optional(),
  }),
  z.strictObject({ state: z.literal('purged'), expectedRevision: revision }),
]);

const archiveChoiceBodySchema = z.strictObject({
  choice: z.enum(CLOUD_WORKTREE_ARCHIVE_CHOICE_NAMES),
  expectedArchiveAttempt: archiveAttempt,
});

const archiveContinueBodySchema = z.strictObject({
  continueArchive: z.literal(true),
  expectedArchiveAttempt: archiveAttempt,
  expectedRevision: revision,
});

const lifecycleBodySchema = z.union([
  transitionBodySchema,
  archiveChoiceBodySchema,
  archiveContinueBodySchema,
]);

/** What a client sends to the lifecycle route. */
export type CloudWorktreeLifecycleBody = z.input<typeof lifecycleBodySchema>;

const recoverStartBodySchema = z.discriminatedUnion('source', [
  z.strictObject({
    source: z.literal('checkpoint'),
    expectedRevision: revision,
  }),
  z.strictObject({ source: z.literal('base'), expectedRevision: revision }),
  z.strictObject({
    source: z.literal('pushed-branch'),
    expectedRevision: revision,
    branchName: z.string().optional(),
  }),
]);

const recoverChoiceBodySchema = z.strictObject({
  choice: z.enum(CLOUD_WORKTREE_RECOVERY_CHOICE_NAMES),
  expectedRevision: revision,
});

const verifyBodySchema = z.strictObject({
  verify: z.literal(true),
  wake: z.boolean().optional(),
});

const recoverBodySchema = z.union([
  recoverStartBodySchema,
  recoverChoiceBodySchema,
  verifyBodySchema,
]);

/** What a client sends to the recover route. */
export type CloudWorktreeRecoverBody = z.input<typeof recoverBodySchema>;

/** A parsed lifecycle request, as the lifecycle service layer applies it. */
export type CloudWorktreeLifecycleAction =
  | {
      readonly kind: 'transition';
      readonly state: CloudWorktreeLifecycleTarget;
      /** The `lifecycleRevision` the caller acted on. */
      readonly expectedRevision: number;
      /** Consent to wake (and bill) a sleeping sandbox to save it. */
      readonly wake: boolean;
      readonly cancelProvisioning: boolean;
    }
  | {
      readonly kind: 'archive-continue';
      readonly expectedArchiveAttempt: number;
      readonly expectedRevision: number;
    }
  | {
      readonly kind: 'archive-choice';
      readonly choice: CloudWorktreeArchiveChoiceName;
      /** The `archive.attempt` the caller saw. */
      readonly expectedArchiveAttempt: number;
    };

/** A parsed recover request. */
export type CloudWorktreeRecoverAction =
  | {
      readonly kind: 'start';
      readonly source: CloudWorktreeRecoverSourceName;
      readonly expectedRevision: number;
      readonly branchName?: string;
    }
  | {
      readonly kind: 'choice';
      readonly choice: CloudWorktreeRecoveryChoiceName;
      readonly expectedRevision: number;
    }
  | { readonly kind: 'verify'; readonly wake: boolean };

export type CloudWorktreeActionParse<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly code: Extract<
        CloudWorktreeErrorCode,
        'cloud-worktree-request-invalid' | 'cloud-worktree-branch-invalid'
      >;
    };

const REQUEST_INVALID = {
  ok: false,
  code: 'cloud-worktree-request-invalid',
} as const;

/**
 * The lifecycle route's body as one action, or the typed refusal. A cancel
 * of an unfinished setup never wakes anything, so it never carries `wake`.
 */
export function parseCloudWorktreeLifecycleAction(
  body: unknown,
): CloudWorktreeActionParse<CloudWorktreeLifecycleAction> {
  const parsed = lifecycleBodySchema.safeParse(body);
  if (!parsed.success) return REQUEST_INVALID;
  const value = parsed.data;
  if ('continueArchive' in value) {
    return {
      ok: true,
      value: {
        kind: 'archive-continue',
        expectedArchiveAttempt: value.expectedArchiveAttempt,
        expectedRevision: value.expectedRevision,
      },
    };
  }
  if ('choice' in value) {
    return {
      ok: true,
      value: {
        kind: 'archive-choice',
        choice: value.choice,
        expectedArchiveAttempt: value.expectedArchiveAttempt,
      },
    };
  }
  const wake = 'wake' in value && value.wake === true;
  const cancelProvisioning =
    'cancelProvisioning' in value && value.cancelProvisioning === true;
  if (wake && cancelProvisioning) return REQUEST_INVALID;
  return {
    ok: true,
    value: {
      kind: 'transition',
      state: value.state,
      expectedRevision: value.expectedRevision,
      wake,
      cancelProvisioning,
    },
  };
}

/** The recover route's body as one action, or the typed refusal. */
export function parseCloudWorktreeRecoverAction(
  body: unknown,
): CloudWorktreeActionParse<CloudWorktreeRecoverAction> {
  const parsed = recoverBodySchema.safeParse(body);
  if (!parsed.success) return REQUEST_INVALID;
  const value = parsed.data;
  if ('verify' in value) {
    return { ok: true, value: { kind: 'verify', wake: value.wake === true } };
  }
  if ('choice' in value) {
    return {
      ok: true,
      value: {
        kind: 'choice',
        choice: value.choice,
        expectedRevision: value.expectedRevision,
      },
    };
  }
  if ('branchName' in value && value.branchName !== undefined) {
    if (!isGitBranchName(value.branchName)) {
      return { ok: false, code: 'cloud-worktree-branch-invalid' };
    }
    return {
      ok: true,
      value: {
        kind: 'start',
        source: value.source,
        expectedRevision: value.expectedRevision,
        branchName: value.branchName,
      },
    };
  }
  return {
    ok: true,
    value: {
      kind: 'start',
      source: value.source,
      expectedRevision: value.expectedRevision,
    },
  };
}

/** Whether a lifecycle action wakes a sandbox: it needs the wake proof. */
export function cloudWorktreeLifecycleActionWakes(
  action: CloudWorktreeLifecycleAction,
): boolean {
  return action.kind === 'transition'
    ? action.wake
    : action.kind === 'archive-choice' && action.choice === 'wake';
}

/** Whether a lifecycle action needs the trash gate (deleted, purged). */
export function cloudWorktreeLifecycleNeedsTrashGate(
  action: CloudWorktreeLifecycleAction,
): boolean {
  return (
    action.kind === 'transition' &&
    (action.state === 'deleted' || action.state === 'purged')
  );
}

/** Whether a recover action wakes a sandbox: it needs the wake proof. */
export function cloudWorktreeRecoverActionWakes(
  action: CloudWorktreeRecoverAction,
): boolean {
  return action.kind === 'verify' && action.wake;
}
