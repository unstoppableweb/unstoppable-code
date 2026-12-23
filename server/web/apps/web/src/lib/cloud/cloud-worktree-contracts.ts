// ---------------------------------------------------------------------------
// Cloud worktree browser contract (REG-3022).
//
// Browser-safe: no server, Node or Prisma imports (a census test enforces the
// value-import list; the one type-only import is erased at build time). Holds
// the state vocabulary, the error-code vocabulary and its allowlisted details,
// the worktree DTOs the client reads, and the create request with its strict
// parser. Error status/copy tables and the error class live in
// `cloud-worktree-errors.ts`; the server-only provisioning spec in
// `cloud-worktree-spec.ts`.
//
// - Requests are strict: an unknown or incompatible field is refused, never
//   ignored. Response guards tolerate additive fields.
// - A worktree's lifecycle (active, archived, deleted, purged) is derived from
//   the row's `archivedAt` / `expiresAt` / `purgedAt`; `state` only tracks
//   provisioning and the VM.
// - No DTO carries a token, a credential-bearing URL, a raw provider message
//   or file contents.
// ---------------------------------------------------------------------------

import { z } from 'zod';
import { isCanonicalUuid } from '@/lib/uuid';
import type { CloudChatSummary } from './cloud-service';
import type { CloudWorktreeCombineStatus } from './cloud-worktree-combine-contracts';

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

/**
 * Lifecycle of a worktree's VM/provisioning machine. Mirrors the Prisma
 * `CloudWorktreeState` enum exactly (pinned by
 * `__tests__/cloud-worktree-database-contract.test.ts`). Active, archived,
 * deleted and purged are derived from `archivedAt`/`expiresAt`/`purgedAt`,
 * never stored here.
 */
export const CLOUD_WORKTREE_STATES = [
  'CREATING',
  'READY',
  'FAILED',
  'ARCHIVING',
  'ARCHIVED',
] as const;

export type CloudWorktreeState = (typeof CLOUD_WORKTREE_STATES)[number];

/** `CloudWorktreeRepository.lastPullRequest` vocabularies (REG-3025). */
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

/**
 * Where New Task's first message stands (REG-3094): `held` until the
 * reserved first chat is READY, `sending` while it is posted, then `sent`,
 * `failed` (a typed refusal, with its code) or `withdrawn` (the user took it
 * back, or the worktree was cancelled or archived first).
 */
export const CLOUD_WORKTREE_FIRST_MESSAGE_STATUSES = [
  'held',
  'sending',
  'sent',
  'failed',
  'withdrawn',
] as const;

export type CloudWorktreeFirstMessageStatus =
  (typeof CLOUD_WORKTREE_FIRST_MESSAGE_STATUSES)[number];

/**
 * The first message as a worktree DTO shows it. `chatId` is the reserved
 * first chat it goes to, which a withdraw addresses before that chat exists.
 * `text` is null once the message is sent.
 */
export interface CloudWorktreeFirstMessageDto {
  readonly chatId: string;
  readonly text: string | null;
  readonly status: CloudWorktreeFirstMessageStatus;
  readonly error: { readonly code: string; readonly message: string } | null;
  /** The user message Core accepted, once sent: its id in the transcript. */
  readonly messageId?: string;
}

/** Retained-item lifecycle, derived from the row's timestamps. */
export type CloudWorktreeLifecycle =
  | 'active'
  | 'archived'
  | 'deleted'
  | 'purged';

/**
 * Every typed worktree failure. Status, copy and retryability live in
 * `cloud-worktree-errors.ts`. Block reasons such as branch drift or sandbox
 * loss are `details.reason` values, never codes.
 */
export const CLOUD_WORKTREE_ERROR_CODES = [
  'cloud-worktree-disabled',
  'cloud-worktree-request-invalid',
  'cloud-worktree-branch-invalid',
  'cloud-worktree-branch-checked-out',
  // A trusted pull-request create whose existing root branch no longer has
  // the SHA resolved before admission.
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
  // REG-3119: a rebuild waits for the sends still in flight on the lost sandbox.
  'cloud-worktree-recovery-sends-in-flight',
  'cloud-worktree-recovery-failed',
  'cloud-worktree-checkpoint-blocked',
  'cloud-worktree-checkpoint-disabled',
  'cloud-worktree-checkpoint-missing',
  'cloud-worktree-archive-isolation-unavailable',
  'cloud-worktree-checkpoint-lfs-unsupported',
  'cloud-worktree-wake-required',
  'cloud-worktree-checkout-unsupported',
  // REG-3022 C6: a stale lifecycle request, or a job another actor ended.
  'cloud-worktree-changed',
  // Add repository (Task 5): the worktree is being combined; starting a new
  // combine is off; another combine or job owns the worktree.
  'cloud-worktree-combining',
  'cloud-worktree-combine-disabled',
  'cloud-worktree-combine-busy',
  // The worktree moved to another project between a request's read and its
  // lock; a fresh read and one retry pick the right project.
  'cloud-worktree-parent-moved',
  // Add repository (Task 5b): a request scoped to the project a committed
  // combine moved the worktree out of. Names where it is now; never
  // recreates or reserves anything in the old project.
  'cloud-worktree-moved',
] as const;

export type CloudWorktreeErrorCode =
  (typeof CLOUD_WORKTREE_ERROR_CODES)[number];

export function isCloudWorktreeErrorCode(
  value: unknown,
): value is CloudWorktreeErrorCode {
  return CLOUD_WORKTREE_ERROR_CODES.some((code) => code === value);
}

// ---------------------------------------------------------------------------
// Error details
// ---------------------------------------------------------------------------

/**
 * The only details an error or an archive block may carry: a short reason
 * token (for example `branch-drift` or `sandbox-lost`), git identifiers, and
 * the worktrees a refused lifecycle change waits for (REG-3022 C1: a project
 * archive names its unarchived worktrees so the client can lead to each one's
 * archive flow).
 */
export interface CloudWorktreeErrorDetails {
  readonly reason?: string;
  readonly remoteSha?: string;
  readonly actualHead?: string;
  readonly actualBranch?: string;
  readonly worktreeIds?: readonly string[];
  /** Add repository: the combine a `cloud-worktree-combining` refusal waits for. */
  readonly operationId?: string;
  /** `cloud-worktree-moved`: the worktree and the project it is in now. */
  readonly worktreeId?: string;
  readonly projectId?: string;
  /** `cloud-worktree-branch-checked-out`: the worktree already holding a branch. */
  readonly existingWorktreeId?: string;
}

const DETAIL_REASON = /^[a-z][a-z0-9-]{0,63}$/;
const GIT_COMMIT_SHA = /^[0-9a-f]{40}$/;
/** The most worktree ids one error names. */
export const CLOUD_WORKTREE_ERROR_DETAIL_MAX_IDS = 100;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 1 to 100 distinct canonical worktree ids, or null. */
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

/**
 * Allowlists untrusted details: keeps each known field only in its exact
 * format and drops everything else. Null when nothing survives.
 */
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

// ---------------------------------------------------------------------------
// DTOs
// ---------------------------------------------------------------------------

export interface CloudWorktreeRepositoryDto {
  readonly setup?: CloudWorktreeSetupStatus | null;
  /** `CloudWorktreeRepository.externalId`. */
  readonly externalId: string;
  /** `CloudWorkspaceRepository.externalId`. */
  readonly workspaceRepositoryId: string;
  /**
   * Core's git `repoId`: the current sandbox's own project mount id
   * (`coreRepoId`), never the template project id. `null` until provisioning
   * has read the sandbox, and again after the sandbox is replaced.
   */
  readonly repoId: string | null;
  /** `owner/repo`. */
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
    /**
     * The archived attempt's teardown (REG-3022 C2, ruling R55); absent
     * before the archive completes. A WARNING with reason
     * `teardown-termination-unconfirmed` ended without a confirmed exit.
     */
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
  /**
   * The last pull request a refresh saw (REG-3025), so a page load shows the
   * card before its first refresh; `null` when none was seen.
   */
  readonly lastPullRequest: {
    readonly number: number;
    readonly url: string;
    readonly state: (typeof CLOUD_PULL_REQUEST_STATES)[number];
    readonly baseBranch: string;
    readonly headSha: string;
    readonly observedAt: string;
    // Absent on records written before REG-3026 until their next refresh.
    readonly title?: string;
    readonly checkStatus?: (typeof CLOUD_PULL_REQUEST_CHECK_STATUSES)[number];
    readonly repoId?: string;
    readonly repoName?: string;
  } | null;
}

export interface CloudWorktreeArchiveBlockDto {
  /** For example `cloud-worktree-checkpoint-disabled`. */
  readonly code: CloudWorktreeErrorCode;
  readonly repositoryId: string | null;
  readonly message: string;
  readonly retryable: boolean;
  readonly details: CloudWorktreeErrorDetails | null;
  readonly choices: readonly ('retry' | 'discard' | 'cancel' | 'wake')[];
}

export interface CloudWorktreeSetupStatus {
  /** Added commands remain idle until the user runs them. */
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
  /** The setup command frozen when this worktree was created. */
  readonly command?: string;
  readonly startedAtMs?: number | null;
  readonly finishedAtMs?: number | null;
  readonly durationMs?: number;
  readonly timedOut?: boolean;
  /** Confirmed refusal before a process started; never an exit status. */
  readonly startError?: string;
  /** True only while the server can stop this exact setup process. */
  readonly canCancel?: boolean;
  /** Core's key for this run, fixed from admission to its end. */
  readonly runKey?: string;
}

export interface CloudWorktreeDto {
  readonly setup?: CloudWorktreeSetupStatus | null;
  /** New Task's first message, when the create carried one (REG-3094). */
  readonly firstMessage?: CloudWorktreeFirstMessageDto | null;
  /**
   * Add repository: the unfinished combine that holds this worktree (its
   * execution is refused until it ends), so the client can find, poll and
   * cancel it.
   */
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
  /**
   * The highest sandbox revision allocated to the worktree (REG-3022 C3): a
   * rebuild allocates the next one before its candidate exists, so while a
   * rebuild runs (or after one was cancelled) it can be ahead of the revision
   * of the sandbox `coreSandboxId` names.
   */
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
    /**
     * `verified`: a verification confirmed the loss (`needed`). `deferred`: a
     * worktree restored from its archive runs again once a verification reads
     * its checkout, which waits for an explicit wake while the sandbox
     * sleeps. `unknown`: neither.
     */
    readonly verification: 'verified' | 'deferred' | 'unknown';
  } | null;
  readonly chatIds: readonly string[];
}

/** The listing row: everything but the (potentially long) chat id list. */
export type CloudWorktreeSummaryDto = Omit<CloudWorktreeDto, 'chatIds'>;

// ---------------------------------------------------------------------------
// Git branch names
// ---------------------------------------------------------------------------

/** Core refuses a longer branch name; refs/heads/ adds the rest of the ref. */
const GIT_BRANCH_NAME_MAX_LENGTH = 244;
const GIT_BRANCH_FORBIDDEN_CHARACTERS = /[~^:?*[\]\\]/;

/**
 * Whether Core accepts `value` as a branch name or base ref. These are Core's
 * own rules (`isValidGitBranchName`): at most 244 characters, not `@` or
 * `HEAD`, no leading `-`, no trailing `.`, no `..` or `@{`, no control
 * characters or spaces, none of `~ ^ : ? * [ ] \`, and no empty, dot-leading
 * or `.lock`-suffixed path component. A name under `refs/` is refused too:
 * the client never names a full ref.
 */
export function isGitBranchName(value: string): boolean {
  return !value.startsWith('refs/') && isCoreGitBranchName(value);
}

/**
 * The recorded upstream's branch on the project's origin repository. Other
 * remotes cannot be resolved through that repository's GitHub identity.
 */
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

/**
 * Exactly Core's `isValidGitBranchName`, with no rule of web's own: how a
 * branch Core reports (a checkpoint receipt, a status sample) is read back.
 * Git can hold a local branch named `refs/…` (`refs/heads/refs/…`), and Core
 * reports it by its short name, so a valid checkpoint on it must never be
 * read as missing. A name the client chooses goes through `isGitBranchName`.
 */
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

// ---------------------------------------------------------------------------
// Create request
// ---------------------------------------------------------------------------

/** Longest worktree label; the column is `VarChar(256)`. */
export const CLOUD_WORKTREE_LABEL_MAX_LENGTH = 256;

/**
 * A worktree create. `externalId` is the client's idempotency key and the
 * worktree's public id (a canonical lower-case UUID). The checkout can create
 * a new branch pinned to a frozen base, or use a named branch that exists in
 * the root repository. For a new branch the server picks its name and base
 * when they are omitted.
 *
 * The route reads the first chat's defaults (`chatId`, model, thinking level,
 * plugin selections, sidebar group) beside this request and removes them
 * before parsing: this parser is strict about its own keys.
 */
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

/**
 * `GET /api/cloud/worktrees/[worktreeId]`: the worktree plus the first chat's
 * completion result, read from stored state only (a read never creates a
 * session or advances a job). `creation.pending` is true while provisioning
 * or the first chat is still outstanding; `creation.chat` is the chat once it
 * exists, and stays available to a client that reloads before adopting it.
 */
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

/**
 * The user-facing copy of the three codes a create body can be refused with.
 * It lives here so the browser parser and the error table share one string
 * per code; `cloud-worktree-errors.ts` reuses these entries.
 */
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

/**
 * A worktree label as stored: trimmed, 1 to 256 characters, no control
 * characters. Null when the value cannot be a label. Shared by the create
 * parser and the metadata update.
 */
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

/**
 * Validates and normalizes a create body before any side effect. The result
 * keeps only the strict keys the caller sent, in a fixed order, with the
 * label trimmed, so equivalent bodies normalize to identical JSON.
 */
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

// ---------------------------------------------------------------------------
// Update request
// ---------------------------------------------------------------------------

/**
 * A metadata edit (the PATCH body). `label: null` clears it. `baseBranch` is
 * the comparison base the client shows its diff against: metadata only, never
 * a git operation, and never read from GitHub. `repoId` names the repository
 * whose base it is (its manifest id or its own external id): required in a
 * multi-repository worktree (REG-3023), and only with `baseBranch`.
 */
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

/**
 * Validates and normalizes a PATCH body before any side effect. The shape is
 * strict (an unknown key, a wrong type or an empty edit is refused), the label
 * is trimmed with the create's rules, and the base branch must be a branch
 * name Core accepts. The result keeps only the keys the caller sent.
 */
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
