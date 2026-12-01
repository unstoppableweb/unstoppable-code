'use client';

import { createContext, useContext } from 'react';

/**
 * The retained Portal renderer is also used outside the Portal chat grid. Keep
 * this host action independent of `@canopy/ui-app/subagents` so those viewers
 * keep their existing bundle and behavior unless a Portal grid host provides
 * the action.
 */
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

/** Reads the nearest Portal grid's retained-renderer action, or none. */
export function useRetainedSubagentChatActions(): RetainedSubagentChatActions {
  return useContext(RetainedSubagentChatActionsContext);
}
