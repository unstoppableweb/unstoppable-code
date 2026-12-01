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

/*
 * Shared artifact source reads (CAN-8223, docs/shared-artifacts.md): the
 * workspace reads behind desktop sharing, a file or a site folder resolved,
 * read and prepared for upload, and the `<title>` of the page it shares. One
 * worker owns them, so a source's default title and its published bytes come
 * from the same confined read. Publishing stays with the hosted
 * `core.sharedArtifact.*` service; a chat visual is chat state and is read
 * through `core.chat.visual.read`, never here.
 */

/** One grant: every operation reads and writes nothing. */
export const WORKER_SHARED_ARTIFACT_GRANTS = {
  read: 'worker.sharedArtifact.read',
} as const;

const id = z.string().min(1).max(256);

/**
 * A workspace file or a site folder, relative to one of the scope's file
 * roots; never a host path. A folder is never the root itself.
 */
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

/** A local workspace: `workspaceId` and `worktreeId` are required. */
const ScopeSchema = CanopyWorkspaceScopeSchema;

const KindSchema = z.enum(SHARED_ARTIFACT_KINDS);

export const WorkerSharedArtifactSourceResolveParamsSchema = z.strictObject({
  scope: ScopeSchema,
  source: WorkerSharedArtifactSourceSchema,
  /**
   * Also confirm the source can be read without reading its content: a
   * regular file, or a folder with a regular top-level `index.html`.
   */
  confirm: z.boolean().optional(),
});
export type WorkerSharedArtifactSourceResolveParams = z.output<
  typeof WorkerSharedArtifactSourceResolveParamsSchema
>;

export const WorkerSharedArtifactSourceResolveResultSchema = z.strictObject({
  /**
   * Where the source's entry lives in the desktop source index: its type,
   * root id and canonical root-relative path (symlinks resolved).
   */
  sourceKey: z.string().min(1).max(8192),
  /** The kind the source publishes as, known before reading it. */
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

/** Base64 of the largest artifact. */
const MAX_CONTENT_BASE64 = Math.ceil(MAX_SHARED_ARTIFACT_BYTES / 3) * 4;

export const WorkerSharedArtifactSourcePrepareResultSchema = z.strictObject({
  kind: KindSchema,
  /** Bare lower-case type, accepted for `kind`. */
  mediaType: z.string().min(1).max(255),
  /** The prepared bytes to upload, base64. */
  content: z.string().min(1).max(MAX_CONTENT_BASE64),
  sizeBytes: z.number().int().min(1).max(MAX_SHARED_ARTIFACT_BYTES),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  /** A site's entry page as prepared, for its poster; never uploaded. */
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
  /** The page's collapsed `<title>`, or null for none or another kind. */
  title: z.string().min(1).max(MAX_SHARED_ARTIFACT_TITLE_LENGTH).nullable(),
});
export type WorkerSharedArtifactSourcePageTitleResult = z.output<
  typeof WorkerSharedArtifactSourcePageTitleResultSchema
>;

export const WORKER_SHARED_ARTIFACT_SOURCE_ERROR_CODES = {
  /** Past `MAX_SHARED_ARTIFACT_BYTES` (kind `failed_precondition`). */
  tooLarge: 'worker.sharedArtifact.source.tooLarge',
  /** Content the artifact kinds can't carry (kind `invalid_argument`). */
  unsupportedContent: 'worker.sharedArtifact.source.unsupportedContent',
} as const;

/**
 * `details` of a site folder refusal: why, and the failing page when one
 * did. Local only: never sent to the hosted service.
 */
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

/**
 * Served by the desktop dispatcher only: preparation resolves roots through
 * Electron main's file services and inlines images with the ShowVisual
 * preparer, so the daemon and a standalone worker declare no handler and a
 * call there fails with `capability_unavailable`.
 */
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
