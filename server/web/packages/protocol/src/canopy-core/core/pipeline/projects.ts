import { z } from 'zod';

import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';

/*
 * Project workflows (CAN-9910 S1): discovery over a checkout's pipelines
 * folders and the author-side share-link catalog
 * `<data>/pipelines/.project-share-links.json` it reconciles. Served by
 * core-daemon, the catalog's only writer, to the launching desktop's proven
 * peer under the narrow `core.pipeline.project.*` grants. Every path is an
 * absolute host path Electron main already admitted to the caller's
 * workspace context.
 */

export const PIPELINE_PROJECT_GRANTS = {
  read: 'core.pipeline.project.read',
  write: 'core.pipeline.project.write',
} as const;

const MAX_PATH_LENGTH = 4_096;

const AbsoluteHostPathSchema = z
  .string()
  .min(1)
  .max(MAX_PATH_LENGTH)
  .refine(
    (value) =>
      !value.includes('\0') &&
      (value.startsWith('/') || /^(?:[A-Za-z]:[\\/]|\\\\)/.test(value)),
    'Not an absolute path',
  );

export const PipelineProjectShareRemoteSchema = z.strictObject({
  accountId: z.string().min(1).max(512).optional(),
  remoteId: z.string().min(1).max(512),
  contentHash: z.string().min(1).max(512),
  shareScope: z.enum(['private', 'team', 'organization']),
  sharedAt: z
    .string()
    .min(1)
    .max(64)
    .refine((value) => Number.isFinite(Date.parse(value)), 'Not a timestamp'),
  publicLink: z.string().max(MAX_PATH_LENGTH).optional(),
  ownerName: z.string().max(512).optional(),
});

/** Bounds for an unattended scan; see `DiscoverProjectPipelinesLimits`. */
export const PipelineProjectDiscoveryLimitsSchema = z.strictObject({
  maxEntries: z.number().int().min(0).max(1_000_000),
  maxFiles: z.number().int().min(0).max(100_000),
  maxBytes: z
    .number()
    .int()
    .min(0)
    .max(256 * 1024 * 1024),
  maxSerializedBytes: z
    .number()
    .int()
    .min(0)
    .max(256 * 1024 * 1024),
});

/** A discovered project workflow row (`PipelineInfo`, source `project`). */
export const PipelineProjectRowSchema = z.looseObject({
  id: z.string().min(1),
  filename: z.string(),
  filePath: z.string().min(1),
  source: z.literal('project'),
  readonly: z.literal(true),
  remote: PipelineProjectShareRemoteSchema.optional(),
});

export const PipelineProjectDiscoverParamsSchema = z.strictObject({
  cwd: AbsoluteHostPathSchema,
  /** Absent: the unbounded discovery, which also prunes this root's stale links. */
  limits: PipelineProjectDiscoveryLimitsSchema.optional(),
  /** With `limits`: return each listed workflow's bounded, parsed document. */
  withDocuments: z.boolean().optional(),
});

export const PipelineProjectDiscoverResultSchema = z.strictObject({
  pipelines: z.array(PipelineProjectRowSchema),
  truncated: z.boolean(),
  documents: z
    .array(
      z.strictObject({
        filePath: z.string().min(1),
        pipeline: z.record(z.string(), z.unknown()),
        serializedBytes: z.number().int().min(0),
      }),
    )
    .optional(),
});

export const PipelineProjectShareLinkGetParamsSchema = z.strictObject({
  filePath: AbsoluteHostPathSchema,
  projectRootPath: AbsoluteHostPathSchema,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const PipelineProjectShareLinkGetResultSchema = z.strictObject({
  remote: PipelineProjectShareRemoteSchema.nullable(),
});

export const PipelineProjectShareLinkSetParamsSchema = z.strictObject({
  filePath: AbsoluteHostPathSchema,
  remote: PipelineProjectShareRemoteSchema,
});

export const PipelineProjectShareLinkSetResultSchema = z.strictObject({
  outcome: z.literal('set'),
});

export const PipelineProjectShareLinkClearByRemoteIdParamsSchema =
  z.strictObject({
    remoteId: z.string().min(1).max(512),
  });

export const PipelineProjectShareLinkClearByRemoteIdResultSchema =
  z.strictObject({
    cleared: z.number().int().min(0),
  });

export const PipelineProjectShareLinkListParamsSchema = z.strictObject({
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const PipelineProjectShareLinkListResultSchema = z.strictObject({
  status: z.enum(['ok', 'missing', 'damaged']),
  links: z.array(
    z.strictObject({
      filePath: z.string().min(1),
      remote: PipelineProjectShareRemoteSchema,
    }),
  ),
});

/** These operations carry no error codes; clients branch on `kind`. */
const PipelineProjectErrorSchema = CanopyErrorPayloadSchema.omit({
  code: true,
}).extend({ retry: CanopyQueryRetryDirectiveSchema });

export const PIPELINE_PROJECT_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.pipeline.project.shareLink.get': defineCanopyQuery({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: PipelineProjectShareLinkGetParamsSchema,
      result: PipelineProjectShareLinkGetResultSchema,
      error: PipelineProjectErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PIPELINE_PROJECT_GRANTS.read],
    }),
    'core.pipeline.project.shareLink.list': defineCanopyQuery({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: PipelineProjectShareLinkListParamsSchema,
      result: PipelineProjectShareLinkListResultSchema,
      error: PipelineProjectErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PIPELINE_PROJECT_GRANTS.read],
    }),
  },
);

/**
 * Discovery is an instruction: it reconciles the link catalog (rename follow,
 * identity refresh and, unbounded, stale prune). Every one of these writes
 * converges, so a repeat is harmless and none takes an idempotency key.
 */
export const PIPELINE_PROJECT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.pipeline.project.discover': defineCanopyInstruction({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: PipelineProjectDiscoverParamsSchema,
      result: PipelineProjectDiscoverResultSchema,
      error: PipelineProjectErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PIPELINE_PROJECT_GRANTS.write],
    }),
    'core.pipeline.project.shareLink.set': defineCanopyInstruction({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: PipelineProjectShareLinkSetParamsSchema,
      result: PipelineProjectShareLinkSetResultSchema,
      error: PipelineProjectErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PIPELINE_PROJECT_GRANTS.write],
    }),
    'core.pipeline.project.shareLink.clearByRemoteId': defineCanopyInstruction({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: PipelineProjectShareLinkClearByRemoteIdParamsSchema,
      result: PipelineProjectShareLinkClearByRemoteIdResultSchema,
      error: PipelineProjectErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PIPELINE_PROJECT_GRANTS.write],
    }),
  });

export type PipelineProjectShareRemote = z.output<
  typeof PipelineProjectShareRemoteSchema
>;
export type PipelineProjectDiscoveryLimits = z.output<
  typeof PipelineProjectDiscoveryLimitsSchema
>;
export type PipelineProjectDiscoverParams = z.output<
  typeof PipelineProjectDiscoverParamsSchema
>;
export type PipelineProjectDiscoverResult = z.output<
  typeof PipelineProjectDiscoverResultSchema
>;
export type PipelineProjectShareLinkGetParams = z.output<
  typeof PipelineProjectShareLinkGetParamsSchema
>;
export type PipelineProjectShareLinkGetResult = z.output<
  typeof PipelineProjectShareLinkGetResultSchema
>;
export type PipelineProjectShareLinkSetParams = z.output<
  typeof PipelineProjectShareLinkSetParamsSchema
>;
export type PipelineProjectShareLinkSetResult = z.output<
  typeof PipelineProjectShareLinkSetResultSchema
>;
export type PipelineProjectShareLinkClearByRemoteIdParams = z.output<
  typeof PipelineProjectShareLinkClearByRemoteIdParamsSchema
>;
export type PipelineProjectShareLinkClearByRemoteIdResult = z.output<
  typeof PipelineProjectShareLinkClearByRemoteIdResultSchema
>;
export type PipelineProjectShareLinkListResult = z.output<
  typeof PipelineProjectShareLinkListResultSchema
>;
