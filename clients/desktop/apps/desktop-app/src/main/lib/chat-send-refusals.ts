import type { LocalComposerPress } from '../canopy-runtime/local-composer-press';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  isServiceBusy,
  SERVICE_BUSY_READ_MESSAGE,
  SERVICE_BUSY_SEND_MESSAGE,
} from '../canopy-runtime/service-overload-repeat';
import type { AppSendMainReason } from './app-sender-gaps';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import {
  BackgroundServiceRefusedBeforeSaveError,
  isRefusedBeforeSave,
} from '../agent-runs/background-service-refusal';
import {
  runsOffersOf,
  servesMainHostedRows,
  takesMainHostedOffers,
} from '../canopy-runtime/daemon-chat-main-hosted-offer-wire';
import {
  isBotHandOff,
  isMainOnlyChat,
  isPersonsMessage,
  modelPicksRoute,
  PICKED_ROUTE,
  SENT_BY_DEVICE,
  staysInMain,
  type ChatSenderFacts,
  type ChatSendRouteFacts,
  type PickedRoute,
} from '../canopy-runtime/chat-send-route-facts';
import { WorkflowChatSendRefusedError } from '../pipeline-editor/workflow-send-refusal';

export type RefusalStage = 'before_save' | 'after_save';

export function atStage(
  error: CanopyOperationError,
  stage: RefusalStage,
): Error {
  return stage === 'after_save'
    ? error
    : Object.assign(error, {
        cause: new BackgroundServiceRefusedBeforeSaveError(undefined),
      });
}

export const CREDITS_CANNOT_JOIN =
  "This chat uses AI Credits, and a message sent while the agent is replying can't use them yet. Send it again when the reply ends.";

export function chatUnread(
  stage: RefusalStage = 'before_save',
  serviceAway = false,
  serviceBusy = false,
): Error {
  return atStage(
    new CanopyOperationError({
      kind: 'capability_unavailable',
      code: 'core.chat.settings.unread',
      message:
        stage === 'after_save'
          ? 'This chat could not be read just now, so its agent did not get your message.'
          : serviceBusy
            ? SERVICE_BUSY_SEND_MESSAGE
            : 'This chat could not be read just now, so nothing was sent. Try again.',
      details: {
        reason: 'chat_unread',
        ...(serviceAway && stage === 'before_save' && { unread: true }),
      },
      retry: { kind: 'never' },
    }),
    stage,
  );
}

export const chatUnreadWhileBusy = (): Error =>
  chatUnread('before_save', false, true);

const BUSY_TEXTS: ReadonlySet<unknown> = new Set([
  SERVICE_BUSY_SEND_MESSAGE,
  SERVICE_BUSY_READ_MESSAGE,
]);

export const saysServiceBusy = (refusal: unknown): boolean =>
  isServiceBusy(refusal) ||
  BUSY_TEXTS.has(refusal instanceof Error ? refusal.message : refusal);

export const isUnreadRefusal = (error: unknown): boolean =>
  isRefusedBeforeSave(error) &&
  (!(error instanceof CanopyOperationError) ||
    error.payload.code === 'core.chat.settings.unread');

export type ComposerSend = ChatSendRouteFacts &
  ChatSenderFacts &
  Pick<ChatSendMessageRequest, 'remoteInput'>;

const fromDevice = (send: ComposerSend): boolean =>
  send.remoteInput === true || send[SENT_BY_DEVICE] === true;

const fromComposer = (send: ComposerSend): boolean =>
  (send[PICKED_ROUTE] !== undefined || fromDevice(send)) &&
  (isPersonsMessage(send) || isBotHandOff(send));

export function deviceUnserved(): Error {
  return atStage(
    new CanopyOperationError({
      kind: 'capability_unavailable',
      message:
        "This message cannot be sent from another device while the chat's tools are off. Turn the chat's tools on, then send again.",
      details: {
        reason: 'remote_authorization_unbound',
        operation: 'core.chat.message.send',
      },
      retry: { kind: 'never' },
    }),
    'before_save',
  );
}

export function deviceHandOffRefusal(
  send: ComposerSend,
  hosted: boolean,
): Error | undefined {
  return !hosted &&
    fromDevice(send) &&
    modelPicksRoute(send) &&
    !isMainOnlyChat(send) &&
    isBotHandOff(send)
    ? deviceUnserved()
    : undefined;
}

export function refusalFor<T>(send: ComposerSend, error: T): T | Error {
  if (
    !(error instanceof CanopyOperationError) ||
    error.payload.kind !== 'capability_unavailable' ||
    !fromComposer(send)
  )
    return error;
  return fromDevice(send)
    ? atStage(error, 'before_save')
    : Object.assign(new WorkflowChatSendRefusedError(error.message), {
        cause: error,
      });
}

const cannotTake = (send: ComposerSend, message: string): Error => {
  const error = new CanopyOperationError({
    kind: 'capability_unavailable',
    message,
    details: { reason: 'host_state_unwired', effects: 'none' },
    retry: { kind: 'never' },
  });
  return fromDevice(send)
    ? atStage(error, 'before_save')
    : Object.assign(new WorkflowChatSendRefusedError(message), {
        cause: error,
      });
};

export function deviceRefusalWords(error: unknown): string | undefined {
  return error instanceof CanopyOperationError && isRefusedBeforeSave(error)
    ? error.message
    : undefined;
}

export interface RouteNote {
  readonly owesHistory?: true;
  readonly blocked?: Error;
  readonly daemon?: Error;
  readonly unread?: true;
  readonly disconnected?: true;
  readonly picked?: RoutePick;
}

export interface RoutePick {
  readonly route: PickedRoute;
  readonly planMode: boolean;
  readonly model: string | undefined;
  readonly keptBy?: AppSendMainReason;
}
type SendTarget = Pick<
  ChatSendMessageRequest,
  'projectId' | 'worktreeId' | 'chatId' | 'userMessageId'
>;

const routeNotes = new Map<string, RouteNote>();
const MAX_ROUTE_NOTES = 256;

const sendKey = (send: SendTarget): string =>
  JSON.stringify([
    send.projectId,
    send.worktreeId,
    send.chatId,
    send.userMessageId,
  ]);

export function routeNoteOf(send: SendTarget): RouteNote | undefined {
  return routeNotes.get(sendKey(send));
}

export function takeRouteNote(send: SendTarget): RouteNote | undefined {
  const key = sendKey(send);
  const note = routeNotes.get(key);
  routeNotes.delete(key);
  return note;
}

export function noteRoute(send: SendTarget, note: RouteNote): void {
  const key = sendKey(send);
  routeNotes.delete(key);
  if (routeNotes.size >= MAX_ROUTE_NOTES) {
    const oldest = routeNotes.keys().next().value;
    if (oldest !== undefined) routeNotes.delete(oldest);
  }
  routeNotes.set(key, note);
}

const canWait = (send: ComposerSend): boolean =>
  servesMainHostedRows &&
  takesMainHostedOffers &&
  send.projectId !== undefined &&
  runsOffersOf(send.projectId, fromDevice(send));

const mustWait = (send: ComposerSend): Error =>
  cannotTake(
    send,
    "A message cannot wait in line in this chat while its tools are off. Send it again when the agent is done, or turn the chat's tools on.",
  );

const RUNNING: ReadonlySet<string> = new Set([
  'queued',
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

export function agentIsBusy(
  send: ComposerSend,
  status: string | undefined,
): Error | undefined {
  return status !== undefined &&
    RUNNING.has(status) &&
    !canWait(send) &&
    staysInMain(send) &&
    fromComposer(send)
    ? cannotTake(
        send,
        status === 'queued'
          ? 'An earlier message is still waiting in this chat. Remove it, or let it run first, then send this again.'
          : 'The agent is still working on an earlier message here. Send this again when it is done.',
      )
    : undefined;
}

export function deviceSteerMissed(
  send: ChatSendMessageRequest,
): Error | undefined {
  return send.sendWhileRunning === 'steer' &&
    fromDevice(send) &&
    modelPicksRoute(send)
    ? cannotTake(
        send,
        "The agent's turn ended before this message could join it. If it is not in the chat, send it again.",
      )
    : undefined;
}

export function followUpRefusal(
  send: ChatSendMessageRequest,
  localComposer?: LocalComposerPress,
): Error | undefined {
  const note = routeNoteOf(send);
  if (
    note?.disconnected &&
    (note.blocked || send.deferredToolsAllowed === true)
  )
    localComposer?.disconnected();
  if (note?.blocked) return note.blocked;
  if (note?.unread && send.deferredToolsAllowed === true) return chatUnread();
  return send.sendWhileRunning !== 'steer' &&
    staysInMain(send) &&
    !canWait(send)
    ? mustWait(send)
    : undefined;
}
