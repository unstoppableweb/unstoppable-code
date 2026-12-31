import type {
  BotsGetLastAgentResponseAction,
  BotsGetLastUserMessageAction,
  BotsReadHistoryAction,
} from '@canopy/desktop-shared/lib/bot-discovery';
import type { CoworkWorkEntryData } from '@canopy/desktop-shared/types';
import {
  BOT_PRIMARY_SCOPE_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import {
  isBotPrimaryScopeTask,
  NO_PRIMARY_CHAT_MESSAGE,
  resolveBotPrimaryAddress,
} from '../../bots/primary-chat';
import { isBotTaskId } from '../../bots/bot-task-eligibility';
import {
  admitBotEffect,
  captureBotEffectAdmission,
  type BotEffectAdmission,
} from '../../bots/bot-effect-admission';
import {
  ADVISOR_ACCESS_DISABLED,
  ADVISOR_ACCESS_DISABLED_MESSAGE,
  decideAppAdvisorAccessForCaller,
} from '../../lib/app-advisor-project-agent-access';
import {
  resolveProjectSavedOwner,
  type ResolvedProjectOwner,
} from '../../lib/project-owner';
import { getWorkspaceContextService } from '../../lib/workspace-context-service';
import type { BotChatReadContext } from '../chat-target';
import { chatTurnOutcomes } from '@canopy/core-runtime/node/chat/state/services/chat-event-projection';
import { DiscoveryError } from '../errors';
import type { ProjectDiscoveryCaller } from '../index';
import { readProjectEntries } from '../sources';
import { readTaskRuntimeSnapshot } from '../runtime-state';
import { botChatRow } from './rows';
import { ensureBotRegistryLoaded, requireBot } from './registry';

export type BotReadAction =
  | BotsGetLastUserMessageAction
  | BotsGetLastAgentResponseAction
  | BotsReadHistoryAction;

export interface BotAccessContext {
  accountEpoch: number;
  caller: ProjectDiscoveryCaller;
  owner: ResolvedProjectOwner | null;
  gate: { allowed: true };
}

export function botAccessAgent(
  caller: ProjectDiscoveryCaller,
): { projectId: string; worktreeId: string } | null {
  if (caller.kind === 'app_advisor') return null;
  if (caller.kind === 'pipeline') {
    return caller.agentOrigin && !isBotProjectId(caller.agentOrigin.projectId)
      ? {
          projectId: caller.agentOrigin.projectId,
          worktreeId: caller.agentOrigin.worktreeId,
        }
      : null;
  }
  return { projectId: caller.projectId, worktreeId: caller.worktreeId };
}

async function assertGate(caller: ProjectDiscoveryCaller): Promise<void> {
  const agent = botAccessAgent(caller);
  if (!agent) return;
  const decision = await decideAppAdvisorAccessForCaller(agent);
  if (!decision.allowed)
    throw new DiscoveryError(
      ADVISOR_ACCESS_DISABLED,
      decision.reason === 'owner_unknown'
        ? 'The project owner could not be determined. Orchestrator bot actions are unavailable until the owner can be verified.'
        : ADVISOR_ACCESS_DISABLED_MESSAGE,
    );
}

export async function requireBotAccess(
  caller: ProjectDiscoveryCaller,
): Promise<BotAccessContext> {
  await assertGate(caller);
  const service = getWorkspaceContextService();
  await service.initialize();
  await service.whenIdle();
  const accountEpoch = service.accountEpoch();
  const agent = botAccessAgent(caller);
  const owner = agent
    ? await resolveProjectSavedOwner(agent)
    : caller.kind === 'pipeline'
      ? caller.owner
      : null;
  await service.whenIdle();
  await assertGate(caller);
  if (accountEpoch !== service.accountEpoch())
    throw new DiscoveryError(
      'cursor_context_changed',
      'This bot context changed. Restart the request.',
    );
  if (owner?.kind === 'unknown')
    throw new DiscoveryError(
      ADVISOR_ACCESS_DISABLED,
      'The project owner could not be determined. Orchestrator bot actions are unavailable until the owner can be verified.',
    );
  return { accountEpoch, caller, owner, gate: { allowed: true } };
}

export function isBotTaskEligible(entry: CoworkWorkEntryData): boolean {
  return isBotTaskId(entry.id);
}

export async function readBotEntries(
  botId: string,
): Promise<CoworkWorkEntryData[]> {
  await ensureBotRegistryLoaded();
  const bot = requireBot(botId);
  return (await readProjectEntries(bot.projectId)).entries.filter(
    isBotTaskEligible,
  );
}

export async function resolveBotReadBinding(
  action: BotReadAction,
  caller: ProjectDiscoveryCaller,
): Promise<{
  admission: BotEffectAdmission;
  binding: string;
  context: BotChatReadContext;
}> {
  const admission = await captureBotEffectAdmission({ caller });
  try {
    return await bindBotRead(action, admission);
  } catch (error) {
    if (!(error instanceof DiscoveryError)) throw error;
    await admitBotEffect(admission, () => undefined);
    throw error;
  }
}

async function bindBotRead(
  action: BotReadAction,
  capture: Awaited<ReturnType<typeof captureBotEffectAdmission>>,
): Promise<{
  admission: BotEffectAdmission;
  binding: string;
  context: BotChatReadContext;
}> {
  await admitBotEffect(capture, () => ensureBotRegistryLoaded());
  const { bot, resolution } = await admitBotEffect(capture, () => ({
    bot: requireBot(action.botId),
    resolution: resolveBotPrimaryAddress(action),
  }));
  if (resolution.kind === 'no_primary')
    throw new DiscoveryError('not_found', NO_PRIMARY_CHAT_MESSAGE);
  const address = resolution.address;
  const admission = capture.withBot(
    bot.botId,
    resolution.kind === 'primary' ? resolution.primary : undefined,
  );
  try {
    const primaryScope = isBotPrimaryScopeTask(bot.botId, action.taskId);
    const entry =
      primaryScope || action.taskId === BOT_PRIMARY_SCOPE_ID
        ? undefined
        : (await readBotEntries(bot.botId)).find(
            (candidate) => candidate.id === action.taskId,
          );
    if (
      (action.taskId === BOT_PRIMARY_SCOPE_ID && !primaryScope) ||
      (action.taskId !== BOT_PRIMARY_SCOPE_ID && !entry)
    )
      throw new DiscoveryError('not_found', 'Task was not found.');
    const snapshot = await readTaskRuntimeSnapshot(
      bot.projectId,
      address.taskId,
    );
    const tab = snapshot.tabsFile.tabs.find(
      (candidate) =>
        candidate.id === address.chatId && candidate.kind !== 'file',
    );
    if (!tab) throw new DiscoveryError('not_found', 'Chat was not found.');
    const row = botChatRow(bot.botId, address.taskId, tab, snapshot);
    const context: BotChatReadContext = {
      kind: 'bot',
      address,
      projectType: 'cowork',
      scope: {
        workspaceId: bot.projectId,
        worktreeId: address.taskId,
        chatId: tab.id,
      },
      row,
      turnOutcomes: chatTurnOutcomes(tab),
    };
    return await admitBotEffect(admission, () => ({
      admission,
      context,
      binding: JSON.stringify({
        access: capture.access,
        address: context.address,
        scope: context.scope,
        task:
          entry === undefined
            ? { id: BOT_PRIMARY_SCOPE_ID }
            : {
                id: entry.id,
                createdAt: entry.createdAt,
                title: entry.title,
                status: entry.status,
                pinned: entry.pinned,
              },
        chat: {
          createdAt: row.createdAt,
          title: row.title,
          retentionState: row.retentionState,
          providerType: row.providerType,
          executionHarness: row.executionHarness,
        },
        type: action.type,
        filters:
          action.type === 'bots.read_history'
            ? {
                query: action.query?.toLowerCase(),
                roles: action.roles ? [...action.roles].sort() : undefined,
                order: action.order,
              }
            : undefined,
      }),
    }));
  } catch (error) {
    await admitBotEffect(admission, () => undefined);
    throw error;
  }
}
