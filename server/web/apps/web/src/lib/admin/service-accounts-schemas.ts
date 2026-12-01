import { z } from 'zod';

export const serviceAccountRoleSchema = z.enum([
  'VIEWER',
  'DEVELOPER',
  'ADMIN',
]);
export const serviceAccountStatusSchema = z.enum(['ACTIVE', 'INACTIVE']);
const serviceAccountNameSchema = z.string().trim().min(1).max(256);

export type ServiceAccountRole = z.infer<typeof serviceAccountRoleSchema>;
export type ServiceAccountStatus = z.infer<typeof serviceAccountStatusSchema>;

export const createServiceAccountBodySchema = z
  .object({
    name: serviceAccountNameSchema,
    role: serviceAccountRoleSchema,
  })
  .strict();

export const updateServiceAccountBodySchema = z
  .object({
    name: serviceAccountNameSchema.optional(),
    role: serviceAccountRoleSchema.optional(),
    status: serviceAccountStatusSchema.optional(),
  })
  .strict()
  .refine((patch) => Object.keys(patch).length > 0, {
    message: 'At least one field is required',
  });

export const createServiceAccountApiKeyBodySchema = z
  .object({
    name: serviceAccountNameSchema,
  })
  .strict();

export type CreateServiceAccountBody = z.infer<
  typeof createServiceAccountBodySchema
>;
export type UpdateServiceAccountBody = z.infer<
  typeof updateServiceAccountBodySchema
>;
export type CreateServiceAccountApiKeyBody = z.infer<
  typeof createServiceAccountApiKeyBodySchema
>;

export const serviceAccountAdminViewSchema = z
  .object({
    id: z.string().min(1),
    name: z.string(),
    email: z.string(),
    role: serviceAccountRoleSchema,
    status: serviceAccountStatusSchema,
    apiKeyCount: z.number().int().nonnegative(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();

export const serviceAccountAdminViewListSchema = z.array(
  serviceAccountAdminViewSchema,
);

export const serviceAccountApiKeyListItemSchema = z
  .object({
    id: z.string().min(1),
    name: z.string(),
    source: z.literal('SERVICE_ACCOUNT'),
    createdIp: z.string().nullable(),
    createdAt: z.string(),
    lastUsedAt: z.string().nullable(),
  })
  .strict();

export const serviceAccountApiKeyListSchema = z.array(
  serviceAccountApiKeyListItemSchema,
);

export const createServiceAccountApiKeyResponseSchema = z
  .object({
    userApiKey: serviceAccountApiKeyListItemSchema,
    token: z.string().startsWith('csk_'),
  })
  .strict();

export type ServiceAccountAdminView = z.infer<
  typeof serviceAccountAdminViewSchema
>;
export type ServiceAccountApiKeyListItem = z.infer<
  typeof serviceAccountApiKeyListItemSchema
>;
export type CreateServiceAccountApiKeyResponse = z.infer<
  typeof createServiceAccountApiKeyResponseSchema
>;
