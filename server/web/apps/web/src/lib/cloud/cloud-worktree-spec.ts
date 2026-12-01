// ---------------------------------------------------------------------------
// Cloud worktrees: the immutable provisioning spec (REG-3022). Server-only
// (`node:crypto`); the browser contract is `cloud-worktree-contracts.ts`.
//
// A worktree row stores one `CloudWorktreeProvisioningSpecV1` and its hash at
// creation. It records what the new sandbox is cut from (the project's READY
// template, revision and manifest commit), what it runs with (the one
// environment variable, the declared ports at creation) and what each mount
// checks out (a new branch or existing branch on a frozen base SHA). Every
// retry and rebuild derives its Core create body from this row and never
// re-resolves the base branch or the current default-branch tip.
//
// Parsers read persisted JSON and fail closed: any unknown key, version or
// malformed value returns null, and they never throw on bad input. The
// builder and the name/override helpers are called with values the service
// already owns; they throw an `Error` on a contract violation rather than
// produce a request Core would refuse or, worse, a duplicate sandbox.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { stableStringify } from '@canopy/protocol/plans';
import type { CoreProjectCheckoutOverride } from '@/lib/agentic-core/types';
import {
  CLOUD_WORKTREE_ERROR_CODES,
  isCoreGitBranchName,
  isGitBranchName,
  type CloudWorktreeErrorCode,
} from './cloud-worktree-contracts';

// ---------------------------------------------------------------------------
// Spec
// ---------------------------------------------------------------------------

/** A mount checkout with its branch and base frozen at creation. */
export type ResolvedCheckout =
  | {
      readonly kind: 'new-branch';
      readonly newBranch: string;
      readonly baseRef: string;
      /** Full lower-case 40-character SHA; Core refuses anything shorter. */
      readonly baseSha: string;
    }
  | {
      readonly kind: 'existing-branch';
      readonly branchName: string;
      readonly baseRef: string;
      /** Full lower-case 40-character SHA; Core refuses anything shorter. */
      readonly baseSha: string;
    };

interface CloudWorktreeProvisioningSpecFields {
  readonly version: 1;
  /** The project's public id. */
  readonly workspaceExternalId: string;
  /** `CloudWorkspace.coreSandboxTemplateId`. */
  readonly templateId: string;
  readonly templateRevision: 1;
  readonly workspaceRuntime: 'SHARED_AGENT';
  /** Exactly `{ IS_UNSTOPPABLE_CLOUD_SANDBOX: '1' }`. */
  readonly envPlaintext: Readonly<Record<string, string>>;
  /** The project's effective host ports at creation; null declares none. */
  readonly ports: readonly number[] | null;
  readonly mounts: readonly {
    readonly workspaceRepositoryExternalId: string;
    /** The template project id, the repository's `coreMountId`. */
    readonly templateProjectId: string;
    readonly checkout: ResolvedCheckout;
  }[];
}

/**
 * What the READY template was cut from: a manifest project's snapshot
 * commit, or a combined (COMPOSITION) project's frozen snapshot hash. A spec
 * names exactly one; an older reader refuses a combination's spec.
 */
export type CloudWorktreeProvisioningSpecV1 =
  CloudWorktreeProvisioningSpecFields &
    (
      | { readonly manifestCommitSha: string }
      | { readonly compositionHash: string }
    );

/**
 * What the spec needs from the project. The field names are the
 * `CloudWorkspace` row's. `OwnedWorkspace` is not used here: it carries
 * neither the manifest commit nor these names (it reads the template as
 * `repositorySandboxTemplateId`), and this module stays free of the
 * cloud-service import graph.
 */
export interface CloudWorktreeSpecWorkspace {
  readonly externalId: string;
  readonly coreSandboxTemplateId: string | null;
  readonly sandboxTemplateRevision: number;
  readonly manifestCommitSha: string | null;
  /** Set exactly for a combined project, which has no manifest commit. */
  readonly compositionHash?: string | null;
}

/** Core's `SANDBOX_DECLARED_PORTS_MAX` and the TCP port range. */
const MAX_DECLARED_PORTS = 4;
const MIN_PORT = 1;
const MAX_PORT = 65535;

const COMMIT_SHA = /^[0-9a-f]{40}$/;
/** A manifest commit may come from a SHA-256 repository. */
const MANIFEST_COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const uuidSchema = z.uuid().refine((value) => value === value.toLowerCase());
const branchSchema = z.string().refine((value) => isGitBranchName(value));
/** A branch Core reported: Core's own rules, nothing stricter. */
const coreBranchSchema = z
  .string()
  .refine((value) => isCoreGitBranchName(value));

const checkoutSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('new-branch'),
    newBranch: branchSchema,
    baseRef: branchSchema,
    baseSha: z.string().regex(COMMIT_SHA),
  }),
  z.strictObject({
    kind: z.literal('existing-branch'),
    branchName: branchSchema,
    baseRef: branchSchema,
    baseSha: z.string().regex(COMMIT_SHA),
  }),
]);

const mountSchema = z.strictObject({
  workspaceRepositoryExternalId: uuidSchema,
  templateProjectId: uuidSchema,
  checkout: checkoutSchema,
});

const SHA256 = /^[0-9a-f]{64}$/;

const specFields = {
  version: z.literal(1),
  workspaceExternalId: uuidSchema,
  templateId: uuidSchema,
  templateRevision: z.literal(1),
  workspaceRuntime: z.literal('SHARED_AGENT'),
  envPlaintext: z.strictObject({
    IS_UNSTOPPABLE_CLOUD_SANDBOX: z.literal('1'),
  }),
  ports: z
    .array(z.number().int().min(MIN_PORT).max(MAX_PORT))
    .min(1)
    .max(MAX_DECLARED_PORTS)
    .nullable(),
  mounts: z.array(mountSchema).min(1),
};

const specSchema = z
  .union([
    z.strictObject({
      ...specFields,
      manifestCommitSha: z.string().regex(MANIFEST_COMMIT_SHA),
    }),
    z.strictObject({
      ...specFields,
      compositionHash: z.string().regex(SHA256),
    }),
  ])
  .refine(
    ({ mounts }) =>
      new Set(mounts.map((mount) => mount.templateProjectId)).size ===
        mounts.length &&
      new Set(mounts.map((mount) => mount.workspaceRepositoryExternalId))
        .size === mounts.length,
    { message: 'mounts must be unique' },
  );

function freezeSpec(
  spec: CloudWorktreeProvisioningSpecV1,
): CloudWorktreeProvisioningSpecV1 {
  return Object.freeze({
    ...spec,
    envPlaintext: Object.freeze({ ...spec.envPlaintext }),
    ports: spec.ports === null ? null : Object.freeze([...spec.ports]),
    mounts: Object.freeze(
      spec.mounts.map((mount) =>
        Object.freeze({
          ...mount,
          checkout: Object.freeze({ ...mount.checkout }),
        }),
      ),
    ),
  });
}

type SpecReading =
  | { readonly ok: true; readonly spec: CloudWorktreeProvisioningSpecV1 }
  | { readonly ok: false; readonly fields: readonly string[] };

function readSpec(value: unknown): SpecReading {
  const parsed = specSchema.safeParse(value);
  if (parsed.success) return { ok: true, spec: freezeSpec(parsed.data) };
  return {
    ok: false,
    fields: parsed.error.issues.map(
      (issue) => issue.path.join('.') || '(spec)',
    ),
  };
}

/**
 * Reads a stored spec. Fails closed: null for another version, any unknown
 * key, a mount without a full `baseSha`, or any malformed value.
 */
export function parseCloudWorktreeSpec(
  value: unknown,
): CloudWorktreeProvisioningSpecV1 | null {
  const reading = readSpec(value);
  return reading.ok ? reading.spec : null;
}

/**
 * Builds the spec for a new worktree from a READY project: one mount per
 * repository, each with its own checkout (a multi-repo project's children
 * start from their own bases, REG-3023). Throws, naming only the offending
 * fields, when the project is not a READY revision-1 template, there is no
 * repository, or any value would not parse back: a spec this function
 * returns always round-trips through `parseCloudWorktreeSpec`.
 */
export function buildCloudWorktreeSpec(input: {
  readonly workspace: CloudWorktreeSpecWorkspace;
  readonly repositories: readonly {
    readonly externalId: string;
    readonly coreMountId: string;
    readonly checkout: ResolvedCheckout;
  }[];
  readonly ports: readonly number[] | null;
}): CloudWorktreeProvisioningSpecV1 {
  const { workspace, repositories, ports } = input;
  const candidate: unknown = {
    version: 1,
    workspaceExternalId: workspace.externalId,
    templateId: workspace.coreSandboxTemplateId,
    templateRevision: workspace.sandboxTemplateRevision,
    // Exactly one origin: a combination has no manifest commit.
    ...(workspace.compositionHash == null
      ? { manifestCommitSha: workspace.manifestCommitSha }
      : workspace.manifestCommitSha === null
        ? { compositionHash: workspace.compositionHash }
        : {}),
    workspaceRuntime: 'SHARED_AGENT',
    envPlaintext: { IS_UNSTOPPABLE_CLOUD_SANDBOX: '1' },
    // The contract reads an empty list and null identically; store null.
    ports: ports === null || ports.length === 0 ? null : [...ports],
    mounts: repositories.map(({ externalId, coreMountId, checkout }) => ({
      workspaceRepositoryExternalId: externalId,
      templateProjectId: coreMountId,
      checkout:
        checkout.kind === 'new-branch'
          ? {
              kind: checkout.kind,
              newBranch: checkout.newBranch,
              baseRef: checkout.baseRef,
              baseSha: checkout.baseSha,
            }
          : {
              kind: checkout.kind,
              branchName: checkout.branchName,
              baseRef: checkout.baseRef,
              baseSha: checkout.baseSha,
            },
    })),
  };
  const reading = readSpec(candidate);
  if (!reading.ok) {
    throw new Error(
      `Cloud worktree spec has unusable fields: ${reading.fields.join(', ')}.`,
    );
  }
  return reading.spec;
}

/**
 * SHA-256 hex of the spec's canonical JSON: object keys sorted recursively,
 * arrays in order. Equal specs hash equally whatever their member order.
 */
export function hashCloudWorktreeSpec(
  spec: CloudWorktreeProvisioningSpecV1,
): string {
  return createHash('sha256')
    .update(stableStringify(spec), 'utf8')
    .digest('hex');
}

// ---------------------------------------------------------------------------
// Deterministic names
// ---------------------------------------------------------------------------

const NAME_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function assertNamePart(
  worktreeExternalId: string,
  sandboxRevision: number,
): void {
  if (!NAME_SEGMENT.test(worktreeExternalId)) {
    throw new Error('A cloud worktree id must be a plain identifier.');
  }
  if (!Number.isSafeInteger(sandboxRevision) || sandboxRevision < 1) {
    throw new Error(
      'A cloud worktree sandbox revision must be a positive integer.',
    );
  }
}

/**
 * The deterministic Core sandbox name of one revision, so a create whose
 * response was lost is found again by name instead of minting a duplicate.
 */
export function worktreeSandboxName(
  worktreeExternalId: string,
  sandboxRevision: number,
): string {
  assertNamePart(worktreeExternalId, sandboxRevision);
  return `worktree:${worktreeExternalId}:r${sandboxRevision}`;
}

/** The branch a rebuilt sandbox starts on before a checkpoint is restored. */
export function worktreeRecoveryBranch(
  worktreeExternalId: string,
  sandboxRevision: number,
): string {
  assertNamePart(worktreeExternalId, sandboxRevision);
  return `canopy/recovery/${worktreeExternalId}/r${sandboxRevision}`;
}

// ---------------------------------------------------------------------------
// Core checkout overrides
// ---------------------------------------------------------------------------

export type CloudWorktreeCheckoutMode =
  | { readonly kind: 'original' }
  | {
      readonly kind: 'recovery';
      /** The worktree's public id; the spec itself names only the project. */
      readonly worktreeExternalId: string;
      /** The rebuilt sandbox's revision. */
      readonly sandboxRevision: number;
      /** A different pinned base (for example the pushed branch tip). */
      readonly base?: RecoveryBase;
      /**
       * One pinned base per mount, keyed by its `templateProjectId`
       * (REG-3023). Must name every mount and no other; never combined with
       * `base`.
       */
      readonly bases?: Readonly<Record<string, RecoveryBase>>;
    };

interface RecoveryBase {
  readonly baseRef: string;
  readonly baseSha: string;
}

function assertRecoveryBase(base: RecoveryBase): void {
  if (!(isGitBranchName(base.baseRef) && COMMIT_SHA.test(base.baseSha))) {
    throw new Error(
      'A recovery base needs a branch name and a full commit SHA.',
    );
  }
}

/**
 * The `projectCheckoutOverrides` of a Core sandbox create. The original
 * sandbox checks out the spec's selected branch; a rebuild starts on its
 * recovery branch from the spec's base (or the explicit `base`, or each
 * mount's own entry of `bases`), so a checkpoint's branch is absent from the
 * fresh clone. Existing-branch
 * Core overrides carry no base; recovery continues to use a temporary branch
 * from the pinned base.
 */
export function toCoreCheckoutOverrides(
  spec: CloudWorktreeProvisioningSpecV1,
  mode: CloudWorktreeCheckoutMode,
): readonly CoreProjectCheckoutOverride[] {
  if (mode.kind === 'original') {
    return spec.mounts.map((mount) =>
      mount.checkout.kind === 'new-branch'
        ? {
            templateProjectId: mount.templateProjectId,
            newBranch: mount.checkout.newBranch,
            baseRef: mount.checkout.baseRef,
            baseSha: mount.checkout.baseSha,
          }
        : {
            templateProjectId: mount.templateProjectId,
            existingBranch: mount.checkout.branchName,
          },
    );
  }
  const newBranch = worktreeRecoveryBranch(
    mode.worktreeExternalId,
    mode.sandboxRevision,
  );
  const { base, bases } = mode;
  if (base !== undefined) assertRecoveryBase(base);
  if (bases !== undefined) {
    const named = Object.keys(bases);
    if (
      base !== undefined ||
      named.length !== spec.mounts.length ||
      !spec.mounts.every((mount) => named.includes(mount.templateProjectId))
    ) {
      throw new Error('Recovery bases must name every mount exactly.');
    }
    Object.values(bases).forEach(assertRecoveryBase);
  }
  return spec.mounts.map((mount) => {
    const pinned = bases?.[mount.templateProjectId] ?? base;
    return {
      templateProjectId: mount.templateProjectId,
      newBranch,
      baseRef: pinned?.baseRef ?? mount.checkout.baseRef,
      baseSha: pinned?.baseSha ?? mount.checkout.baseSha,
    };
  });
}

// ---------------------------------------------------------------------------
// Checkpoint receipt
// ---------------------------------------------------------------------------

/**
 * The receipt of one successful checkpoint of one repository, stored in
 * `CloudWorktreeRepository.lastCheckpointReceipt`. Skipped decisions are
 * `lastArchiveOutcome`s and never receipts.
 */
export interface CloudWorktreeCheckpointReceiptV1 {
  readonly version: 1;
  readonly outcome: 'CHECKPOINTED';
  /** Core's git operation id (the command id). */
  readonly operationId: string;
  readonly checkpointSha: string;
  /** The immutable SHA ref, or the legacy latest alias from an older receipt. */
  readonly ref: string;
  readonly headSha: string;
  /**
   * Null when HEAD was detached. Core reported it, so it is read with Core's
   * own branch rules (`isCoreGitBranchName`), never stricter ones.
   */
  readonly branch: string | null;
  readonly sourceSandboxId: string;
  /** The provider generation the checkpoint was pinned to, when known. */
  readonly generation: string | null;
  /** ISO-8601 time web recorded the receipt. */
  readonly recordedAt: string;
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function boundedText(maxLength: number): z.ZodString {
  return z.string().min(1).max(maxLength);
}

const receiptSchema = z
  .strictObject({
    version: z.literal(1),
    outcome: z.literal('CHECKPOINTED'),
    operationId: boundedText(128).refine(
      (value) => !hasControlCharacter(value),
    ),
    checkpointSha: z.string().regex(COMMIT_SHA),
    ref: z.string(),
    headSha: z.string().regex(COMMIT_SHA),
    branch: coreBranchSchema.nullable(),
    sourceSandboxId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
    generation: boundedText(256)
      .refine((value) => !hasControlCharacter(value))
      .nullable(),
    recordedAt: z.string().refine((value) => {
      const time = Date.parse(value);
      return Number.isFinite(time) && new Date(time).toISOString() === value;
    }),
  })
  .refine(
    (receipt) =>
      receipt.ref ===
        `refs/canopy/worktrees/${receipt.sourceSandboxId}/checkpoint` ||
      receipt.ref ===
        `refs/canopy/worktrees/${receipt.sourceSandboxId}/checkpoints/${receipt.checkpointSha}`,
    { message: 'ref must be the checkpoint ref of the source sandbox' },
  );

/**
 * Reads a stored checkpoint receipt. Fails closed: null for another version
 * or outcome, a malformed SHA, an unknown key, or a ref that is not exactly
 * the source sandbox's checkpoint ref (purge deletes that ref, so a receipt
 * pointing anywhere else is never trusted).
 */
export function parseCloudWorktreeCheckpointReceipt(
  value: unknown,
): CloudWorktreeCheckpointReceiptV1 | null {
  const parsed = receiptSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

// ---------------------------------------------------------------------------
// Archive outcome
// ---------------------------------------------------------------------------

/**
 * One repository's latest archive decision, stored in
 * `CloudWorktreeRepository.lastArchiveOutcome` by the archive job (C2):
 * CHECKPOINTED in the same write as its receipt, or SKIPPED_BY_USER when the
 * user discarded that attempt's unsaved changes. A skip never touches the
 * last successful receipt, which stays the (older) recovery point.
 */
export interface CloudWorktreeArchiveOutcomeV1 {
  readonly version: 1;
  /** The `archiveAttempt` the decision belongs to. */
  readonly attempt: number;
  readonly outcome: 'CHECKPOINTED' | 'SKIPPED_BY_USER';
  /** For a skip, the block it answered (a worktree error code); else null. */
  readonly code: CloudWorktreeErrorCode | null;
  /** ISO-8601 time web recorded the decision. */
  readonly recordedAt: string;
  /**
   * The archived attempt's teardown, copied here by the terminal write so it
   * outlives the job's progress (ruling R55). A WARNING with reason
   * `teardown-termination-unconfirmed` is a teardown Core ended (FAILED,
   * CANCELLED or TIMED_OUT) without a confirmed exit; the stop that followed
   * was confirmed by the sandbox's state.
   */
  readonly teardown?: CloudWorktreeArchiveTeardownV1;
}

/** A teardown's terminal outcome, as the archive job classified it. */
export interface CloudWorktreeArchiveTeardownV1 {
  readonly outcome: 'SUCCEEDED' | 'SKIPPED' | 'WARNING';
  /** A short token, e.g. `teardown-termination-unconfirmed`. */
  readonly reason: string | null;
  readonly exitCode: number | null;
}

const archiveOutcomeSchema = z.strictObject({
  version: z.literal(1),
  attempt: z.number().int().min(1),
  outcome: z.enum(['CHECKPOINTED', 'SKIPPED_BY_USER']),
  code: z.enum(CLOUD_WORKTREE_ERROR_CODES).nullable(),
  recordedAt: z.string().refine((value) => {
    const time = Date.parse(value);
    return Number.isFinite(time) && new Date(time).toISOString() === value;
  }),
  teardown: z
    .strictObject({
      outcome: z.enum(['SUCCEEDED', 'SKIPPED', 'WARNING']),
      reason: z
        .string()
        .regex(/^[a-z][a-z0-9-]{0,63}$/)
        .nullable(),
      exitCode: z.number().int().nullable(),
    })
    .optional(),
});

/** Reads a stored archive outcome. Fails closed: null for anything else. */
export function parseCloudWorktreeArchiveOutcome(
  value: unknown,
): CloudWorktreeArchiveOutcomeV1 | null {
  const parsed = archiveOutcomeSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
