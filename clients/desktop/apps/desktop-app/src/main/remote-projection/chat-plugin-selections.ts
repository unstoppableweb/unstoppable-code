import {
  PIPELINE_EDITOR_PROJECT_ID,
  type RemoteControlInvocableChatTarget,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { validateId } from '../lib/validation';
import { isRecord } from './validation';

export function readInvocableChatTarget(
  value: unknown,
): RemoteControlInvocableChatTarget | null {
  if (!isRecord(value) || typeof value.chatId !== 'string') return null;
  try {
    validateId(value.chatId, 'chatId');
    if (
      value.kind === 'worktree' &&
      typeof value.projectId === 'string' &&
      typeof value.worktreeId === 'string'
    ) {
      validateId(value.projectId, 'projectId');
      validateId(value.worktreeId, 'worktreeId');
      if (
        isBotProjectId(value.projectId) ||
        value.projectId === PIPELINE_EDITOR_PROJECT_ID
      )
        return null;
      return {
        kind: 'worktree',
        projectId: value.projectId,
        worktreeId: value.worktreeId,
        chatId: value.chatId,
      };
    }
    if (
      value.kind === 'standalone' &&
      typeof value.projectLocalId === 'string'
    ) {
      validateId(value.projectLocalId, 'projectLocalId');
      return {
        kind: 'standalone',
        projectLocalId: value.projectLocalId,
        chatId: value.chatId,
      };
    }
  } catch {
    return null;
  }
  return null;
}
