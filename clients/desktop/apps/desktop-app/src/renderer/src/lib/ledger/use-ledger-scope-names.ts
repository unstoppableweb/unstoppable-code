import { useCallback, useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { LedgerScopeNames } from '@canopy/ui-app/ledger';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  isLedgerTaskViewScope,
  type LedgerViewScope,
} from '@canopy/protocol/ledger-view';
import { useBotIdentityDirectory } from '@canopy/ui-shared/components';
import {
  describeLedgerScope,
  type LedgerFeedScopeSources,
} from '@/lib/ledger/ledger-feed-scopes';
import { useArchivedWorktreeNameSources } from '@/lib/worktreeNameForId';
import { useProjectsStore } from '@/stores/projectsStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';

export interface LedgerScopeNaming {
  readonly sources: LedgerFeedScopeSources;
  readonly describeScope: (scope: LedgerViewScope) => string | null;
  readonly scopeNames: (scope: LedgerViewScope) => LedgerScopeNames | null;
}

export function useLedgerScopeNames(): LedgerScopeNaming {
  const projects = useProjectsStore((state) => state.projects);
  const organizations = useWorkspaceContextStore(
    (state) => state.state.organizations,
  );
  const { workEntries, activeChatProjectId, sidebarEntriesByProject } =
    useStandaloneChatStore(
      useShallow((state) => ({
        workEntries: state.workEntries,
        activeChatProjectId: state.activeChatProjectId,
        sidebarEntriesByProject: state.sidebarEntriesByProject,
      })),
    );
  const archivedWorktrees = useArchivedWorktreeNameSources();
  const botDirectory = useBotIdentityDirectory();
  const sources = useMemo(
    (): LedgerFeedScopeSources => ({
      projects,
      coworkEntries: {
        ...sidebarEntriesByProject,
        [activeChatProjectId]: workEntries,
      },
      organizations,
      archivedWorktrees,
      botName: (botId) => botDirectory?.get(botId)?.name,
    }),
    [
      projects,
      sidebarEntriesByProject,
      activeChatProjectId,
      workEntries,
      organizations,
      archivedWorktrees,
      botDirectory,
    ],
  );
  const describeScope = useCallback(
    (scope: LedgerViewScope): string | null =>
      describeLedgerScope(scope, sources),
    [sources],
  );
  const scopeNames = useCallback(
    (scope: LedgerViewScope): LedgerScopeNames | null => {
      const name = describeLedgerScope(scope, sources);
      if (name === null) return null;
      const separator =
        isLedgerTaskViewScope(scope) && isBotProjectId(scope.projectId)
          ? -1
          : name.lastIndexOf(' · ');
      return separator === -1
        ? { projectName: name, taskName: null }
        : {
            projectName: name.slice(0, separator),
            taskName: name.slice(separator + 3),
          };
    },
    [sources],
  );
  return { sources, describeScope, scopeNames };
}
