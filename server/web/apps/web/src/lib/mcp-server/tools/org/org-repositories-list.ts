import { TeamServiceError } from '@/lib/teams/team-permissions';
import { listOrganizationRepositories } from '@/lib/tracked-workspaces/organization-repository-admin';
import type {
  OrganizationRepository,
  OrganizationRepositoryPage,
} from '@/lib/tracked-workspaces/organization-repository-admin-types';
import { TrackedWorkspaceServiceError } from '@/lib/tracked-workspaces/errors';
import { GITHUB_INSTALLATION_REPOSITORIES_MAX_PER_PAGE } from '@/lib/github/app-client';
import { defineTool } from '../../define-tool';
import { toolError, type ToolError } from '../../tool-errors';
import { resolveOrgRead } from './common';
import {
  decodeRepositoryCursor,
  encodeRepositoryCursor,
} from './repository-cursor';
import {
  ORGANIZATION_REPOSITORIES_LIST_DEFAULT_LIMIT,
  ORGANIZATION_REPOSITORIES_LIST_MAX_LIMIT,
  organizationRepositoriesListInputSchema,
  organizationRepositoriesListOutputSchema,
  type OrganizationRepositoryListItem,
  type OrganizationRepositoriesListInput,
  type OrganizationRepositoriesListOutput,
} from './repository-schemas';

const MAX_DESCRIPTION_LENGTH = 4096;

function internalError(): ToolError {
  return toolError(
    'internal_error',
    'Organization repositories could not be loaded.',
  );
}

function invalidCursorError(): ToolError {
  return toolError('invalid_argument', 'The repository cursor is invalid.');
}

function repositoryServiceError(error: unknown): ToolError {
  if (error instanceof TrackedWorkspaceServiceError) {
    if (error.status === 404) {
      return toolError('not_found', 'This organization was not found.');
    }
    if (error.status === 403) {
      return toolError(
        'role_required',
        'A higher organization role is required.',
      );
    }
    if (error.status === 400) {
      return toolError(
        'invalid_argument',
        'The repository list request is invalid.',
      );
    }
    return internalError();
  }
  if (!(error instanceof TeamServiceError)) return internalError();

  const code = error.details?.code;
  if (
    code === 'github-not-connected' ||
    code === 'github-installation-suspended' ||
    code === 'github-installation-unavailable'
  ) {
    return toolError('failed_precondition', error.message);
  }
  if (code === 'github-rate-limited') {
    return toolError('host_rate_limited', error.message);
  }
  if (code === 'github-unavailable') {
    return toolError('host_unreachable', error.message);
  }
  if (error.status === 400) return invalidCursorError();
  if (error.status === 403) {
    return toolError(
      'role_required',
      'A higher organization role is required.',
    );
  }
  if (error.status === 404) {
    return toolError('not_found', 'This organization was not found.');
  }
  return internalError();
}

/** Explicitly project only the public repository and external project fields. */
function projectRepository(
  repository: OrganizationRepository,
): OrganizationRepositoryListItem | null {
  if (!Number.isSafeInteger(repository.id) || repository.id <= 0) return null;

  return {
    repositoryId: String(repository.id),
    fullName: repository.fullName,
    owner: repository.owner,
    name: repository.name,
    defaultBranch: repository.defaultBranch,
    private: repository.private,
    archived: repository.archived,
    htmlUrl: repository.htmlUrl,
    ...(repository.description === undefined
      ? {}
      : {
          description:
            repository.description === null
              ? null
              : repository.description.slice(0, MAX_DESCRIPTION_LENGTH),
        }),
    ...(repository.visibility === undefined
      ? {}
      : { visibility: repository.visibility }),
    ...(repository.updatedAt === undefined
      ? {}
      : { updatedAt: repository.updatedAt }),
    hidden: repository.hidden,
    project:
      repository.project === null
        ? null
        : {
            id: repository.project.id,
            name: repository.project.name,
            state: repository.project.state,
            seeded: repository.project.seeded,
          },
  };
}

function mapRepositories(
  repositories: readonly OrganizationRepository[],
): OrganizationRepositoryListItem[] | null {
  const items: OrganizationRepositoryListItem[] = [];
  for (const repository of repositories) {
    const item = projectRepository(repository);
    if (item === null) return null;
    items.push(item);
  }
  return items;
}

function hasCanonicalNextPage(currentPage: string, nextPage: string): boolean {
  return (
    /^[1-9][0-9]{0,5}$/.test(nextPage) && Number(nextPage) > Number(currentPage)
  );
}

/** Lists an organization's GitHub repositories with safe UUID cursor paging. */
export const orgRepositoriesList = defineTool({
  name: 'org_repositories_list',
  server: 'account',
  title: 'List organization repositories',
  description: `Lists repositories available to an explicitly selected organization’s GitHub App, with their hidden state and existing project. Each page returns up to your requested limit (maximum ${ORGANIZATION_REPOSITORIES_LIST_MAX_LIMIT}); use nextCursor to continue. GitHub uses the repository browser’s cached listing.`,
  group: 'org',
  access: 'read',
  requiredScope: 'org:read',
  minOrganizationRole: 'ADMIN',
  lapsedOrganization: 'requires_teams',
  backingStatus: 'existing',
  featureGates: ['org:projects'],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: {
    kind: 'cursor',
    defaultLimit: ORGANIZATION_REPOSITORIES_LIST_DEFAULT_LIMIT,
    maxLimit: ORGANIZATION_REPOSITORIES_LIST_MAX_LIMIT,
    cursorType: 'UUID',
  },
  confirmation: null,
  markers: {
    defaultOff: false,
    spendsCredits: false,
    sendsEmail: false,
    publicEffect: false,
    actsOnRemote: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  idempotency: 'inherent',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/org/repositories.test.ts',
    testCase:
      'matches the organization repository browser route and projects safe repository data',
  },
  shippingPreconditions: [],
  shippingSlice: 'S4',
  input: organizationRepositoriesListInputSchema,
  output: organizationRepositoriesListOutputSchema,
  run: async (
    input: OrganizationRepositoriesListInput,
    context,
  ): Promise<
    | { ok: true; output: OrganizationRepositoriesListOutput; text: string }
    | { ok: false; error: ToolError }
  > => {
    const resolved = await resolveOrgRead(context, input.organizationId, {
      minRole: 'ADMIN',
    });
    if (!resolved.ok) return resolved;

    const organizationId = resolved.organization.externalId;
    const decodedCursor =
      input.cursor === undefined || input.cursor === null
        ? null
        : decodeRepositoryCursor(context.user.id, organizationId, input.cursor);
    if (
      input.cursor !== undefined &&
      input.cursor !== null &&
      decodedCursor === null
    ) {
      return { ok: false, error: invalidCursorError() };
    }

    const currentPage = decodedCursor?.serviceCursor ?? '1';
    const offset = decodedCursor?.offset ?? 0;
    const limit = input.limit ?? ORGANIZATION_REPOSITORIES_LIST_DEFAULT_LIMIT;
    let page: OrganizationRepositoryPage;
    try {
      // The browser's force-fresh path follows its explicit refresh action.
      // List calls otherwise use the short-lived service cache by default.
      page = await listOrganizationRepositories(
        { id: context.user.id },
        organizationId,
        decodedCursor === null ? {} : { cursor: decodedCursor.serviceCursor },
      );
    } catch (error) {
      return { ok: false, error: repositoryServiceError(error) };
    }

    if (
      offset > page.repositories.length ||
      (page.repositories.length > 0 && offset === page.repositories.length)
    ) {
      return { ok: false, error: invalidCursorError() };
    }
    if (
      page.repositories.length >
        GITHUB_INSTALLATION_REPOSITORIES_MAX_PER_PAGE ||
      (page.nextCursor !== null &&
        !hasCanonicalNextPage(currentPage, page.nextCursor))
    ) {
      return { ok: false, error: internalError() };
    }

    const selected = page.repositories.slice(offset, offset + limit);
    const items = mapRepositories(selected);
    if (items === null) return { ok: false, error: internalError() };

    const consumedOffset = offset + items.length;
    let nextCursor: string | null = null;
    if (consumedOffset < page.repositories.length) {
      nextCursor = encodeRepositoryCursor(
        context.user.id,
        organizationId,
        currentPage,
        consumedOffset,
      );
    } else if (page.nextCursor !== null) {
      nextCursor = encodeRepositoryCursor(
        context.user.id,
        organizationId,
        page.nextCursor,
        0,
      );
    }
    if (
      (consumedOffset < page.repositories.length || page.nextCursor !== null) &&
      nextCursor === null
    ) {
      return { ok: false, error: internalError() };
    }

    return {
      ok: true,
      output: {
        items,
        repositorySelection: page.repositorySelection,
        nextCursor,
      },
      text: `Found ${items.length} repositor${items.length === 1 ? 'y' : 'ies'}${nextCursor === null ? '.' : '; more results are available.'}`,
    };
  },
});
