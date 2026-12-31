export function bringMainWindowForward(
  ownerDocument: Document | null | undefined,
): void {
  if (ownerDocument == null || ownerDocument === document) return;
  window.focus();
}
