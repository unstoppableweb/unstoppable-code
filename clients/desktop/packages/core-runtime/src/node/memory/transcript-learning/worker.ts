import { parentPort, workerData } from 'node:worker_threads';
import { z } from 'zod';
import { readPinnedCommittedTranscript } from '../../chat/storage/chat-transcript-log';
import { collectChatEvidence } from './evidence';
import {
  ChatLearningWorkerRequestSchema,
  type ChatLearningWorkerResult,
} from './protocol';

const envelope = z.object({
  request: ChatLearningWorkerRequestSchema,
  deadline: z.number().finite(),
});

async function readEvidence(
  redact: (text: string) => string,
): Promise<ChatLearningWorkerResult> {
  const { request, deadline } = envelope.parse(workerData);
  const current = (): boolean => Date.now() < deadline;
  if (!current()) throw new Error('Chat learning deadline exceeded');
  const evidence = await collectChatEvidence(
    readPinnedCommittedTranscript(request.snapshot, deadline),
    new Set(request.allowed),
    current,
    redact,
  );
  return { kind: 'evidence', evidence, prompt: JSON.stringify(evidence) };
}

export function runChatLearningWorkerThread(
  redact: (text: string) => string,
): void {
  void readEvidence(redact)
    .then(
      (result) => parentPort?.postMessage(result),
      () => {
        parentPort?.postMessage({ error: 'Chat learning worker failed' });
      },
    )
    .finally(() => parentPort?.close());
}
