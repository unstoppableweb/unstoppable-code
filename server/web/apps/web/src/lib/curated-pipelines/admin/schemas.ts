import { z } from 'zod';
import { isCuratedCatalogKey } from '@canopy/protocol/plugin-catalog';
import { isPipelinePackageDigest } from '@canopy/protocol/pipelines';
import {
  MAX_CURATED_PIPELINE_BYTES,
  type PipelineCatalogIssue,
} from '@canopy/protocol/pipeline-catalog';
import { PipelineCatalogError, invalidField } from './errors';
export const catalogKeySchema = z
  .string()
  .min(1)
  .max(64)
  .refine(
    isCuratedCatalogKey,
    'Use a lowercase catalog slug without reserved device names',
  );
const url = z
  .string()
  .max(512)
  .url()
  .refine((value) => {
    if (!URL.canParse(value)) return false;
    const parsedUrl = new URL(value);
    return (
      parsedUrl.protocol === 'https:' &&
      !parsedUrl.username &&
      !parsedUrl.password
    );
  }, 'Use HTTPS without embedded credentials')
  .nullable();
const fields = {
  rawPipeline: z.string().min(1).max(MAX_CURATED_PIPELINE_BYTES),
  packageDigest: z
    .string()
    .refine(isPipelinePackageDigest, 'Use a pipeline package digest')
    .nullable(),
  categories: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .transform((value) => value.toLowerCase())
        .pipe(z.string().max(64)),
    )
    .max(20)
    .refine(
      (values) => new Set(values).size === values.length,
      'Categories must be unique',
    ),
  popular: z.boolean(),
  sortOrder: z.number().int().min(-1000000).max(1000000),
  active: z.boolean(),
  authorName: z.string().trim().max(96).nullable(),
  authorUrl: url,
  docsUrl: url,
  source: z.string().trim().min(1).max(64).nullable(),
  sourceId: z.string().trim().min(1).max(160).nullable(),
  internalNotes: z.string().max(50000).nullable(),
  brands: z
    .array(
      z
        .object({
          externalId: catalogKeySchema,
          active: z.boolean().nullable().optional(),
        })
        .strict(),
    )
    .min(1)
    .max(100)
    .refine(
      (values) =>
        new Set(values.map((value) => value.externalId)).size === values.length,
      'Brand keys must be unique',
    ),
};

type SourceIdentity = {
  source?: string | null;
  sourceId?: string | null;
};

function validateSourceIdentityPair(
  value: SourceIdentity,
  context: z.RefinementCtx,
): void {
  const hasSource = Object.hasOwn(value, 'source');
  const hasSourceId = Object.hasOwn(value, 'sourceId');
  const patchedTogether = hasSource === hasSourceId;
  const matchingNullness =
    !hasSource || (value.source === null) === (value.sourceId === null);
  if (patchedTogether && matchingNullness) return;
  context.addIssue({
    code: 'custom',
    path: ['sourceId'],
    message:
      'Source and sourceId must be supplied together and both be null or non-null',
  });
}

export const createPipelineSchema = z
  .object({ key: catalogKeySchema, ...fields })
  .partial()
  .required({ key: true, rawPipeline: true, brands: true })
  .strict()
  .superRefine(validateSourceIdentityPair);
export const updatePipelineSchema = z
  .object(fields)
  .partial()
  .strict()
  .refine(
    (value) => Object.keys(value).length > 0,
    'Provide at least one field',
  )
  .superRefine(validateSourceIdentityPair);
export type CreatePipelineBody = z.infer<typeof createPipelineSchema>;
export type UpdatePipelineBody = z.infer<typeof updatePipelineSchema>;
/** Bound the actual streamed bytes too: Content-Length is not authoritative. */
export async function parseCatalogAdminBody<T extends z.ZodType>(
  request: Request,
  schema: T,
  maxDocumentBytes = MAX_CURATED_PIPELINE_BYTES,
): Promise<z.infer<T>> {
  const reader = request.body?.getReader();
  let size = 0;
  const chunks: Uint8Array[] = [];
  if (reader) {
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > maxDocumentBytes * 2 + 100000) {
          await reader.cancel();
          throw new PipelineCatalogError(
            413,
            'BODY_TOO_LARGE',
            'Request body is too large',
          );
        }
        chunks.push(part.value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new PipelineCatalogError(
      400,
      'INVALID_JSON',
      'Request body must be valid JSON',
    );
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new PipelineCatalogError(
      400,
      'INVALID_REQUEST',
      'Invalid request',
      parsed.error.issues.flatMap((issue): PipelineCatalogIssue[] => {
        if (issue.code === 'unrecognized_keys')
          return issue.keys.map((key) => ({
            path: [...issue.path.map(String), key].join('.'),
            code: issue.code,
            message: 'Unknown field; derived metadata cannot be supplied',
          }));
        return [
          {
            path: issue.path.map(String).join('.') || '(root)',
            code: issue.code,
            message: issue.message,
          },
        ];
      }),
    );
  }
  return parsed.data;
}
export async function parsePipelineAdminBody<T extends z.ZodType>(
  request: Request,
  schema: T,
): Promise<z.infer<T>> {
  return parseCatalogAdminBody(request, schema);
}
export function readPipelineKey(key: string): string {
  if (!catalogKeySchema.safeParse(key).success)
    invalidField('key', 'Invalid curated pipeline key');
  return key;
}
export function readCatalogKey(key: string, subject: string): string {
  if (!catalogKeySchema.safeParse(key).success)
    invalidField('key', `Invalid curated ${subject} key`);
  return key;
}
export function readExpectedRevision(request: Request): number {
  const value = request.headers.get('if-match');
  if (!value)
    throw new PipelineCatalogError(
      428,
      'REVISION_REQUIRED',
      'Provide the current revision in If-Match',
    );
  const match = /^"([1-9][0-9]*)"$/.exec(value);
  const revision = match ? Number(match[1]) : NaN;
  if (!Number.isSafeInteger(revision))
    invalidField(
      'If-Match',
      'Expected a quoted positive revision, for example "1"',
    );
  return revision;
}
