import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import {
  planBotDecisionOverride,
  type BotDecisionOverrideResult,
} from '@canopy/desktop-shared/lib/bot-decisions';
import { overrideBotDecisionOnDaemon } from '../canopy-runtime/daemon-chat-bot-decision-route';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { validateId } from '../lib/validation';
import { chatStateConstructionRefusal } from '../services/chat-state-construction-gate';
import { registerIpcHandler } from './register';

function isValidId(value: string): boolean {
  try {
    validateId(value, 'id');
    return true;
  } catch {
    return false;
  }
}

const idSchema = z.string().min(1).max(256).refine(isValidId);

const requestSchema = z.strictObject({
  projectId: idSchema,
  worktreeId: idSchema,
  chatId: idSchema,
  toolUseId: z.string().min(1).max(256),
});

export type BotDecisionOverrideRequest = z.infer<typeof requestSchema>;

export interface BotDecisionOverrideDependencies {
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  isEnabled: () => boolean;
  updateChat: (
    request: BotDecisionOverrideRequest,
    update: (
      messages: readonly PersistedChatMessage[],
    ) => PersistedChatMessage | null,
  ) => Promise<{ chatFound: boolean }>;
  now?: () => number;
  daemon?: (
    request: BotDecisionOverrideRequest,
  ) => Promise<BotDecisionOverrideResult | null>;
}

export function createBotDecisionOverrideHandler(
  dependencies: BotDecisionOverrideDependencies,
): (
  event: IpcMainInvokeEvent,
  request: unknown,
) => Promise<BotDecisionOverrideResult> {
  return async (event, request) => {
    if (!dependencies.isTrustedSender(event))
      throw new Error('Overrides are made only in this computer’s app window.');
    const parsed = requestSchema.safeParse(request);
    if (!parsed.success) throw new Error('Invalid override request.');
    if (!dependencies.isEnabled()) return { status: 'unavailable' };
    if (!isBotProjectId(parsed.data.projectId)) return { status: 'not-found' };
    const routed = await dependencies.daemon?.(parsed.data);
    if (routed) return routed;
    const { toolUseId } = parsed.data;
    let result: BotDecisionOverrideResult = { status: 'not-found' };
    const { chatFound } = await dependencies.updateChat(
      parsed.data,
      (messages) => {
        const plan = planBotDecisionOverride(
          messages,
          toolUseId,
          (dependencies.now ?? Date.now)(),
        );
        result = plan.result;
        return plan.message;
      },
    );
    return chatFound ? result : { status: 'not-found' };
  };
}

export function registerBotDecisionOverrideHandler(
  dependencies: Omit<BotDecisionOverrideDependencies, 'updateChat' | 'daemon'>,
): void {
  const handler = createBotDecisionOverrideHandler({
    ...dependencies,
    daemon: (request) => overrideBotDecisionOnDaemon(request),
    updateChat: () => Promise.reject(chatStateConstructionRefusal()),
  });
  registerIpcHandler<[unknown], BotDecisionOverrideResult>(
    IPC_CHANNELS.botDecisionOverride,
    handler,
  );
}
