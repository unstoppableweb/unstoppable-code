'use client';

import { useEffect } from 'react';
import { isTerminalTarget } from '../code/terminal/terminal-dom';
import { resolveFallbackFindTarget, runFindShortcut } from './find-shortcut';

export function useFindShortcut(): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      runFindShortcut(event, () =>
        isTerminalTarget(event.target)
          ? null
          : resolveFallbackFindTarget(event.view?.document ?? document, null),
      );
    };
    window.addEventListener('keydown', onKeyDown);
    return (): void => window.removeEventListener('keydown', onKeyDown);
  }, []);
}
