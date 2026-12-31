'use client';

import { createContext, type ComponentType } from 'react';
import type { ChatWorkflowRunScope } from '@canopy/app-core';

export interface WorkflowAgentTranscriptViewProps {
  readonly scope: ChatWorkflowRunScope;
  readonly runId: string;
  readonly agentId: string;
  readonly resultPreview: string | undefined;
}

export const WorkflowAgentTranscriptViewContext =
  createContext<ComponentType<WorkflowAgentTranscriptViewProps> | null>(null);
