import { create } from 'zustand';

/** How the Work panel was opened, for the panel-opened event. */
export type BotWorkPanelEntry = 'header' | 'chat_line' | 'check_in_card';

/**
 * A request from a Bot's chat (Open on a tracking line, the check-in card)
 * to show its Work panel. The Bot page takes it once it shows that Bot.
 */
export interface BotWorkPanelRequest {
  readonly botId: string;
  readonly itemId: string | null;
  readonly requestedAt: number;
}

/** A request the page hasn't taken by then is dropped (the open failed). */
export const BOT_WORK_PANEL_REQUEST_TTL_MS = 15_000;

interface BotWorkPanelState {
  /** The Bot page's Work panel shows beside it. */
  readonly open: boolean;
  /** The item shown in place of the list, or null for the list. */
  readonly selectedItemId: string | null;
  readonly request: BotWorkPanelRequest | null;
}

export const useBotWorkPanelStore = create<BotWorkPanelState>(() => ({
  open: false,
  selectedItemId: null,
  request: null,
}));

/** Opens the Work panel, on one item when given. */
export function openBotWorkPanel(itemId: string | null = null): void {
  useBotWorkPanelStore.setState({ open: true, selectedItemId: itemId });
}

export function closeBotWorkPanel(): void {
  useBotWorkPanelStore.setState({ open: false, selectedItemId: null });
}

export function selectBotWorkItem(itemId: string | null): void {
  useBotWorkPanelStore.setState({ selectedItemId: itemId });
}

export function requestBotWorkPanel(
  botId: string,
  itemId: string | null,
  now: number = Date.now(),
): void {
  useBotWorkPanelStore.setState({
    request: { botId, itemId, requestedAt: now },
  });
}

/**
 * Takes the pending request for the Bot the page shows: true when it was
 * this Bot's and still fresh, and the panel opened on it. Another Bot's
 * request stays for that Bot's page.
 */
export function takeBotWorkPanelRequest(
  botId: string,
  now: number = Date.now(),
): boolean {
  const { request } = useBotWorkPanelStore.getState();
  if (request === null) return false;
  if (now - request.requestedAt > BOT_WORK_PANEL_REQUEST_TTL_MS) {
    useBotWorkPanelStore.setState({ request: null });
    return false;
  }
  if (request.botId !== botId) return false;
  useBotWorkPanelStore.setState({
    request: null,
    open: true,
    selectedItemId: request.itemId,
  });
  return true;
}
