import { deleteSharedSkill } from '@/lib/skills/skill-service';
import { deleteSharedAgent } from '@/lib/agents/agent-service';
import { deletePipeline } from '@/lib/pipelines/pipeline-service';
import { deleteSharedPlugin } from '@/lib/plugins/shared-plugin-service';
import { deleteSharedCollection } from '@/lib/collections/collection-service';
import { deleteSharedAutomation } from '@/lib/automations/automation-service';
import { z } from 'zod';
import { defineTool, type ToolServiceOutcome } from '../../define-tool';
import {
  toolError,
  toolSuccessResult,
  type McpToolResult,
  type ToolError,
} from '../../tool-errors';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import { canonicalUuidSchema } from '../org/common';
import {
  LIBRARY_ITEM_NOT_FOUND_MESSAGE,
  libraryApiUser,
  libraryKindSchema,
  requireAgentCapability,
} from './common';
import { readLibraryItem } from './read-adapter';
import {
  libraryItemExists,
  libraryItemTarget,
  libraryRemoveError,
  resolveLibraryExistingOwner,
} from './write-common';
import type { LibraryKind } from './common';

const inputSchema = z.strictObject({
  kind: libraryKindSchema,
  itemId: canonicalUuidSchema,
});
const outputSchema = z.strictObject({
  kind: libraryKindSchema,
  itemId: canonicalUuidSchema,
  removed: z.literal(true),
});

type RemoveInput = z.infer<typeof inputSchema>;
type LibraryRemoveOutput = z.infer<typeof outputSchema>;
type LibraryApiUser = Awaited<ReturnType<typeof libraryApiUser>>;
type LibraryItemTarget = Extract<
  Awaited<ReturnType<typeof readLibraryItem>>,
  { ok: true }
>;
type RemoveTarget = {
  user: LibraryApiUser;
  item: LibraryItemTarget;
  owner: Awaited<ReturnType<typeof resolveLibraryExistingOwner>> & {
    ok: true;
  };
};
type RemoveTargetResult =
  | { ok: true; target: RemoveTarget }
  | { ok: false; error: ToolError };

function cannotFindItem(): RemoveTargetResult {
  return {
    ok: false,
    error: toolError('not_found', LIBRARY_ITEM_NOT_FOUND_MESSAGE),
  };
}

async function resolveRemoveTarget(
  input: RemoveInput,
  context: ServerAuthorizedToolContext,
): Promise<RemoveTargetResult> {
  let user: LibraryApiUser;
  try {
    user = await libraryApiUser(context);
  } catch {
    return cannotFindItem();
  }

  if (input.kind === 'agent') {
    const capabilityError = await requireAgentCapability(
      context,
      'destructive',
      user,
    );
    if (capabilityError !== null) {
      return { ok: false, error: capabilityError };
    }
  }

  const item = await readLibraryItem(input.kind, input.itemId, context);
  if (!item.ok) return item;
  if (!(item.item.canDelete ?? item.item.canUpdate)) {
    return {
      ok: false,
      error: toolError('role_required', 'You cannot delete this library item.'),
    };
  }

  const owner = await resolveLibraryExistingOwner(context, item.owner, {
    access: 'destructive',
  });
  if (!owner.ok) return owner;
  return { ok: true, target: { user, item, owner } };
}

async function prepareRemove(
  input: RemoveInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  const resolved = await resolveRemoveTarget(input, context);
  if (!resolved.ok) return resolved;
  return {
    ok: true,
    resolvedTargets: [
      libraryItemTarget(resolved.target.item.item.name),
      ...resolved.target.owner.resolvedTargets,
    ],
  };
}

async function authorizeRemoveCollection(): Promise<{ ok: true }> {
  // The deleted owner is gone; confirmation already checked scope and the argument hash.
  return { ok: true };
}

function removeSuccessText(kind: LibraryKind): string {
  return `Removed one ${kind} library item.`;
}

function removeOutcome(
  kind: LibraryKind,
  itemId: string,
): ToolServiceOutcome<LibraryRemoveOutput> {
  return {
    ok: true,
    output: { kind, itemId, removed: true },
    text: removeSuccessText(kind),
  };
}

async function reconcileRemove(
  input: RemoveInput,
): Promise<McpToolResult | null> {
  try {
    const authorized = await authorizeRemoveCollection();
    if (!authorized.ok) return null;
    if (await libraryItemExists(input.kind, input.itemId)) return null;

    const output = outputSchema.safeParse({
      kind: input.kind,
      itemId: input.itemId,
      removed: true,
    });
    if (!output.success) return null;
    return toolSuccessResult(output.data, removeSuccessText(input.kind));
  } catch {
    return null;
  }
}

async function runRemove(
  input: RemoveInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<LibraryRemoveOutput>> {
  const resolved = await resolveRemoveTarget(input, context);
  if (!resolved.ok) return resolved;

  const options = {
    expectedOwner: {
      type: resolved.target.item.owner.type,
      id: resolved.target.item.owner.id,
    },
  };
  const user = resolved.target.user;
  try {
    switch (input.kind) {
      case 'skill':
        await deleteSharedSkill(user, input.itemId, 'standard', options);
        break;
      case 'agent':
        await deleteSharedAgent(user, input.itemId, 'standard', options);
        break;
      case 'pipeline':
        await deletePipeline(user, input.itemId, 'standard', options);
        break;
      case 'plugin':
        await deleteSharedPlugin(user, input.itemId, options);
        break;
      case 'collection':
        await deleteSharedCollection(user, input.itemId, 'standard', options);
        break;
      case 'automation':
        await deleteSharedAutomation(user, input.itemId, 'standard', options);
        break;
    }
    return removeOutcome(input.kind, input.itemId);
  } catch (error) {
    return { ok: false, error: libraryRemoveError(error) };
  }
}

/** Deletes an existing library item after explicit destructive confirmation. */
export const libraryItemRemove = defineTool({
  name: 'library_item_remove',
  server: 'account',
  title: 'Delete a library item',
  description:
    'Removes a skill, agent, pipeline, plugin, collection, or automation that you can delete.',
  group: 'library',
  access: 'destructive',
  requiredScope: 'library:destructive',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  requiresUserInteraction: true,
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'destructive',
    action: 'Delete {library_item}',
    effects: [
      'Removes the selected item from your library.',
      'Other library items that use it may need to be updated.',
    ],
    targetResolvers: [
      {
        argument: 'itemId',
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
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  idempotency: 'inherent',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/library/library-item-remove.test.ts',
    testCase:
      'reconciles a confirmed deletion only after direct absence checks',
  },
  shippingPreconditions: [],
  shippingSlice: 'S7',
  input: inputSchema,
  output: outputSchema,
  prepare: prepareRemove,
  authorizeCollection: authorizeRemoveCollection,
  reconcile: reconcileRemove,
  run: runRemove,
});
