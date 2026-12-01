import { z } from 'zod';

const nonEmptyTrimmed = z.string().trim().min(1);
const nullableHttpsUrl = z
  .string()
  .url()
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

/**
 * Which agent providers can supply this capability through their own account
 * connector.
 *
 * Mirrors `isCuratedMcpProviderConnector` in the protocol package, which the
 * desktop applies to the served catalog. A shape that passes here and fails
 * there is worse than a rejection: the desktop guard failing discards the
 * entire catalog, not just the offending row.
 */
export const curatedMcpProviderConnectorSchema = z
  .object({
    // At least one, because an empty list is a dead end that still suppresses
    // the curated entry it stands in for: the row renders "No provider offers
    // this connector yet" while the working server it replaced is hidden.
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
  /**
   * Where the server can be connected. `DESKTOP` marks a server only the
   * desktop app can connect: the web shows it as desktop only and cloud
   * sessions never bundle it. Omitted keeps the stored value (`ALL` on
   * create); there is no null, since `ALL` is the explicit "everywhere".
   */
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
  /**
   * INTERNAL USE ONLY. Admin services/routes may expose this field to
   * authenticated admins; public catalog projections must never select it.
   */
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

// Never trimmed or echoed: the secret is stored exactly as the provider
// issued it.
const platformOAuthClientSecretSchema = z.string().min(1).max(16_384);

const platformOAuthClientNotesSchema = z
  .string()
  .trim()
  .max(2000)
  .nullable()
  .optional();

/**
 * A platform-held OAuth client (REG-3047). Its issuer, client ID and pinned
 * endpoints are fixed once created; changing any of them means deleting the
 * client and creating another.
 */
export const createPlatformOAuthClientBodySchema = z
  .object({
    issuer: z.string().max(2048).url().refine(isHttpsUrl, {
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
    // Null clears the secret, making the client a public one.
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
