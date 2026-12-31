import { createHash } from 'node:crypto';
import { z } from 'zod';
import { stableStringify } from '@canopy/protocol/plans';
import { isGitBranchName } from './cloud-worktree-contracts';

const COMMIT_SHA = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
export const CLOUD_WORKTREE_MOUNT_PATH =
  /^(?:workspace(?:\/repos\/[a-z0-9][a-z0-9-]*)?|[A-Za-z0-9_-][A-Za-z0-9._-]{0,99})$/;

const uuidSchema = z.uuid().refine((value) => value === value.toLowerCase());
const branchSchema = z.string().refine((value) => isGitBranchName(value));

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

const mountSchema = z
  .strictObject({
    workspaceRepositoryExternalId: uuidSchema,
    mountPath: z.string().regex(CLOUD_WORKTREE_MOUNT_PATH),
    origin: z.enum(['source', 'added']),
    templateProjectId: uuidSchema,
    coreProjectId: uuidSchema,
    checkout: checkoutSchema,
  })
  .refine(
    (mount) => mount.origin !== 'added' || mount.checkout.kind === 'new-branch',
    { message: 'added mounts must start on a new branch' },
  );

const effectiveSpecSchema = z
  .strictObject({
    version: z.literal(1),
    combineExternalId: uuidSchema,
    workspaceExternalId: uuidSchema,
    originalSpecHash: z.string().regex(SHA256),
    compositionHash: z.string().regex(SHA256),
    ports: z.array(z.number().int().min(1).max(65535)).min(1).max(4).nullable(),
    mounts: z.array(mountSchema).min(2).max(16),
  })
  .refine(
    ({ mounts }) =>
      new Set(mounts.map((mount) => mount.mountPath)).size === mounts.length &&
      new Set(mounts.map((mount) => mount.workspaceRepositoryExternalId))
        .size === mounts.length,
    { message: 'mounts must be unique' },
  );

export type CloudWorktreeEffectiveSpecV1 = z.infer<typeof effectiveSpecSchema>;

export function parseCloudWorktreeEffectiveSpec(
  value: unknown,
): CloudWorktreeEffectiveSpecV1 | null {
  const parsed = effectiveSpecSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function hashCloudWorktreeEffectiveSpec(
  spec: CloudWorktreeEffectiveSpecV1,
): string {
  return createHash('sha256')
    .update(stableStringify(spec), 'utf8')
    .digest('hex');
}
