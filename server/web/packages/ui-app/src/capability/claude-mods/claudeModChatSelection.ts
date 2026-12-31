export function readChatSelection(composer: HTMLElement | null): string | null {
  const surface = composer?.closest(
    '[data-chat-window], [data-chat-surface], [data-panel-id]',
  );
  const selection = composer?.ownerDocument.getSelection();
  const anchor = selection?.anchorNode;
  const focus = selection?.focusNode;
  if (
    !composer ||
    !surface ||
    !selection ||
    selection.isCollapsed ||
    !anchor ||
    !focus ||
    !surface.contains(anchor) ||
    !surface.contains(focus) ||
    composer.contains(anchor) ||
    composer.contains(focus)
  ) {
    return null;
  }
  const text = selection.toString();
  return text === '' ? null : text;
}
