import {
  STANDALONE_CHAT_PROJECT_ID,
  type SidebarItem,
} from '@canopy/desktop-shared/types';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isOrgDefaultCoworkWorkspaceId } from '@canopy/protocol/ui-labels';
import { isWebCoreScope } from './chat-authority';
import {
  isRegisteredCodeWorkspaceId,
  isRegisteredCoworkWorkspaceId,
} from './cowork-registry';

export function isCoworkChatTarget(projectId: string): boolean {
  return (
    projectId === STANDALONE_CHAT_PROJECT_ID ||
    isBotProjectId(projectId) ||
    isOrgDefaultCoworkWorkspaceId(projectId) ||
    isRegisteredCoworkWorkspaceId(projectId) ||
    isWebCoreScope(projectId)
  );
}

export function isCoworkWorkspaceId(
  projectId: string,
  projects: SidebarItem[],
): boolean {
  return projects.some(
    (project) => project.id === projectId && project.type === 'cowork',
  );
}

export function isTypedSteerChatTarget(projectId: string): boolean {
  if (isBotProjectId(projectId)) return true;
  if (isWebCoreScope(projectId) || isPairedComputerId(projectId)) {
    return false;
  }
  return (
    projectId === STANDALONE_CHAT_PROJECT_ID ||
    isRegisteredCoworkWorkspaceId(projectId) ||
    isRegisteredCodeWorkspaceId(projectId)
  );
}
