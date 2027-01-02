import type { ChatCommandResult } from '@canopy/desktop-shared/types';
import { withWindowSend } from '../canopy-runtime/window-send-admission';
import { getWorkspaceContextService } from './workspace-context-service';

function current(stamp: unknown): boolean {
  return stamp === getWorkspaceContextService().identityGeneration();
}

export function assertWindowPress(stamp: unknown): void {
  if (!current(stamp)) throw new Error('The sending account changed.');
}

export function assertSchedulePress(
  request: { composerOwner?: number; expectedUpdatedAt?: string },
  updatedAt?: string,
): void {
  if (request.composerOwner !== undefined)
    assertWindowPress(request.composerOwner);
  if (
    request.expectedUpdatedAt !== undefined &&
    request.expectedUpdatedAt !== updatedAt
  )
    throw new Error('The scheduled message changed.');
}

export function windowCommandPress(input: Record<string, unknown>):
  | {
      envelope: Record<string, unknown>;
      rejected: ChatCommandResult;
      owns(): boolean;
      run(
        dispatch: () => Promise<ChatCommandResult>,
      ): Promise<ChatCommandResult>;
    }
  | undefined {
  const { composerOwner, ...envelope } = input;
  const { command, commandId } = envelope;
  const plan =
    typeof command === 'object' &&
    command !== null &&
    'type' in command &&
    command.type === 'chat.send_message' &&
    ('trackedPlanImplementation' in command || 'planReviewApproval' in command);
  if (!plan && composerOwner === undefined) return undefined;
  const rejected: ChatCommandResult = {
    commandId: typeof commandId === 'string' ? commandId : '',
    revision: 0,
    outcome: 'rejected',
  };
  const id =
    plan &&
    'userMessageId' in command &&
    typeof command.userMessageId === 'string'
      ? command.userMessageId
      : rejected.commandId;
  const owns = (): boolean => current(composerOwner);
  return {
    envelope,
    rejected,
    owns,
    async run(
      dispatch: () => Promise<ChatCommandResult>,
    ): Promise<ChatCommandResult> {
      if (!owns()) return rejected;
      const result = await withWindowSend(id, owns, dispatch);
      return 'ownerChanged' in result ? rejected : result;
    },
  };
}
