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

export async function loadCloudChatInvocables(
  request: Request,
  chatId: string,
): Promise<CapabilityInvocableInventoryRow[] | Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  const chat = await getOwnedChat(auth.user.id, chatId);
  if (!chat) return jsonError(404, 'chat not found');

  const producerContext = await resolveCapabilityProducerContext(
    request,
    auth.user,
  );
  if (producerContext instanceof Response) return producerContext;
  if (producerContext === null) return jsonError(401, 'unauthorized');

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

export async function loadCloudWorkspaceInvocables(
  request: Request,
  workspaceId: string,
): Promise<CloudWorkspaceInvocables | Response> {
  const auth = await getCurrentSessionUser(request);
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
