'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';
import type {
  PipelineRunExecutionState,
  PipelineRunSummary,
} from '../activity/pipeline/PipelineRunRows';
import type {
  PipelineRunReceiptActions,
  PipelineRunReceiptPending,
} from './PipelineRunReceiptCard';

export interface PipelineRunReceiptHost {
  readonly summaries: readonly PipelineRunSummary[];
  readonly statesById: Readonly<
    Record<string, PipelineRunExecutionState | undefined>
  >;
  readonly actions: PipelineRunReceiptActions;
  readonly pending?: PipelineRunReceiptPending;
}

const PipelineRunReceiptHostContext =
  createContext<PipelineRunReceiptHost | null>(null);

export function PipelineRunReceiptHostProvider({
  host,
  children,
}: {
  host: PipelineRunReceiptHost;
  children: ReactNode;
}): JSX.Element {
  return (
    <PipelineRunReceiptHostContext.Provider value={host}>
      {children}
    </PipelineRunReceiptHostContext.Provider>
  );
}

export function usePipelineRunReceiptHost(): PipelineRunReceiptHost | null {
  return useContext(PipelineRunReceiptHostContext);
}
