import {
  acceleratorFromKeyboardEvent,
  type AcceleratorKeyboardEventLike,
  type ShortcutPlatform,
} from '@canopy/protocol/shortcuts';

export type ShortcutRecorderKey =
  | { readonly kind: 'pass' }
  | { readonly kind: 'cancel' }
  | { readonly kind: 'clear' }
  | { readonly kind: 'ignore' }
  | { readonly kind: 'record'; readonly accelerator: string };

export function interpretShortcutRecorderKey(
  event: AcceleratorKeyboardEventLike,
  platform: ShortcutPlatform,
): ShortcutRecorderKey {
  if (event.code === 'Tab' && !event.metaKey && !event.ctrlKey && !event.altKey)
    return { kind: 'pass' };
  const bare =
    !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
  if (bare && event.code === 'Escape') return { kind: 'cancel' };
  if (bare && (event.code === 'Backspace' || event.code === 'Delete'))
    return { kind: 'clear' };
  const accelerator = acceleratorFromKeyboardEvent(event, platform);
  return accelerator === null
    ? { kind: 'ignore' }
    : { kind: 'record', accelerator };
}
