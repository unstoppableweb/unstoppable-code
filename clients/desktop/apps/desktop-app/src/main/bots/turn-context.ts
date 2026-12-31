import { chatAddressPrompt } from '@canopy/desktop-shared/lib/chat-address-prompt';
import { getCanonicalAppAdvisorToolKey } from '@canopy/desktop-shared/lib/app-advisor-tools';
import { isOllamaModel, resolveModelAlias } from '@canopy/desktop-shared/types';
import { buildUserOverallPreferencesBlock } from '@canopy/execution-engine/lib/global-instructions';
import {
  BotTurnToolDefinitionSchema,
  JIRA_ISSUE_TRACKER_PROVIDER_ID,
  namesFirstBotAgents,
  WORKER_AGENT_BOT_APP_TOOLS,
  WORKER_AGENT_BOT_DAEMON_TOOLS,
  type BotTurnContext,
  type BotTurnContextRequest,
  type BotTurnJoinRequest,
  type BotTurnRefusal,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_PROJECT_ID,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { isAppAdvisorLedgerToolKey } from '@canopy/desktop-shared/lib/app-advisor-tools';
import { SLACK_AMBIENT_UNAVAILABLE_REFUSAL } from '@canopy/protocol/remote-control/hosted-channels';
import { botModeDaemonHarnessRefusal } from '../app-advisor/bot-mode-gate';
import { daemonBotTurnJoinKey } from '../app-advisor/typed-steer-admission';
import { messagingTurnGuidanceFor } from '../app-advisor/messaging-turn-guidance';
import { orchestratorPrompts } from '../app-advisor/system-prompt-lazy';
import { canopyMemoryEnabled } from '../lib/canopy-memory-setting';
import { readPreferencesFile } from '../lib/preferences-store';
import { isIssueTrackerOffered } from '../canopy-runtime/issue-tracker-rollout';
import { isBotDecisionsEnabled } from './bot-decisions-rollout';
import { assertBotTurnHomeAvailable } from './bot-home';
import { readTabHoldsEgress } from './bot-mode-origins';
import { isBotModesEnabled } from './bot-modes-rollout';
import { isBotWorkEnabled } from './bot-work-rollout';
import { BOT_PAYER_REFUSALS, botPayer } from './bot-payer';
import { BOT_DECISIONS_PROMPT } from './decisions-prompt';
import { isBotsExperimentEnabled } from './gate';
import {
  BOT_IDENTITY_TURN_END,
  resolveBotTurnIdentity,
  type BotTurnIdentity,
} from './identity-block';
import { botMemoryPromptFor } from './memory-prompt';
import {
  isLocalPersonBotMessage,
  prepareBotChatMemorySession,
  type BotChatMemorySession,
} from './memory-session';
import { BOT_WORK_PROMPT } from './work-prompt';

const BOT_TURN_TOOL_KEYS: ReadonlySet<string> = new Set([
  ...WORKER_AGENT_BOT_APP_TOOLS,
  ...WORKER_AGENT_BOT_DAEMON_TOOLS,
]);

const TURN_PROJECTS_MAX = 256;
const turnProjects = new Map<string, string>();

export function noteDaemonBotTurnProject(
  messageId: string,
  projectId: string,
): void {
  turnProjects.set(messageId, projectId);
  const [oldest] = turnProjects.keys();
  if (turnProjects.size > TURN_PROJECTS_MAX && oldest !== undefined)
    turnProjects.delete(oldest);
}

export interface BotTurnPrompt {
  readonly systemPrompt: string;
  readonly identity: BotTurnIdentity | null;
  readonly workTools: boolean;
}

async function composeBotTurnPrompt(turn: {
  readonly botId: BotId;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly ambient: boolean;
  readonly holdsEgress: boolean;
  readonly contextProjectId?: string;
  readonly messagingGuidance: string | null;
  readonly memorySession: BotChatMemorySession;
}): Promise<BotTurnPrompt> {
  const { botId, projectId, worktreeId, chatId, memorySession } = turn;
  const memoryPrompt = botMemoryPromptFor(memorySession);
  const workTools =
    memorySession.tools &&
    isBotWorkEnabled() &&
    !turn.ambient &&
    !turn.holdsEgress &&
    !(await readTabHoldsEgress(
      { projectId, worktreeId, chatId },
      { askOnce: true },
    ));
  const identity = await resolveBotTurnIdentity(botId, {
    ambientTurn: turn.ambient,
    workTools,
    ...(turn.contextProjectId === undefined
      ? {}
      : { contextProjectId: turn.contextProjectId }),
  });
  return {
    identity,
    workTools,
    systemPrompt: [
      orchestratorPrompts().APP_ADVISOR_SYSTEM_PROMPT,
      ...(isIssueTrackerOffered(JIRA_ISSUE_TRACKER_PROVIDER_ID)
        ? [orchestratorPrompts().JIRA_LINKS_PROMPT]
        : []),
      ...(identity === null ? [] : [identity.systemPrompt]),
      ...(turn.messagingGuidance === null ? [] : [turn.messagingGuidance]),
      ...(memoryPrompt === null ? [] : [memoryPrompt]),
      ...(workTools ? [BOT_WORK_PROMPT] : []),
      ...(workTools && isBotDecisionsEnabled() ? [BOT_DECISIONS_PROMPT] : []),
      chatAddressPrompt({ botId, taskId: worktreeId, chatId }),
    ].join('\n\n'),
  };
}

type BotTurnTool = BotTurnContext['tools'][number];

function botTurnTool(
  tool: Omit<BotTurnTool, 'inputSchema'> & { readonly inputSchema: unknown },
): BotTurnTool {
  const inputSchema: unknown = JSON.parse(JSON.stringify(tool.inputSchema));
  return BotTurnToolDefinitionSchema.parse({ ...tool, inputSchema });
}

async function botTurnTools(
  { chat, harness }: BotTurnContextRequest,
  memoryTools: boolean,
  workTools: boolean,
): Promise<BotTurnContext['tools']> {
  const decisionTool = memoryTools && isBotModesEnabled();
  const { advisorInterfaceTools } =
    await import('../canopy-tools/agent-chat-interface');
  const interfaceTools = advisorInterfaceTools(chat.chatId);
  const includeLedger =
    chat.projectId === APP_ADVISOR_PROJECT_ID && namesFirstBotAgents(harness);
  if (harness === 'codex') {
    const { buildAppAdvisorDynamicToolSpecs } =
      await import('../app-advisor/codex-dynamic-tools');
    return buildAppAdvisorDynamicToolSpecs({
      includeLedger,
      includeMemory: memoryTools,
      includeUiState: interfaceTools.includes('ui.get_current_ui_state'),
      includeShowFiles:
        interfaceTools.includes('ui.show_files') ||
        interfaceTools.includes('ui.app_advisor.show_files'),
      includeDecision: decisionTool,
      includeWork: workTools,
    }).flatMap((spec) => {
      const key =
        spec.type === 'function'
          ? getCanonicalAppAdvisorToolKey(spec.name)
          : null;
      return spec.type === 'function' && key && BOT_TURN_TOOL_KEYS.has(key)
        ? [
            botTurnTool({
              key,
              name: spec.name,
              description: spec.description,
              inputSchema: spec.inputSchema,
            }),
          ]
        : [];
    });
  }
  const { APP_ADVISOR_MAIN_MCP_TOOLS, appAdvisorRouteTools } =
    await import('../mcp/canopy-route-tools');
  const offered = appAdvisorRouteTools(
    {
      providerType: harness,
      interfaceTools,
      ...(memoryTools && { appAdvisorMemoryTools: { provider: harness } }),
      ...(decisionTool && { appAdvisorDecisionTool: true }),
      ...(workTools && { appAdvisorWorkTools: true }),
      appAdvisorRuntime: {
        startForkedAgent: () => Promise.reject(new Error('Not started here.')),
      },
    },
    harness !== 'cursor',
  );
  const feed = includeLedger
    ? APP_ADVISOR_MAIN_MCP_TOOLS.filter(({ canonicalKey }) =>
        isAppAdvisorLedgerToolKey(canonicalKey),
      )
    : [];
  return [...offered, ...feed]
    .filter(({ canonicalKey }) => BOT_TURN_TOOL_KEYS.has(canonicalKey))
    .map(({ canonicalKey, name, description, inputSchema }) =>
      botTurnTool({
        key: canonicalKey,
        name,
        description,
        inputSchema,
      }),
    );
}

export async function botTurnJoinForDaemon({
  chat,
}: BotTurnJoinRequest): Promise<{ joinKey: string | null }> {
  const botId = await assertBotTurnHomeAvailable(chat.projectId);
  return { joinKey: await daemonBotTurnJoinKey(chat, botId) };
}

export const BOT_TURN_PLUGINS_NEED_APP =
  "This message wasn't sent, because one of your Claude Code plugins can't be loaded where this turn would run. Send it again, and it runs with the plugin.";

async function pluginsNeedAppNow(projectId: string): Promise<boolean> {
  const { ownPluginsNeedApp } =
    await import('../canopy-runtime/own-plugins-need-app');
  const { getBotHomeDirForProjectId } = await import('../lib/paths');
  return ownPluginsNeedApp(projectId, getBotHomeDirForProjectId(projectId));
}

export const BOT_TURN_VARIABLES_NEED_APP =
  "This message wasn't sent, because a variable from your Settings may not reach the Bot where this turn would run. Send it again, and it runs in the app.";

async function variablesNeedAppNow(
  projectId: string,
  { harness, model }: Pick<BotTurnContextRequest, 'harness' | 'model'>,
): Promise<boolean> {
  const { variablesNeedApp } =
    await import('../canopy-runtime/settings-agent-variables');
  return variablesNeedApp(projectId, harness, {
    ownKeyIsLent: !isOllamaModel(model),
  });
}

export const BOT_TURN_PAYER_NEEDS_APP =
  "This message wasn't sent, because the account that would pay for it can only be used in the app. Send it again, and it runs in the app.";

async function codexPayerRefusal({
  chat,
  model,
}: Pick<BotTurnContextRequest, 'chat' | 'model'>): Promise<string | null> {
  if (isOllamaModel(model)) return null;
  const payer = await botPayer('codex', chat, model);
  if (payer === 'core-daemon') return null;
  return payer === 'app' ? BOT_TURN_PAYER_NEEDS_APP : BOT_PAYER_REFUSALS[payer];
}

async function refusalSinceHandOver(
  request: BotTurnContextRequest,
): Promise<string | null> {
  const { harness } = request;
  const { projectId } = request.chat;
  if (harness === 'claude' && (await pluginsNeedAppNow(projectId)))
    return BOT_TURN_PLUGINS_NEED_APP;
  if (await variablesNeedAppNow(projectId, request))
    return BOT_TURN_VARIABLES_NEED_APP;
  return harness === 'codex' ? codexPayerRefusal(request) : null;
}

export async function botTurnContextForDaemon(
  request: BotTurnContextRequest,
): Promise<BotTurnContext | BotTurnRefusal> {
  const { projectId, worktreeId, chatId } = request.chat;
  const botId = await assertBotTurnHomeAvailable(projectId);
  if (request.ambient && request.harness !== 'claude')
    return { refusal: SLACK_AMBIENT_UNAVAILABLE_REFUSAL };
  const refusal = await botModeDaemonHarnessRefusal(
    projectId,
    request.harness,
    request.origins,
  );
  if (refusal !== null) return { refusal };
  const moved = await refusalSinceHandOver(request);
  if (moved !== null) return { refusal: moved };
  const preferences = await readPreferencesFile();
  const canopyMemory = await canopyMemoryEnabled(preferences);
  const messagingGuidance = await messagingTurnGuidanceFor(
    projectId,
    worktreeId,
    chatId,
  );
  const memorySession = await prepareBotChatMemorySession({
    projectId,
    chatId,
    startsNewSession: request.providerSessionId === null,
    sdkSessionId: request.providerSessionId ?? undefined,
    experimentOn: isBotsExperimentEnabled(),
    memoryOn: canopyMemory,
    executionHarness: request.harness,
  });
  const contextProjectId = turnProjects.get(request.messageId);
  const { systemPrompt, identity, workTools } = await composeBotTurnPrompt({
    botId,
    projectId,
    worktreeId,
    chatId,
    ambient: request.ambient,
    ...(contextProjectId !== undefined && { contextProjectId }),
    holdsEgress:
      request.origins.kind === 'floor' && request.origins.egress === 'held',
    messagingGuidance,
    memorySession:
      preferences.localMemoryEnabled && !canopyMemory
        ? { ...memorySession, memoryOn: false }
        : memorySession,
  });
  const recalls =
    !request.ambient &&
    memorySession.tools &&
    request.startedByPerson &&
    isLocalPersonBotMessage({ chatId, userMessageId: request.messageId });
  const memory = recalls
    ? await import('../memory/local/prepare')
        .then(({ prepareBotMemoryContext }) =>
          prepareBotMemoryContext({
            userText: request.userText,
            projectId,
            worktreeId,
          }),
        )
        .catch(() => null)
    : null;
  const joinKey = await daemonBotTurnJoinKey(request.chat, botId, {
    mode: identity?.shownMode ?? null,
  });
  const chats = preferences.globalInstructions?.chats;
  return {
    systemPromptAppend: systemPrompt,
    globalInstructionsBlock:
      request.providerSessionId === null && chats
        ? buildUserOverallPreferencesBlock(chats, {
            harness: isOllamaModel(request.model) ? 'ollama' : request.harness,
            model: resolveModelAlias(request.model),
            workspaceType: 'app-advisor',
          })
        : null,
    turnBlock:
      identity === null
        ? null
        : `${identity.turnBlock}\n${BOT_IDENTITY_TURN_END}`,
    guidance: request.ambient
      ? orchestratorPrompts().SLACK_AMBIENT_TURN_GUIDANCE
      : null,
    memory: memory?.renderedBlock ?? null,
    tools: await botTurnTools(request, memorySession.tools, workTools),
    joinKey,
  };
}
