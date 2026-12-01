import type { TerminalClient } from '@canopy/app-core';
import { usePanelLayoutStore } from '@canopy/ui-app/panel-layout-store';
import {
  useTerminalActivityStore,
  useTerminalStore,
} from '@canopy/app-state/terminal';
import { cloudTerminalScopeFor } from './terminal-panel-activation';

function collect(): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  for (const [key, layout] of Object.entries(
    usePanelLayoutStore.getState().layouts,
  )) {
    if (!cloudTerminalScopeFor(key).worktreeId.startsWith('cloud:')) continue;
    result.set(
      key,
      new Set(
        Object.values(layout.groups).flatMap((group) =>
          group.tabs.flatMap((tab) =>
            tab.kind === 'terminal' && tab.instance?.terminalId
              ? [tab.instance.terminalId]
              : [],
          ),
        ),
      ),
    );
  }
  return result;
}
/** Moves/collapse keep the session. Only removal from a surviving layout closes it. */
export function initTerminalPanelSync(client: TerminalClient): () => void {
  let previous = collect();
  let pending = false;
  let active = true;
  const unsubscribe = usePanelLayoutStore.subscribe(() => {
    if (pending) return;
    pending = true;
    queueMicrotask(() => {
      pending = false;
      if (!active) return;
      const current = collect();
      for (const [key, ids] of previous) {
        const next = current.get(key);
        if (!next) continue;
        for (const terminalId of ids) {
          if (next.has(terminalId)) continue;
          const { projectId, worktreeId } = cloudTerminalScopeFor(key);
          useTerminalActivityStore
            .getState()
            .markUserInitiatedClose(terminalId);
          // Supply the owning scope so inactive restored tabs can journal a
          // durable delete immediately, without waiting for history hydration.
          void client
            .command('terminal.kill', {
              terminalId,
              scope: { projectId, worktreeId },
            })
            .catch(() => undefined);
          useTerminalStore
            .getState()
            .removeTerminal(projectId, worktreeId, terminalId);
          // Never pull xterm into the server graph through the binding component.
          void import('@canopy/ui-app/terminal').then(({ disposeInstance }) =>
            disposeInstance(terminalId),
          );
        }
      }
      previous = current;
    });
  });
  return () => {
    active = false;
    unsubscribe();
  };
}
