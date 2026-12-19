import { z } from 'zod';
import {
  BOT_TEMPLATE_CONTENT_MAX_BYTES,
  type BotTemplateCatalogIssue,
} from '@canopy/protocol/bots/bot-template-catalog';
import {
  catalogKeySchema,
  parseCatalogAdminBody,
  readCatalogKey,
} from '@/lib/curated-pipelines/admin/schemas';
import { PipelineCatalogError } from '@/lib/curated-pipelines/admin/errors';

const brand = <A extends z.ZodType>(active: A) =>
  z.strictObject({ externalId: catalogKeySchema, active: active.optional() });
const brands = <A extends z.ZodType>(active: A) =>
  z
    .array(brand(active))
    .min(1)
    .max(100)
    .refine(
      (values) =>
        new Set(values.map((value) => value.externalId)).size === values.length,
    );

const fields = {
  // Validated as template content by the service, after this shape check.
  template: z.unknown(),
  popular: z.boolean(),
  sortOrder: z.number().int().min(-1000000).max(1000000),
  internalNotes: z.string().max(50000).nullable(),
};

/**
 * A new entry is always inactive: `active` is not accepted, and a brand link
 * may only inherit (`null`) or hide (`false`) until a later PATCH.
 */
export const createBotTemplateSchema = z
  .strictObject({
    key: catalogKeySchema,
    ...fields,
    brands: brands(z.union([z.literal(false), z.null()])),
  })
  .partial({ popular: true, sortOrder: true, internalNotes: true });

export const updateBotTemplateSchema = z
  .strictObject({
    ...fields,
    active: z.boolean(),
    brands: brands(z.boolean().nullable()),
  })
  .partial()
  .refine((value) => Object.keys(value).length > 0);

export type CreateBotTemplateBody = z.output<typeof createBotTemplateSchema>;
export type UpdateBotTemplateBody = z.output<typeof updateBotTemplateSchema>;

export function invalidBotTemplateRequest(
  issues: BotTemplateCatalogIssue[],
): never {
  throw new PipelineCatalogError(
    400,
    'INVALID_REQUEST',
    'Invalid request',
    issues,
  );
}

/**
 * Parses an admin body. Issue paths name schema fields and list positions
 * only (an unknown field is reported at its parent), and messages are fixed:
 * a refusal never repeats what was sent.
 */
export async function parseBotTemplateAdminBody<T extends z.ZodType>(
  request: Request,
  schema: T,
): Promise<z.output<T>> {
  const raw = await parseCatalogAdminBody(
    request,
    z.unknown(),
    BOT_TEMPLATE_CONTENT_MAX_BYTES * 4,
  );
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  invalidBotTemplateRequest(
    parsed.error.issues.map((issue) => ({
      path: issue.path.map(String).join('.') || '(root)',
      code: issue.code,
      message:
        issue.code === 'unrecognized_keys' ? 'Unknown field' : 'Invalid value',
    })),
  );
}

export function readBotTemplateKey(key: string): string {
  return readCatalogKey(key, 'Bot template');
}
