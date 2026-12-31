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

export type ResolvedCheckout =
  | {
      readonly kind: 'new-branch';
      readonly newBranch: string;
      readonly baseRef: string;
      readonly baseSha: string;
    }
  | {
      readonly kind: 'existing-branch';
      readonly branchName: string;
      readonly baseRef: string;
      readonly baseSha: string;
    };

interface CloudWorktreeProvisioningSpecFields {
  readonly version: 1;
  readonly workspaceExternalId: string;
  readonly templateId: string;
  readonly templateRevision: 1;
  readonly workspaceRuntime: 'SHARED_AGENT';
  readonly envPlaintext: Readonly<Record<string, string>>;
  readonly ports: readonly number[] | null;
  readonly mounts: readonly {
    readonly workspaceRepositoryExternalId: string;
    readonly templateProjectId: string;
    readonly checkout: ResolvedCheckout;
  }[];
}

export type CloudWorktreeProvisioningSpecV1 =
  CloudWorktreeProvisioningSpecFields &
    (
      | { readonly manifestCommitSha: string }
      | { readonly compositionHash: string }
    );

export interface CloudWorktreeSpecWorkspace {
  readonly externalId: string;
  readonly coreSandboxTemplateId: string | null;
  readonly sandboxTemplateRevision: number;
  readonly manifestCommitSha: string | null;
  readonly compositionHash?: string | null;
}

const MAX_DECLARED_PORTS = 4;
const MIN_PORT = 1;
const MAX_PORT = 65535;

const COMMIT_SHA = /^[0-9a-f]{40}$/;
const MANIFEST_COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const uuidSchema = z.uuid().refine((value) => value === value.toLowerCase());
const branchSchema = z.string().refine((value) => isGitBranchName(value));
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

export function parseCloudWorktreeSpec(
  value: unknown,
): CloudWorktreeProvisioningSpecV1 | null {
  const reading = readSpec(value);
  return reading.ok ? reading.spec : null;
}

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
    ...(workspace.compositionHash == null
      ? { manifestCommitSha: workspace.manifestCommitSha }
      : workspace.manifestCommitSha === null
        ? { compositionHash: workspace.compositionHash }
        : {}),
    workspaceRuntime: 'SHARED_AGENT',
    envPlaintext: { IS_UNSTOPPABLE_CLOUD_SANDBOX: '1' },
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

export function hashCloudWorktreeSpec(
  spec: CloudWorktreeProvisioningSpecV1,
): string {
  return createHash('sha256')
    .update(stableStringify(spec), 'utf8')
    .digest('hex');
}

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

export function worktreeSandboxName(
  worktreeExternalId: string,
  sandboxRevision: number,
): string {
  assertNamePart(worktreeExternalId, sandboxRevision);
  return `worktree:${worktreeExternalId}:r${sandboxRevision}`;
}

export function worktreeRecoveryBranch(
  worktreeExternalId: string,
  sandboxRevision: number,
): string {
  assertNamePart(worktreeExternalId, sandboxRevision);
  return `canopy/recovery/${worktreeExternalId}/r${sandboxRevision}`;
}

export type CloudWorktreeCheckoutMode =
  | { readonly kind: 'original' }
  | {
      readonly kind: 'recovery';
      readonly worktreeExternalId: string;
      readonly sandboxRevision: number;
      readonly base?: RecoveryBase;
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

export interface CloudWorktreeCheckpointReceiptV1 {
  readonly version: 1;
  readonly outcome: 'CHECKPOINTED';
  readonly operationId: string;
  readonly checkpointSha: string;
  readonly ref: string;
  readonly headSha: string;
  readonly branch: string | null;
  readonly sourceSandboxId: string;
  readonly generation: string | null;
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

export function parseCloudWorktreeCheckpointReceipt(
  value: unknown,
): CloudWorktreeCheckpointReceiptV1 | null {
  const parsed = receiptSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export interface CloudWorktreeArchiveOutcomeV1 {
  readonly version: 1;
  readonly attempt: number;
  readonly outcome: 'CHECKPOINTED' | 'SKIPPED_BY_USER';
  readonly code: CloudWorktreeErrorCode | null;
  readonly recordedAt: string;
  readonly teardown?: CloudWorktreeArchiveTeardownV1;
}

export interface CloudWorktreeArchiveTeardownV1 {
  readonly outcome: 'SUCCEEDED' | 'SKIPPED' | 'WARNING';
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

export function parseCloudWorktreeArchiveOutcome(
  value: unknown,
): CloudWorktreeArchiveOutcomeV1 | null {
  const parsed = archiveOutcomeSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
