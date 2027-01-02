import { z } from 'zod';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

export const CORE_INTEGRATION_GITHUB_REPOSITORIES_GRANT =
  'core.integration.github.repositories.read' as const;

export const CORE_INTEGRATION_GITHUB_REPOSITORIES_PAGE_SIZE = 300;

const Text = (max: number): z.ZodString => z.string().max(max);
const Timestamp = z.string().min(1).max(64);

export const CoreIntegrationGitHubRepositorySummarySchema = z.strictObject({
  fullName: Text(512),
  ownerLogin: Text(256),
  name: Text(256),
  description: Text(4_096).nullable(),
  cloneUrl: Text(2_048),
  sshUrl: Text(2_048),
  htmlUrl: Text(2_048),
  isPrivate: z.boolean(),
  isFork: z.boolean(),
  isArchived: z.boolean(),
  defaultBranch: Text(512),
  updatedAt: Timestamp.nullable(),
});

export const CoreIntegrationGitHubRepositoryAccessSchema = z.strictObject({
  fullName: Text(512),
  htmlUrl: Text(2_048),
  permissions: z.strictObject({
    pull: z.boolean(),
    push: z.boolean(),
    admin: z.boolean(),
  }),
  updatedAt: Timestamp.nullable(),
});

export const CoreIntegrationGitHubRepositoriesReadParamsSchema = z.strictObject(
  { offset: z.number().int().nonnegative().optional() },
);

export const CoreIntegrationGitHubRepositoriesReadResultSchema = z.strictObject(
  {
    snapshotId: z.string().min(1).max(128),
    repos: z
      .array(CoreIntegrationGitHubRepositorySummarySchema)
      .max(CORE_INTEGRATION_GITHUB_REPOSITORIES_PAGE_SIZE),
    access: z
      .array(CoreIntegrationGitHubRepositoryAccessSchema)
      .max(CORE_INTEGRATION_GITHUB_REPOSITORIES_PAGE_SIZE),
  },
);

export type CoreIntegrationGitHubRepositorySummary = z.output<
  typeof CoreIntegrationGitHubRepositorySummarySchema
>;
export type CoreIntegrationGitHubRepositoryAccess = z.output<
  typeof CoreIntegrationGitHubRepositoryAccessSchema
>;
export type CoreIntegrationGitHubRepositoriesReadParams = z.output<
  typeof CoreIntegrationGitHubRepositoriesReadParamsSchema
>;
export type CoreIntegrationGitHubRepositoriesReadResult = z.output<
  typeof CoreIntegrationGitHubRepositoriesReadResultSchema
>;

export async function readAllGitHubRepositories(
  read: (
    params: CoreIntegrationGitHubRepositoriesReadParams,
  ) => Promise<CoreIntegrationGitHubRepositoriesReadResult>,
  servesOnlyFirstPage: (error: unknown) => boolean,
): Promise<CoreIntegrationGitHubRepositoriesReadResult> {
  const first = await read({});
  const repos = [...first.repos];
  const access = [...first.access];
  let page = first;
  while (page.repos.length === CORE_INTEGRATION_GITHUB_REPOSITORIES_PAGE_SIZE) {
    try {
      page = await read({ offset: repos.length });
    } catch (error) {
      if (servesOnlyFirstPage(error)) break;
      throw error;
    }
    if (page.snapshotId !== first.snapshotId)
      return readAllGitHubRepositories(read, servesOnlyFirstPage);
    repos.push(...page.repos);
    access.push(...page.access);
  }
  return { snapshotId: first.snapshotId, repos, access };
}

export const CORE_INTEGRATION_GITHUB_REPOSITORIES_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.integration.github.repositories.read': defineCanopyQuery({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: CoreIntegrationGitHubRepositoriesReadParamsSchema,
      result: CoreIntegrationGitHubRepositoriesReadResultSchema,
      error: inherentOperationErrorSchema([
        'core.integration.notAuthenticated',
      ]),
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_GITHUB_REPOSITORIES_GRANT],
    }),
  });
