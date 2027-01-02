import { create } from 'zustand';

interface BotWorkPanelState {
  readonly selected: Readonly<Record<string, string | null>>;
  readonly dialog: { readonly botId: string; readonly itemId: string } | null;
}

export const useBotWorkPanelStore = create<BotWorkPanelState>(() => ({
  selected: {},
  dialog: null,
}));

export function selectBotWorkDialog(dialog: BotWorkPanelState['dialog']): void {
  useBotWorkPanelStore.setState((state) =>
    state.dialog === dialog ? state : { dialog },
  );
}

export function selectBotWorkItem(botId: string, itemId: string | null): void {
  useBotWorkPanelStore.setState(({ selected }) =>
    (selected[botId] ?? null) === itemId
      ? {}
      : { selected: { ...selected, [botId]: itemId } },
  );
}
