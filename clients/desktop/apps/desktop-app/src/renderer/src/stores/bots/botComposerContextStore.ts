import { create } from 'zustand';
import type { AppAdvisorBotContextProject } from '@canopy/desktop-shared/types';

/**
 * The project chip in a custom Bot's composer (BOTS-09, 02-product-and-ux.md
 * › Project context chip), keyed by the Bot's project. Opening the Bot from a
 * pinned project row sets it; the next message takes it as its hidden
 * `contextProjectId`, so it never sticks to the chat. Renderer memory only.
 */
interface BotComposerContextState {
  readonly contexts: Readonly<Record<string, AppAdvisorBotContextProject>>;
  /** Shows the chip, replacing an earlier one. */
  set: (botProjectId: string, project: AppAdvisorBotContextProject) => void;
  /** The chip's remove button. */
  clear: (botProjectId: string) => void;
  /** Removes and returns the chip for the message being sent. */
  take: (botProjectId: string) => AppAdvisorBotContextProject | undefined;
  /** Gives a refused send's chip back, unless a newer one replaced it. */
  restore: (botProjectId: string, project: AppAdvisorBotContextProject) => void;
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
    restore: (botProjectId, project): void => {
      if (get().contexts[botProjectId] !== undefined) return;
      get().set(botProjectId, project);
    },
  }),
);
