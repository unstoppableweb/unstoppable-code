import type { PipelineSenderSource } from './sender-context';

export function isAutomationRunSource(source: PipelineSenderSource): boolean {
  return source.kind === 'automation' || source.automation !== undefined;
}

export { isAutomationRunInput } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
