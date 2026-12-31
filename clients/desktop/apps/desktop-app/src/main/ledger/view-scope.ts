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
      assistantMode:
        scope.projectId === APP_ADVISOR_PROJECT_ID ? 'app-advisor' : 'default',
    },
    { workspaceType: getWorkspaceType },
  );
}
