'use client';

import { CHAT_SHELL_SESSION_ID } from '@/components/chat/chat-session-key';
import { writeRemoteControlOpenIntent } from '@/components/remote-control/remote-control-open-intent';
import { writePersistedRemoteControlTarget } from '@/components/remote-control/remote-control-selection-persistence';
import { cloudWorkspaceLocalId } from '@/lib/cloud-client/cloud-snapshot';

export const INSTALLED_WORKSPACE_DESTINATION = '/chat';

export function armInstalledWorkspaceHandoff(
  workspaceExternalId: string,
): void {
  writePersistedRemoteControlTarget(CHAT_SHELL_SESSION_ID, {
    kind: 'workspace',
    workspaceLocalId: cloudWorkspaceLocalId(workspaceExternalId),
  });
  writeRemoteControlOpenIntent(CHAT_SHELL_SESSION_ID, 'new-task');
}
