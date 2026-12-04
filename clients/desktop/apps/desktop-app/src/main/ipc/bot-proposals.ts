/**
 * The Bot proposal card's route (CAN-8133): the person's Create Bot, Apply
 * changes or Not now, from this computer's own app window, to main's
 * proposal service. It is the only caller of accept and decline.
 *
 * - The sender must be the live main frame of one of this computer's app
 *   windows; a Remote Control bridge, another frame or any other page is
 *   refused before anything is read or written. The channels are `blocked`
 *   for Remote Control, and no agent action, tool or CLI command maps to them.
 * - The request names only a proposal and the chat showing its card. The chat
 *   that hears the outcome comes from the proposal record; a card in another
 *   chat can't answer it.
 * - Bots off: the card has nothing to read, and an answer writes nothing.
 */
import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type {
  BotProposalAnswerResponse,
  BotProposalView,
} from '@canopy/desktop-shared/lib/bot-proposals';
import {
  BotProposalError,
  BotProposalIdSchema,
  type BotProposalRecord,
} from '../bots/proposal-store';
import type { BotProposalService } from '../bots/proposals';
import {
  deriveDesktopIpcCaller,
  type DesktopIpcCallerOptions,
  type DesktopIpcEvent,
} from '../canopy-runtime/desktop-ipc-caller';
import { validateId } from '../lib/validation';
import { registerIpcHandler } from './register';

/** Whether `chatId` passes the shared IPC ID validator. */
function isValidChatId(chatId: string): boolean {
  try {
    validateId(chatId, 'chatId');
    return true;
  } catch {
    return false;
  }
}

// The shared ID validator, inside the schema: a malformed chat ID is refused
// like any other invalid request, before anything is read or written. The
// proposal ID keeps the store's own `bot_proposal_<uuid>` schema, which the
// lowercase-and-hyphens validator would refuse.
const chatIdSchema = z.string().min(1).max(256).refine(isValidChatId);

const getRequestSchema = z.strictObject({
  chatId: chatIdSchema,
  proposalId: BotProposalIdSchema,
});

const answerRequestSchema = z.union([
  z.strictObject({
    chatId: chatIdSchema,
    proposalId: BotProposalIdSchema,
    answer: z.literal('accept'),
    /**
     * CAN-8702: the card's "Don't ask again" checkbox, sent only with Apply.
     * The service allows it only for a change of one standing scope.
     */
    dontAskAgain: z.boolean().optional(),
  }),
  z.strictObject({
    chatId: chatIdSchema,
    proposalId: BotProposalIdSchema,
    answer: z.literal('decline'),
  }),
]);

/**
 * The person at this computer: the live main frame of one of its own app
 * windows. A Remote Control bridge resolves to its paired device and is
 * refused, as is any other window, frame or page.
 */
export function isLocalAppWindowSender(
  event: DesktopIpcEvent,
  options: DesktopIpcCallerOptions,
): boolean {
  try {
    return (
      deriveDesktopIpcCaller(event, options).principalId ===
      'local-desktop-user'
    );
  } catch {
    return false;
  }
}

export interface BotProposalHandlerDependencies {
  /** True only for the live main frame of this computer's own app window. */
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  isEnabled: () => boolean;
  service: () => BotProposalService;
  buildView: (record: BotProposalRecord) => Promise<BotProposalView>;
  /** Tells proposing chats their answers; must not throw. */
  flushNotices: () => Promise<void>;
}

export interface BotProposalHandlers {
  get(
    event: IpcMainInvokeEvent,
    request: unknown,
  ): Promise<BotProposalView | null>;
  answer(
    event: IpcMainInvokeEvent,
    request: unknown,
  ): Promise<BotProposalAnswerResponse>;
}

const UNAVAILABLE: BotProposalAnswerResponse = {
  view: null,
  error: 'unavailable',
};

function refuseUntrusted(
  dependencies: BotProposalHandlerDependencies,
  event: IpcMainInvokeEvent,
): void {
  if (!dependencies.isTrustedSender(event))
    throw new Error('Bot proposals answer only in this computer’s app window.');
}

export function createBotProposalHandlers(
  dependencies: BotProposalHandlerDependencies,
): BotProposalHandlers {
  /** The record, when Bots are on and it belongs to the chat asking. */
  async function readFor(
    chatId: string,
    proposalId: string,
  ): Promise<BotProposalRecord | undefined> {
    if (!dependencies.isEnabled()) return undefined;
    let record: BotProposalRecord | undefined;
    try {
      record = await dependencies.service().get(proposalId);
    } catch {
      return undefined;
    }
    return record?.proposer.chatId === chatId ? record : undefined;
  }

  async function viewOf(
    chatId: string,
    proposalId: string,
  ): Promise<BotProposalView | null> {
    const record = await readFor(chatId, proposalId);
    return record === undefined ? null : dependencies.buildView(record);
  }

  return {
    async get(event, request) {
      refuseUntrusted(dependencies, event);
      const parsed = getRequestSchema.safeParse(request);
      if (!parsed.success) throw new Error('Invalid Bot proposal request.');
      return viewOf(parsed.data.chatId, parsed.data.proposalId);
    },

    async answer(event, request) {
      refuseUntrusted(dependencies, event);
      const parsed = answerRequestSchema.safeParse(request);
      if (!parsed.success) throw new Error('Invalid Bot proposal answer.');
      const { chatId, proposalId } = parsed.data;
      if ((await readFor(chatId, proposalId)) === undefined) return UNAVAILABLE;
      let error: BotProposalAnswerResponse['error'] = null;
      try {
        if (parsed.data.answer === 'accept')
          await dependencies.service().accept(proposalId, {
            dontAskAgain: parsed.data.dontAskAgain === true,
          });
        else await dependencies.service().decline(proposalId);
      } catch (failure) {
        error = !(failure instanceof BotProposalError)
          ? 'try_again'
          : failure.outcomeUnknown
            ? 'outcome_unknown'
            : failure.reason === 'experiment_off' ||
                failure.reason === 'not_found'
              ? 'unavailable'
              : failure.reason === 'storage_failed' ||
                  failure.reason === 'chat_state_unavailable'
                ? 'try_again'
                : // Answered, expired or refused: the view says which.
                  null;
      }
      // The outcome goes to the record's chat; failures wait for the next try.
      void dependencies.flushNotices();
      return { view: await viewOf(chatId, proposalId), error };
    },
  };
}

export function registerBotProposalHandlers(
  dependencies: BotProposalHandlerDependencies,
): void {
  const handlers = createBotProposalHandlers(dependencies);
  registerIpcHandler<[unknown], BotProposalView | null>(
    IPC_CHANNELS.botProposalGet,
    (event, request) => handlers.get(event, request),
  );
  registerIpcHandler<[unknown], BotProposalAnswerResponse>(
    IPC_CHANNELS.botProposalAnswer,
    (event, request) => handlers.answer(event, request),
  );
}
