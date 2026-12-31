'use client';

import { useEffect, useMemo, useRef } from 'react';
import type { ScriptAction } from '@canopy/protocol/script-actions';
import type { ShortcutPlatform } from '@canopy/protocol/shortcuts';
import {
  buildScriptActionShortcutBindings,
  matchScriptActionShortcut,
  reservedScriptActionChords,
  type ReservedScriptActionChord,
} from './script-action-shortcuts';

export interface UseScriptActionShortcutDispatcherOptions {
  readonly enabled: boolean;
  readonly actions: readonly ScriptAction[] | null | undefined;
  readonly platform: ShortcutPlatform;
  readonly reserved?: readonly ReservedScriptActionChord[];
  readonly onRun: (action: ScriptAction) => void;
  readonly target?: Pick<
    Window,
    'addEventListener' | 'removeEventListener'
  > | null;
}

export function useScriptActionShortcutDispatcher({
  enabled,
  actions,
  platform,
  reserved,
  onRun,
  target,
}: UseScriptActionShortcutDispatcherOptions): ReadonlyMap<
  string,
  ScriptAction
> {
  const reservedChords = useMemo(
    () => reservedScriptActionChords(platform, reserved),
    [platform, reserved],
  );
  const bindings = useMemo(
    () =>
      enabled && actions
        ? buildScriptActionShortcutBindings(actions, platform, reservedChords)
        : new Map<string, ScriptAction>(),
    [actions, enabled, platform, reservedChords],
  );
  const onRunRef = useRef(onRun);
  onRunRef.current = onRun;

  useEffect(() => {
    if (bindings.size === 0) return undefined;
    const listenTarget =
      target === undefined
        ? typeof window === 'undefined'
          ? null
          : window
        : target;
    if (listenTarget === null) return undefined;
    const handleKeyDown = (event: KeyboardEvent): void => {
      const action = matchScriptActionShortcut(event, bindings, platform);
      if (action === null) return;
      event.preventDefault();
      event.stopPropagation();
      onRunRef.current(action);
    };
    listenTarget.addEventListener('keydown', handleKeyDown);
    return (): void =>
      listenTarget.removeEventListener('keydown', handleKeyDown);
  }, [bindings, platform, target]);

  return bindings;
}
