import { z } from 'zod';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';

const id = z.string().min(1).max(512);
const revision = z.number().int().nonnegative();
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const hostname = z
  .string()
  .max(253)
  .regex(
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i,
  );
const entryName = z
  .string()
  .min(1)
  .regex(new RegExp(String.raw`^(?!\.{1,2}$)[^/\u0000]+$`));
const relativePath = z
  .string()
  .min(1)
  .regex(
    new RegExp(
      String.raw`^(?![a-zA-Z]:|\\)(?!\.{1,2}(?:\/|$))[^/\u0000]+(?:\/(?!\.{1,2}(?:\/|$))[^/\u0000]+)*$`,
    ),
  );
const query = { _meta: CanopyQueryRequestMetadataSchema.optional() };
const keyed = {
  _meta: CanopyRequestMetadataSchema.omit({ dispatchId: true }).required({
    idempotencyKey: true,
  }),
};

export const LocalSandboxOwnerKindSchema = z.enum([
  'chat',
  'pipeline',
  'hook',
  'script',
  'delegate',
  'git',
]);
export type LocalSandboxOwnerKind = z.output<
  typeof LocalSandboxOwnerKindSchema
>;

export const LocalSandboxReadinessSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('ready') }),
  z.strictObject({
    kind: z.literal('sandbox_unavailable'),
    reason: z.enum([
      'bubblewrap_missing',
      'namespace_probe_failed',
      'seatbelt_probe_failed',
      'unsupported_architecture',
      'unsupported_distro',
      'artifact_missing',
      'artifact_invalid',
    ]),
  }),
]);
export type LocalSandboxReadiness = z.output<
  typeof LocalSandboxReadinessSchema
>;

export const LocalSandboxAccessEntriesSchema = z.array(
  z.union([
    z.strictObject({
      kind: z.literal('host'),
      host: hostname,
    }),
    z.strictObject({
      kind: z.enum(['read-path', 'protected-exception', 'protected-extra']),
      pathRef: sha256,
      displayLabel: z
        .string()
        .min(1)
        .max(512)
        .regex(new RegExp(String.raw`^(?![a-zA-Z]:)[^/\\\u0000]+$`)),
    }),
  ]),
);
export type LocalSandboxAccessList = z.output<
  typeof LocalSandboxAccessEntriesSchema
>;

export const LocalSandboxLabsStatusSchema = z.union([
  LocalSandboxReadinessSchema,
  z.strictObject({
    kind: z.enum(['pending', 'unavailable', 'unsupported', 'coming_soon']),
  }),
]);
export type LocalSandboxLabsStatus = z.output<
  typeof LocalSandboxLabsStatusSchema
>;
export const LocalSandboxUnsandboxedChatSchema = z.strictObject({
  projectId: id,
  worktreeId: id,
  chatId: id,
  title: z.string().max(500).optional(),
  state: z.enum(['open', 'archived', 'deleted', 'unknown']),
  appliesThisRun: z.boolean(),
  resetPending: z.boolean(),
});
export type LocalSandboxUnsandboxedChat = z.output<
  typeof LocalSandboxUnsandboxedChatSchema
>;
export const LocalSandboxUnsandboxedChatsSchema = z
  .array(LocalSandboxUnsandboxedChatSchema)
  .max(1000);

export const LocalSandboxLabsProjectionSchema = z.strictObject({
  enabled: z.boolean().nullable(),
  status: LocalSandboxLabsStatusSchema,
});
export type LocalSandboxLabsProjection = z.output<
  typeof LocalSandboxLabsProjectionSchema
>;

export const CoreLocalSandboxEnvironmentSchema = z.strictObject({
  id,
  revision,
  worktreeIds: z.array(id).max(1),
});
export type CoreLocalSandboxEnvironment = z.output<
  typeof CoreLocalSandboxEnvironmentSchema
>;

const unbound = z.strictObject({ kind: z.literal('unbound') });
const environmentRevision = z.strictObject({ environmentId: id, revision });

export const CoreLocalSandboxWorktreeParamsSchema = z.strictObject({
  ...query,
  worktreeId: id,
});
export const CoreLocalSandboxEnvironmentGetResultSchema = z.discriminatedUnion(
  'kind',
  [
    unbound,
    z.strictObject({
      kind: z.literal('bound'),
      environment: CoreLocalSandboxEnvironmentSchema,
    }),
  ],
);

export const CoreLocalSandboxOwnerRefSchema = z.strictObject({
  worktreeId: id,
  kind: LocalSandboxOwnerKindSchema,
  id,
});
export type CoreLocalSandboxOwnerRef = z.output<
  typeof CoreLocalSandboxOwnerRefSchema
>;
export const CoreLocalSandboxBindingGetParamsSchema = z.strictObject({
  ...query,
  owner: CoreLocalSandboxOwnerRefSchema,
});
export const CoreLocalSandboxBindingGetResultSchema = z.discriminatedUnion(
  'kind',
  [
    unbound,
    z.strictObject({ kind: z.literal('bound'), binding: environmentRevision }),
  ],
);

export const CoreLocalSandboxStatusGetResultSchema = z.strictObject({
  readiness: LocalSandboxReadinessSchema,
  environment: z.discriminatedUnion('kind', [
    unbound,
    z.strictObject({ kind: z.literal('bound'), ...environmentRevision.shape }),
  ]),
});

export const CoreLocalSandboxEnvironmentParamsSchema = z.strictObject({
  ...query,
  environmentId: id,
});

export type CoreLocalSandboxFingerprint =
  | { kind: 'absent' }
  | { kind: 'regular'; sha256: string; mode: number }
  | { kind: 'symlink'; targetSha256: string }
  | {
      kind: 'directory';
      entries: { name: string; fingerprint: CoreLocalSandboxFingerprint }[];
    }
  | { kind: 'other' };

export const CORE_LOCAL_SANDBOX_FINGERPRINT_MAX_ENTRIES = 10_000;

function fingerprintSchema(
  maxEntries: number | undefined,
): z.ZodType<CoreLocalSandboxFingerprint> {
  const schema: z.ZodType<CoreLocalSandboxFingerprint> = z.lazy(() => {
    const entries = z.array(
      z.strictObject({ name: entryName, fingerprint: schema }),
    );
    return z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('absent') }),
      z.strictObject({
        kind: z.literal('regular'),
        sha256,
        mode: z.number().int().nonnegative(),
      }),
      z.strictObject({ kind: z.literal('symlink'), targetSha256: sha256 }),
      z.strictObject({
        kind: z.literal('directory'),
        entries: maxEntries === undefined ? entries : entries.max(maxEntries),
      }),
      z.strictObject({ kind: z.literal('other') }),
    ]);
  });
  return schema;
}

export const CoreLocalSandboxFingerprintSchema = fingerprintSchema(undefined);

const CoreLocalSandboxFingerprintInputSchema = fingerprintSchema(
  CORE_LOCAL_SANDBOX_FINGERPRINT_MAX_ENTRIES,
);

export const CoreLocalSandboxProtectedFileReviewListResultSchema =
  z.strictObject({
    reviews: z.array(
      z.strictObject({
        reviewId: id,
        relativePath,
        fingerprint: CoreLocalSandboxFingerprintSchema,
      }),
    ),
  });

const reviewDecision = z.enum(['approveVersion', 'alwaysAllow']);
const reviewId = { reviewId: id };
export const CoreLocalSandboxProtectedFileReviewResolveParamsSchema =
  z.strictObject({
    ...keyed,
    environmentId: id,
    ...reviewId,
    displayedFingerprint: CoreLocalSandboxFingerprintInputSchema,
    decision: reviewDecision,
  });
export const CoreLocalSandboxProtectedFileReviewResolveResultSchema =
  z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('applied'),
      ...reviewId,
      decision: reviewDecision,
    }),
    z.strictObject({ kind: z.literal('stale'), ...reviewId }),
  ]);

export const CoreLocalSandboxGrantTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('host'),
    hostname,
  }),
  z.strictObject({
    kind: z.literal('readOnlyPath'),
    pathRef: id,
    displayLabel: z
      .string()
      .min(1)
      .max(512)
      .regex(new RegExp(String.raw`^[^/\\\u0000]+$`)),
  }),
]);
const requestId = { requestId: id };
export const CoreLocalSandboxGrantRequestListResultSchema = z.strictObject({
  revision,
  requests: z.array(
    z.strictObject({ ...requestId, target: CoreLocalSandboxGrantTargetSchema }),
  ),
});

const grantDecision = z.enum(['deny', 'allow', 'alwaysAllow']);
export const CoreLocalSandboxGrantRequestResolveParamsSchema = z.strictObject({
  ...keyed,
  environmentId: id,
  ...requestId,
  expectedRevision: revision,
  decision: grantDecision,
});
export const CoreLocalSandboxGrantRequestResolveResultSchema = z.strictObject({
  ...requestId,
  decision: grantDecision,
  revision,
});
