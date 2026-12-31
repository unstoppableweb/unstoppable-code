'use client';

import { createContext, useContext } from 'react';
import type { SubagentChatTarget } from '@canopy/ui-shared';

export interface SubagentChatActions {
  readonly onOpenSubagentChat?: (target: SubagentChatTarget) => void;
}

const NO_SUBAGENT_CHAT_ACTIONS: SubagentChatActions = {};

export const SubagentChatActionsContext = createContext<SubagentChatActions>(
  NO_SUBAGENT_CHAT_ACTIONS,
);
SubagentChatActionsContext.displayName = 'SubagentChatActionsContext';

export function useSubagentChatActions(): SubagentChatActions {
  return useContext(SubagentChatActionsContext);
}
