import {
  isShortcutEvent,
  isTerminalTarget,
  type ShortcutEventLike,
} from '@/lib/keyboardShortcuts';
import {
  resolveFallbackFindTarget,
  runFindShortcut,
  type FindShortcutEvent,
} from '@/lib/find/findShortcut';
import {
  runNewTabShortcut,
  type RunNewTabShortcutParams,
} from '@/lib/newTabShortcut';

export interface AuxPanelNewTabKeyEvent extends ShortcutEventLike {
  preventDefault: () => void;
  target: EventTarget | null;
}

export interface HandleAuxPanelNewTabShortcutParams extends Omit<
  RunNewTabShortcutParams,
  'target'
> {
  event: AuxPanelNewTabKeyEvent;
}

export function handleAuxPanelNewTabShortcut({
  event,
  ...shortcutParams
}: HandleAuxPanelNewTabShortcutParams): boolean {
  if (event.ctrlKey && !event.metaKey && isTerminalTarget(event.target)) {
    return false;
  }
  if (!isShortcutEvent(event, 't')) {
    return false;
  }

  event.preventDefault();
  runNewTabShortcut({
    ...shortcutParams,
    target: event.target,
  });
  return true;
}

export interface HandleAuxPanelFindShortcutParams {
  event: FindShortcutEvent;
  childDocument: Document;
  readActiveGroupId: () => string | null;
}

export function handleAuxPanelFindShortcut({
  event,
  childDocument,
  readActiveGroupId,
}: HandleAuxPanelFindShortcutParams): boolean {
  if (isTerminalTarget(event.target)) {
    if (isShortcutEvent(event, 'f')) return runFindShortcut(event, () => null);
    if (event.ctrlKey && !event.metaKey) return false;
  }
  return runFindShortcut(event, () =>
    resolveFallbackFindTarget(childDocument, readActiveGroupId()),
  );
}
