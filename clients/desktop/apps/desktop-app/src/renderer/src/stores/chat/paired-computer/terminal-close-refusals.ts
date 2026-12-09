import { create } from 'zustand';
import {
  addTerminalRemovedListener,
  requireTerminalClient,
} from '@canopy/app-state/terminal';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { registerPairedTeardown } from '@/lib/paired-teardown';

/**
 * Paired terminals, by qualified id, whose last close that computer refused
 * or never answered, so their pane says why (CAN-9478). Each leaves on a
 * close that goes through, when its terminal is removed, or with paired
 * teardown.
 */
export const usePairedTerminalCloseRefusals = create<{
  readonly refused: ReadonlySet<string>;
}>(() => ({ refused: new Set<string>() }));

/**
 * Closes still waiting for an answer. One whose computer's pairing is torn
 * down meanwhile goes stale and records nothing.
 */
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

/**
 * Starts a paired terminal's close before anything it waits on, so a teardown
 * meanwhile leaves no refusal. `send` closes it on its computer: false when
 * that computer refused or never answered, which is recorded and kept for the
 * pane. `cancel` drops a close that won't be sent.
 */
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
