import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import { resolveCapabilityProducerContext } from '@/lib/capabilities/cloud-chat-capability-request';
import { parsePluginSelectionsInput } from '@/lib/capabilities/cloud-chat-capabilities';
import {
  buildInvocableInventory,
  buildWorkspaceInvocableInventory,
} from '@/lib/capabilities/invocable-inventory-service';
import type { CapabilityInvocableInventoryRow } from '@/lib/capabilities/invocable-inventory-contract';
import {
  CloudNotFoundError,
  getOwnedChat,
  getWorkspaceCapabilityDefaults,
  resolveEffectiveChatModelDefinitionId,
} from '@/lib/cloud/cloud-service';
import {
  CloudGuestModelSelectionError,
  CloudModelLockedError,
} from '@/lib/cloud/model-library-error';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

/**
 * `GET /api/cloud/chats/[chatId]/invocables`'s rows (REG-2832), or its error
 * response; shared with `core.catalog.invocables.list` (CAN-6111). Reads the
 * `?modelDefinitionId=` hint.
 */
export async function loadCloudChatInvocables(
  request: Request,
  chatId: string,
): Promise<CapabilityInvocableInventoryRow[] | Response> {
  const auth = await getCurrentSessionUser(request, {
    allowAnonymous: true,
  });
  if (!auth.ok) return auth.response;
  const chat = await getOwnedChat(auth.user.id, chatId);
  if (!chat) return jsonError(404, 'chat not found');

  const producerContext = await resolveCapabilityProducerContext(
    request,
    auth.user,
  );
  if (producerContext instanceof Response) return producerContext;
  if (producerContext === null) return jsonError(401, 'unauthorized');

  // Deliberate exception to the CAN-3026 guest gate: for a guest the
  // `?modelDefinitionId=` hint is IGNORED rather than refused.
  //
  // This read reaches no gateway and moves no ledger; the id only selects
  // among harnesses already in the caller's own catalog. Honoring it would
  // make the slash-command list describe a model the turn cannot use, while
  // refusing it would break a stale tab for no security gain. Dropping it
  // lets the inventory fall back to the chat's own (already guest-pinned)
  // model.
  //
  // The same holds for any owner whose model library locks the hinted model:
  // a turn would refuse that selection, this read drops it.
  const modelDefinitionId = await resolveEffectiveChatModelDefinitionId(
    chat,
    new URL(request.url).searchParams.get('modelDefinitionId') ?? undefined,
  ).catch((error: unknown) => {
    if (
      error instanceof CloudGuestModelSelectionError ||
      error instanceof CloudModelLockedError
    ) {
      return resolveEffectiveChatModelDefinitionId(chat, undefined);
    }
    throw error;
  });

  // What the chat's bundle can carry is resolved against its own catalog
  // brand (REG-3042); the request's only while the chat has none.
  return buildInvocableInventory(
    chat,
    producerContext.user,
    chat.catalogBrand ?? producerContext.brandExternalId,
    modelDefinitionId,
  );
}

export interface CloudWorkspaceInvocables {
  rows: CapabilityInvocableInventoryRow[];
  defaultPluginSelections: RemoteControlChatTabPluginSelections | null;
}

/**
 * `GET /api/cloud/workspaces/[workspaceId]/invocables`'s pre-chat rows and
 * the workspace's defaults, or its error response; shared with
 * `core.catalog.invocables.list` (CAN-6111). Reads the `?modelDefinitionId=`
 * hint and the `?pluginSelections=` JSON the composer holds.
 */
export async function loadCloudWorkspaceInvocables(
  request: Request,
  workspaceId: string,
): Promise<CloudWorkspaceInvocables | Response> {
  const auth = await getCurrentSessionUser(request, {
    allowAnonymous: true,
  });
  if (!auth.ok) return auth.response;

  try {
    const defaults = await getWorkspaceCapabilityDefaults(
      auth.user.id,
      workspaceId,
    );
    const producerContext = await resolveCapabilityProducerContext(
      request,
      auth.user,
    );
    if (producerContext instanceof Response) return producerContext;
    if (producerContext === null) return jsonError(401, 'unauthorized');

    const searchParams = new URL(request.url).searchParams;
    const modelDefinitionId =
      searchParams.get('modelDefinitionId') ?? undefined;
    const requestSelectionsJson = searchParams.get('pluginSelections');
    let requestSelections = defaults.defaultPluginSelections;
    if (requestSelectionsJson !== null) {
      let requestSelectionsInput: unknown;
      try {
        requestSelectionsInput = JSON.parse(requestSelectionsJson);
      } catch {
        return jsonError(400, 'pluginSelections must be valid JSON');
      }
      const parsedSelections = parsePluginSelectionsInput(
        requestSelectionsInput,
      );
      if (!parsedSelections.ok) {
        return jsonError(400, parsedSelections.error);
      }
      requestSelections = parsedSelections.selections;
    }
    const rows = await buildWorkspaceInvocableInventory(
      requestSelections,
      producerContext.user,
      producerContext.brandExternalId,
      defaults.ownerOrganizationId,
      modelDefinitionId,
      defaults.ownerUserId ?? null,
    );
    return { rows, defaultPluginSelections: defaults.defaultPluginSelections };
  } catch (error) {
    if (error instanceof CloudNotFoundError) {
      return jsonError(404, 'workspace not found');
    }
    throw error;
  }
}
