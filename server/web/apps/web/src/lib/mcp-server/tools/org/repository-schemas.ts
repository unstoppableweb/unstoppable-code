import { GITHUB_INSTALLATION_REPOSITORIES_MAX_PER_PAGE } from '@/lib/github/app-client';
import { z } from 'zod';
import { canonicalUuidSchema, organizationIdSchema } from './common';

export const ORGANIZATION_REPOSITORIES_LIST_MAX_LIMIT = Math.min(
  100,
  GITHUB_INSTALLATION_REPOSITORIES_MAX_PER_PAGE,
);
export const ORGANIZATION_REPOSITORIES_LIST_DEFAULT_LIMIT = Math.min(
  50,
  ORGANIZATION_REPOSITORIES_LIST_MAX_LIMIT,
);

const repositoryProjectSchema = z.strictObject({
  id: canonicalUuidSchema,
  name: z.string().max(512),
  state: z.enum(['ACTIVE', 'ARCHIVED']),
  seeded: z.boolean(),
});

const repositoryItemSchema = z.strictObject({
  /** Public, stable GitHub repository identity; never an internal DB id. */
  repositoryId: z.string().regex(/^[1-9][0-9]{0,19}$/),
  fullName: z.string().min(1).max(512),
  owner: z.string().min(1).max(256),
  name: z.string().min(1).max(256),
  defaultBranch: z.string().max(256),
  private: z.boolean(),
  archived: z.boolean(),
  htmlUrl: z.url().max(2048),
  description: z.string().max(4096).nullable().optional(),
  visibility: z.enum(['PUBLIC', 'PRIVATE', 'INTERNAL']).optional(),
  updatedAt: z.string().max(64).nullable().optional(),
  hidden: z.boolean(),
  project: repositoryProjectSchema.nullable(),
});

export const organizationRepositoriesListInputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  cursor: canonicalUuidSchema.nullable().optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(ORGANIZATION_REPOSITORIES_LIST_MAX_LIMIT)
    .optional(),
});

export const organizationRepositoriesListOutputSchema = z.strictObject({
  items: z
    .array(repositoryItemSchema)
    .max(ORGANIZATION_REPOSITORIES_LIST_MAX_LIMIT),
  repositorySelection: z.enum(['all', 'selected']).nullable(),
  nextCursor: canonicalUuidSchema.nullable(),
});

export type OrganizationRepositoriesListInput = z.infer<
  typeof organizationRepositoriesListInputSchema
>;
export type OrganizationRepositoriesListOutput = z.infer<
  typeof organizationRepositoriesListOutputSchema
>;
export type OrganizationRepositoryListItem =
  OrganizationRepositoriesListOutput['items'][number];
