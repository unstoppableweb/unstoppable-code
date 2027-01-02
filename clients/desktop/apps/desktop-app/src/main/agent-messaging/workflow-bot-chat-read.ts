import { isSendStepLive } from '../pipelines/live-send-steps';
import {
  AUTOMATION_RUN_BOT_CHAT_READ,
  type ServedChatReadOptions,
} from '../services/served-chat-dispatch';
import type { PipelineSenderSource } from './sender-context';

export function workflowBotChatRead(
  source: PipelineSenderSource | undefined,
): ServedChatReadOptions {
  return source !== undefined &&
    source.kind !== 'automation' &&
    isSendStepLive(source)
    ? { automationRun: AUTOMATION_RUN_BOT_CHAT_READ }
    : {};
}
