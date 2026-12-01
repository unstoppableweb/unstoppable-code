import { z } from 'zod';
import {
  getOrganizationDetail,
  updateOrganization,
} from '@/lib/teams/team-service';
import { normalizeName } from '@/lib/teams/organization-name';
import { defineTool, type ToolServiceOutcome } from '../../define-tool';
import { toolSuccessResult } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { organizationIdSchema } from './common';
import {
  ORGANIZATION_TARGET_RESOLVER,
  organizationConfirmationTarget,
  resolveOrgWrite,
} from './common';
import { mapOrganizationWriteError } from './member-write-common';

const organizationUpdateInputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  name: z
    .string()
    .min(1)
    .max(256)
    .refine((name) => name.trim().length > 0),
});

const organizationUpdateOutputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  name: z.string(),
});

type OrganizationUpdateInput = z.infer<typeof organizationUpdateInputSchema>;
type OrganizationUpdateOutput = z.infer<typeof organizationUpdateOutputSchema>;

const messages = {
  invalidArgument: 'The organization name is invalid.',
  forbidden:
    'A higher organization role is required to rename this organization.',
  notFound: 'This organization was not found.',
  conflict:
    'The organization could not be renamed because it changed concurrently.',
  internal: 'The organization could not be renamed.',
};

async function prepareOrganizationUpdate(
  input: OrganizationUpdateInput,
  context: ServerAuthorizedToolContext,
) {
  try {
    const resolved = await resolveOrgWrite(context, input.organizationId, {
      minRole: 'ADMIN',
    });
    if (!resolved.ok) return resolved;
    return {
      ok: true as const,
      resolvedTargets: [organizationConfirmationTarget(resolved.organization)],
    };
  } catch (error) {
    return {
      ok: false as const,
      error: mapOrganizationWriteError(error, messages),
    };
  }
}

/** Renames an explicitly selected organization. */
export const orgUpdate = defineTool({
  name: 'org_update',
  server: 'account',
  title: 'Rename an organization',
  description:
    'Changes the name of an organization you administer. This updates only the name, not its logo or other settings.',
  group: 'org',
  access: 'write',
  requiredScope: 'org:write',
  minOrganizationRole: 'ADMIN',
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'settings',
    action: 'Rename an organization',
    effects: ['Changes the name shown for this organization.'],
    targetResolvers: [ORGANIZATION_TARGET_RESOLVER],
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
    openWorldHint: false,
  },
  idempotency: 'inherent',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/org/org-update.test.ts',
    testCase:
      'matches the organization rename PATCH route and service arguments',
  },
  shippingPreconditions: [],
  shippingSlice: 'S4',
  input: organizationUpdateInputSchema,
  output: organizationUpdateOutputSchema,
  prepare: prepareOrganizationUpdate,
  reconcile: async (input, context) => {
    try {
      const resolved = await resolveOrgWrite(context, input.organizationId, {
        minRole: 'ADMIN',
      });
      if (!resolved.ok) return null;

      const detail = await getOrganizationDetail(
        { id: context.user.id },
        resolved.organization.externalId,
      );
      if (detail.name !== normalizeName(input.name)) return null;

      const output = organizationUpdateOutputSchema.safeParse({
        organizationId: detail.id,
        name: detail.name,
      });
      if (!output.success) return null;
      return toolSuccessResult(
        output.data,
        'The organization name was updated.',
      );
    } catch {
      return null;
    }
  },
  run: async (
    input: OrganizationUpdateInput,
    context,
  ): Promise<ToolServiceOutcome<OrganizationUpdateOutput>> => {
    let resolved;
    try {
      resolved = await resolveOrgWrite(context, input.organizationId, {
        minRole: 'ADMIN',
      });
    } catch (error) {
      return { ok: false, error: mapOrganizationWriteError(error, messages) };
    }
    if (!resolved.ok) return resolved;

    try {
      const detail = await updateOrganization(
        { id: context.user.id },
        resolved.organization.externalId,
        { name: input.name },
      );
      return {
        ok: true,
        output: {
          organizationId: detail.id,
          name: detail.name,
        },
        text: 'The organization name was updated.',
      };
    } catch (error) {
      return { ok: false, error: mapOrganizationWriteError(error, messages) };
    }
  },
});
