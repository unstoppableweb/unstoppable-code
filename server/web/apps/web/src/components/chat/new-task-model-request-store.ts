'use client';

import type { AgentExecutionHarness } from '@canopy/protocol/models';

export interface NewTaskModelRequest {
  readonly modelId: string;
  readonly harness: AgentExecutionHarness | undefined;
  readonly send?: boolean;
}

let current: NewTaskModelRequest | null = null;
let listener: ((request: NewTaskModelRequest) => void) | null = null;

export function requestNewTaskModel(request: NewTaskModelRequest): void {
  current = request;
  deliver();
}

function deliver(): void {
  const request = current;
  if (request === null || listener === null) return;
  current = null;
  listener(request);
}

export function subscribeNewTaskModelRequests(
  apply: (request: NewTaskModelRequest) => void,
): () => void {
  listener = apply;
  deliver();
  return (): void => {
    if (listener === apply) listener = null;
  };
}
