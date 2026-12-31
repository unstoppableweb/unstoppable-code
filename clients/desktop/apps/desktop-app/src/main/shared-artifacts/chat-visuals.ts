import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type { PersistedVisualReference } from '@canopy/agent-transcript/types';
import { getDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { getAdmittedChatStateService } from '../services/chat-state-service';

/**
 * Chat visual access for shared artifacts (CAN-8018), behind the core chat
 * boundary. Bytes are read through `core.chat.visual.read`, the same
 * operation the renderer's visual reads use. Locating a visual by its anchor
 * or `vis_…` id has no core operation yet, so that one bounded, read-only
 * lookup is the inventoried direct read (scripts/lib/check-core-chat-boundary.mjs).
 * Neither ever writes chat state.
 */

const caller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main-shared-artifacts',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.chat.read'],
};

export interface SharedArtifactVisualScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface FoundSharedArtifactVisual {
  readonly messageId: string;
  readonly toolUseId: string;
  readonly reference: PersistedVisualReference;
}

/**
 * The visual in `chatId` matching an anchor or a `vis_…` id, or undefined.
 * The scope's repository only knows its own chats, so this also checks that
 * the chat belongs to the project and worktree.
 */
export async function findSharedArtifactVisual(
  scope: SharedArtifactVisualScope,
  chatId: string,
  match:
    | { readonly messageId: string; readonly toolUseId: string }
    | { readonly visualId: string },
): Promise<FoundSharedArtifactVisual | undefined> {
  // CAN-9909 Z-P0: once the daemon hosts chats main has no chat state
  // service and no core operation locates a visual yet, so it is not found.
  try {
    return await getAdmittedChatStateService()?.findVisualReference(
      scope,
      chatId,
      match,
    );
  } catch {
    return undefined;
  }
}

/** Raw bytes `[offset, offset + limit)` of a stored visual. */
export async function readSharedArtifactVisual(input: {
  readonly scope: SharedArtifactVisualScope;
  readonly chatId: string;
  readonly visual: FoundSharedArtifactVisual;
  readonly offset: number;
  readonly limit: number;
}): Promise<Buffer> {
  const { heights, ...reference } = input.visual.reference;
  const result = await getDesktopCanopyRuntime().query(
    'core.chat.visual.read',
    {
      scope: {
        workspaceId: input.scope.projectId,
        worktreeId: input.scope.worktreeId,
        chatId: input.chatId,
      },
      messageId: input.visual.messageId,
      toolUseId: input.visual.toolUseId,
      reference: {
        ...reference,
        // The protocol takes mutable pairs; the stored type is readonly.
        ...(heights
          ? {
              heights: heights.map(([width, height]): [number, number] => [
                width,
                height,
              ]),
            }
          : {}),
      },
      offset: input.offset,
      limit: input.limit,
    },
    { caller },
  );
  return Buffer.from(result.data, 'base64');
}
