import { createContext, useContext, useMemo } from 'react';
import type { SubagentChatTarget } from '@canopy/ui-shared';
import {
  openSubagentChatPanel,
  openSubagentsPanel,
} from '@/lib/panels/subagent-panel-open';
import { subagentScopeKey, type SubagentHostScope } from './subagent-scope';

export interface SubagentEntryActions {
  readonly rootChatId: string;
  readonly openSubagentChat: (target: SubagentChatTarget) => void;
  readonly viewTree: () => void;
}

export const SubagentEntryActionsContext =
  createContext<SubagentEntryActions | null>(null);
SubagentEntryActionsContext.displayName = 'SubagentEntryActionsContext';

export function useSubagentEntryActions(): SubagentEntryActions | null {
  return useContext(SubagentEntryActionsContext);
}

export function useSubagentOpenChatCallback(
  kind: SubagentChatTarget['kind'],
  id: string | undefined,
  title: string,
): (() => void) | undefined {
  const actions = useSubagentEntryActions();
  return useMemo(() => {
    if (!actions || id === undefined || id.length === 0) return undefined;
    return (): void => actions.openSubagentChat({ kind, id, title });
  }, [actions, id, kind, title]);
}

export function createSubagentEntryActions(
  scope: SubagentHostScope,
  rootChatId: string,
): SubagentEntryActions {
  return {
    rootChatId,
    openSubagentChat: (target: SubagentChatTarget): void => {
      void openSubagentChatPanel(scope, {
        rootChatId,
        subagentId: target.id,
        subagentKind: target.kind,
        title: target.title,
      });
    },
    viewTree: (): void => {
      void import('@canopy/ui-app/subagents')
        .then(({ useSubagentViewStateStore }): void => {
          useSubagentViewStateStore
            .getState()
            .setSelectedRoot(subagentScopeKey(scope), rootChatId);
        })
        .catch((): void => undefined)
        .finally((): void => {
          void openSubagentsPanel(scope);
        });
    },
  };
}

export function useSubagentEntryActionsValue(
  scope: SubagentHostScope | null,
  rootChatId: string,
  enabled: boolean,
): SubagentEntryActions | null {
  const projectId = scope?.projectId;
  const worktreeId = scope?.worktreeId;
  return useMemo(
    () =>
      enabled && projectId !== undefined && worktreeId !== undefined
        ? createSubagentEntryActions({ projectId, worktreeId }, rootChatId)
        : null,
    [enabled, projectId, rootChatId, worktreeId],
  );
}
