/**
 * The person's selection in the chat whose composer is `composer`, for a
 * Mod's `$.ui.selection`: only text that lies wholly in that chat's own
 * surface and outside the composer, whose draft a Mod reads another way.
 * `null` for none.
 */
export function readChatSelection(composer: HTMLElement | null): string | null {
  // The chat's own window (its transcript and composer), or the chat
  // surface in either desktop layout (a panel or the floating App Advisor);
  // a composer outside both falls back to its panel. The nearest one wins.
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
