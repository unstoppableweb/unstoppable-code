import { isMacPlatform } from './shortcut-platform';

export interface SelectionGestureInputs {
  readonly selectable: boolean;
  readonly active: boolean;
}

export type SelectionClickIntent =
  | 'toggle'
  | 'range'
  | 'open'
  | 'open-and-clear';

export type SelectionKeyIntent =
  | 'toggle'
  | 'select-all'
  | 'clear'
  | 'extend-up'
  | 'extend-down'
  | null;

export interface ModifierKeys {
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
}

function commandKey(event: ModifierKeys, isMac: boolean): boolean {
  return isMac ? event.metaKey : event.ctrlKey;
}

export function resolveSelectionClick(
  event: ModifierKeys,
  inputs: SelectionGestureInputs,
  isMac: boolean = isMacPlatform(),
): SelectionClickIntent {
  const command = commandKey(event, isMac);
  if (inputs.selectable) {
    if (event.shiftKey) return 'range';
    if (command) return 'toggle';
  }
  if (command || event.shiftKey) return 'open';
  return inputs.active ? 'open-and-clear' : 'open';
}

export function resolveSelectionKey(
  event: ModifierKeys & { readonly key: string },
  inputs: SelectionGestureInputs & { readonly escapeClears: boolean },
  isMac: boolean = isMacPlatform(),
): SelectionKeyIntent {
  const command = commandKey(event, isMac);
  if (
    (event.key === 'x' || event.key === 'X') &&
    !command &&
    !event.altKey &&
    inputs.selectable
  ) {
    return 'toggle';
  }
  if (
    (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
    event.shiftKey &&
    !command &&
    !event.altKey &&
    inputs.selectable
  ) {
    return event.key === 'ArrowUp' ? 'extend-up' : 'extend-down';
  }
  if ((event.key === 'a' || event.key === 'A') && command && !event.altKey) {
    return 'select-all';
  }
  if (event.key === 'Escape' && inputs.active && inputs.escapeClears) {
    return 'clear';
  }
  return null;
}

export function shiftMouseDownSuppressesTextSelection(
  event: { readonly shiftKey: boolean },
  selectable: boolean,
): boolean {
  return event.shiftKey && selectable;
}

export function focusSelectionRow(
  from: HTMLElement,
  attribute: string,
  key: string,
): void {
  const row = from.ownerDocument.querySelector<HTMLElement>(
    `[${attribute}="${CSS.escape(key)}"]`,
  );
  row?.focus();
}
