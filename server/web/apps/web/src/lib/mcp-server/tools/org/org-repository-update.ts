import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { setOrganizationRepositoryHidden } from '@/lib/tracked-workspaces/organization-repository-admin';
import { defineTool } from '../../define-tool';
import { toolSuccessResult } from '../../tool-errors';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import {
  ORGANIZATION_TARGET_RESOLVER,
  organizationConfirmationTarget,
  organizationIdSchema,
  resolveOrgWrite,
} from './common';
import {
  orgRepositoryUpdatesEnabled,
  orgRepositoryUpdatesUnavailable,
  repositoryWriteError,
  resolveOrganizationRepository,
} from './repository-write-common';

const REPOSITORY_TARGET_RESOLVER = {
  argument: 'repositoryId',
  resourceKind: 'repository',
  resolution: 'server_authoritative',
} as const;

const repositoryIdSchema = z.string().regex(/^[1-9][0-9]{0,15}$/);

const orgRepositoryUpdateInputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  repositoryId: repositoryIdSchema,
  hidden: z.boolean(),
});

const orgRepositoryUpdateOutputSchema = z.strictObject({
  repositoryId: repositoryIdSchema,
  hidden: z.boolean(),
});

type OrgRepositoryUpdateInput = z.infer<typeof orgRepositoryUpdateInputSchema>;
type OrgRepositoryUpdateOutput = z.infer<
  typeof orgRepositoryUpdateOutputSchema
>;

async function resolveTarget(
  input: OrgRepositoryUpdateInput,
  context: ServerAuthorizedToolContext,
) {
  try {
    return await resolveOrgWrite(context, input.organizationId, {
      minRole: 'ADMIN',
    });
  } catch (error) {
    return { ok: false as const, error: repositoryWriteError(error) };
  }
}

async function prepare(
  input: OrgRepositoryUpdateInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  // Resolve the exact organization before checking rollout or repository state.
  const target = await resolveTarget(input, context);
  if (!target.ok) return target;
  try {
    if (!(await orgRepositoryUpdatesEnabled(context.user))) {
      return { ok: false, error: orgRepositoryUpdatesUnavailable() };
    }
    const repository = await resolveOrganizationRepository(
      context,
      target.organization,
      input.repositoryId,
    );
    if (!repository.ok) return repository;
    return {
      ok: true,
      resolvedTargets: [
        organizationConfirmationTarget(target.organization),
        {
          resourceKind: 'repository',
          displayName: repository.repository.displayName,
        },
      ],
    };
  } catch (error) {
    return { ok: false, error: repositoryWriteError(error) };
  }
}

/** Hides or unhides a repository, preserving the browser service side effects. */
export const orgRepositoryUpdate = defineTool<
  OrgRepositoryUpdateInput,
  OrgRepositoryUpdateOutput
>({
  name: 'org_repository_update',
  server: 'account',
  title: 'Change a repository',
  description:
    'Hides or unhides one repository from organization project seeding. Hiding archives an active GitHub-seeded project; unhiding restores only the project archived by that hide.',
  group: 'org',
  access: 'write',
  requiredScope: 'org:write',
  minOrganizationRole: 'ADMIN',
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  featureGates: ['org:projects'],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'settings',
    action:
      'Change repository seeding visibility for {repository} in {organization}',
    effects: [
      'Hiding excludes this repository from organization project seeding and archives its active seeded project.',
      'Unhiding restores only a seeded project that this hide archived; manually archived projects remain archived.',
    ],
    targetResolvers: [ORGANIZATION_TARGET_RESOLVER, REPOSITORY_TARGET_RESOLVER],
  },
  markers: {
    defaultOff: false,
    spendsCredits: false,
    sendsEmail: false,
    publicEffect: false,
    actsOnRemote: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  idempotency: 'inherent',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/org/org-repository-update.test.ts',
    testCase:
      'matches the browser PUT route service arguments and returns final visibility only',
  },
  shippingPreconditions: [],
  shippingSlice: 'S4',
  input: orgRepositoryUpdateInputSchema,
  output: orgRepositoryUpdateOutputSchema,
  prepare,
  reconcile: async (input, context) => {
    try {
      const target = await resolveTarget(input, context);
      if (!target.ok) return null;

      const [tracked, hidden] = await Promise.all([
        prisma.trackedWorkspaceRepository.findFirst({
          where: {
            provider: 'GITHUB',
            providerRepoId: input.repositoryId,
            trackedWorkspace: {
              ownerType: 'ORGANIZATION',
              ownerOrganizationId: target.organization.id,
              state: { not: 'DELETED' },
            },
          },
          select: { providerRepoId: true },
        }),
        prisma.trackedWorkspaceHiddenRepository.findUnique({
          where: {
            organizationId_provider_providerRepoId: {
              organizationId: target.organization.id,
              provider: 'GITHUB',
              providerRepoId: input.repositoryId,
            },
          },
          select: { providerRepoId: true },
        }),
      ]);

      if (hidden === null && tracked === null) return null;
      const currentHidden = hidden !== null;
      if (currentHidden !== input.hidden) return null;

      const output = orgRepositoryUpdateOutputSchema.safeParse({
        repositoryId: input.repositoryId,
        hidden: currentHidden,
      });
      if (!output.success) return null;
      return toolSuccessResult(
        output.data,
        currentHidden
          ? 'The organization repository is hidden from project seeding.'
          : 'The organization repository is available for project seeding.',
      );
    } catch {
      return null;
    }
  },
  run: async (input, context) => {
    const target = await resolveTarget(input, context);
    if (!target.ok) return target;
    try {
      if (!(await orgRepositoryUpdatesEnabled(context.user))) {
        return {
          ok: false,
          error: orgRepositoryUpdatesUnavailable(),
        };
      }

      const result = await setOrganizationRepositoryHidden(
        context.user,
        target.organization.externalId,
        input.repositoryId,
        {
          hidden: input.hidden,
        },
      );
      return {
        ok: true,
        output: {
          repositoryId: result.providerRepoId,
          hidden: result.hidden,
        },
        text: result.hidden
          ? 'The organization repository is hidden from project seeding.'
          : 'The organization repository is available for project seeding.',
      };
    } catch (error) {
      return { ok: false, error: repositoryWriteError(error) };
    }
  },
});
