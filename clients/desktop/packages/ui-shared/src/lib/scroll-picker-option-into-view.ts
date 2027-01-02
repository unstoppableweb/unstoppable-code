'use client';

import { useCallback, useRef } from 'react';

export type PickerOptionKeyAttribute = 'data-option-key' | 'data-option-id';

export function scrollPickerOptionIntoView(
  listRoot: HTMLElement | null,
  optionKey: string,
  keyAttribute: PickerOptionKeyAttribute = 'data-option-key',
): void {
  if (!listRoot || optionKey.length === 0) return;
  const dataProperty =
    keyAttribute === 'data-option-key' ? 'optionKey' : 'optionId';
  for (const node of listRoot.querySelectorAll<HTMLElement>(
    `[${keyAttribute}]`,
  )) {
    if (node.dataset[dataProperty] === optionKey) {
      node.scrollIntoView?.({ block: 'nearest' });
      return;
    }
  }
}

export function usePickerActiveScrollIntent(): {
  markActiveOptionScrollIntent: (targetKey?: string) => void;
  clearActiveOptionScrollIntent: () => void;
  consumeActiveOptionScrollIntent: (activeKey?: string) => boolean;
} {
  const scrollIntentRef = useRef<{ targetKey: string | null } | null>(null);
  const markActiveOptionScrollIntent = useCallback(
    (targetKey?: string): void => {
      scrollIntentRef.current = { targetKey: targetKey ?? null };
    },
    [],
  );
  const clearActiveOptionScrollIntent = useCallback((): void => {
    scrollIntentRef.current = null;
  }, []);
  const consumeActiveOptionScrollIntent = useCallback(
    (activeKey?: string): boolean => {
      const intent = scrollIntentRef.current;
      if (!intent) return false;
      if (intent.targetKey !== null && intent.targetKey !== activeKey) {
        return false;
      }
      scrollIntentRef.current = null;
      return true;
    },
    [],
  );
  return {
    markActiveOptionScrollIntent,
    clearActiveOptionScrollIntent,
    consumeActiveOptionScrollIntent,
  };
}
