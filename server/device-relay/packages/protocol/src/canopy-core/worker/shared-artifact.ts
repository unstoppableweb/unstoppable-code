import { z } from 'zod';

import { CanopyWorkspaceScopeSchema } from '../common';
import { defineCanopyQuery, defineCanopyQueryRegistry } from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../errors';
import {
  MAX_SHARED_ARTIFACT_BYTES,
  MAX_SHARED_ARTIFACT_TITLE_LENGTH,
  SHARED_ARTIFACT_KINDS,
  SHARED_ARTIFACT_SITE_REFUSAL_REASONS,
} from '../../shared-artifacts';

export const WORKER_SHARED_ARTIFACT_GRANTS = {
  read: 'worker.sharedArtifact.read',
} as const;

const id = z.string().min(1).max(256);

export const WorkerSharedArtifactSourceSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('workspaceFile'),
    repoId: id.optional(),
    fileRootLocalId: id.optional(),
    relativePath: z.string().min(1).max(4096),
  }),
  z.strictObject({
    type: z.literal('workspaceFolder'),
    repoId: id.optional(),
    fileRootLocalId: id.optional(),
    relativePath: z.string().min(1).max(4096),
  }),
]);
export type WorkerSharedArtifactSource = z.output<
  typeof WorkerSharedArtifactSourceSchema
>;

const ScopeSchema = CanopyWorkspaceScopeSchema;

const KindSchema = z.enum(SHARED_ARTIFACT_KINDS);

export const WorkerSharedArtifactSourceResolveParamsSchema = z.strictObject({
  scope: ScopeSchema,
  source: WorkerSharedArtifactSourceSchema,
  confirm: z.boolean().optional(),
});
export type WorkerSharedArtifactSourceResolveParams = z.output<
  typeof WorkerSharedArtifactSourceResolveParamsSchema
>;

export const WorkerSharedArtifactSourceResolveResultSchema = z.strictObject({
  sourceKey: z.string().min(1).max(8192),
  kind: KindSchema,
});
export type WorkerSharedArtifactSourceResolveResult = z.output<
  typeof WorkerSharedArtifactSourceResolveResultSchema
>;

export const WorkerSharedArtifactSourcePrepareParamsSchema = z.strictObject({
  scope: ScopeSchema,
  source: WorkerSharedArtifactSourceSchema,
});
export type WorkerSharedArtifactSourcePrepareParams = z.output<
  typeof WorkerSharedArtifactSourcePrepareParamsSchema
>;

const MAX_CONTENT_BASE64 = Math.ceil(MAX_SHARED_ARTIFACT_BYTES / 3) * 4;

export const WorkerSharedArtifactSourcePrepareResultSchema = z.strictObject({
  kind: KindSchema,
  mediaType: z.string().min(1).max(255),
  content: z.string().min(1).max(MAX_CONTENT_BASE64),
  sizeBytes: z.number().int().min(1).max(MAX_SHARED_ARTIFACT_BYTES),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  entryPageHtml: z.string().max(MAX_SHARED_ARTIFACT_BYTES).optional(),
});
export type WorkerSharedArtifactSourcePrepareResult = z.output<
  typeof WorkerSharedArtifactSourcePrepareResultSchema
>;

export const WorkerSharedArtifactSourcePageTitleParamsSchema =
  WorkerSharedArtifactSourcePrepareParamsSchema;
export type WorkerSharedArtifactSourcePageTitleParams = z.output<
  typeof WorkerSharedArtifactSourcePageTitleParamsSchema
>;

export const WorkerSharedArtifactSourcePageTitleResultSchema = z.strictObject({
  title: z.string().min(1).max(MAX_SHARED_ARTIFACT_TITLE_LENGTH).nullable(),
});
export type WorkerSharedArtifactSourcePageTitleResult = z.output<
  typeof WorkerSharedArtifactSourcePageTitleResultSchema
>;

export const WORKER_SHARED_ARTIFACT_SOURCE_ERROR_CODES = {
  tooLarge: 'worker.sharedArtifact.source.tooLarge',
  unsupportedContent: 'worker.sharedArtifact.source.unsupportedContent',
} as const;

export const WorkerSharedArtifactSourceRefusalDetailsSchema = z.strictObject({
  reason: z.enum(SHARED_ARTIFACT_SITE_REFUSAL_REASONS),
  page: z.string().min(1).max(4096).optional(),
});
export type WorkerSharedArtifactSourceRefusalDetails = z.output<
  typeof WorkerSharedArtifactSourceRefusalDetailsSchema
>;

export const WorkerSharedArtifactSourceErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        WORKER_SHARED_ARTIFACT_SOURCE_ERROR_CODES.tooLarge,
        WORKER_SHARED_ARTIFACT_SOURCE_ERROR_CODES.unsupportedContent,
      ])
      .optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const WORKER_SHARED_ARTIFACT_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('worker', {
    'worker.sharedArtifact.source.resolve': defineCanopyQuery({
      plane: 'worker',
      domain: 'sharedArtifact',
      version: 1,
      placement: 'worker-only',
      params: WorkerSharedArtifactSourceResolveParamsSchema,
      result: WorkerSharedArtifactSourceResolveResultSchema,
      error: WorkerSharedArtifactSourceErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_SHARED_ARTIFACT_GRANTS.read],
    }),
    'worker.sharedArtifact.source.prepare': defineCanopyQuery({
      plane: 'worker',
      domain: 'sharedArtifact',
      version: 1,
      placement: 'worker-only',
      params: WorkerSharedArtifactSourcePrepareParamsSchema,
      result: WorkerSharedArtifactSourcePrepareResultSchema,
      error: WorkerSharedArtifactSourceErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_SHARED_ARTIFACT_GRANTS.read],
    }),
    'worker.sharedArtifact.source.pageTitle': defineCanopyQuery({
      plane: 'worker',
      domain: 'sharedArtifact',
      version: 1,
      placement: 'worker-only',
      params: WorkerSharedArtifactSourcePageTitleParamsSchema,
      result: WorkerSharedArtifactSourcePageTitleResultSchema,
      error: WorkerSharedArtifactSourceErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_SHARED_ARTIFACT_GRANTS.read],
    }),
  });
