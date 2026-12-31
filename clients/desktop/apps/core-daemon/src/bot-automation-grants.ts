import type { CoreChatAutomationGrants } from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';

export function automationGrantsIn(
  projectId: string,
  grants: CoreChatAutomationGrants | undefined,
): CoreChatAutomationGrants | undefined {
  if (!grants || !isBotProjectId(projectId)) return grants;
  const { pluginSelections } = grants;
  return pluginSelections === undefined ? undefined : { pluginSelections };
}

export function automationGrantsFieldIn(
  projectId: string,
  grants: CoreChatAutomationGrants | undefined,
): { readonly automationGrants?: CoreChatAutomationGrants } {
  const automationGrants = automationGrantsIn(projectId, grants);
  return automationGrants && Object.keys(automationGrants).length > 0
    ? { automationGrants }
    : {};
}
