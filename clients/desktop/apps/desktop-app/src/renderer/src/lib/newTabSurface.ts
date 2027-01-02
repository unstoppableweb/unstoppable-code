import {
  isBrowserSurfaceTarget,
  isTerminalTarget,
} from '@/lib/keyboardShortcuts';

export type NewTabSurfaceKind = 'chat' | 'terminal' | 'browser';

export interface NewTabSurfaceContext {
  target: EventTarget | null;
  activePanelKind: string | null;
}

export function resolveNewTabSurface(
  context: NewTabSurfaceContext,
): NewTabSurfaceKind {
  if (isTerminalTarget(context.target)) {
    return 'terminal';
  }
  if (isBrowserSurfaceTarget(context.target)) {
    return 'browser';
  }
  if (context.activePanelKind === 'terminal') {
    return 'terminal';
  }
  if (context.activePanelKind === 'browser') {
    return 'browser';
  }
  return 'chat';
}
