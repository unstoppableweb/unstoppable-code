import { PIPELINE_EDITOR_REQUIRED_SKILL_REF } from '@canopy/desktop-shared/lib/pipeline-editor-tools';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import type { InstalledItemPolicyOptions } from '../installed-items/installed-item-policy';
import { peekPreferencesLoadError } from '../lib/preferences-store';
import {
  pluginRefKey,
  type EffectiveChatPluginContext,
} from './global-plugin-overlay';

interface ChatAgent {
  readonly providerType?: string;
  readonly harness?: string;
}

export function withoutEditorsOwnSkill(
  projectId: string,
  selections: ChatTabPluginSelections,
): ChatTabPluginSelections {
  return projectId === PIPELINE_EDITOR_PROJECT_ID
    ? {
        ...selections,
        skillRefs: selections.skillRefs.filter(
          ({ skillName }) =>
            skillName !== PIPELINE_EDITOR_REQUIRED_SKILL_REF.skillName,
        ),
      }
    : selections;
}

export const codexPolicyForTurn = (
  provider: string,
): InstalledItemPolicyOptions | undefined =>
  provider === 'codex' ? undefined : { askCodex: 'or-refuse' };

export function claudeSessionCodexPolicy(
  projectId: string,
  given: EffectiveChatPluginContext,
  bringsPackage: boolean,
): InstalledItemPolicyOptions {
  const selections = withoutEditorsOwnSkill(projectId, given.selections);
  const needed =
    bringsPackage ||
    chatNeedsCodexPluginState({ harness: 'claude' }, { ...given, selections });
  return {
    askCodex: needed
      ? 'or-refuse'
      : selections.pluginRefs.length > 0 && 'if-it-answers',
  };
}

export function chatNeedsCodexPluginState(
  { providerType = 'claude', harness }: ChatAgent,
  {
    selections,
    defaultsUnread,
    untouchedAppPlugins,
  }: EffectiveChatPluginContext,
): boolean {
  return (
    harness !== 'claude' ||
    providerType !== 'claude' ||
    defaultsUnread === true ||
    peekPreferencesLoadError() !== null ||
    selections.collectionIds.length > 0 ||
    selections.skillRefs.length > 0 ||
    selections.pluginRefs.some(
      (ref) => !untouchedAppPlugins?.has(pluginRefKey(ref)),
    ) ||
    (selections.mcpServerRefs?.length ?? 0) > 0
  );
}
