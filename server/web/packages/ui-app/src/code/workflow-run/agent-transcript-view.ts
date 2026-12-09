'use client';

import { createContext, type ComponentType } from 'react';
import type { ChatWorkflowRunScope } from '@canopy/app-core';

/** What a host's workflow agent transcript view is given (CAN-9286). */
export interface WorkflowAgentTranscriptViewProps {
  readonly scope: ChatWorkflowRunScope;
  readonly runId: string;
  readonly agentId: string;
  /** What the agent's card shows when there is no transcript to show. */
  readonly resultPreview: string | undefined;
}

/**
 * The host's view of a run agent's transcript in a chat's workflow card. A
 * host that reads agents from another computer provides one; without it, an
 * agent's card shows its result preview.
 */
export const WorkflowAgentTranscriptViewContext =
  createContext<ComponentType<WorkflowAgentTranscriptViewProps> | null>(null);
