'use client';

import type { AgentExecutionHarness } from '@canopy/protocol/models';

/**
 * A one-shot request to move the New Task draft onto a model, from outside
 * the composer: the first-visit card after a key or gateway connects
 * (CAN-7502 decision 8), or a held send's "Continue with" a source just
 * connected. The New Task view applies it once and clears it.
 */
export interface NewTaskModelRequest {
  readonly modelId: string;
  readonly harness: AgentExecutionHarness | undefined;
  /**
   * Send the draft once the model is applied: a held send whose person chose
   * "Continue with" a source they just connected. The send meets the funding
   * gate again, on the new model.
   */
  readonly send?: boolean;
}

let current: NewTaskModelRequest | null = null;
let listener: ((request: NewTaskModelRequest) => void) | null = null;

/** Ask the New Task view to apply `request`, now or once it mounts. */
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

/**
 * The New Task view's one subscription: it receives each request once,
 * including one made before it mounted.
 */
export function subscribeNewTaskModelRequests(
  apply: (request: NewTaskModelRequest) => void,
): () => void {
  listener = apply;
  deliver();
  return (): void => {
    if (listener === apply) listener = null;
  };
}
