import { z } from 'zod';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

/*
 * CAN-9912 L6: the repositories the GitHub credential reaches, read by
 * core-daemon itself (Mike 12:14:18Z (3), Ruling 12:38). Internal: only the
 * launching desktop's proven peer gets the grant, never a renderer window,
 * the bridge, Portal or the CLI. The request names nothing: the daemon's
 * GitHub paths are fixed, so a caller cannot pick what is read.
 */

export const CORE_INTEGRATION_GITHUB_REPOSITORIES_GRANT =
  'core.integration.github.repositories.read' as const;

const Text = (max: number): z.ZodString => z.string().max(max);
const Timestamp = z.string().min(1).max(64);

/** One row of `github:list-user-repos`, as Electron main returned it. */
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

/** What `core.integration.resource.list` reads beside each row. */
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
  {},
);

export const CoreIntegrationGitHubRepositoriesReadResultSchema = z.strictObject(
  {
    /** Changes whenever the listing is read again. */
    snapshotId: z.string().min(1).max(128),
    repos: z.array(CoreIntegrationGitHubRepositorySummarySchema).max(300),
    access: z.array(CoreIntegrationGitHubRepositoryAccessSchema).max(300),
  },
);

export type CoreIntegrationGitHubRepositorySummary = z.output<
  typeof CoreIntegrationGitHubRepositorySummarySchema
>;
export type CoreIntegrationGitHubRepositoryAccess = z.output<
  typeof CoreIntegrationGitHubRepositoryAccessSchema
>;
export type CoreIntegrationGitHubRepositoriesReadResult = z.output<
  typeof CoreIntegrationGitHubRepositoriesReadResultSchema
>;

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
