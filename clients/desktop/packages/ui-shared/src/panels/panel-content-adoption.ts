/**
 * Content-adoption contract between panel group hosts and panel content.
 *
 * Panel content renders into a stable host element that group hosts adopt
 * with `appendChild`. Moving a node resets the scroll offsets of everything
 * inside it, and the browser reports the reset as an ordinary scroll event.
 * After every move, the adopting host dispatches
 * {@link PANEL_CONTENT_ADOPTED_EVENT} on the host element so content that
 * owns its scroll position can reapply it before the next paint.
 */
export const PANEL_CONTENT_HOST_ATTRIBUTE = 'data-panel-content-host';

export const PANEL_CONTENT_ADOPTED_EVENT = 'canopy:panel-content-adopted';

/**
 * Moves `node` under `parent` (before `before`, or last) and keeps keyboard
 * focus where it was when the focused element is inside `node`
 * ({@link keepFocusWithin}).
 */
export function moveNodeKeepingFocus(
  parent: Node,
  node: Node,
  before: Node | null = null,
): void {
  keepFocusWithin(node, (): void => {
    parent.insertBefore(node, before);
  });
}

/**
 * Runs `change`, which may move DOM under `scope`, and puts keyboard focus
 * and the text selection back where they were when the focused element was
 * inside `scope`.
 *
 * Moving a node removes it from the document first, and removing the focused
 * element blurs it: someone typing in a chat whose panel a split or an
 * adoption moves would lose every key until they clicked back in. A split can
 * also park the node in a container that joins the document later in the same
 * task; focus then goes back once it has, before the next input event. Focus
 * that something else took meanwhile stays there.
 */
export function keepFocusWithin<T>(scope: Node, change: () => T): T {
  const restore = captureFocusWithin(scope);
  const result = change();
  if (restore && !restore()) queueMicrotask((): void => void restore());
  return result;
}

/**
 * Records the focused element and selection inside `scope`. The returned
 * function restores them and reports false while the element is still
 * outside the document.
 */
function captureFocusWithin(scope: Node): (() => boolean) | null {
  const doc = scope.ownerDocument;
  const view = doc?.defaultView ?? null;
  const active = doc?.activeElement ?? null;
  // Panel content is created in the opener window and keeps its prototypes
  // after moving into a popped-out window, so either window's constructor
  // can be the element's.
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
      } catch {
        // An offset past a node that changed meanwhile: the focus is back,
        // with the caret wherever focusing put it.
      }
    }
    return true;
  };
}
