import type { PersistedChatMessage } from '@canopy/agent-transcript';
import type { BotChatAddress } from '@canopy/desktop-shared/lib/bot-discovery';
import {
  serializeVisibleReadMessage,
  visibleMessageRawText,
} from '@canopy/desktop-shared/lib/chat-history-serialization';
import type { ProjectChatAddress } from '@canopy/desktop-shared/lib/project-discovery';
import { resolveBotReadBinding } from '../bots/target';
import type { ChatReadContext } from '../chat-target';
import { DiscoveryError } from '../errors';
import type { ProjectDiscoveryCaller } from '../index';
import { resolveReadBinding } from './binding';
import { endedInDaemon, withFinalRows } from './daemon-turn-end';
import {
  finalAssistantMessageInTurn,
  nextBefore,
  scanBudgetExceeded,
} from './last-message';
import {
  RAW_PAGE_BUDGET,
  TranscriptReader,
  type ReadPage,
  type ReadTurn,
} from './transcript';

export interface TurnReply {
  messageId: string;
  text: string;
  truncated: boolean;
  fullText: string;
}

export type TurnReplyRead =
  | { kind: 'reply'; reply: TurnReply }
  | { kind: 'no_reply' }
  | { kind: 'not_settled' };

function resolveBinding(
  address: ProjectChatAddress | BotChatAddress,
  caller: ProjectDiscoveryCaller,
): Promise<{ binding: string; context: ChatReadContext }> {
  return 'botId' in address
    ? resolveBotReadBinding(
        { type: 'bots.get_last_agent_response', ...address },
        caller,
      )
    : resolveReadBinding(
        { type: 'projects.get_last_agent_response', ...address },
        caller,
      );
}

async function findTurn(
  reader: TranscriptReader,
  turnId: string,
): Promise<{ page: ReadPage; turn: ReadTurn } | undefined> {
  let before: number | undefined;
  for (let pageIndex = 0; pageIndex < RAW_PAGE_BUDGET; pageIndex += 1) {
    const page = await reader.readPage({
      ...(before !== undefined ? { before } : {}),
      view: 'turns',
    });
    const windowStart = page.before ?? 0;
    const turn = page.turns?.find(
      (candidate) => candidate.id === turnId && candidate.start >= windowStart,
    );
    if (turn) return { page, turn };
    if (page.before === undefined) return undefined;
    before = nextBefore(page, before, before ?? page.totalMessages);
  }
  await reader.verifyRevision();
  throw scanBudgetExceeded();
}

export async function readTurnReplyInScope(
  context: Pick<ChatReadContext, 'scope'>,
  turnId: string,
): Promise<TurnReplyRead> {
  const reader = new TranscriptReader(context);
  const found = await findTurn(reader, turnId);
  const complete =
    found !== undefined &&
    (found.turn.complete || (await endedInDaemon(context, turnId)));
  const message: PersistedChatMessage | undefined =
    found && complete
      ? finalAssistantMessageInTurn(
          await withFinalRows(reader, found),
          found.turn,
        )
      : undefined;
  await reader.verifyRevision();
  return replyOf(complete, message, turnId);
}

function replyOf(
  complete: boolean,
  message: PersistedChatMessage | undefined,
  turnId: string,
): TurnReplyRead {
  if (!complete) return { kind: 'not_settled' };
  const visible = message ? serializeVisibleReadMessage(message, turnId) : null;
  if (!message || !visible) return { kind: 'no_reply' };
  return {
    kind: 'reply',
    reply: {
      messageId: message.id,
      text: visible.text,
      truncated: visible.truncated,
      fullText: visibleMessageRawText(message),
    },
  };
}

export async function readTurnReply(
  address: ProjectChatAddress | BotChatAddress,
  turnId: string,
  caller: ProjectDiscoveryCaller,
): Promise<TurnReplyRead> {
  const { binding, context } = await resolveBinding(address, caller);
  const read = await readTurnReplyInScope(context, turnId);
  if ((await resolveBinding(address, caller)).binding !== binding)
    throw new DiscoveryError(
      'cursor_context_changed',
      'This history context changed. Restart the read.',
    );
  return read;
}
