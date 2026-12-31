import { urlPreservingText } from '@canopy/protocol/zod-compat';
import { z } from 'zod';

const nonEmptyTrimmed = z.string().trim().min(1);
const nullableHttpsUrl = urlPreservingText()
  .refine(
    (value) => {
      const parsed = new URL(value);
      return (
        parsed.protocol === 'https:' &&
        parsed.username.length === 0 &&
        parsed.password.length === 0
      );
    },
    {
      message: 'Must use https:// without embedded credentials',
    },
  )
  .nullable();

export const curatedMcpOAuthHintsSchema = z
  .object({
    authorizationUrl: nullableHttpsUrl.unwrap().optional(),
    tokenUrl: nullableHttpsUrl.unwrap().optional(),
    scopes: z.array(nonEmptyTrimmed).optional(),
    audience: nonEmptyTrimmed.optional(),
    usePkce: z.boolean().optional(),
    clientId: nonEmptyTrimmed.optional(),
    callbackPort: z.number().int().min(1).max(65_535).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.authorizationUrl !== undefined &&
      value.tokenUrl !== undefined &&
      new URL(value.authorizationUrl).origin !== new URL(value.tokenUrl).origin
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'authorizationUrl and tokenUrl must use the same origin',
        path: ['tokenUrl'],
      });
    }
  });

const requiredConfigFieldSchema = z
  .object({
    kind: z.enum(['oauth-client-id', 'oauth-client-secret']),
    sourceUrl: nullableHttpsUrl.unwrap().optional(),
  })
  .strict();

const urlOptionSchema = z
  .object({
    url: nullableHttpsUrl.unwrap(),
    label: nonEmptyTrimmed.max(96),
    description: z.string().trim().max(256).optional(),
  })
  .strict();

export const curatedMcpProviderConnectorSchema = z
  .object({
    providers: z
      .array(z.enum(['claude', 'codex']))
      .min(1)
      .max(2)
      .refine(
        (providers) => new Set(providers).size === providers.length,
        'Providers must be unique',
      ),
    claudeConnectorName: nonEmptyTrimmed.max(96).optional(),
    codexConnectorId: nonEmptyTrimmed.max(160).optional(),
  })
  .strict();

export const curatedMcpBrandLinkSchema = z
  .object({
    externalId: nonEmptyTrimmed
      .max(64)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Must be a lowercase slug'),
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

const commonFields = {
  name: nonEmptyTrimmed.max(96),
  shortDescription: z.string().trim().max(256),
  tryNowPrompt: z.string().trim().max(2000).nullable().optional(),
  longDescription: z.string().trim().nullable().optional(),
  logoUrl: nullableHttpsUrl.optional(),
  url: nullableHttpsUrl.unwrap(),
  transport: z.literal('HTTP').optional(),
  oauthHints: curatedMcpOAuthHintsSchema.nullable().optional(),
  providerConnector: curatedMcpProviderConnectorSchema.nullable().optional(),
  availability: z.enum(['ALL', 'DESKTOP']).optional(),
  requiredConfigFields: z
    .array(requiredConfigFieldSchema)
    .max(16)
    .nullable()
    .optional(),
  urlOptions: z.array(urlOptionSchema).max(32).nullable().optional(),
  setupInstructions: z.string().trim().max(20_000).nullable().optional(),
  authorName: z.string().trim().max(96).nullable().optional(),
  authorUrl: nullableHttpsUrl.optional(),
  docsUrl: nullableHttpsUrl.optional(),
  supportUrl: nullableHttpsUrl.optional(),
  privacyPolicyUrl: nullableHttpsUrl.optional(),
  categories: z.array(nonEmptyTrimmed).optional(),
  popular: z.boolean().optional(),
  recommended: z.boolean().optional(),
  active: z.boolean().optional(),
  brands: z.array(curatedMcpBrandLinkSchema).max(64).optional(),
  sortOrder: z.number().int().optional(),
  source: nonEmptyTrimmed
    .max(64)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Must be a lowercase slug')
    .nullable()
    .optional(),
  sourceId: nonEmptyTrimmed.max(160).nullable().optional(),
  internalNotes: z.string().trim().max(50_000).nullable().optional(),
};

export const createCuratedMcpServerBodySchema = z
  .object({
    key: nonEmptyTrimmed
      .max(64)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Must be a lowercase slug'),
    ...commonFields,
  })
  .strict()
  .superRefine((value, context) => {
    requireUniqueBrands(value, context);
    const hasSource = value.source !== undefined && value.source !== null;
    const hasSourceId = value.sourceId !== undefined && value.sourceId !== null;
    if (hasSource !== hasSourceId) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'source and sourceId must be provided together',
        path: hasSource ? ['sourceId'] : ['source'],
      });
    }
  });

export const updateCuratedMcpServerBodySchema = z
  .object(commonFields)
  .partial()
  .strict()
  .superRefine((value, context) => {
    requireUniqueBrands(value, context);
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
  });

export type CreateCuratedMcpServerBody = z.infer<
  typeof createCuratedMcpServerBodySchema
>;
export type UpdateCuratedMcpServerBody = z.infer<
  typeof updateCuratedMcpServerBodySchema
>;

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

const curatedServerKeySchema = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Must be a lowercase slug');

const platformOAuthClientServerKeysSchema = z
  .array(curatedServerKeySchema)
  .min(1)
  .max(100)
  .refine(
    (keys) => new Set(keys).size === keys.length,
    'Each server key may appear only once',
  );

const platformOAuthClientSecretSchema = z.string().min(1).max(16_384);

const platformOAuthClientNotesSchema = z
  .string()
  .trim()
  .max(2000)
  .nullable()
  .optional();

export const createPlatformOAuthClientBodySchema = z
  .object({
    issuer: urlPreservingText(z.string().max(2048)).refine(isHttpsUrl, {
      message: 'Must use https://',
    }),
    clientId: z.string().trim().min(1).max(4096),
    clientSecret: platformOAuthClientSecretSchema.optional(),
    serverKeys: platformOAuthClientServerKeysSchema,
    active: z.boolean().optional(),
    notes: platformOAuthClientNotesSchema,
  })
  .strict();

export const updatePlatformOAuthClientBodySchema = z
  .object({
    clientSecret: platformOAuthClientSecretSchema.nullable().optional(),
    serverKeys: platformOAuthClientServerKeysSchema.optional(),
    active: z.boolean().optional(),
    notes: platformOAuthClientNotesSchema,
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field is required',
  });

export type CreatePlatformOAuthClientBody = z.infer<
  typeof createPlatformOAuthClientBodySchema
>;
export type UpdatePlatformOAuthClientBody = z.infer<
  typeof updatePlatformOAuthClientBodySchema
>;
