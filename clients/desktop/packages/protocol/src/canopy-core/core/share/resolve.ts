import { z } from 'zod';

import type { DeepLinkResolveShareResponse } from '../../../share-deep-link';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { canopyJsonValueSchemaWithin } from '../../errors';
import { inherentOperationErrorSchema } from '../shared';

// ---------------------------------------------------------------------------
// Deep-linked share resolution (CAN-9913 L7).
//
// `core.share.resolve` reads the pinned snapshot a share link names, for the
// desktop's own landing windows: public shares without credentials, team and
// organization shares under the daemon's own cloud account and workspace
// context. Failures are typed results, never thrown, so the landing renders
// the same refusal it did when Electron main read the share.
// ---------------------------------------------------------------------------

export const CORE_SHARE_GRANTS = {
  read: 'core.share.read',
} as const;

export const CORE_SHARE_RESOLVE_ENTITIES = [
  'skill',
  'pipeline',
  'plugin',
  'agent',
  'automation',
  'collection',
  'workspace',
] as const;

/** A pin the landing forwards from the reviewed share page. */
const PinSchema = z.string().min(1).max(256).optional();

export const CoreShareResolveParamsSchema = z.strictObject({
  entity: z.enum(CORE_SHARE_RESOLVE_ENTITIES),
  /** A share UUID, or a curated catalog key for a curated automation. */
  externalId: z.string().min(1).max(128),
  audience: z.enum(['TEAM', 'ORGANIZATION']).optional(),
  automationSource: z.literal('curated').optional(),
  expectedPipelineContentHash: PinSchema,
  expectedDistributionMode: z.enum(['package', 'definition_only']).optional(),
  expectedPackageDigest: PinSchema,
  expectedWorkspaceTemplateContentHash: PinSchema,
  expectedAutomationContentHash: PinSchema,
  expectedCollectionContentHash: PinSchema,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreShareResolveParams = z.output<
  typeof CoreShareResolveParamsSchema
>;

/**
 * The most a snapshot may take as UTF-8 JSON: the daemon's 8 MiB frame less
 * 64 KiB for the response envelope. The daemon reads no larger cloud body.
 */
export const CORE_SHARE_SNAPSHOT_MAX_BYTES = 8 * 1024 * 1024 - 64 * 1024;

const SnapshotJsonSchema = canopyJsonValueSchemaWithin(
  CORE_SHARE_SNAPSHOT_MAX_BYTES,
);

/**
 * The cloud's pinned snapshot, forwarded as JSON: the web owns its shape
 * (`PublicShareSnapshot`), and the landing reads it exactly as main did.
 * One byte bound covers the whole snapshot; no field has its own cap.
 */
const CoreShareSnapshotSchema = z
  .object({
    entity: z.enum(CORE_SHARE_RESOLVE_ENTITIES),
    externalId: z.string().min(1),
  })
  .catchall(z.unknown())
  .refine(
    (snapshot) => SnapshotJsonSchema.safeParse(snapshot).success,
    'Expected a bounded JSON snapshot',
  );

export const CoreShareResolveResultSchema = z.union([
  z.strictObject({ ok: z.literal(true), snapshot: CoreShareSnapshotSchema }),
  z.strictObject({
    ok: z.literal(false),
    reason: z.enum([
      'not-found',
      'sign-in-required',
      'not-a-member',
      'cloud-unreachable',
      'client-upgrade-required',
      'share-changed',
      'unsupported-kind',
    ]),
  }),
  z.strictObject({
    ok: z.literal(false),
    reason: z.literal('context-mismatch'),
    organization: z.strictObject({
      id: z.string().min(1),
      name: z.string(),
    }),
  }),
]);
export type CoreShareResolveResult = z.output<
  typeof CoreShareResolveResultSchema
>;

// The refusals stay the landing's own (desktop-shared re-exports this type).
type AssertAssignable<To, From extends To> = [To, From];
export type _CoreShareResolveRefusalAssertion = AssertAssignable<
  Extract<DeepLinkResolveShareResponse, { ok: false }>,
  Extract<CoreShareResolveResult, { ok: false }>
>;

export const CORE_SHARE_RESOLVE_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.share.resolve': defineCanopyQuery({
      plane: 'core',
      domain: 'share',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_SHARE_GRANTS.read],
      params: CoreShareResolveParamsSchema,
      result: CoreShareResolveResultSchema,
      error: inherentOperationErrorSchema(['core.share.unavailable']),
    }),
  },
);
