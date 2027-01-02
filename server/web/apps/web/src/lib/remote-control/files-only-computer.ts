import type { CanopyCapabilities, CanopyClient } from '@canopy/app-core';
import type { PanelKind } from '@canopy/protocol';

export const FILES_ONLY_PROJECT_LABEL = 'This computer shares files only';

export const FILES_ONLY_SELECTED_MESSAGE = `${FILES_ONLY_PROJECT_LABEL}. Choose another project to create a task.`;

export const FILES_ONLY_CHAT_MESSAGE = `${FILES_ONLY_PROJECT_LABEL}, so you can't send messages here.`;

export const PAIRED_CHAT_READ_ONLY_MESSAGE =
  "You can read chats on this computer, but you can't send messages from here yet.";

export const PAIRED_CHAT_NOT_UPDATING_MESSAGE =
  "This chat isn't updating because too many chats are open. Close one to continue.";

export const FILES_ONLY_PANE_MESSAGE = `${FILES_ONLY_PROJECT_LABEL}, so this can't be shown here.`;

export const FILES_ONLY_NEW_TASK_MESSAGE =
  'Your projects are on computers that share files only. Add a project on another computer to create a task.';

export const PROJECT_UNAVAILABLE_LABEL =
  "This project isn't available right now";

export const PROJECT_UNAVAILABLE_MESSAGE = `${PROJECT_UNAVAILABLE_LABEL}. Reconnect its computer or choose another project to create a task.`;

export const ONLY_PROJECT_UNAVAILABLE_MESSAGE = `${PROJECT_UNAVAILABLE_LABEL}. Reconnect its computer to create a task.`;

export const FILES_ONLY_EXCLUDED_KINDS: readonly PanelKind[] = [
  'automations',
  'chat',
  'subagents',
  'activity-section',
];

export function offersFilesOnly(capabilities: CanopyCapabilities): boolean {
  return (
    capabilities.chatSend === false && capabilities.chatTabCreation === false
  );
}

export function isFilesOnlyProject(
  client: CanopyClient | null,
  localId: string | undefined,
): boolean {
  const capabilities = localId && client?.capabilitiesFor?.(localId);
  return !!capabilities && offersFilesOnly(capabilities);
}

export function filesOnlyCloneReason(
  client: CanopyClient | null,
  computerName: string | undefined,
): string | undefined {
  return client !== null && offersFilesOnly(client.capabilities)
    ? `${computerName || 'This computer'} shares files only. Choose another computer to clone a repository.`
    : undefined;
}
