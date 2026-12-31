import { narrowApprovalMode } from '@canopy/desktop-shared/lib/send-approval-narrowing';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import type { WorkerPipelineOwnerRequest } from '@canopy/protocol/canopy-core';
import { BOT_MODE_ORIGINS_FLOOR } from '@canopy/protocol/bots/bot-mode-origins';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  CANOPY_INJECTED_TOOL_REGISTRY,
  type CanopyInjectedToolKey,
} from '@canopy/execution-engine/lib/canopy-injected-tools';
import {
  botModeHarnessRefusal,
  botModeToolRefusal,
  DEFAULT_BOT_MODE_GATE_DEPS,
  worktreeToolBotModeRefusal,
  type BotModeGateDeps,
} from '../app-advisor/bot-mode-gate';
import {
  requestTurnBotModeOrigins,
  TURN_BOT_MODE_EGRESS_HELD,
} from '../bots/bot-mode-origins';

export type DaemonTurnToolCheckRequest = Extract<
  WorkerPipelineOwnerRequest,
  { readonly action: 'owner.bots.turnToolCheck' }
>;

export type DaemonTurnHarnessCheckRequest = Extract<
  WorkerPipelineOwnerRequest,
  { readonly action: 'owner.bots.turnHarnessCheck' }
>;

const REFUSAL_MAX = 2_048;

const NOT_CHECKED =
  "The limits of this turn couldn't be checked, so nothing ran.";

const FOLLOW_UP_TOOLS = [
  'delegate_task',
  'watch_command',
  'schedule_wakeup',
  'watch_github_items',
  'setup_watchers',
] as const satisfies readonly CanopyInjectedToolKey[];

export async function losesFollowUpWorkInCoreDaemon(
  message: ChatSendMessageRequest,
  deps: BotModeGateDeps = DEFAULT_BOT_MODE_GATE_DEPS,
): Promise<boolean> {
  const origins = requestTurnBotModeOrigins(message);
  if (origins.kind === 'set' && origins.origins.length === 0) return false;
  const { projectId, worktreeId, chatId } = message;
  try {
    for (const key of FOLLOW_UP_TOOLS) {
      const refusal = await worktreeToolBotModeRefusal(
        { projectId, worktreeId, chatId, chatTurn: true },
        key,
        {},
        { ...deps, readTurnOrigins: () => Promise.resolve(origins) },
      );
      if (refusal === null || refusal.error.reason === 'mode_unavailable')
        return true;
    }
    return false;
  } catch {
    return true;
  }
}

export async function checkToolForDaemonTurn(
  request: DaemonTurnToolCheckRequest,
  deps: BotModeGateDeps = DEFAULT_BOT_MODE_GATE_DEPS,
): Promise<string | null> {
  const { toolName, toolInput, toolUseId, cwd } = request;
  if (isBotProjectId(request.chat.projectId))
    throw new Error("A Bot's own chat has another check.");
  const chat = { ...request.chat, chatTurn: true };
  const stated = asStated(request, deps);
  const native = await botModeToolRefusal(
    {
      ...chat,
      ...(cwd !== undefined && { cwd }),
      ...(toolUseId !== null && { toolUseId }),
    },
    toolName,
    toolInput,
    stated,
  );
  if (native !== null) return native.slice(0, REFUSAL_MAX) || NOT_CHECKED;
  const own = Object.values(CANOPY_INJECTED_TOOL_REGISTRY).find(
    ({ claudeToolName }) => claudeToolName === toolName,
  );
  const refusal =
    own &&
    (await worktreeToolBotModeRefusal(
      chat,
      own.canonicalKey,
      toolInput,
      stated,
    ));
  return refusal
    ? refusal.error.message.slice(0, REFUSAL_MAX) || NOT_CHECKED
    : null;
}

export async function checkHarnessForDaemonTurn(
  request: DaemonTurnHarnessCheckRequest,
  deps: BotModeGateDeps = DEFAULT_BOT_MODE_GATE_DEPS,
): Promise<string | null> {
  const { chat, harness, turn } = request;
  if (isBotProjectId(chat.projectId))
    throw new Error("A Bot's own chat has another check.");
  const stated = asStated(request, deps);
  const refusal = await botModeHarnessRefusal(
    {
      ...chat,
      userMessageId: 'core-daemon-turn',
      text: '',
      botModeOrigins:
        turn.kind === 'set' ? turn.origins : BOT_MODE_ORIGINS_FLOOR,
    },
    harness,
    { chatTurn: true },
    {
      ...stated,
      readSendAccessMode: async () =>
        (await stated.readChatAccessMode?.(chat)) ?? null,
    },
  );
  return refusal === null ? null : refusal.slice(0, REFUSAL_MAX) || NOT_CHECKED;
}

function asStated(
  {
    turn,
    approvalMode,
  }: Pick<DaemonTurnToolCheckRequest, 'turn' | 'approvalMode'>,
  deps: BotModeGateDeps,
): BotModeGateDeps {
  const holdsEgress = async (
    chat: Parameters<BotModeGateDeps['readTurnOrigins']>[0],
  ): Promise<boolean> => {
    try {
      return (await deps.readTabHoldsEgress?.(chat)) === true;
    } catch {
      return true;
    }
  };
  return {
    ...deps,
    readTurnOrigins: async (chat) => {
      if (turn.kind === 'set') return { ...turn, unrecorded: true };
      return turn.egress === 'held' || (await holdsEgress(chat))
        ? TURN_BOT_MODE_EGRESS_HELD
        : turn;
    },
    readChatAccessMode: async (chat) => {
      const mode = await deps.readChatAccessMode?.(chat);
      return mode ? narrowApprovalMode(mode, approvalMode) : null;
    },
  };
}
