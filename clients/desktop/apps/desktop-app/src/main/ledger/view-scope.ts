import type { LedgerContainer } from '@canopy/protocol/canopy-core';
import {
  isLedgerTaskViewScope,
  type LedgerViewScope,
} from '@canopy/protocol/ledger-view';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import { ledgerChatContainerFor } from '../canopy-tools/ledger-tools-runtime';
import { getWorkspaceType } from '../lib/workspace-registry';

export {
  ledgerTaskViewScopeForContainer,
  ledgerViewScopeForContainer,
} from '@canopy/core-runtime/node/ledger/view-scope';

/**
 * The Ledger container a work scope reads: a code worktree, or a Cowork or
 * App Advisor Work Entry, exactly as for the chats in it, or an owner's
 * global (workflow) Ledger. Null for a scope without a Ledger, such as an
 * app-managed chat surface or the legacy standalone-chat sentinel. A global
 * scope names one incarnation by its `ledgerId`, which callers check against
 * the stored scope before serving it.
 */
export function ledgerContainerForViewScope(
  scope: LedgerViewScope,
): LedgerContainer | null {
  if (!isLedgerTaskViewScope(scope)) {
    return { kind: 'global', owner: scope.owner };
  }
  return ledgerChatContainerFor(
    {
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      // Default Bot only: assistantMode is a singleton Ledger-view setting.
      assistantMode:
        scope.projectId === APP_ADVISOR_PROJECT_ID ? 'app-advisor' : 'default',
    },
    { workspaceType: getWorkspaceType },
  );
}
