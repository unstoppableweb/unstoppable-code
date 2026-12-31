'use client';

import { createContext, useContext } from 'react';

export interface RetainedSubagentChatActions {
  readonly onOpenSubagentChat?: (target: {
    readonly kind: 'managed';
    readonly id: string;
    readonly title: string;
  }) => void;
}

const NO_RETAINED_SUBAGENT_CHAT_ACTIONS: RetainedSubagentChatActions = {};

export const RetainedSubagentChatActionsContext =
  createContext<RetainedSubagentChatActions>(NO_RETAINED_SUBAGENT_CHAT_ACTIONS);
RetainedSubagentChatActionsContext.displayName =
  'RetainedSubagentChatActionsContext';

export function useRetainedSubagentChatActions(): RetainedSubagentChatActions {
  return useContext(RetainedSubagentChatActionsContext);
}
