export const PANEL_CONTENT_HOST_ATTRIBUTE = 'data-panel-content-host';

export const PANEL_CONTENT_ADOPTED_EVENT = 'canopy:panel-content-adopted';

export function moveNodeKeepingFocus(
  parent: Node,
  node: Node,
  before: Node | null = null,
): void {
  keepFocusWithin(node, (): void => {
    parent.insertBefore(node, before);
  });
}

export function keepFocusWithin<T>(scope: Node, change: () => T): T {
  const restore = captureFocusWithin(scope);
  const result = change();
  if (restore && !restore()) queueMicrotask((): void => void restore());
  return result;
}

function captureFocusWithin(scope: Node): (() => boolean) | null {
  const doc = scope.ownerDocument;
  const view = doc?.defaultView ?? null;
  const active = doc?.activeElement ?? null;
  if (
    doc === null ||
    view === null ||
    !(active instanceof view.HTMLElement || active instanceof HTMLElement) ||
    !scope.contains(active)
  ) {
    return null;
  }
  const focused = active;
  const selection = doc.getSelection();
  const anchorNode = selection?.anchorNode ?? null;
  const anchorOffset = selection?.anchorOffset ?? 0;
  const focusNode = selection?.focusNode ?? null;
  const focusOffset = selection?.focusOffset ?? 0;

  return (): boolean => {
    if (!focused.isConnected) return false;
    const current = doc.activeElement;
    if (current !== null && current !== doc.body) return true;
    focused.focus({ preventScroll: true });
    if (
      selection &&
      anchorNode?.isConnected === true &&
      focusNode?.isConnected === true &&
      focused.contains(anchorNode) &&
      focused.contains(focusNode)
    ) {
      try {
        selection.setBaseAndExtent(
          anchorNode,
          anchorOffset,
          focusNode,
          focusOffset,
        );
      } catch {}
    }
    return true;
  };
}
