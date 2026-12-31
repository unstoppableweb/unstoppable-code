import { create } from 'zustand';

interface BotWorkPanelState {
  readonly selected: Readonly<Record<string, string | null>>;
}

export const useBotWorkPanelStore = create<BotWorkPanelState>(() => ({
  selected: {},
}));

export function selectBotWorkItem(botId: string, itemId: string | null): void {
  useBotWorkPanelStore.setState(({ selected }) =>
    (selected[botId] ?? null) === itemId
      ? {}
      : { selected: { ...selected, [botId]: itemId } },
  );
}
