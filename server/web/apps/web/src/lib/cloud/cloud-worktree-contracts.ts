import { z } from 'zod';
import { isCanonicalUuid } from '@/lib/uuid';
import type { CloudChatSummary } from './cloud-service';
import type { CloudWorktreeCombineStatus } from './cloud-worktree-combine-contracts';

export const CLOUD_WORKTREE_STATES = [
  'CREATING',
  'READY',
  'FAILED',
  'ARCHIVING',
  'ARCHIVED',
] as const;

export type CloudWorktreeState = (typeof CLOUD_WORKTREE_STATES)[number];

export const CLOUD_PULL_REQUEST_STATES = [
  'open',
  'closed',
  'merged',
  'draft',
] as const;
export const CLOUD_PULL_REQUEST_CHECK_STATUSES = [
  'passing',
  'failing',
  'pending',
  'neutral',
  'none',
] as const;

export const CLOUD_WORKTREE_FIRST_MESSAGE_STATUSES = [
  'held',
  'sending',
  'sent',
  'failed',
  'withdrawn',
] as const;

export type CloudWorktreeFirstMessageStatus =
  (typeof CLOUD_WORKTREE_FIRST_MESSAGE_STATUSES)[number];

export interface CloudWorktreeFirstMessageDto {
  readonly chatId: string;
  readonly text: string | null;
  readonly status: CloudWorktreeFirstMessageStatus;
  readonly error: { readonly code: string; readonly message: string } | null;
  readonly messageId?: string;
}

export type CloudWorktreeLifecycle =
  | 'active'
  | 'archived'
  | 'deleted'
  | 'purged';

export const CLOUD_WORKTREE_ERROR_CODES = [
  'cloud-worktree-disabled',
  'cloud-worktree-request-invalid',
  'cloud-worktree-branch-invalid',
  'cloud-worktree-branch-checked-out',
  'cloud-worktree-branch-moved',
  'cloud-worktree-template-not-ready',
  'cloud-worktree-provisioning-in-progress',
  'cloud-worktree-provisioning-failed',
  'cloud-worktree-idempotency-conflict',
  'cloud-worktree-capacity',
  'cloud-worktree-binding-missing',
  'cloud-worktree-binding-invalid',
  'cloud-worktree-task-exists',
  'cloud-worktree-archiving',
  'cloud-worktree-archived',
  'cloud-worktree-archive-pending',
  'cloud-worktree-archive-first',
  'cloud-worktree-recovery-needed',
  'cloud-worktree-recovery-in-progress',
  'cloud-worktree-recovery-sends-in-flight',
  'cloud-worktree-recovery-failed',
  'cloud-worktree-checkpoint-blocked',
  'cloud-worktree-checkpoint-disabled',
  'cloud-worktree-checkpoint-missing',
  'cloud-worktree-archive-isolation-unavailable',
  'cloud-worktree-checkpoint-lfs-unsupported',
  'cloud-worktree-wake-required',
  'cloud-worktree-checkout-unsupported',
  'cloud-worktree-changed',
  'cloud-worktree-combining',
  'cloud-worktree-combine-disabled',
  'cloud-worktree-combine-busy',
  'cloud-worktree-parent-moved',
  'cloud-worktree-moved',
] as const;

export type CloudWorktreeErrorCode =
  (typeof CLOUD_WORKTREE_ERROR_CODES)[number];

export function isCloudWorktreeErrorCode(
  value: unknown,
): value is CloudWorktreeErrorCode {
  return CLOUD_WORKTREE_ERROR_CODES.some((code) => code === value);
}

export interface CloudWorktreeErrorDetails {
  readonly reason?: string;
  readonly remoteSha?: string;
  readonly actualHead?: string;
  readonly actualBranch?: string;
  readonly worktreeIds?: readonly string[];
  readonly operationId?: string;
  readonly worktreeId?: string;
  readonly projectId?: string;
  readonly existingWorktreeId?: string;
}

const DETAIL_REASON = /^[a-z][a-z0-9-]{0,63}$/;
const GIT_COMMIT_SHA = /^[0-9a-f]{40}$/;
export const CLOUD_WORKTREE_ERROR_DETAIL_MAX_IDS = 100;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readWorktreeIds(value: unknown): readonly string[] | null {
  if (!Array.isArray(value)) return null;
  const ids: readonly unknown[] = value;
  if (
    ids.length === 0 ||
    ids.length > CLOUD_WORKTREE_ERROR_DETAIL_MAX_IDS ||
    new Set(ids).size !== ids.length
  ) {
    return null;
  }
  const kept = ids.filter(
    (id): id is string => typeof id === 'string' && isCanonicalUuid(id),
  );
  return kept.length === ids.length ? kept : null;
}

export function readCloudWorktreeErrorDetails(
  value: unknown,
): CloudWorktreeErrorDetails | null {
  if (!isRecord(value)) return null;
  const {
    reason,
    remoteSha,
    actualHead,
    actualBranch,
    operationId,
    worktreeId,
    projectId,
    existingWorktreeId,
  } = value;
  const worktreeIds = readWorktreeIds(value.worktreeIds);
  const details: CloudWorktreeErrorDetails = {
    ...(typeof reason === 'string' && DETAIL_REASON.test(reason)
      ? { reason }
      : {}),
    ...(typeof remoteSha === 'string' && GIT_COMMIT_SHA.test(remoteSha)
      ? { remoteSha }
      : {}),
    ...(typeof actualHead === 'string' && GIT_COMMIT_SHA.test(actualHead)
      ? { actualHead }
      : {}),
    ...(typeof actualBranch === 'string' && isGitBranchName(actualBranch)
      ? { actualBranch }
      : {}),
    ...(worktreeIds === null ? {} : { worktreeIds }),
    ...(typeof operationId === 'string' && isCanonicalUuid(operationId)
      ? { operationId }
      : {}),
    ...(typeof worktreeId === 'string' && isCanonicalUuid(worktreeId)
      ? { worktreeId }
      : {}),
    ...(typeof projectId === 'string' && isCanonicalUuid(projectId)
      ? { projectId }
      : {}),
    ...(typeof existingWorktreeId === 'string' &&
    isCanonicalUuid(existingWorktreeId)
      ? { existingWorktreeId }
      : {}),
  };
  return Object.keys(details).length > 0 ? details : null;
}

export interface CloudWorktreeRepositoryDto {
  readonly setup?: CloudWorktreeSetupStatus | null;
  readonly externalId: string;
  readonly workspaceRepositoryId: string;
  readonly repoId: string | null;
  readonly fullName: string;
  readonly branchName: string;
  readonly baseBranch: string;
  readonly baseSha: string;
  readonly headSha: string | null;
  readonly upstreamRef: string | null;
  readonly checkoutState: 'PENDING' | 'READY' | 'FAILED' | 'MISSING';
  readonly checkoutError: {
    readonly code: string;
    readonly message: string;
  } | null;
  readonly lastArchiveOutcome: {
    readonly attempt: number;
    readonly outcome: 'CHECKPOINTED' | 'SKIPPED_BY_USER';
    readonly code: string | null;
    readonly recordedAtMs: number;
    readonly teardown?: {
      readonly outcome: 'SUCCEEDED' | 'SKIPPED' | 'WARNING';
      readonly reason: string | null;
      readonly exitCode: number | null;
    };
  } | null;
  readonly checkpoint: {
    readonly outcome: 'CHECKPOINTED';
    readonly checkpointSha: string;
    readonly ref: string;
    readonly recordedAtMs: number;
  } | null;
  readonly lastPullRequest: {
    readonly number: number;
    readonly url: string;
    readonly state: (typeof CLOUD_PULL_REQUEST_STATES)[number];
    readonly baseBranch: string;
    readonly headSha: string;
    readonly observedAt: string;
    readonly title?: string;
    readonly checkStatus?: (typeof CLOUD_PULL_REQUEST_CHECK_STATUSES)[number];
    readonly repoId?: string;
    readonly repoName?: string;
  } | null;
}

export interface CloudWorktreeArchiveBlockDto {
  readonly code: CloudWorktreeErrorCode;
  readonly repositoryId: string | null;
  readonly message: string;
  readonly retryable: boolean;
  readonly details: CloudWorktreeErrorDetails | null;
  readonly choices: readonly ('retry' | 'discard' | 'cancel' | 'wake')[];
}

export interface CloudWorktreeSetupStatus {
  readonly manual?: boolean;
  readonly status:
    | 'pending'
    | 'failed'
    | 'running'
    | 'stopping'
    | 'succeeded'
    | 'blocked';
  readonly exitCode: number | null;
  readonly output: string | null;
  readonly command?: string;
  readonly startedAtMs?: number | null;
  readonly finishedAtMs?: number | null;
  readonly durationMs?: number;
  readonly timedOut?: boolean;
  readonly startError?: string;
  readonly canCancel?: boolean;
  readonly runKey?: string;
}

export interface CloudWorktreeDto {
  readonly setup?: CloudWorktreeSetupStatus | null;
  readonly firstMessage?: CloudWorktreeFirstMessageDto | null;
  readonly activeCombine?: {
    readonly id: string;
    readonly status: CloudWorktreeCombineStatus;
  } | null;
  readonly externalId: string;
  readonly workspaceId: string;
  readonly label: string | null;
  readonly hidden: boolean;
  readonly state: CloudWorktreeState;
  readonly stateError: {
    readonly code: string;
    readonly message: string;
    readonly retryable: boolean;
  } | null;
  readonly lifecycle: CloudWorktreeLifecycle;
  readonly lifecycleRevision: number;
  readonly revision: number;
  readonly createdAtMs: number;
  readonly lastActivityAtMs: number | null;
  readonly archivedAtMs: number | null;
  readonly expiresAtMs: number | null;
  readonly coreSandboxId: string | null;
  readonly sandboxRevision: number;
  readonly repositories: readonly CloudWorktreeRepositoryDto[];
  readonly archive: {
    readonly attempt: number;
    readonly step:
      | 'FENCED'
      | 'CHECKPOINTING'
      | 'CHECKPOINT_BLOCKED'
      | 'TEARDOWN'
      | 'STOPPING';
    readonly block: CloudWorktreeArchiveBlockDto | null;
  } | null;
  readonly recovery: {
    readonly needed: boolean;
    readonly errorCode: string | null;
    readonly scope: readonly string[];
    readonly checkpointAvailable: boolean;
    readonly inProgress: boolean;
    readonly block: CloudWorktreeArchiveBlockDto | null;
    readonly verification: 'verified' | 'deferred' | 'unknown';
  } | null;
  readonly chatIds: readonly string[];
}

export type CloudWorktreeSummaryDto = Omit<CloudWorktreeDto, 'chatIds'>;

const GIT_BRANCH_NAME_MAX_LENGTH = 244;
const GIT_BRANCH_FORBIDDEN_CHARACTERS = /[~^:?*[\]\\]/;

export function isGitBranchName(value: string): boolean {
  return !value.startsWith('refs/') && isCoreGitBranchName(value);
}

export function readOriginUpstreamBranch(
  upstreamRef: string | null,
): string | null {
  if (upstreamRef === null) return null;
  const prefix = upstreamRef.startsWith('refs/remotes/origin/')
    ? 'refs/remotes/origin/'
    : upstreamRef.startsWith('origin/')
      ? 'origin/'
      : null;
  if (prefix === null) return null;
  const branch = upstreamRef.slice(prefix.length);
  return isGitBranchName(branch) ? branch : null;
}

export function isCoreGitBranchName(value: string): boolean {
  if (
    value.length === 0 ||
    value.length > GIT_BRANCH_NAME_MAX_LENGTH ||
    value === '@' ||
    value === 'HEAD' ||
    value.startsWith('-') ||
    value.endsWith('.') ||
    value.includes('..') ||
    value.includes('@{') ||
    GIT_BRANCH_FORBIDDEN_CHARACTERS.test(value)
  ) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 32 || code === 127) return false;
  }
  return value
    .split('/')
    .every(
      (component) =>
        component.length > 0 &&
        !component.startsWith('.') &&
        !component.endsWith('.lock'),
    );
}

export const CLOUD_WORKTREE_LABEL_MAX_LENGTH = 256;

export type CloudWorktreeCreateRequest = {
  readonly externalId: string;
  readonly label?: string;
  readonly checkout:
    | {
        readonly kind: 'new-branch';
        readonly branchName?: string;
        readonly baseBranch?: string;
      }
    | {
        readonly kind: 'existing-branch';
        readonly branchName: string;
      };
};

export type CloudWorktreeCreateResult =
  | {
      readonly pending: true;
      readonly worktree: CloudWorktreeDto;
      readonly chat: null;
    }
  | {
      readonly pending: false;
      readonly worktree: CloudWorktreeDto;
      readonly chat: CloudChatSummary;
    };

export interface CloudWorktreeCreationRead {
  readonly worktree: CloudWorktreeDto;
  readonly creation: {
    readonly pending: boolean;
    readonly blockedBy?:
      | 'insufficient-credits'
      | 'own-key-compute-limit'
      | 'model-policy-blocked'
      | 'model-policy-denied'
      | 'model-key-missing'
      | 'model-unavailable'
      | 'auto-routing-unavailable';
    readonly chat: CloudChatSummary | null;
  };
}

export type CloudWorktreeCreateRequestRejectionCode = Extract<
  CloudWorktreeErrorCode,
  | 'cloud-worktree-request-invalid'
  | 'cloud-worktree-branch-invalid'
  | 'cloud-worktree-checkout-unsupported'
>;

export const CLOUD_WORKTREE_REQUEST_REJECTION_COPY: Readonly<
  Record<CloudWorktreeCreateRequestRejectionCode, string>
> = {
  'cloud-worktree-request-invalid':
    "Couldn't read this worktree request. Reload the page and try again.",
  'cloud-worktree-branch-invalid':
    'Choose a branch name without spaces or special characters, like feature/login.',
  'cloud-worktree-checkout-unsupported':
    "Starting from an existing branch isn't supported yet. Create a new branch instead.",
};

export type CloudWorktreeCreateRequestParseResult =
  | { readonly ok: true; readonly value: CloudWorktreeCreateRequest }
  | {
      readonly ok: false;
      readonly code: CloudWorktreeCreateRequestRejectionCode;
      readonly message: string;
    };

const createRequestSchema = z.strictObject({
  externalId: z.string().refine((value) => isCanonicalUuid(value)),
  label: z.string().optional(),
  checkout: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('new-branch'),
      branchName: z.string().optional(),
      baseBranch: z.string().optional(),
    }),
    z.strictObject({
      kind: z.literal('existing-branch'),
      branchName: z.string(),
    }),
  ]),
});

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

export function normalizeCloudWorktreeLabel(value: string): string | null {
  const label = value.trim();
  return label.length === 0 ||
    label.length > CLOUD_WORKTREE_LABEL_MAX_LENGTH ||
    hasControlCharacter(label)
    ? null
    : label;
}

function rejection<Code extends CloudWorktreeCreateRequestRejectionCode>(
  code: Code,
): { readonly ok: false; readonly code: Code; readonly message: string } {
  return {
    ok: false,
    code,
    message: CLOUD_WORKTREE_REQUEST_REJECTION_COPY[code],
  };
}

export function parseCloudWorktreeCreateRequest(
  body: unknown,
): CloudWorktreeCreateRequestParseResult {
  if (!isRecord(body)) return rejection('cloud-worktree-request-invalid');
  const parsed = createRequestSchema.safeParse(body);
  if (!parsed.success) return rejection('cloud-worktree-request-invalid');

  const label =
    parsed.data.label === undefined
      ? undefined
      : normalizeCloudWorktreeLabel(parsed.data.label);
  if (label === null) return rejection('cloud-worktree-request-invalid');

  const checkout = parsed.data.checkout;
  if (checkout.kind === 'existing-branch') {
    if (!isGitBranchName(checkout.branchName)) {
      return rejection('cloud-worktree-branch-invalid');
    }
    return {
      ok: true,
      value: {
        externalId: parsed.data.externalId,
        ...(label === undefined ? {} : { label }),
        checkout: {
          kind: 'existing-branch',
          branchName: checkout.branchName,
        },
      },
    };
  }

  const { branchName, baseBranch } = checkout;
  if (
    (branchName !== undefined && !isGitBranchName(branchName)) ||
    (baseBranch !== undefined && !isGitBranchName(baseBranch))
  ) {
    return rejection('cloud-worktree-branch-invalid');
  }

  return {
    ok: true,
    value: {
      externalId: parsed.data.externalId,
      ...(label === undefined ? {} : { label }),
      checkout: {
        kind: 'new-branch',
        ...(branchName === undefined ? {} : { branchName }),
        ...(baseBranch === undefined ? {} : { baseBranch }),
      },
    },
  };
}

export type CloudWorktreeUpdateRequest = {
  readonly label?: string | null;
  readonly hidden?: boolean;
  readonly baseBranch?: string;
  readonly repoId?: string;
};

export type CloudWorktreeUpdateRequestParseResult =
  | { readonly ok: true; readonly value: CloudWorktreeUpdateRequest }
  | {
      readonly ok: false;
      readonly code: Extract<
        CloudWorktreeCreateRequestRejectionCode,
        'cloud-worktree-request-invalid' | 'cloud-worktree-branch-invalid'
      >;
      readonly message: string;
    };

const updateRequestSchema = z.strictObject({
  label: z.string().nullable().optional(),
  hidden: z.boolean().optional(),
  baseBranch: z.string().optional(),
  repoId: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional(),
});

export function parseCloudWorktreeUpdateRequest(
  body: unknown,
): CloudWorktreeUpdateRequestParseResult {
  const parsed = updateRequestSchema.safeParse(body);
  if (
    !parsed.success ||
    Object.keys(parsed.data).length === 0 ||
    (parsed.data.repoId !== undefined && parsed.data.baseBranch === undefined)
  ) {
    return rejection('cloud-worktree-request-invalid');
  }
  const { label, hidden, baseBranch, repoId } = parsed.data;
  let normalizedLabel: string | null | undefined;
  if (typeof label === 'string') {
    normalizedLabel = normalizeCloudWorktreeLabel(label);
    if (normalizedLabel === null)
      return rejection('cloud-worktree-request-invalid');
  } else if (label === null) {
    normalizedLabel = null;
  }
  if (baseBranch !== undefined && !isGitBranchName(baseBranch)) {
    return rejection('cloud-worktree-branch-invalid');
  }
  return {
    ok: true,
    value: {
      ...(normalizedLabel === undefined ? {} : { label: normalizedLabel }),
      ...(hidden === undefined ? {} : { hidden }),
      ...(baseBranch === undefined ? {} : { baseBranch }),
      ...(repoId === undefined ? {} : { repoId }),
    },
  };
}
