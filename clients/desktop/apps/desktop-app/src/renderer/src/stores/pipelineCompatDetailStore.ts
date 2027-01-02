import { create } from 'zustand';
import type { PipelineExecutionDetailTarget } from '@/components/activity/details/pipelineDetailTypes';

export interface PipelineCompatDetailRequest {
  readonly executionId: string;
  readonly target?: PipelineExecutionDetailTarget;
  readonly nonce: number;
}

export interface PipelineCompatDetailState {
  request: PipelineCompatDetailRequest | null;
}

export const usePipelineCompatDetailStore = create<PipelineCompatDetailState>(
  () => ({ request: null }),
);

let nextNonce = 0;

export function openPipelineCompatDetail(
  executionId: string,
  target?: PipelineExecutionDetailTarget,
): void {
  nextNonce += 1;
  usePipelineCompatDetailStore.setState({
    request: {
      executionId,
      ...(target !== undefined ? { target } : {}),
      nonce: nextNonce,
    },
  });
}

export function closePipelineCompatDetail(): void {
  if (usePipelineCompatDetailStore.getState().request === null) return;
  usePipelineCompatDetailStore.setState({ request: null });
}
