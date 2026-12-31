import { urlPreservingText } from '@canopy/protocol/zod-compat';
import {
  isCuratedCatalogKey,
  isCuratedSkillFilePath,
  PROFILE_ROLES,
} from '@canopy/protocol/plugin-catalog';
import { z } from 'zod';

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SLUG_MESSAGE = 'Must be a lowercase slug';

const nonEmptyTrimmed = z.string().trim().min(1);

const nullableHttpsUrl = urlPreservingText()
  .max(512)
  .refine(
    (value) => {
      try {
        const parsed = new URL(value);
        return (
          parsed.protocol === 'https:' &&
          parsed.username.length === 0 &&
          parsed.password.length === 0
        );
      } catch {
        return false;
      }
    },
    {
      message: 'Must use https:// without embedded credentials',
    },
  )
  .nullable();

export const slugKeySchema = nonEmptyTrimmed
  .max(64)
  .regex(SLUG_PATTERN, SLUG_MESSAGE)
  .refine(isCuratedCatalogKey, {
    message: 'Must not use a Windows reserved device name',
  });

export const skillFilePathSchema = z
  .string()
  .trim()
  .max(256)
  .refine(isCuratedSkillFilePath, {
    message:
      'Must be a relative POSIX path without a leading "/", backslashes, empty segments, or "."/".." segments',
  });

const fileContentSchema = z.string().max(500_000);

const internalNotesSchema = z.string().trim().max(50_000).nullable().optional();
const sourceSchema = nonEmptyTrimmed
  .max(64)
  .regex(SLUG_PATTERN, SLUG_MESSAGE)
  .nullable()
  .optional();
const sourceIdSchema = nonEmptyTrimmed.max(160).nullable().optional();

export const skillFileInputSchema = z
  .object({
    path: skillFilePathSchema,
    content: fileContentSchema.optional(),
    referenceFileKey: slugKeySchema.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    const hasContent = value.content !== undefined;
    const hasReference = value.referenceFileKey !== undefined;
    if (hasContent === hasReference) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Provide exactly one of content or referenceFileKey',
        path: ['content'],
      });
    }
  });

export const skillFilesSchema = z
  .array(skillFileInputSchema)
  .min(1)
  .max(64)
  .superRefine((files, context) => {
    const seen = new Set<string>();
    let rootSkillFiles = 0;
    for (const [index, file] of files.entries()) {
      const normalized = file.path.toLowerCase();
      if (seen.has(normalized)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Each file path may appear only once',
          path: [index, 'path'],
        });
      }
      seen.add(normalized);
      if (file.path === 'SKILL.md') {
        rootSkillFiles += 1;
      }
    }
    if (rootSkillFiles !== 1) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Files must contain exactly one root SKILL.md',
        path: [],
      });
    }
  });

export const curatedPluginBrandLinkSchema = z
  .object({
    externalId: nonEmptyTrimmed.max(64).regex(SLUG_PATTERN, SLUG_MESSAGE),
    active: z.boolean().nullable().optional(),
  })
  .strict();

function requireUniqueBrands(
  value: { brands?: Array<{ externalId: string }> },
  context: z.RefinementCtx,
): void {
  const seen = new Set<string>();
  for (const [index, brand] of (value.brands ?? []).entries()) {
    if (seen.has(brand.externalId)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Each brand external ID may appear only once',
        path: ['brands', index, 'externalId'],
      });
    }
    seen.add(brand.externalId);
  }
}

function requireUniqueKeys(
  keys: string[] | undefined,
  field: 'skills' | 'mcpServers',
  context: z.RefinementCtx,
): void {
  const seen = new Set<string>();
  for (const [index, key] of (keys ?? []).entries()) {
    if (seen.has(key)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Each key may appear only once',
        path: [field, index],
      });
    }
    seen.add(key);
  }
}

function requireSourcePairOnCreate(
  value: { source?: string | null; sourceId?: string | null },
  context: z.RefinementCtx,
): void {
  const hasSource = value.source !== undefined && value.source !== null;
  const hasSourceId = value.sourceId !== undefined && value.sourceId !== null;
  if (hasSource !== hasSourceId) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'source and sourceId must be provided together',
      path: hasSource ? ['sourceId'] : ['source'],
    });
  }
}

function requireSourcePairOnUpdate(
  value: { source?: string | null; sourceId?: string | null },
  context: z.RefinementCtx,
): void {
  const patchesSource = value.source !== undefined;
  const patchesSourceId = value.sourceId !== undefined;
  if (patchesSource !== patchesSourceId) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'source and sourceId must be patched together',
      path: patchesSource ? ['sourceId'] : ['source'],
    });
  } else if (
    patchesSource &&
    (value.source === null) !== (value.sourceId === null)
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'source and sourceId must both be null or both be non-null',
      path: value.source === null ? ['sourceId'] : ['source'],
    });
  }
}

const referenceFileCommonFields = {
  description: z.string().trim().max(256).nullable().optional(),
  content: fileContentSchema.min(1),
  internalNotes: internalNotesSchema,
};

export const createCuratedReferenceFileBodySchema = z
  .object({
    key: slugKeySchema,
    ...referenceFileCommonFields,
  })
  .strict();

export const updateCuratedReferenceFileBodySchema = z
  .object(referenceFileCommonFields)
  .partial()
  .strict();

const skillCommonFields = {
  name: nonEmptyTrimmed.max(96),
  shortDescription: nonEmptyTrimmed.max(256),
  files: skillFilesSchema,
  active: z.boolean().optional(),
  source: sourceSchema,
  sourceId: sourceIdSchema,
  internalNotes: internalNotesSchema,
};

export const createCuratedSkillBodySchema = z
  .object({
    key: slugKeySchema,
    ...skillCommonFields,
  })
  .strict()
  .superRefine(requireSourcePairOnCreate);

export const updateCuratedSkillBodySchema = z
  .object(skillCommonFields)
  .partial()
  .strict()
  .superRefine(requireSourcePairOnUpdate);

const pluginCommonFields = {
  name: nonEmptyTrimmed.max(96),
  shortDescription: nonEmptyTrimmed.max(256),
  tryNowPrompt: z.string().trim().max(2000).nullable().optional(),
  longDescription: z.string().trim().max(20_000).nullable().optional(),
  logoUrl: nullableHttpsUrl.optional(),
  version: nonEmptyTrimmed.max(32).nullable().optional(),
  authorName: z.string().trim().max(96).nullable().optional(),
  authorUrl: nullableHttpsUrl.optional(),
  docsUrl: nullableHttpsUrl.optional(),
  categories: z.array(nonEmptyTrimmed.max(64)).max(32).optional(),
  popular: z.boolean().optional(),
  recommendationScope: z.enum(['UNIVERSAL', 'ROLES', 'NONE']).optional(),
  roles: z.array(z.enum(PROFILE_ROLES)).max(PROFILE_ROLES.length).optional(),
  active: z.boolean().optional(),
  sortOrder: z.number().int().optional(),
  skills: z.array(slugKeySchema).max(32).optional(),
  mcpServers: z.array(slugKeySchema).max(32).optional(),
  brands: z.array(curatedPluginBrandLinkSchema).max(64).optional(),
  source: sourceSchema,
  sourceId: sourceIdSchema,
  internalNotes: internalNotesSchema,
};

function requireCoherentRoleTargeting(
  value: { recommendationScope?: string; roles?: string[] },
  context: z.RefinementCtx,
): void {
  const { recommendationScope: scope, roles } = value;
  if (scope === undefined && roles === undefined) return;

  if (scope === undefined) {
    context.addIssue({
      code: 'custom',
      path: ['recommendationScope'],
      message: 'recommendationScope is required when roles are supplied',
    });
  }

  if (scope === 'ROLES') {
    if (!roles || roles.length === 0) {
      context.addIssue({
        code: 'custom',
        path: ['roles'],
        message: 'recommendationScope "ROLES" requires at least one role',
      });
    }
  } else if (scope !== undefined && roles !== undefined && roles.length > 0) {
    context.addIssue({
      code: 'custom',
      path: ['roles'],
      message: `roles are only used when recommendationScope is "ROLES" (got "${scope}")`,
    });
  }

  if (roles && new Set(roles).size !== roles.length) {
    context.addIssue({
      code: 'custom',
      path: ['roles'],
      message: 'roles must not contain duplicates',
    });
  }
}

function requireUniquePluginLinks(
  value: {
    skills?: string[];
    mcpServers?: string[];
    brands?: Array<{ externalId: string }>;
  },
  context: z.RefinementCtx,
): void {
  requireUniqueKeys(value.skills, 'skills', context);
  requireUniqueKeys(value.mcpServers, 'mcpServers', context);
  requireUniqueBrands(value, context);
}

export const createCuratedPluginBodySchema = z
  .object({
    key: slugKeySchema,
    ...pluginCommonFields,
  })
  .strict()
  .superRefine((value, context) => {
    requireUniquePluginLinks(value, context);
    requireCoherentRoleTargeting(value, context);
    requireSourcePairOnCreate(value, context);
  });

export const updateCuratedPluginBodySchema = z
  .object(pluginCommonFields)
  .partial()
  .strict()
  .superRefine((value, context) => {
    requireUniquePluginLinks(value, context);
    requireCoherentRoleTargeting(value, context);
    requireSourcePairOnUpdate(value, context);
  });

export type CuratedSkillFileInput = z.infer<typeof skillFileInputSchema>;
export type CreateCuratedReferenceFileBody = z.infer<
  typeof createCuratedReferenceFileBodySchema
>;
export type UpdateCuratedReferenceFileBody = z.infer<
  typeof updateCuratedReferenceFileBodySchema
>;
export type CreateCuratedSkillBody = z.infer<
  typeof createCuratedSkillBodySchema
>;
export type UpdateCuratedSkillBody = z.infer<
  typeof updateCuratedSkillBodySchema
>;
export type CreateCuratedPluginBody = z.infer<
  typeof createCuratedPluginBodySchema
>;
export type UpdateCuratedPluginBody = z.infer<
  typeof updateCuratedPluginBodySchema
>;
