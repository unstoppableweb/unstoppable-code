export interface ScrollButtonVisibility {
  readonly set: (visible: boolean) => void;
  readonly get: () => boolean;
  readonly subscribe: (listener: () => void) => () => void;
}

export function createScrollButtonVisibility(): ScrollButtonVisibility {
  let visible = false;
  const listeners = new Set<() => void>();
  return {
    set: (next): void => {
      if (next === visible) return;
      visible = next;
      listeners.forEach((listener) => listener());
    },
    get: (): boolean => visible,
    subscribe: (listener): (() => void) => {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
  };
}
