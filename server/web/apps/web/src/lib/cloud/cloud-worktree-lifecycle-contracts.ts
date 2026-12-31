import { z } from 'zod';
import {
  isGitBranchName,
  type CloudWorktreeErrorCode,
} from './cloud-worktree-contracts';

export const CLOUD_WORKTREE_LIFECYCLE_STATES = [
  'active',
  'archived',
  'deleted',
  'purged',
] as const;
export type CloudWorktreeLifecycleTarget =
  (typeof CLOUD_WORKTREE_LIFECYCLE_STATES)[number];

export const CLOUD_WORKTREE_ARCHIVE_CHOICE_NAMES = [
  'retry',
  'discard',
  'cancel',
  'wake',
] as const;
export type CloudWorktreeArchiveChoiceName =
  (typeof CLOUD_WORKTREE_ARCHIVE_CHOICE_NAMES)[number];

export const CLOUD_WORKTREE_RECOVER_SOURCES = [
  'checkpoint',
  'pushed-branch',
  'base',
] as const;
export type CloudWorktreeRecoverSourceName =
  (typeof CLOUD_WORKTREE_RECOVER_SOURCES)[number];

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

export type CloudWorktreeRecoverBody = z.input<typeof recoverBodySchema>;

export type CloudWorktreeLifecycleAction =
  | {
      readonly kind: 'transition';
      readonly state: CloudWorktreeLifecycleTarget;
      readonly expectedRevision: number;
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
      readonly expectedArchiveAttempt: number;
    };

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

export function cloudWorktreeLifecycleActionWakes(
  action: CloudWorktreeLifecycleAction,
): boolean {
  return action.kind === 'transition'
    ? action.wake
    : action.kind === 'archive-choice' && action.choice === 'wake';
}

export function cloudWorktreeLifecycleNeedsTrashGate(
  action: CloudWorktreeLifecycleAction,
): boolean {
  return (
    action.kind === 'transition' &&
    (action.state === 'deleted' || action.state === 'purged')
  );
}

export function cloudWorktreeRecoverActionWakes(
  action: CloudWorktreeRecoverAction,
): boolean {
  return action.kind === 'verify' && action.wake;
}
