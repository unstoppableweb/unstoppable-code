import { z } from 'zod';
import type {
  OrgProjectDetail,
  OrgProjectRepositoryVisibility,
} from '../org-projects';
import { settingsDtoSchema } from './operation-definition';

export const GITHUB_REPOSITORY_QUERY_MAX_LENGTH = 100;

export interface OrganizationGitHubRepository {
  id: number;
  fullName: string;
  owner: string;
  name: string;
  defaultBranch: string;
  private: boolean;
  archived: boolean;
  htmlUrl: string;
  description?: string | null;
  visibility?: OrgProjectRepositoryVisibility;
  updatedAt?: string | null;
}

export type GitHubRepositoryPickerItem = OrganizationGitHubRepository;

export interface GitHubRepositoryPickerPage {
  repositories: GitHubRepositoryPickerItem[];
  repositorySelection: 'all' | 'selected' | null;
  nextCursor: string | null;
}

export interface OrganizationRepositoryProject {
  id: string;
  name: string;
  state: 'ACTIVE' | 'ARCHIVED';
  seeded: boolean;
}

export interface OrganizationRepository extends OrganizationGitHubRepository {
  hidden: boolean;
  project: OrganizationRepositoryProject | null;
}

export interface OrganizationRepositoryPage {
  repositories: OrganizationRepository[];
  repositorySelection: 'all' | 'selected' | null;
  nextCursor: string | null;
}

export interface OrganizationRepositoriesRefreshResult {
  added: number;
  skippedHidden: number;
  skippedExisting: number;
  failed: number;
}

export interface SetOrganizationRepositoryHiddenRequest {
  hidden: boolean;
  owner?: string;
  name?: string;
}

export interface SetOrganizationRepositoryHiddenResult {
  providerRepoId: string;
  hidden: boolean;
  changed: boolean;
  project: OrgProjectDetail | null;
}

export interface OrganizationGitHubConnectResponse {
  installUrl: string;
}

const repositorySelectionSchema = z.enum(['all', 'selected']).nullable();

export const organizationGitHubRepositoryShape = z.looseObject({
  id: z.number(),
  fullName: z.string(),
  owner: z.string(),
  name: z.string(),
  defaultBranch: z.string(),
  private: z.boolean(),
  archived: z.boolean(),
  htmlUrl: z.string(),
});

export const gitHubRepositoryPickerPageSchema =
  settingsDtoSchema<GitHubRepositoryPickerPage>(
    z.looseObject({
      repositories: z.array(organizationGitHubRepositoryShape),
      nextCursor: z.string().nullable(),
      repositorySelection: repositorySelectionSchema,
    }),
  );

export const organizationRepositoryPageSchema =
  settingsDtoSchema<OrganizationRepositoryPage>(
    z.looseObject({
      repositories: z.array(
        organizationGitHubRepositoryShape.extend({
          hidden: z.boolean(),
          project: z
            .looseObject({
              id: z.string(),
              name: z.string(),
              state: z.enum(['ACTIVE', 'ARCHIVED']),
              seeded: z.boolean(),
            })
            .nullable(),
        }),
      ),
      nextCursor: z.string().nullable(),
      repositorySelection: repositorySelectionSchema,
    }),
  );

export const organizationRepositoriesRefreshResultSchema =
  settingsDtoSchema<OrganizationRepositoriesRefreshResult>(
    z.looseObject({
      added: z.number(),
      skippedHidden: z.number(),
      skippedExisting: z.number(),
      failed: z.number(),
    }),
  );

export const organizationGitHubConnectResponseSchema =
  settingsDtoSchema<OrganizationGitHubConnectResponse>(
    z.looseObject({ installUrl: z.string() }),
  );
