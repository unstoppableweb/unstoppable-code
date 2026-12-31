export interface FocusHandoffWindow {
  isDestroyed(): boolean;
  isFocused(): boolean;
  on(event: 'focus', listener: () => void): unknown;
  removeListener(event: 'focus', listener: () => void): unknown;
}

export interface FocusHandoffContents {
  focus(): void;
  isDestroyed?(): boolean;
}

const pendingHandoffs = new WeakMap<FocusHandoffWindow, () => void>();

export function handFocusWithoutActivating(
  window: FocusHandoffWindow,
  contents: FocusHandoffContents,
  stillWanted: () => boolean = () => true,
): void {
  if (window.isDestroyed() || contents.isDestroyed?.() === true) return;
  const previous = pendingHandoffs.get(window);
  if (previous) {
    window.removeListener('focus', previous);
    pendingHandoffs.delete(window);
  }
  if (window.isFocused()) {
    contents.focus();
    return;
  }
  const onFocus = (): void => {
    window.removeListener('focus', onFocus);
    if (pendingHandoffs.get(window) === onFocus) {
      pendingHandoffs.delete(window);
    }
    if (
      window.isDestroyed() ||
      contents.isDestroyed?.() === true ||
      !stillWanted()
    ) {
      return;
    }
    contents.focus();
  };
  pendingHandoffs.set(window, onFocus);
  window.on('focus', onFocus);
}
