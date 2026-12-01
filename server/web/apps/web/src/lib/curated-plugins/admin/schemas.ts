import {
  isCuratedCatalogKey,
  isCuratedSkillFilePath,
  PROFILE_ROLES,
} from '@canopy/protocol/plugin-catalog';
import { z } from 'zod';

/**
 * Request-body schemas for the curated plugin catalog admin API (reference
 * files, skills, plugins).
 *
 * Every object schema is `.strict()`: that is the unknown-field rejection
 * mechanism for admin writes, and it is what keeps a typo'd field from
 * silently no-op'ing. Bounds mirror the Prisma column widths in
 * `apps/web/prisma/schema.prisma` so a valid body can never fail at the
 * database layer with a truncation error.
 *
 * Style mirrors `@/lib/curated-mcp/admin/schemas`.
 */

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SLUG_MESSAGE = 'Must be a lowercase slug';

const nonEmptyTrimmed = z.string().trim().min(1);

const nullableHttpsUrl = z
  .string()
  .url()
  // Matches the `@db.VarChar(512)` URL columns so an over-long URL is a 400
  // rather than a Postgres truncation error surfacing as a 500.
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

/** Stable public identifier for a catalog row (`@db.VarChar(64)`). */
export const slugKeySchema = nonEmptyTrimmed
  .max(64)
  .regex(SLUG_PATTERN, SLUG_MESSAGE)
  .refine(isCuratedCatalogKey, {
    message: 'Must not use a Windows reserved device name',
  });

/**
 * Relative POSIX path of a file inside a curated skill directory. The path
 * safety rule itself lives in the protocol package so the web admin API and
 * the desktop sync engine agree on exactly which paths are writable.
 */
export const skillFilePathSchema = z
  .string()
  .trim()
  .max(256)
  .refine(isCuratedSkillFilePath, {
    message:
      'Must be a relative POSIX path without a leading "/", backslashes, empty segments, or "."/".." segments',
  });

/**
 * File content is hashed byte-for-byte and written to disk verbatim by the
 * desktop sync engine, so it is never trimmed.
 */
const fileContentSchema = z.string().max(500_000);

const internalNotesSchema = z.string().trim().max(50_000).nullable().optional();
const sourceSchema = nonEmptyTrimmed
  .max(64)
  .regex(SLUG_PATTERN, SLUG_MESSAGE)
  .nullable()
  .optional();
const sourceIdSchema = nonEmptyTrimmed.max(160).nullable().optional();

/**
 * One file in a curated skill: either inline content or a mount of a shared
 * `CuratedReferenceFile`, never both (mirrors the SQL CHECK on
 * `curated_skill_files`).
 */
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

/** Create-time rule: `source` and `sourceId` are a single identity pair. */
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

/** Patch-time rule: patch both, and clear both or neither. */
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

// ---------------------------------------------------------------------------
// Reference files
// ---------------------------------------------------------------------------

const referenceFileCommonFields = {
  description: z.string().trim().max(256).nullable().optional(),
  /** A reference file exists to be mounted, so empty content is a mistake. */
  content: fileContentSchema.min(1),
  /**
   * INTERNAL USE ONLY. Admin services/routes may expose this field to
   * authenticated admins; public catalog projections must never select it.
   */
  internalNotes: internalNotesSchema,
};

export const createCuratedReferenceFileBodySchema = z
  .object({
    key: slugKeySchema,
    ...referenceFileCommonFields,
  })
  .strict();

/** No rename in v0: `key` is intentionally absent from the patch shape. */
export const updateCuratedReferenceFileBodySchema = z
  .object(referenceFileCommonFields)
  .partial()
  .strict();

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

const skillCommonFields = {
  name: nonEmptyTrimmed.max(96),
  shortDescription: nonEmptyTrimmed.max(256),
  files: skillFilesSchema,
  active: z.boolean().optional(),
  source: sourceSchema,
  sourceId: sourceIdSchema,
  /**
   * INTERNAL USE ONLY. Admin services/routes may expose this field to
   * authenticated admins; public catalog projections must never select it.
   */
  internalNotes: internalNotesSchema,
};

export const createCuratedSkillBodySchema = z
  .object({
    key: slugKeySchema,
    ...skillCommonFields,
  })
  .strict()
  .superRefine(requireSourcePairOnCreate);

/** `files`, when present, replaces the skill's entire file set. */
export const updateCuratedSkillBodySchema = z
  .object(skillCommonFields)
  .partial()
  .strict()
  .superRefine(requireSourcePairOnUpdate);

// ---------------------------------------------------------------------------
// Plugins
// ---------------------------------------------------------------------------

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
  /**
   * Onboarding role ids (kebab-case, as the wizard emits them). Mapped onto the
   * `ProfileRole` enum by the admin service.
   */
  roles: z.array(z.enum(PROFILE_ROLES)).max(PROFILE_ROLES.length).optional(),
  active: z.boolean().optional(),
  sortOrder: z.number().int().optional(),
  skills: z.array(slugKeySchema).max(32).optional(),
  mcpServers: z.array(slugKeySchema).max(32).optional(),
  brands: z.array(curatedPluginBrandLinkSchema).max(64).optional(),
  source: sourceSchema,
  sourceId: sourceIdSchema,
  /**
   * INTERNAL USE ONLY. Admin services/routes may expose this field to
   * authenticated admins; public catalog projections must never select it.
   */
  internalNotes: internalNotesSchema,
};

/**
 * Keeps `recommendationScope` and `roles` from disagreeing. `ROLES` with no
 * roles is functionally `NONE` while looking targeted in the admin UI, and
 * roles under any other scope are silently ignored — both are authoring
 * mistakes worth surfacing at the boundary rather than storing.
 */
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

/**
 * `skills`, `mcpServers`, and `brands`, when present, each replace the
 * corresponding link set wholesale.
 */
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
