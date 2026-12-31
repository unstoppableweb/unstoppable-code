import type { ChatCommandRequest } from '@canopy/desktop-shared/types';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  takeTerminalPlanCommand,
  type TerminalPlanAnswer,
} from '../services/plan-terminal-send';
import { isDaemonRoutableCaller } from './daemon-routable-caller';
import { forgetPlanRefusal, notePlanRefusal } from './window-plan-refusals';

export async function takeTerminalPlanForWindow(
  request: ChatCommandRequest,
  caller: CanopyCallerDescriptor,
  executionOptions: object | undefined,
  releaseAdmission: () => void,
  take = takeTerminalPlanCommand,
): Promise<TerminalPlanAnswer> {
  const answer = await take(
    request,
    caller,
    executionOptions,
    releaseAdmission,
  );
  if (answer.kind === 'ordinary') return answer;
  const chatId = answer.result.entityId;
  if (chatId === undefined) return answer;
  forgetPlanRefusal(caller, request, chatId);
  if (answer.result.outcome !== 'rejected') return answer;
  notePlanRefusal(caller, request, chatId, answer.result.reason);
  return request.command.type === 'chat.send_message' &&
    isDaemonRoutableCaller(caller)
    ? { ...answer, result: { ...answer.result, outcome: 'conflict' } }
    : answer;
}
