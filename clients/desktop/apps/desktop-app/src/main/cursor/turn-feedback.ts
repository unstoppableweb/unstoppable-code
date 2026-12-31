import { randomUUID } from 'node:crypto';
import type { AgentHostResultOf } from '@canopy/core-runtime/node/agent/host-requests';
import type { WorkerAgentCursorFeedback } from '@canopy/protocol/canopy-core';
import { getRawCursorModelId } from '@canopy/execution-engine/lib/cursor-models';
import { initCursorModels } from '@canopy/execution-engine/model-catalog';
import { broadcastModelRegistryUpdated } from '../models/model-registry';
import {
  getCursorAccountGeneration,
  forgetCachedCursorAccount,
  getManagedCursorRuntime,
} from './connection';
import {
  beginCursorSignInObservation,
  settleCursorSignIn,
  peekCursorSignInRequired,
} from './sign-in-state';
import { cursorDataPolicyMessage } from './model-data-policy';

const epoch = randomUUID();

export async function cursorLoginRefused(
  accountGeneration: number,
  signInObservation: number | undefined,
): Promise<void> {
  if (accountGeneration !== getCursorAccountGeneration()) return;
  const { invalidateCursorModels } = await import('./models');
  if (accountGeneration !== getCursorAccountGeneration()) return;
  if (signInObservation !== undefined)
    settleCursorSignIn(signInObservation, true);
  if (
    accountGeneration !== getCursorAccountGeneration() ||
    !peekCursorSignInRequired()
  )
    return;
  forgetCachedCursorAccount(false);
  const draining = invalidateCursorModels({ loginRefused: true });
  initCursorModels([]);
  broadcastModelRegistryUpdated();
  await draining;
}

export async function answerCursorFeedback(
  feedback: WorkerAgentCursorFeedback,
  signal: AbortSignal,
): Promise<AgentHostResultOf<'owner.cursor.feedback'>> {
  const status = 'cursor.feedback' as const;
  switch (feedback.action) {
    case 'observe':
      return {
        status,
        observation: {
          epoch,
          generation: getCursorAccountGeneration(),
          sequence: beginCursorSignInObservation(),
        },
      };
    case 'refused':
      if (feedback.observation.epoch === epoch)
        await cursorLoginRefused(
          feedback.observation.generation,
          feedback.observation.sequence,
        );
      return { status };
    case 'config': {
      const raw = getRawCursorModelId(feedback.model);
      if (raw === undefined) return { status };
      const { env } = await getManagedCursorRuntime(signal);
      const message = await cursorDataPolicyMessage(raw, env, signal);
      return { status, message };
    }
  }
}
