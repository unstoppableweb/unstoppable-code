import { isRootUserTurnBoundary } from '@canopy/core-runtime/node/chat/state/lib/chat-turn-succession';
import { CoreChatTurnLaunchIntentSchema } from '@canopy/protocol/canopy-core';
import { parseOrgGatewayModelId } from '@canopy/protocol/model-gateway/owner-model';
import {
  neverHadItsPrompt,
  type ChatTurnLaunchAttemptRecord,
  type ChatTurnLaunchAttemptsView,
} from './chat-host-ports';
import { isAgentModelId } from './chat-turn-agents';
import type { ChatTab } from './chat-turn-dispatch-match';
import { sameChatModel } from './chat-turn-gateway-models';

const CONTINUATIONS: ReadonlySet<string> = new Set([
  'auto_resume',
  'deferred_tools_reload',
  'immediate_turn_restart',
]);

export const CONTINUED_MODEL_UNPROVEN_MESSAGE =
  "Couldn't tell which organization's AI gateway this chat was using, so it didn't continue. Choose the model again, then try again.";

interface QueuedMessage {
  readonly request: {
    readonly userMessageId?: string;
    readonly autoResume?: { readonly resumesUserMessageId?: string };
    readonly resumesInterruptedTurn?: boolean;
  };
}

export interface ContinuedChat {
  readonly tab: Pick<ChatTab, 'id' | 'messages' | 'interruptedTurns'>;
  readonly queued: readonly QueuedMessage[];
}

export interface ContinuedModel {
  readonly model: string;
  readonly agentModel?: string;
  readonly unproven?: true;
}

type Continues = { readonly messageId: string | undefined } | undefined;

function continuedBy(
  { tab: { messages, interruptedTurns }, queued }: ContinuedChat,
  messageId: string,
): Continues {
  const at = messages.findIndex(({ id }) => id === messageId);
  const message = messages[at];
  const request = queued.find(
    (row) => row.request.userMessageId === messageId,
  )?.request;
  const autoResume = message?.autoResume ?? request?.autoResume;
  const named =
    autoResume?.resumesUserMessageId ??
    Object.entries(interruptedTurns ?? {}).find(
      ([, turn]) => turn.resumedBy === messageId,
    )?.[0];
  if (named !== undefined) return { messageId: named };
  if (
    autoResume === undefined &&
    request?.resumesInterruptedTurn !== true &&
    !CONTINUATIONS.has(message?.userMessageSource ?? '')
  )
    return undefined;
  for (const earlier of messages.slice(0, at < 0 ? undefined : at).reverse())
    if (isRootUserTurnBoundary(earlier)) return { messageId: earlier.id };
  return { messageId: undefined };
}

const modelNamedBy = (
  record: ChatTurnLaunchAttemptRecord | undefined,
): string | null | undefined =>
  CoreChatTurnLaunchIntentSchema.safeParse(record?.intent).data?.model
    .selectedModelId;

const saysWhatRan = (record: ChatTurnLaunchAttemptRecord): boolean =>
  record.claim !== undefined &&
  (record.claim.agentModel !== undefined || !neverHadItsPrompt(record));

const agentRan = (
  model: string,
  agentModel: string | undefined,
): ContinuedModel =>
  agentModel === undefined ? { model, unproven: true } : { model, agentModel };

export async function continuedAgent(
  chat: ContinuedChat,
  { messageId, retries }: { messageId: string; retries: string | undefined },
  readAttempts: () => Promise<
    Pick<ChatTurnLaunchAttemptsView, 'find' | 'forMessage' | 'toLedger'>
  >,
  model: string,
): Promise<ContinuedModel> {
  const view = await readAttempts().catch(() => undefined);
  const [before] =
    retries === undefined
      ? (view?.toLedger().records ?? [])
          .filter(
            (record) =>
              record.chatId === chat.tab.id &&
              record.messageId === messageId &&
              saysWhatRan(record),
          )
          .slice(-1)
      : [view?.find(retries)];
  if (before)
    return modelNamedBy(before) === model
      ? agentRan(model, before.claim?.agentModel)
      : { model };
  if (retries !== undefined) return { model, unproven: true };
  return continuedModel(
    chat,
    messageId,
    () =>
      view ? Promise.resolve(view) : Promise.reject(new Error('unreadable')),
    model,
  );
}

export async function continuedModel(
  chat: ContinuedChat,
  messageId: string,
  readAttempts: () => Promise<Pick<ChatTurnLaunchAttemptsView, 'forMessage'>>,
  model: string,
): Promise<ContinuedModel> {
  const unproven = { model, unproven: true } as const;
  let continues = continuedBy(chat, messageId);
  if (!continues) return { model };
  const view = await readAttempts().catch(() => undefined);
  const seen = new Set([messageId]);
  while (continues) {
    const { messageId: from } = continues;
    if (from === undefined || seen.has(from)) return unproven;
    seen.add(from);
    const record = view?.forMessage(chat.tab.id, from);
    const ran = modelNamedBy(record);
    if (!record || !ran) return unproven;
    if (parseOrgGatewayModelId(ran))
      return { model: sameChatModel(model, ran) ? ran : model };
    if (ran !== model) return { model };
    if (record.claim)
      return isAgentModelId(model)
        ? agentRan(model, record.claim.agentModel)
        : unproven;
    continues = continuedBy(chat, from);
  }
  return { model };
}
