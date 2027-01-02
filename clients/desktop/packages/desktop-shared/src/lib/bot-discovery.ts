import type {
  ChatMetadata,
  PageResult,
  ProjectTaskRow,
} from './project-discovery';
import type { HistoryResult, LastMessageResult } from './project-reads';
import { firstIssueMessage } from '@canopy/agent-actions/families/projects/actions';
import {
  botReadActionSchema as botActionSchema,
  type BotReadAction as BotAction,
} from '@canopy/agent-actions/families/bots/actions';
import type { BotChatAddress } from '@canopy/agent-transcript/chat-state/bot-discovery';
export type { BotChatAddress } from '@canopy/agent-transcript/chat-state/bot-discovery';

export {
  APP_ADVISOR_BOT_ID,
  BOT_DECISION_TYPES,
  BOT_MONITOR_TYPES,
  BOT_READ_TYPES as BOT_ACTION_TYPES,
  botDecisionActionSchema,
  botReadActionSchema as botActionSchema,
  botsGetActionSchema,
  botsGetLastAgentResponseActionSchema,
  botsGetLastUserMessageActionSchema,
  botsListActionSchema,
  botsListTaskChatsActionSchema,
  botsListTasksActionSchema,
  botsMonitorListActionSchema,
  botsMonitorStartActionSchema,
  botsMonitorStopActionSchema,
  botsProposeActionSchema,
  botsReadHistoryActionSchema,
  type BotReadAction as BotAction,
  type BotsProposeAction,
  type BotDecisionAction,
  type BotMonitorAction,
  type BotsGetAction,
  type BotsGetLastAgentResponseAction,
  type BotsGetLastUserMessageAction,
  type BotsListAction,
  type BotsListTaskChatsAction,
  type BotsListTasksAction,
  type BotsReadHistoryAction,
} from '@canopy/agent-actions/families/bots/actions';

export type BotRow = {
  botId: string;
  name: string;
  kind?: 'default' | 'custom';
  description?: string | null;
  scope?: 'default' | 'global' | 'pinned';
  pins?: { projectId: string; name: string }[];
  showInSidebar?: boolean;
  revision?: number;
  availability: 'available' | 'unavailable';
  unavailableReason?: string;
  taskCount: number | null;
  capabilities: {
    listTasks: boolean;
    readChats: boolean;
    sendMessages: boolean;
    createTasks: boolean;
    createChats: boolean;
    watchChats: boolean;
  };
};

export type BotTaskRow = Omit<
  Extract<ProjectTaskRow, { kind: 'work_entry' }>,
  'projectId'
> & { botId: string };
export type BotChatRow = BotChatAddress & ChatMetadata & { role?: 'primary' };
export type BotsListResult = PageResult<BotRow>;
export type BotsGetResult = { bot: BotRow };
export type BotsListTasksResult = PageResult<BotTaskRow> & { botId: string };
export type BotsListTaskChatsResult = PageResult<BotChatRow> & {
  botId: string;
  taskId?: string;
};
export type BotLastMessageResult = Omit<LastMessageResult, 'address'> & {
  address: BotChatAddress;
};
export type BotHistoryResult = Omit<HistoryResult, 'address'> & {
  address: BotChatAddress;
};

export function parseBotAction(
  value: unknown,
): { ok: true; action: BotAction } | { ok: false; message: string } {
  const parsed = botActionSchema.safeParse(value);
  if (parsed.success) return { ok: true, action: parsed.data };
  return {
    ok: false,
    message: firstIssueMessage(parsed.error, 'Invalid bot action'),
  };
}
