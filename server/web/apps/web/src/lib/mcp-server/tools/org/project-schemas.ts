import { z } from 'zod';
import { canonicalUuidSchema, organizationIdSchema } from './common';

const projectRepositorySchema = z.strictObject({
  provider: z.literal('github'),
  host: z.string(),
  owner: z.string(),
  name: z.string(),
  providerRepoId: z.string().nullable(),
  defaultBranch: z.string().nullable(),
  verification: z.enum(['VERIFIED', 'STALE', 'UNVERIFIED']),
  description: z.string().nullable().optional(),
  visibility: z.enum(['PUBLIC', 'PRIVATE', 'INTERNAL']).nullable().optional(),
  updatedAt: z.string().nullable().optional(),
});

const projectCapabilitiesSchema = z.strictObject({
  administer: z.boolean(),
  manageCloud: z.boolean(),
  use: z.boolean(),
});

const projectInstanceSchema = z.strictObject({
  id: z.string(),
  state: z.enum(['CLAIMED', 'READY', 'DETACHED', 'ACCESS_REVOKED']),
});

export const orgProjectSummarySchema = z.strictObject({
  privateMemory: z.boolean().optional(),
  id: canonicalUuidSchema,
  organizationId: canonicalUuidSchema.nullable(),
  name: z.string(),
  description: z.string().nullable(),
  kind: z.enum(['CODE', 'COWORK']),
  purpose: z.enum(['project', 'default-chats']),
  visibility: z.enum(['organization', 'private']),
  memberOwned: z.boolean(),
  location: z.enum(['LOCAL', 'CLOUD']),
  repository: projectRepositorySchema.nullable(),
  topology: z.enum(['single-repo', 'multi-repo']).optional(),
  state: z.enum(['ACTIVE', 'ARCHIVED', 'DELETED']),
  revision: z.number().int(),
  authorizationVersion: z.number().int(),
  defaultListed: z.boolean(),
  preference: z.enum(['FOLLOW_DEFAULTS', 'ADDED', 'DISMISSED']),
  listed: z.boolean(),
  capabilities: projectCapabilitiesSchema,
  instance: projectInstanceSchema.nullable(),
});

const projectGrantPrincipalSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('user'), userId: z.string() }),
  z.strictObject({ type: z.literal('team'), teamId: z.string() }),
  z.strictObject({ type: z.literal('organization') }),
]);

const projectGrantSchema = z.strictObject({
  principal: projectGrantPrincipalSchema,
  defaultListed: z.boolean(),
});

export const orgProjectDetailSchema = orgProjectSummarySchema.extend({
  grants: z.array(projectGrantSchema),
  createdBy: z.strictObject({ id: z.string(), name: z.string().nullable() }),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const orgProjectsListInputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  view: z.enum(['member', 'management']).default('member'),
  cursor: canonicalUuidSchema.nullable().optional(),
  limit: z.number().int().min(1).max(100).default(50),
});

export const orgProjectsListOutputSchema = z.strictObject({
  items: z
    .array(z.union([orgProjectSummarySchema, orgProjectDetailSchema]))
    .max(100),
  nextCursor: canonicalUuidSchema.nullable(),
});

export const orgProjectGetInputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  projectId: canonicalUuidSchema,
});

export const orgProjectGetOutputSchema = orgProjectDetailSchema;

export type OrgProjectsListInput = z.infer<typeof orgProjectsListInputSchema>;
export type OrgProjectsListOutput = z.infer<typeof orgProjectsListOutputSchema>;
export type OrgProjectGetInput = z.infer<typeof orgProjectGetInputSchema>;
export type OrgProjectGetOutput = z.infer<typeof orgProjectGetOutputSchema>;
