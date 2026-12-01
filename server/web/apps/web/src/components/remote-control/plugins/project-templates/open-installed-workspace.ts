'use client';

// Browser storage, not a server concern: this writes `localStorage` through the
// portal persistence helpers. Both importers are already client components, so
// the directive is the boundary made explicit rather than a new constraint — a
// future server-component import fails here instead of at render.

import { CHAT_SHELL_SESSION_ID } from '@/components/chat/chat-session-key';
import { writeRemoteControlOpenIntent } from '@/components/remote-control/remote-control-open-intent';
import { writePersistedRemoteControlTarget } from '@/components/remote-control/remote-control-selection-persistence';
import { cloudWorkspaceLocalId } from '@/lib/cloud-client/cloud-snapshot';

/** Where a completed install lands. */
export const INSTALLED_WORKSPACE_DESTINATION = '/chat';

/**
 * Seed the chat shell so it opens on the project that was just installed.
 *
 * Shared by the lander CTA (which installs in place) and the resume route
 * (which installs after sign-in): both have to arm the same two keys before
 * navigating, and a handoff that sets only one of them lands the visitor on a
 * placeholder right after a successful install.
 *
 * `'new-task'`, not `'open-selection'`: a project created seconds ago has
 * nothing to open INTO, and the shell's "Select a worktree to start chatting"
 * placeholder reads as a dead end. The persisted target is what seeds the
 * composer's project picker, so the composer opens already pointed at it.
 */
export function armInstalledWorkspaceHandoff(
  workspaceExternalId: string,
): void {
  writePersistedRemoteControlTarget(CHAT_SHELL_SESSION_ID, {
    kind: 'workspace',
    workspaceLocalId: cloudWorkspaceLocalId(workspaceExternalId),
  });
  writeRemoteControlOpenIntent(CHAT_SHELL_SESSION_ID, 'new-task');
}
