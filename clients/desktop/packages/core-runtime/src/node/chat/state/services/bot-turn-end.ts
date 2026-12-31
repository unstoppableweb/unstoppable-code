import {
  BOT_QUIET_TURN_STAMP,
  BOT_SILENT_TURN_STAMP,
  findBotSilentTurn,
  type BotQuietTurnStamp,
} from '@canopy/agent-transcript/lib/bot-silence';
import type { PersistedChatMessage } from '@canopy/agent-transcript/chat-state/types';

export interface BotTurnEnd {
  readonly stamps: Readonly<Record<string, unknown>>;
  readonly checkIn: { readonly quiet: boolean } | null;
}

function isGranted(output: string): boolean {
  try {
    const parsed: unknown = JSON.parse(output);
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      Reflect.get(parsed, 'granted') === true
    );
  } catch {
    return false;
  }
}

function reportsWork(
  replies: readonly PersistedChatMessage[],
  toolsNamespace: string,
): boolean {
  const claude = `mcp__${toolsNamespace}_app_advisor__`;
  const codex = `${toolsNamespace}_app_advisor_`;
  return replies.some(({ blocks }) =>
    blocks.some((block) => {
      if (block.type !== 'tool_result' || block.isError) return false;
      const { toolName, output } = block;
      if ([`${claude}TrackWork`, `${codex}track_work`].includes(toolName))
        return true;
      return (
        [`${claude}Suggest`, `${codex}suggest`].includes(toolName) &&
        isGranted(output)
      );
    }),
  );
}

export function botTurnEnd(
  messages: readonly PersistedChatMessage[],
  openingId: string,
  options: {
    readonly checkInKind: string;
    readonly toolsNamespace: string;
  },
): BotTurnEnd {
  const at = messages.findIndex(
    ({ id, role }) => id === openingId && role === 'user',
  );
  const opening = messages[at];
  if (!opening) return { stamps: {}, checkIn: null };
  const replies = messages.slice(at + 1);
  const silent = findBotSilentTurn(replies, opening);
  const isCheckIn = opening.watcherFired?.kind === options.checkInKind;
  const unreported =
    isCheckIn &&
    silent === null &&
    !reportsWork(replies, options.toolsNamespace);
  const quiet: BotQuietTurnStamp = { reason: 'check_in_no_report' };
  return {
    stamps: {
      ...(silent && { [BOT_SILENT_TURN_STAMP]: silent }),
      ...(unreported && { [BOT_QUIET_TURN_STAMP]: quiet }),
    },
    checkIn: isCheckIn ? { quiet: silent !== null || unreported } : null,
  };
}
