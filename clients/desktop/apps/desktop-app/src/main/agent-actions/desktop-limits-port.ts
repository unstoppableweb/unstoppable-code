import {
  AGENT_ACTION_LIMITS,
  createInMemoryAgentActionLimits,
  createInMemoryAgentActionReceipts,
  type AgentActionLimitsPort,
  type AgentActionReceiptStore,
} from '@canopy/agent-actions';
import type { CanopyInjectedToolRuntime } from '../canopy-tools/core';

export const DESKTOP_AGENT_ACTOR_KEY = 'local-desktop-user';

export const DESKTOP_AGENT_ACTION_LIMITS = {
  ...AGENT_ACTION_LIMITS,
  perParentTurn: Number.POSITIVE_INFINITY,
  perUserPerHour: Number.POSITIVE_INFINITY,
  maxDepth: Number.POSITIVE_INFINITY,
};

export const desktopAgentActionLimits: AgentActionLimitsPort =
  createInMemoryAgentActionLimits({ limits: DESKTOP_AGENT_ACTION_LIMITS });

export const desktopAgentActionReceipts: AgentActionReceiptStore<CanopyInjectedToolRuntime> =
  createInMemoryAgentActionReceipts({ maxEntries: 500 });
