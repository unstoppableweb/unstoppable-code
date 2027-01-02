import { rememberReturnedInputs } from '../chat/local-refusal';
import { create } from 'zustand';
import type { AppAdvisorBotContextProject } from '@canopy/desktop-shared/types';

interface BotComposerContextState {
  readonly contexts: Readonly<Record<string, AppAdvisorBotContextProject>>;
  set: (botProjectId: string, project: AppAdvisorBotContextProject) => void;
  clear: (botProjectId: string) => void;
  take: (botProjectId: string) => AppAdvisorBotContextProject | undefined;
  restore: (
    botProjectId: string,
    project: AppAdvisorBotContextProject,
    owner?: number,
  ) => void;
}

function without(
  contexts: Readonly<Record<string, AppAdvisorBotContextProject>>,
  key: string,
): Record<string, AppAdvisorBotContextProject> {
  const next = { ...contexts };
  delete next[key];
  return next;
}

export const useBotComposerContextStore = create<BotComposerContextState>(
  (set, get) => ({
    contexts: {},
    set: (botProjectId, project): void => {
      set((state) => ({
        contexts: { ...state.contexts, [botProjectId]: project },
      }));
    },
    clear: (botProjectId): void => {
      if (get().contexts[botProjectId] === undefined) return;
      set((state) => ({ contexts: without(state.contexts, botProjectId) }));
    },
    take: (botProjectId): AppAdvisorBotContextProject | undefined => {
      const project = get().contexts[botProjectId];
      if (project !== undefined) get().clear(botProjectId);
      return project;
    },
    restore: (botProjectId, project, owner): void => {
      if (get().contexts[botProjectId] !== undefined) return;
      const restored = { ...project };
      rememberReturnedInputs(owner, [restored]);
      get().set(botProjectId, restored);
    },
  }),
);
