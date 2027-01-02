import { runChatLearningWorkerThread } from '@canopy/core-runtime/node/memory/transcript-learning/worker';
import { redactMemoryContent } from '@canopy/memory-store/redaction';

runChatLearningWorkerThread(redactMemoryContent);
