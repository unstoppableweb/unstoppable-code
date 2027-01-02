import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  CHAT_LEARNING_WORKER_LIMITS,
  createChatLearningWorkerRunner,
  type ChatLearningEvidenceOutcome,
  type ChatLearningPorts,
  type ChatLearningWorkerResult,
  type ChatLearningWorkerRunner,
} from '@canopy/core-runtime/node/memory/transcript-learning';

declare const __CHAT_LEARNING_WORKER__: string | undefined;

export type ChatEvidenceRepository = Pick<
  ChatStateV2Repository,
  'consumeTranscriptPreview' | 'ownsChatStorage'
>;

export function createDaemonChatEvidenceWorker(): ChatLearningWorkerRunner {
  return createChatLearningWorkerRunner(
    () => {
      if (typeof __CHAT_LEARNING_WORKER__ !== 'string')
        throw new Error('This build has no chat learning worker.');
      return __CHAT_LEARNING_WORKER__;
    },
    { source: 'code' },
  );
}

export async function readDaemonChatEvidence(
  repository: ChatEvidenceRepository,
  runWorker: ChatLearningWorkerRunner,
  input: Parameters<ChatLearningPorts['extractEvidence']>[0],
  signal: AbortSignal,
): Promise<ChatLearningEvidenceOutcome> {
  const { projectId, worktreeId, chatId, allowedUserMessageIds } = input;
  if (signal.aborted) return { status: 'unavailable' };
  let stop = (): void => undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    stop = (): void => reject(new Error('Chat learning stopped'));
    signal.addEventListener('abort', stop, { once: true });
  });
  try {
    const { evidence, prompt } = await Promise.race([
      repository.consumeTranscriptPreview<ChatLearningWorkerResult>(
        { projectId, worktreeId },
        chatId,
        () =>
          Promise.reject(
            new Error('Learning must not parse transcript rows on this thread'),
          ),
        () => !signal.aborted,
        undefined,
        (preview) =>
          preview.consumeCommittedInThread(
            (snapshot, previewSignal) =>
              runWorker(
                { kind: 'extract', snapshot, allowed: allowedUserMessageIds },
                AbortSignal.any([previewSignal, signal]),
              ),
            CHAT_LEARNING_WORKER_LIMITS,
          ),
      ),
      stopped,
    ]);
    return { status: 'ok', evidence, prompt };
  } catch (error) {
    return !signal.aborted &&
      error instanceof Error &&
      error.message === `Unknown chat: ${chatId}`
      ? { status: 'unknown_chat' }
      : { status: 'unavailable' };
  } finally {
    signal.removeEventListener('abort', stop);
  }
}
