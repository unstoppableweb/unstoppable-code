import { TrackedPlanImplementationSchema } from '@canopy/protocol/remote-control/shell';
import type { PersistedChatTab } from '@canopy/agent-transcript/chat-state/types';
import { isRecord } from '../../type-guards';
import { isPersistedChatMessage } from './persisted-chat-message-validation';

export function isPersistedChatTab(value: unknown): value is PersistedChatTab {
  if (!isRecord(value)) {
    return false;
  }

  const id = value.id;
  const title = value.title;
  const messages = value.messages;
  const createdAt = value.createdAt;

  return (
    typeof id === 'string' &&
    typeof title === 'string' &&
    Array.isArray(messages) &&
    messages.every(isPersistedChatMessage) &&
    typeof createdAt === 'string' &&
    (value.trackedPlanImplementation === undefined ||
      value.trackedPlanImplementation === null ||
      TrackedPlanImplementationSchema.safeParse(value.trackedPlanImplementation)
        .success) &&
    (value.executionHarness === undefined ||
      value.executionHarness === 'cursor' ||
      value.executionHarness === 'copilot' ||
      value.executionHarness === 'antigravity' ||
      value.executionHarness === 'opencode' ||
      value.executionHarness === 'claude' ||
      value.executionHarness === 'codex')
  );
}
