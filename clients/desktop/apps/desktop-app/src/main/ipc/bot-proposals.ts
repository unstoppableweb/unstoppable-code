import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { BotProposalIdSchema } from '@canopy/core-runtime/node/bots/proposal-store';
import { BotRoutineUndoIdSchema } from '@canopy/protocol/canopy-core';
import type {
  BotProposalAnswerResponse,
  BotProposalView,
  BotRoutineUndoView,
} from '@canopy/desktop-shared/lib/bot-proposals';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  deriveDesktopIpcCaller,
  type DesktopIpcCallerOptions,
  type DesktopIpcEvent,
} from '../canopy-runtime/desktop-ipc-caller';
import {
  answerBotProposalInDaemon,
  getBotProposalViewInDaemon,
  getBotRoutineUndoInDaemon,
  undoBotRoutineChangeInDaemon,
} from '../lib/daemon-bots-route';
import { validateId } from '../lib/validation';
import { registerIpcHandler } from './register';

function isValidChatId(chatId: string): boolean {
  try {
    validateId(chatId, 'chatId');
    return true;
  } catch {
    return false;
  }
}

const chatIdSchema = z.string().min(1).max(256).refine(isValidChatId);

const getRequestSchema = z.strictObject({
  chatId: chatIdSchema,
  proposalId: BotProposalIdSchema,
});

const routineUndoSchema = z.strictObject({
  chatId: chatIdSchema,
  undoId: BotRoutineUndoIdSchema,
});

const routineUndoAnswerSchema = routineUndoSchema.extend({
  answer: z.literal('undo'),
});

const answerRequestSchema = z.union([
  z.strictObject({
    chatId: chatIdSchema,
    proposalId: BotProposalIdSchema,
    answer: z.literal('accept'),
    alwaysAllow: z.boolean().optional(),
  }),
  z.strictObject({
    chatId: chatIdSchema,
    proposalId: BotProposalIdSchema,
    answer: z.literal('decline'),
  }),
  z.strictObject({
    chatId: chatIdSchema,
    proposalId: BotProposalIdSchema,
    answer: z.literal('undo'),
  }),
  z.strictObject({
    chatId: chatIdSchema,
    proposalId: BotProposalIdSchema,
    answer: z.literal('set_up'),
  }),
]);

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
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  isEnabled: () => boolean;
}

export interface BotProposalHandlers {
  get(
    event: IpcMainInvokeEvent,
    request: unknown,
  ): Promise<BotProposalView | BotRoutineUndoView | null>;
  answer(
    event: IpcMainInvokeEvent,
    request: unknown,
  ): Promise<BotProposalAnswerResponse | BotRoutineUndoView>;
}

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
  return {
    async get(event, request) {
      refuseUntrusted(dependencies, event);
      const routine = routineUndoSchema.safeParse(request);
      if (routine.success) {
        if (!dependencies.isEnabled()) return { state: null, error: null };
        return getBotRoutineUndoInDaemon(
          routine.data.chatId,
          routine.data.undoId,
        );
      }
      const parsed = getRequestSchema.safeParse(request);
      if (!parsed.success) throw new Error('Invalid Bot proposal request.');
      if (!dependencies.isEnabled()) return null;
      return getBotProposalViewInDaemon(
        parsed.data.chatId,
        parsed.data.proposalId,
      );
    },

    async answer(event, request) {
      refuseUntrusted(dependencies, event);
      const routine = routineUndoAnswerSchema.safeParse(request);
      if (routine.success) {
        if (!dependencies.isEnabled())
          return { state: null, error: 'unavailable' };
        return undoBotRoutineChangeInDaemon(
          routine.data.chatId,
          routine.data.undoId,
        );
      }
      const parsed = answerRequestSchema.safeParse(request);
      if (!parsed.success) throw new Error('Invalid Bot proposal answer.');
      if (!dependencies.isEnabled())
        return { view: null, error: 'unavailable' };
      return answerBotProposalInDaemon(parsed.data);
    },
  };
}

export function registerBotProposalHandlers(
  dependencies: BotProposalHandlerDependencies,
): void {
  const handlers = createBotProposalHandlers(dependencies);
  registerIpcHandler<[unknown], BotProposalView | BotRoutineUndoView | null>(
    IPC_CHANNELS.botProposalGet,
    (event, request) => handlers.get(event, request),
  );
  registerIpcHandler<[unknown], BotProposalAnswerResponse | BotRoutineUndoView>(
    IPC_CHANNELS.botProposalAnswer,
    (event, request) => handlers.answer(event, request),
  );
}
