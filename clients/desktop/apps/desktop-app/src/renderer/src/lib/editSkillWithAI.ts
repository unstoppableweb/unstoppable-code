import type { Descendant } from 'slate';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import type { InstalledSkillInfo } from '@canopy/desktop-shared/types/skills';
import type { SkillEditWithAIState } from '@canopy/ui-app';
import { useChatStore } from '@/stores/chatStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { CUSTOM_SKILL_SOURCE_ID } from './sharedSkillImport';

interface SkillIdentity {
  sourceId: string;
  name: string;
}

export function buildEditSkillWithAIPrompt(skillName: string): string {
  return `Help me edit ${skillName}. Ask what I want to change, use the available skill-editing tools to propose the changes, and save them after I confirm.`;
}

function canEditSkillWithAI(skill: { sourceId: string }): boolean {
  return skill.sourceId === CUSTOM_SKILL_SOURCE_ID;
}

export function editSkillWithAIUnavailableReason(
  skill: InstalledSkillInfo,
): string | null {
  if (canEditSkillWithAI(skill)) return null;
  if (skill.builtIn) {
    return 'Built-in skills are read-only. Create a custom skill to make your own version.';
  }
  if (skill.shareableSource?.type === 'github') {
    return 'This skill is managed in its GitHub repository. Change it there, then update it here.';
  }
  return 'This skill is read-only here. Change it where it was installed from.';
}

export function skillDetailEditWithAIState(
  skill: { sourceId: string },
  installedSkill: InstalledSkillInfo | undefined,
  action: { onSelect: () => void; pending: boolean },
): SkillEditWithAIState | undefined {
  if (canEditSkillWithAI(skill)) {
    return {
      available: true,
      onSelect: action.onSelect,
      pending: action.pending,
    };
  }
  const reason = installedSkill
    ? editSkillWithAIUnavailableReason(installedSkill)
    : null;
  return reason === null ? undefined : { available: false, reason };
}

export async function openEditSkillWithAIChat(
  skill: SkillIdentity,
): Promise<void> {
  const pluginSelections: ChatTabPluginSelections = {
    collectionIds: [],
    skillRefs: [{ sourceId: skill.sourceId, skillName: skill.name }],
    pluginRefs: [],
  };
  const chatId = await useStandaloneChatStore
    .getState()
    .createStandaloneChatWithMessage({
      message: '',
      config: { pluginSelections },
    });
  const draft: Descendant[] = [
    {
      type: 'paragraph',
      children: [{ text: buildEditSkillWithAIPrompt(skill.name) }],
    },
  ];
  useChatStore.getState().saveTabDraft(chatId, draft);
  useNavigationStore.getState().navigate('chat');
}
