import { isNativeHistoryReplayPrompt } from '@canopy/core-runtime/node/agent/native-history-replay';
import type { AgentSessionOptions } from '@canopy/core-runtime/node/agent/session';
import type { WorkerAgentTurnLaunch } from '@canopy/protocol/canopy-core';

export const UNSAVED_PROVIDER_SESSION: NonNullable<
  AgentSessionOptions['nativeHistory']
> = {
  persist: false,
  recoverHistory: () => Promise.resolve(''),
  forgetNativeConversation: () => Promise.resolve(),
};

export function withoutHistoryReplay(
  prompt: WorkerAgentTurnLaunch['prompt'],
): WorkerAgentTurnLaunch['prompt'] {
  const last = prompt.blocks.length - 1;
  return {
    ...prompt,
    blocks: prompt.blocks.filter(
      (block, index) =>
        index === last ||
        block.type !== 'text' ||
        !isNativeHistoryReplayPrompt(block.text),
    ),
  };
}
