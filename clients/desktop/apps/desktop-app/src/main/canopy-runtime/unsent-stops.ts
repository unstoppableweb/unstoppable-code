import type {
  ChatSendMessageRequest,
  ChatSendMessageResult,
} from '@canopy/desktop-shared/types';
import { messageOwnerNow } from '../lib/message-owner';
import { answerHeldSend, holdStoppedSend } from './stopped-send-ends';

export interface UnsentStop {
  readonly request: ChatSendMessageRequest;
  readonly fromDevice: boolean;
  readonly owner?: string;
}

const unsentStops = new WeakMap<object, UnsentStop>();

export function notingUnsentStop(call: object | undefined): {
  readonly onUnsentStop?: (stopped: UnsentStop) => void;
} {
  const owner = messageOwnerNow();
  return call
    ? {
        onUnsentStop: (stopped) => {
          unsentStops.set(call, { ...stopped, ...(owner && { owner }) });
          holdStoppedSend(stopped.request);
        },
      }
    : {};
}

export function unsentStopOf(call: object | undefined): UnsentStop | undefined {
  return call && unsentStops.get(call);
}

export function endUnsentStop(
  call: object | undefined,
  answer: ChatSendMessageResult | 'returned',
  savingOf: (request: ChatSendMessageRequest) => Promise<unknown> | undefined,
): void {
  const stopped = unsentStopOf(call);
  if (stopped)
    answerHeldSend(stopped.request, answer, savingOf(stopped.request));
}
