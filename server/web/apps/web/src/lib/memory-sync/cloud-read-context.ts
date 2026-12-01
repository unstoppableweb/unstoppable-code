import 'server-only';
import type { CanopyWorkspaceScope } from '@canopy/protocol/canopy-core';
import { getOwnedChat, type OwnedChat } from '@/lib/cloud/cloud-service';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { refuse, unservedScope } from '@/lib/web-core/operations';
import { resolveTrustedCloudMemoryAdmission } from './cloud-trusted-admission';
import type { CloudMemoryAdmission } from './cloud-memory-policy';

async function ownedCloudToolChat(
  session: WebCoreSession,
  scope: CanopyWorkspaceScope,
): Promise<OwnedChat> {
  const invalid = unservedScope(
    session,
    scope,
    ['workspaceId', 'worktreeId', 'chatId'],
    ['workspaceId', 'worktreeId', 'chatId'],
  );
  if (invalid) throw invalid;
  if (
    session.auth.kind !== 'agent-chat' ||
    scope.chatId !== session.auth.chatId
  )
    throw refuse(
      'permission_denied',
      'Memory requires the calling cloud chat.',
    );
  const chat = await getOwnedChat(session.user.id, session.auth.chatId);
  if (
    chat === null ||
    chat.workspaceId !== scope.workspaceId ||
    (chat.taskId ?? chat.chatId) !== scope.worktreeId
  )
    throw refuse(
      'permission_denied',
      'Memory requires the calling cloud scope.',
    );
  return chat;
}

export async function trustedCloudReadAdmission(
  session: WebCoreSession,
  scope: CanopyWorkspaceScope,
): Promise<CloudMemoryAdmission> {
  const chat = await ownedCloudToolChat(session, scope);
  return resolveTrustedCloudMemoryAdmission(chat.chatId);
}

/** Write and delivery callers remain unqualified until their fences are wired. */
export async function cloudReadAdmission(
  session: WebCoreSession,
  scope: CanopyWorkspaceScope,
): Promise<CloudMemoryAdmission> {
  const chat = await ownedCloudToolChat(session, scope);
  return {
    chatKind:
      chat.workspaceExecutionKind === 'REPOSITORY'
        ? 'code'
        : chat.workspaceExecutionKind === 'COWORK'
          ? 'normal'
          : 'unknown',
    engine: 'unknown',
    ownerUserId: session.user.id,
    actorUserId: null,
    ownerIsGuest: chat.ownerIsGuest,
    ownerIsActive: session.user.status === 'ACTIVE',
    audience: 'unknown',
    execution: 'unmanaged',
    project: { kind: 'unresolved' },
    organizationId: chat.workspaceOwnerOrganization?.id ?? null,
    isolatedForCurrentOwner: false,
  };
}
