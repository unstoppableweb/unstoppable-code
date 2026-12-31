import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { PersistedVisualReference } from '@canopy/agent-transcript/types';
import {
  findChatVisualOnDaemon,
  routesChatVisualFindToDaemon,
} from '../canopy-runtime/daemon-chat-visual-find-route';
import { getDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { getAdmittedChatStateService } from '../services/chat-state-service';
import { sharedArtifactFailure } from './hosted-client';

const caller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main-shared-artifacts',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.chat.read'],
};

const PERMANENT_REFUSALS: ReadonlySet<string> = new Set([
  'invalid_argument',
  'failed_precondition',
  'permission_denied',
  'capability_unavailable',
]);

function isPermanentRefusal(error: unknown): boolean {
  if (!(error instanceof CanopyOperationError)) return false;
  const { kind, retry } = error.payload;
  return (
    PERMANENT_REFUSALS.has(kind) &&
    !(kind === 'capability_unavailable' && retry.kind === 'after_refresh')
  );
}

export interface SharedArtifactVisualScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface FoundSharedArtifactVisual {
  readonly messageId: string;
  readonly toolUseId: string;
  readonly reference: PersistedVisualReference;
}

export async function findSharedArtifactVisual(
  scope: SharedArtifactVisualScope,
  chatId: string,
  match:
    | { readonly messageId: string; readonly toolUseId: string }
    | { readonly visualId: string },
): Promise<FoundSharedArtifactVisual | undefined> {
  if (routesChatVisualFindToDaemon()) {
    try {
      const found = await findChatVisualOnDaemon(
        scope,
        chatId,
        'visualId' in match
          ? { kind: 'visual', visualId: match.visualId }
          : {
              kind: 'anchor',
              messageId: match.messageId,
              toolUseId: match.toolUseId,
            },
      );
      return found ?? undefined;
    } catch (error) {
      throw sharedArtifactFailure(
        isPermanentRefusal(error) ? 'failed_precondition' : 'unavailable',
      );
    }
  }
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
