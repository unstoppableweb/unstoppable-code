/**
 * The conversational New Bot setup (CAN-10611): renderer-local and only in
 * the main window, which alone mounts `NewBotSetupHost`. Nothing here is
 * persisted: leaving an uncreated draft discards it. While `botId` is null
 * the setup is a draft, listed as the sidebar's "New Bot" row.
 */
import { create } from 'zustand';
import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import type { BotTemplateId } from '@canopy/protocol/bots/bot-templates';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { registerPairedTeardown } from '@/lib/paired-teardown';
import { closeDockedAppAdvisorForBack } from '@/stores/appAdvisorStore';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';

/** A setup step's last write that failed, said under that step. */
export interface NewBotSetupFailure {
  readonly step: 'identity' | 'job';
  readonly message: string;
  /** Try again replays the same request (an unknown or partial outcome). */
  readonly retry: boolean;
}

export type NewBotSetupState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'chat';
      /** The draft's own chat id, never a real chat. */
      readonly chatId: string;
      /** The created Bot; null while the setup is a draft. */
      readonly botId: string | null;
      /** Whether step 1 set the name and avatar the row and title show. */
      readonly named: boolean;
      readonly name: string;
      readonly glyph: BotGlyph;
      /** The person chose the avatar, so a template's icon doesn't replace it. */
      readonly glyphChosen: boolean;
      /** Step 1's pencil re-opened the card. */
      readonly editingIdentity: boolean;
      /** The person's answer to step 2, shown as their message. */
      readonly answer: string | null;
      /** The template step 2 was answered with; null for a typed job. */
      readonly jobTemplateId: BotTemplateId | null;
      /** Step 2's pencil re-opened it. */
      readonly editingJob: boolean;
      /** A write is in flight: the create, or an edit after it. */
      readonly busy: 'creating' | 'saving' | null;
      readonly failure: NewBotSetupFailure | null;
    };

export type NewBotSetupChat = Extract<NewBotSetupState, { kind: 'chat' }>;

interface NewBotSetupStore {
  readonly setup: NewBotSetupState;
  /** Opens a fresh draft, replacing any setup shown. */
  readonly start: () => void;
  /** Leaves the setup; an uncreated draft goes with it. */
  readonly leave: () => void;
  /**
   * Changes the setup `chatId` names; a no-op once it was left or replaced,
   * so a late write result never lands on another setup.
   */
  readonly update: (
    chatId: string,
    change: Partial<Omit<NewBotSetupChat, 'kind' | 'chatId'>>,
  ) => void;
}

export const useNewBotSetupStore = create<NewBotSetupStore>((set) => ({
  setup: { kind: 'idle' },
  start: (): void =>
    set({
      setup: {
        kind: 'chat',
        chatId: globalThis.crypto.randomUUID(),
        botId: null,
        named: false,
        name: '',
        glyph: { kind: 'default' },
        glyphChosen: false,
        editingIdentity: false,
        answer: null,
        jobTemplateId: null,
        editingJob: false,
        busy: null,
        failure: null,
      },
    }),
  leave: (): void => {
    if (useNewBotSetupStore.getState().setup.kind === 'idle') return;
    set({ setup: { kind: 'idle' } });
  },
  update: (chatId, change): void => {
    const { setup } = useNewBotSetupStore.getState();
    if (setup.kind !== 'chat' || setup.chatId !== chatId) return;
    set({ setup: { ...setup, ...change } });
  },
}));

/**
 * Whether a setup shows in place of the page under it: only with Bots Labs
 * on, so the pages never hide behind a setup that can't render.
 */
export function useNewBotSetupActive(): boolean {
  const active = useNewBotSetupStore((s) => s.setup.kind !== 'idle');
  return useLabsExperimentEnabled(BOTS_EXPERIMENT_ID) && active;
}

// A setup whose created Bot belongs to a computer being torn down leaves
// with it (CAN-8042). A draft holds no paired id.
registerPairedTeardown('new bot setup', (drops) => {
  const { setup } = useNewBotSetupStore.getState();
  if (setup.kind === 'chat' && setup.botId !== null && drops(setup.botId))
    useNewBotSetupStore.getState().leave();
});

/** Leaves the setup. A no-op when none shows. */
export function leaveNewBotSetup(): void {
  useNewBotSetupStore.getState().leave();
}

/**
 * Opens a New Bot draft. A docked Bot page is a native view over the main
 * area that would cover the setup, so it is closed first (dock-only, as Back
 * closes it). If main refuses that close, the page stays and the draft is
 * left: it couldn't show.
 */
export function startNewBotDraft(): void {
  useNewBotSetupStore.getState().start();
  const close = closeDockedAppAdvisorForBack();
  if (close === null) return;
  const { setup } = useNewBotSetupStore.getState();
  const chatId = setup.kind === 'chat' ? setup.chatId : null;
  const leaveThisDraft = (): void => {
    const latest = useNewBotSetupStore.getState().setup;
    if (latest.kind === 'chat' && latest.chatId === chatId) leaveNewBotSetup();
  };
  void close.then((outcome) => {
    if (outcome === 'refused') leaveThisDraft();
  }, leaveThisDraft);
}
