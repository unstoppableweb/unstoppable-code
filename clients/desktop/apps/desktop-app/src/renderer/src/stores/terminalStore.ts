import {
  addTerminalRemovedListener,
  purgeMatchingTerminalWorktrees,
} from '@canopy/app-state/terminal';
import { registerPairedTeardown } from '@/lib/paired-teardown';
import { useTerminalDrawerAttentionStore } from './terminalDrawerAttentionStore';
import './terminalActivityStore';
export {
  useTerminalStore,
  ensureTerminalWorktreeHydrated,
  formatGroupLabel,
  resolveTerminalRowLabel,
  selectBucket,
  type KnownTerminalSession,
  type WorktreeTerminalBucket,
} from '@canopy/app-state/terminal';
addTerminalRemovedListener(({ projectId, worktreeId, terminalId }): void => {
  useTerminalDrawerAttentionStore
    .getState()
    .remove(`${projectId}/${worktreeId}`, terminalId);
});
// A paired computer's terminals leave with its pairing (CAN-9407), so a
// re-pairing lists them afresh; each removal also clears its attention and
// activity.
registerPairedTeardown('shared terminal store', (drops) => {
  purgeMatchingTerminalWorktrees(drops);
});
