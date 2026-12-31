import { urlPreservingText } from '@canopy/protocol/zod-compat';
import { z } from 'zod';
import { MAX_SHARED_AUTOMATION_BYTES } from '@canopy/protocol/automations';
import { isPipelinePackageDigest } from '@canopy/protocol/pipelines';
import type { AutomationCatalogIssue } from '@canopy/protocol/automation-catalog';
import {
  catalogKeySchema,
  parseCatalogAdminBody,
  readCatalogKey,
  readExpectedRevision as readCatalogExpectedRevision,
} from '@/lib/curated-pipelines/admin/schemas';
import { AutomationCatalogError } from './errors';

const httpsUrl = urlPreservingText(z.string().max(512))
  .refine((value) => {
    if (!URL.canParse(value)) return false;
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
  }, 'Use HTTPS without embedded credentials')
  .nullable();

const fields = {
  automation: z.unknown(),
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
  authorUrl: httpsUrl,
  docsUrl: httpsUrl,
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

type SourceIdentity = { source?: string | null; sourceId?: string | null };

function validateSourceIdentityPair(
  value: SourceIdentity,
  context: z.RefinementCtx,
): void {
  const hasSource = Object.hasOwn(value, 'source');
  const hasSourceId = Object.hasOwn(value, 'sourceId');
  if (
    hasSource === hasSourceId &&
    (!hasSource || (value.source === null) === (value.sourceId === null))
  ) {
    return;
  }
  context.addIssue({
    code: 'custom',
    path: ['sourceId'],
    message:
      'Source and sourceId must be supplied together and both be null or non-null',
  });
}

export const createAutomationSchema = z
  .object({ key: catalogKeySchema, ...fields })
  .partial()
  .required({ key: true, automation: true, brands: true })
  .strict()
  .superRefine(validateSourceIdentityPair);

export const updateAutomationSchema = z
  .object(fields)
  .partial()
  .strict()
  .refine(
    (value) => Object.keys(value).length > 0,
    'Provide at least one field',
  )
  .superRefine(validateSourceIdentityPair);

export type CreateAutomationBody = z.infer<typeof createAutomationSchema>;
export type UpdateAutomationBody = z.infer<typeof updateAutomationSchema>;

export async function parseAutomationAdminBody<T extends z.ZodType>(
  request: Request,
  schema: T,
): Promise<z.infer<T>> {
  try {
    return await parseCatalogAdminBody(
      request,
      schema,
      MAX_SHARED_AUTOMATION_BYTES,
    );
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'status' in error &&
      'code' in error &&
      'issues' in error
    ) {
      const candidate = error;
      if (
        typeof candidate.status === 'number' &&
        typeof candidate.code === 'string' &&
        Array.isArray(candidate.issues)
      ) {
        throw new AutomationCatalogError(
          candidate.status,
          candidate.code,
          error instanceof Error ? error.message : 'Invalid request',
          candidate.issues.filter(
            (issue): issue is AutomationCatalogIssue =>
              typeof issue === 'object' &&
              issue !== null &&
              'path' in issue &&
              typeof issue.path === 'string' &&
              'code' in issue &&
              typeof issue.code === 'string' &&
              'message' in issue &&
              typeof issue.message === 'string',
          ),
        );
      }
    }
    throw error;
  }
}

export function readAutomationKey(key: string): string {
  try {
    return readCatalogKey(key, 'automation');
  } catch {
    throw new AutomationCatalogError(
      400,
      'INVALID_REQUEST',
      'Invalid request',
      [
        {
          path: 'key',
          code: 'invalid_value',
          message: 'Invalid curated workflow key',
        },
      ],
    );
  }
}

export function readExpectedRevision(request: Request): number {
  try {
    return readCatalogExpectedRevision(request);
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'status' in error &&
      typeof error.status === 'number' &&
      'code' in error &&
      typeof error.code === 'string' &&
      'issues' in error &&
      Array.isArray(error.issues)
    ) {
      throw new AutomationCatalogError(
        error.status,
        error.code,
        error instanceof Error ? error.message : 'Invalid request',
        error.issues.filter(
          (issue): issue is AutomationCatalogIssue =>
            typeof issue === 'object' &&
            issue !== null &&
            'path' in issue &&
            typeof issue.path === 'string' &&
            'code' in issue &&
            typeof issue.code === 'string' &&
            'message' in issue &&
            typeof issue.message === 'string',
        ),
      );
    }
    throw error;
  }
}
