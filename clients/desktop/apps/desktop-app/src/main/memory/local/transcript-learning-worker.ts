import { parentPort, workerData } from 'node:worker_threads';
import { z } from 'zod';
import { collectChatEvidence } from '@canopy/core-runtime/node/memory/transcript-learning/evidence';
import {
  ChatLearningWorkerRequestSchema,
  type ChatLearningWorkerResult,
} from '@canopy/core-runtime/node/memory/transcript-learning/protocol';
import { redactMemoryContent } from '@canopy/memory-consolidation/redaction';
import { readPinnedCommittedTranscript } from '../../lib/chat-transcript-log';

const envelope = z.object({
  request: ChatLearningWorkerRequestSchema,
  deadline: z.number().finite(),
});
async function run(): Promise<ChatLearningWorkerResult> {
  const { request, deadline } = envelope.parse(workerData);
  const current = (): boolean => Date.now() < deadline;
  if (!current()) throw new Error('Chat learning deadline exceeded');
  const evidence = await collectChatEvidence(
    readPinnedCommittedTranscript(request.snapshot, deadline),
    new Set(request.allowed),
    current,
    redactMemoryContent,
  );
  return { kind: 'evidence', evidence, prompt: JSON.stringify(evidence) };
}
void run()
  .then(
    (result) => parentPort?.postMessage(result),
    () => {
      parentPort?.postMessage({ error: 'Chat learning worker failed' });
    },
  )
  .finally(() => parentPort?.close());
