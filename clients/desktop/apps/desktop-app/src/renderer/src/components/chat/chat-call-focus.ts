export const CHAT_TURN_FOCUS_HIGHLIGHT_MS = 2400;

export function ringChatCallFocus(element: HTMLElement): () => void {
  element.dataset.chatCallFocus = 'true';
  const timer = window.setTimeout((): void => {
    delete element.dataset.chatCallFocus;
  }, CHAT_TURN_FOCUS_HIGHLIGHT_MS);
  return (): void => {
    window.clearTimeout(timer);
    delete element.dataset.chatCallFocus;
  };
}
