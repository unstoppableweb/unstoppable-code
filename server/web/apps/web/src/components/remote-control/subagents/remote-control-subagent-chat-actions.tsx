'use client';

import { useCallback, useMemo, type JSX, type ReactNode } from 'react';
import {
  SubagentChatActionsContext,
  type SubagentChatActions,
} from '@canopy/ui-app/subagents';
import type { SubagentChatTarget } from '@canopy/ui-shared';
import { openRemoteControlSubagentChatPanel } from '../panels/subagent-panel-open';
import {
  RetainedSubagentChatActionsContext,
  type RetainedSubagentChatActions,
} from '../chat/retained-subagent-chat-actions';

export interface RemoteControlSubagentChatActionsProviderProps {
  readonly worktreeKey: string;
  readonly rootChatId: string;
  readonly children: ReactNode;
}

/** Supplies the same Open chat action to both Portal transcript renderers. */
export function RemoteControlSubagentChatActionsProvider({
  worktreeKey,
  rootChatId,
  children,
}: RemoteControlSubagentChatActionsProviderProps): JSX.Element {
  const onOpenSubagentChat = useCallback(
    (target: SubagentChatTarget): void => {
      openRemoteControlSubagentChatPanel(worktreeKey, {
        rootChatId,
        subagentId: target.id,
        subagentKind: target.kind,
        title: target.title,
      });
    },
    [rootChatId, worktreeKey],
  );
  const sharedActions = useMemo<SubagentChatActions>(
    () => ({ onOpenSubagentChat }),
    [onOpenSubagentChat],
  );
  const retainedActions = useMemo<RetainedSubagentChatActions>(
    () => ({ onOpenSubagentChat }),
    [onOpenSubagentChat],
  );

  return (
    <SubagentChatActionsContext.Provider value={sharedActions}>
      <RetainedSubagentChatActionsContext.Provider value={retainedActions}>
        {children}
      </RetainedSubagentChatActionsContext.Provider>
    </SubagentChatActionsContext.Provider>
  );
}
