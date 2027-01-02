import { create } from 'zustand';
import {
  addTerminalRemovedListener,
  requireTerminalClient,
} from '@canopy/app-state/terminal';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { registerPairedTeardown } from '@/lib/paired-teardown';

export const usePairedTerminalCloseRefusals = create<{
  readonly refused: ReadonlySet<string>;
}>(() => ({ refused: new Set<string>() }));

const closing = new Set<{ readonly terminalId: string; stale: boolean }>();

function mark(terminalId: string, refused: boolean): void {
  usePairedTerminalCloseRefusals.setState((state) => {
    if (state.refused.has(terminalId) === refused) return state;
    const next = new Set(state.refused);
    if (refused) next.add(terminalId);
    else next.delete(terminalId);
    return { refused: next };
  });
}

export function startPairedTerminalClose(terminalId: string): {
  send(scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }): Promise<boolean>;
  cancel(): void;
} {
  const close = { terminalId, stale: false };
  closing.add(close);
  return {
    cancel: () => {
      closing.delete(close);
    },
    send: async (scope) => {
      try {
        await requireTerminalClient().command('terminal.kill', {
          terminalId,
          scope,
        });
      } catch (error: unknown) {
        reportClientAppError(error);
        if (!close.stale) mark(terminalId, true);
        return false;
      } finally {
        closing.delete(close);
      }
      mark(terminalId, false);
      return true;
    },
  };
}

addTerminalRemovedListener(({ terminalId }) => mark(terminalId, false));

registerPairedTeardown('paired terminal close refusals', (drops) => {
  for (const close of closing) if (drops(close.terminalId)) close.stale = true;
  for (const terminalId of usePairedTerminalCloseRefusals.getState().refused)
    if (drops(terminalId)) mark(terminalId, false);
});
