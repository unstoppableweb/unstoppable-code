import { z } from 'zod';
import { updateSharedSkill } from '@/lib/skills/skill-service';
import { updateSharedAgent } from '@/lib/agents/agent-service';
import { updatePipeline } from '@/lib/pipelines/pipeline-service';
import { updateSharedPlugin } from '@/lib/plugins/shared-plugin-service';
import { updateSharedCollection } from '@/lib/collections/collection-service';
import { updateSharedAutomation } from '@/lib/automations/automation-service';
import { defineTool, type ToolServiceOutcome } from '../../define-tool';
import { toolError } from '../../tool-errors';
import { canonicalUuidSchema } from '../org/common';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import {
  libraryApiUser,
  libraryKindSchema,
  requireAgentCapability,
} from './common';
import { readLibraryItem } from './read-adapter';
import {
  libraryItemTarget,
  libraryItemHasPackage,
  LIBRARY_PACKAGE_WRITE_PRECONDITION_MESSAGE,
  libraryWriteContentFields,
  libraryWriteError,
  libraryUpdateRequestBody,
  parseLibraryServiceContent,
  resolveLibraryExistingOwner,
  collectionSkillReferenceError,
} from './write-common';
import type { LibraryKind } from './common';

const inputSchema = z.strictObject({
  kind: libraryKindSchema,
  id: canonicalUuidSchema,
  ...libraryWriteContentFields,
});
const outputSchema = z.strictObject({
  kind: libraryKindSchema,
  id: canonicalUuidSchema,
});
type UpdateInput = z.infer<typeof inputSchema>;
type LibraryUpdateOutput = z.infer<typeof outputSchema>;
type LibraryApiUser = Awaited<ReturnType<typeof libraryApiUser>>;
type LibraryItemTarget = Extract<
  Awaited<ReturnType<typeof readLibraryItem>>,
  { ok: true }
>;
type UpdateTarget = {
  user: LibraryApiUser;
  item: LibraryItemTarget;
  owner: Awaited<ReturnType<typeof resolveLibraryExistingOwner>> & { ok: true };
};
type UpdateTargetResult =
  | { ok: true; target: UpdateTarget }
  | { ok: false; error: ReturnType<typeof toolError> };

async function resolveUpdateTarget(
  input: UpdateInput,
  context: ServerAuthorizedToolContext,
): Promise<UpdateTargetResult> {
  let user: LibraryApiUser;
  try {
    user = await libraryApiUser(context);
  } catch {
    return {
      ok: false,
      error: toolError('not_found', 'The library item was not found.'),
    };
  }
  if (input.kind === 'agent') {
    const error = await requireAgentCapability(context, 'write', user);
    if (error !== null) return { ok: false, error };
  }

  const item = await readLibraryItem(input.kind, input.id, context);
  if (!item.ok) return item;
  // This is the current service's mutation decision, including current-owner
  // semantics for private copies. Organization roles do not bypass it.
  if (!item.item.canUpdate) {
    return {
      ok: false,
      error: toolError('role_required', 'You cannot change this library item.'),
    };
  }
  const owner = await resolveLibraryExistingOwner(context, item.owner);
  if (!owner.ok) return owner;
  return { ok: true, target: { user, item, owner } };
}

function updateOutcome(
  kind: LibraryKind,
  id: string,
): ToolServiceOutcome<LibraryUpdateOutput> {
  return {
    ok: true,
    output: { kind, id },
    text: `Updated one ${kind} library item.`,
  };
}

async function prepareUpdate(
  input: UpdateInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  const content = parseLibraryServiceContent(input.kind, input);
  if (content === null) {
    return {
      ok: false,
      error: toolError(
        'invalid_argument',
        'The library item content is invalid.',
      ),
    };
  }
  const resolved = await resolveUpdateTarget(input, context);
  if (!resolved.ok) return resolved;
  return {
    ok: true,
    resolvedTargets: [
      libraryItemTarget(resolved.target.item.item.name),
      ...resolved.target.owner.resolvedTargets,
    ],
  };
}

/** Replaces item content without accepting caller-controlled owner or sharing fields. */
export const libraryItemUpdate = defineTool({
  name: 'library_item_update',
  server: 'account',
  title: 'Update a library item',
  description:
    'Replaces the content of one currently writable library item. The current service and server-read owner determine mutation rights; this call cannot move an item to a different owner or sharing scope.',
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
    class: 'content',
    action: 'Replace the content of {library_item}',
    effects: [
      'Replaces the selected library item definition using the existing service validation.',
      'The existing owner and sharing scope are preserved.',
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/library/writes.test.ts',
    testCase:
      'updates %s through its existing service with content-only replacement',
  },
  shippingPreconditions: [],
  shippingSlice: 'S7',
  input: inputSchema,
  output: outputSchema,
  prepare: prepareUpdate,
  run: async (
    input: UpdateInput,
    context: ServerAuthorizedToolContext,
  ): Promise<ToolServiceOutcome<LibraryUpdateOutput>> => {
    const content = parseLibraryServiceContent(input.kind, input);
    if (content === null) {
      return {
        ok: false,
        error: toolError(
          'invalid_argument',
          'The library item content is invalid.',
        ),
      };
    }
    const resolved = await resolveUpdateTarget(input, context);
    if (!resolved.ok) return resolved;
    if (await libraryItemHasPackage(input.kind, input.id)) {
      return {
        ok: false,
        error: toolError(
          'failed_precondition',
          LIBRARY_PACKAGE_WRITE_PRECONDITION_MESSAGE,
        ),
      };
    }
    if (content.kind === 'collection') {
      const referenceError = await collectionSkillReferenceError(
        context,
        content.rawCollection,
      );
      if (referenceError !== null) return { ok: false, error: referenceError };
    }

    const body = libraryUpdateRequestBody(content);
    // Each service keeps the locked owner and refuses the update as not
    // found when it is no longer the owner authorized above.
    const options = {
      expectedOwner: {
        type: resolved.target.item.owner.type,
        id: resolved.target.item.owner.id,
      },
      expectNoPackage: true,
    };
    const { user } = resolved.target;
    try {
      switch (input.kind) {
        case 'skill':
          await updateSharedSkill(
            user,
            input.id,
            body,
            undefined,
            undefined,
            options,
          );
          break;
        case 'agent':
          await updateSharedAgent(
            user,
            input.id,
            body,
            undefined,
            undefined,
            options,
          );
          break;
        case 'pipeline':
          await updatePipeline(user, input.id, body, undefined, options);
          break;
        case 'plugin':
          await updateSharedPlugin(user, input.id, body, options);
          break;
        case 'collection':
          await updateSharedCollection(
            user,
            input.id,
            body,
            undefined,
            undefined,
            options,
          );
          break;
        case 'automation':
          await updateSharedAutomation(
            user,
            input.id,
            body,
            undefined,
            options,
          );
          break;
      }
      return updateOutcome(input.kind, input.id);
    } catch (error) {
      return { ok: false, error: libraryWriteError(error) };
    }
  },
});
