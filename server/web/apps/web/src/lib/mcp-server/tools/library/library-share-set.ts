import { z } from 'zod';
import {
  publishSkillPublicShare,
  revokeSkillPublicShare,
} from '@/lib/skills/skill-service';
import {
  publishAgentPublicShare,
  revokeAgentPublicShare,
} from '@/lib/agents/agent-service';
import {
  publishPipelinePublicShare,
  revokePipelinePublicShare,
} from '@/lib/pipelines/pipeline-service';
import {
  publishSharedPluginPublicShare,
  revokeSharedPluginPublicShare,
} from '@/lib/plugins/shared-plugin-service';
import {
  publishSharedCollectionPublicShare,
  revokeSharedCollectionPublicShare,
} from '@/lib/collections/collection-service';
import {
  publishAutomationPublicShare,
  revokeAutomationPublicShare,
} from '@/lib/automations/automation-service';
import { defineTool } from '../../define-tool';
import { safeDisplayName } from '../../display-name';
import { resolveOrganizationTarget } from '../../organization-target';
import { toolError, type ToolError } from '../../tool-errors';
import { sharedSkillSecretRefusal } from './write-common';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import { canonicalUuidSchema } from '../org/common';
import {
  libraryApiUser,
  libraryKindSchema,
  requireAgentCapability,
} from './common';
import { readLibraryItem } from './read-adapter';

const inputSchema = z.strictObject({
  kind: libraryKindSchema,
  id: canonicalUuidSchema,
  published: z.boolean(),
});
const outputSchema = z.strictObject({
  kind: libraryKindSchema,
  id: canonicalUuidSchema,
  published: z.boolean(),
});
type ShareInput = z.infer<typeof inputSchema>;
type ShareTarget = Extract<
  Awaited<ReturnType<typeof readLibraryItem>>,
  { ok: true }
>;

async function resolveShareTarget(
  input: ShareInput,
  context: ServerAuthorizedToolContext,
): Promise<ShareTarget | { ok: false; error: ToolError }> {
  if (input.kind === 'agent') {
    const error = await requireAgentCapability(context, 'write');
    if (error !== null) return { ok: false, error };
  }
  const target = await readLibraryItem(input.kind, input.id, context);
  if (!target.ok) return target;
  if (target.owner.organizationId !== null) {
    const owner = await resolveOrganizationTarget(
      context,
      target.owner.organizationId,
      {
        access: 'write',
        minRole: null,
      },
    );
    if (!owner.ok) return owner;
  }
  const mutationUserId =
    target.owner.type === 'user' ? target.owner.id : target.creatorUserId;
  if (mutationUserId !== context.user.externalId) {
    return {
      ok: false,
      error: toolError(
        'role_required',
        'Only the creator can change this public share.',
      ),
    };
  }
  if (input.published && target.owner.type !== 'user') {
    return {
      ok: false,
      error: toolError(
        'failed_precondition',
        'Only user-owned items can have a public share.',
      ),
    };
  }
  return target;
}

async function prepareShare(
  input: ShareInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  const target = await resolveShareTarget(input, context);
  if (!target.ok) return target;
  return {
    ok: true,
    resolvedTargets: [
      {
        resourceKind: 'library_item',
        displayName: safeDisplayName(target.item.name),
      },
    ],
  };
}

function shareError(error: unknown): ToolError {
  if (typeof error === 'object' && error !== null) {
    const refusal = sharedSkillSecretRefusal(error);
    if (refusal) return refusal;
  }
  const parsed = z.object({ status: z.number() }).safeParse(error);
  if (parsed.success) {
    if (parsed.data.status === 404)
      return toolError('not_found', 'The library item was not found.');
    if (parsed.data.status === 403)
      return toolError('role_required', 'You cannot change this public share.');
    if (parsed.data.status === 400)
      return toolError('invalid_argument', 'This item cannot be shared.');
    if (parsed.data.status === 409)
      return toolError(
        'failed_precondition',
        'This item cannot be published in its current state.',
      );
  }
  return toolError('internal_error', 'The public share could not be changed.');
}

/** Sets public-link state; this never grants organization or team sharing. */
export const libraryShareSet = defineTool({
  name: 'library_share_set',
  server: 'account',
  title: 'Share or unshare a library item',
  description:
    'Publishes or withdraws a public share for one library item. Publishing requires user ownership. Revocation remains available for cleanup, including after an organization lapse. Returns only the resulting state, not item content.',
  group: 'library',
  access: 'write',
  requiredScope: 'library:write',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'sharing',
    action: 'Change the public share for {library_item}',
    effects: [
      'Publishing makes the item publicly accessible. Withdrawing removes its public link.',
    ],
    targetResolvers: [
      {
        argument: 'id',
        resourceKind: 'library_item',
        resolution: 'server_authoritative',
      },
    ],
  },
  markers: {
    defaultOff: true,
    spendsCredits: false,
    sendsEmail: false,
    publicEffect: true,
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/library/share.test.ts',
    testCase:
      'matches public-share services for allowed creators and denies non-creators',
  },
  shippingSlice: 'S7',
  shippingPreconditions: [],
  input: inputSchema,
  output: outputSchema,
  prepare: prepareShare,
  run: async (input, context) => {
    const target = await resolveShareTarget(input, context);
    if (!target.ok) return target;
    try {
      const user = await libraryApiUser(context);
      switch (input.kind) {
        case 'skill':
          await (input.published
            ? publishSkillPublicShare(user, input.id)
            : revokeSkillPublicShare(user, input.id));
          break;
        case 'agent':
          await (input.published
            ? publishAgentPublicShare(user, input.id)
            : revokeAgentPublicShare(user, input.id));
          break;
        case 'pipeline':
          await (input.published
            ? publishPipelinePublicShare(user, input.id)
            : revokePipelinePublicShare(user, input.id));
          break;
        case 'plugin':
          await (input.published
            ? publishSharedPluginPublicShare(user, input.id)
            : revokeSharedPluginPublicShare(user, input.id));
          break;
        case 'collection':
          await (input.published
            ? publishSharedCollectionPublicShare(user, input.id)
            : revokeSharedCollectionPublicShare(user, input.id));
          break;
        case 'automation':
          await (input.published
            ? publishAutomationPublicShare(user, input.id)
            : revokeAutomationPublicShare(user, input.id));
          break;
      }
      return {
        ok: true,
        output: input,
        text: input.published
          ? 'The public share was published.'
          : 'The public share was withdrawn.',
      };
    } catch (error) {
      return { ok: false, error: shareError(error) };
    }
  },
});
