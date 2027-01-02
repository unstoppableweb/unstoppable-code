import { CHAT_SET_MODEL_REJECTION_REASONS } from '@canopy/core-runtime/node/chat/state/lib/chat-set-model-reducer';
import { randomUUID } from 'node:crypto';
import {
  getChatHarnessOptions,
  isAgentModel,
  isOllamaModel,
  type AgentProviderType,
  type ChatModel,
  type ChatSendMessageRequest,
} from '@canopy/desktop-shared/types';
import { hasLostGatewayRoute } from '@canopy/execution-engine/lib/gateway-model-availability';
import { WORKFLOW_ASSISTANT_MODELS_MESSAGE } from '@canopy/protocol/chat-targets';
import { resolveAgentModelRuntime } from '../agents/agent-model-runtime';
import {
  readHostedTurnSettings,
  type HostedTurnSettings,
} from '../canopy-runtime/daemon-chat-hosted-turn-settings';
import { chatUnread, chatUnreadWhileBusy } from '../lib/chat-send-refusals';
import { requireLaneAwareDefaultSelection } from '../lib/default-model-lane-resolver';
import { readPreferencesFile } from '../lib/preferences-store';
import {
  freshPinAwaitsAssignments,
  resolveFreshPinHarness,
} from '../models/fresh-pin-harness';
import { joinModelHarnessAssignmentsRead } from '../models/model-harness-read-state';
import { readRepeatingWhileBusy } from '../canopy-runtime/service-overload-repeat';
import { readSessionChatSettings } from '../services/session-chat-scope-reads';
import {
  WorkflowChatSendRefusedError,
  workflowSendStopped,
} from './workflow-send-refusal';

const MODEL_GONE =
  'This model is no longer available. Pick another model to continue.';

const AGENT_NOT_SAVED =
  "Couldn't move this chat to the agent of the chosen model, so nothing was sent. Choose the model again, then send again.";

type ReadSettings = Extract<HostedTurnSettings, { readonly status: 'read' }>;

interface SavedAgent {
  readonly providerType?: string | undefined;
  readonly executionHarness?: string | undefined;
}

interface TurnAgent {
  readonly providerType: AgentProviderType;
  readonly executionHarness: 'claude' | 'codex';
}

const chatHarness = (value: unknown): 'claude' | 'codex' | undefined =>
  value === 'claude' || value === 'codex' ? value : undefined;

interface ChatBilling {
  readonly aiCreditsRouting?: unknown;
  readonly subscriptionBillingOverride?: boolean | undefined;
}

interface SavedChat {
  readonly model?: ReadSettings['model'];
  readonly agent: SavedAgent;
  readonly billing?: ChatBilling;
}

export interface WorkflowRun {
  readonly harness: 'claude' | 'codex';
  readonly onOllama: boolean;
  readonly model: ChatModel | undefined;
  readonly billing: ChatBilling;
}

async function readChat(
  request: ChatSendMessageRequest,
): Promise<SavedChat | undefined> {
  const read = await readHostedTurnSettings(request);
  if (read.status === 'missing') return undefined;
  if (read.status === 'unread' && read.busy) throw chatUnreadWhileBusy();
  if (read.status !== 'read' || read.unreadable.includes('pluginSelections'))
    throw chatUnread();
  const { projectId, worktreeId, chatId } = request;
  const chat = await readRepeatingWhileBusy(() =>
    readSessionChatSettings(projectId, worktreeId, chatId),
  );
  if (!chat) throw chatUnread();
  return {
    model: read.model,
    agent: {
      providerType: read.stored.providerType,
      executionHarness: chat.executionHarness,
    },
    billing: {
      aiCreditsRouting: read.stored.aiCreditsRouting,
      subscriptionBillingOverride: read.stored.subscriptionBillingOverride,
    },
  };
}

async function withDefaultOllamaModel(
  request: ChatSendMessageRequest,
  saved: SavedAgent,
): Promise<ChatSendMessageRequest> {
  const provider =
    request.providerType ?? (saved.providerType as AgentProviderType);
  const { model, thinkingLevel } = await requireLaneAwareDefaultSelection(
    await readPreferencesFile(),
    'chat',
    { workspaceId: request.projectId },
    provider,
    false,
  );
  if (!isOllamaModel(model))
    return provider === 'ollama' ? { ...request, model } : request;
  return {
    ...request,
    model,
    thinkingLevel: request.thinkingLevel ?? thinkingLevel,
  };
}

const agentChoices = (model: ChatModel): readonly string[] =>
  isOllamaModel(model) ? ['claude', 'codex'] : getChatHarnessOptions(model);

async function modelOfAgent(
  projectId: string,
  model: ChatModel,
): Promise<ChatModel> {
  try {
    return (await resolveAgentModelRuntime({ projectId, model })).runtimeModel;
  } catch (error) {
    throw error instanceof Error
      ? new WorkflowChatSendRefusedError(error.message)
      : error;
  }
}

async function agentOf(
  request: ChatSendMessageRequest,
  model: ChatModel,
  saved: SavedAgent,
  stopped: AbortSignal,
): Promise<TurnAgent> {
  const runs = isAgentModel(model)
    ? await modelOfAgent(request.projectId, model)
    : model;
  if (hasLostGatewayRoute(runs))
    throw new WorkflowChatSendRefusedError(MODEL_GONE);
  const choices =
    isAgentModel(model) && !isOllamaModel(runs) ? [] : agentChoices(runs);
  const needsChoice =
    !saved.executionHarness &&
    !request.executionHarnessChoice &&
    !request.turnOverride?.executionHarness &&
    freshPinAwaitsAssignments(runs);
  if (needsChoice) {
    await joinModelHarnessAssignmentsRead(stopped);
    if (stopped.aborted) throw workflowSendStopped();
  }
  const chosen = needsChoice
    ? undefined
    : [request.executionHarness, request.providerType, saved.executionHarness]
        .map(chatHarness)
        .find((each) => each !== undefined && choices.includes(each));
  const executionHarness =
    chosen ?? chatHarness(resolveFreshPinHarness(runs, { intent: 'send' }));
  if (!executionHarness)
    throw new WorkflowChatSendRefusedError(WORKFLOW_ASSISTANT_MODELS_MESSAGE);
  return {
    providerType: isOllamaModel(runs) ? 'ollama' : executionHarness,
    executionHarness,
  };
}

const isSaved = (agent: TurnAgent, saved: SavedAgent): boolean =>
  agent.providerType === saved.providerType &&
  agent.executionHarness ===
    (saved.executionHarness ??
      (saved.providerType === 'ollama' ? undefined : saved.providerType));

async function saveAgent(
  { projectId, worktreeId, chatId }: ChatSendMessageRequest,
  model: ChatModel,
  { providerType, executionHarness }: TurnAgent,
  saved: SavedAgent,
): Promise<void> {
  const { dispatchCanonicalChatCommand } = await import('../ipc/chat');
  const save = (
    expected: AgentProviderType | undefined,
  ): ReturnType<typeof dispatchCanonicalChatCommand> =>
    dispatchCanonicalChatCommand(
      {
        schemaVersion: 1,
        projectId,
        worktreeId,
        commandId: `workflow-agent:${chatId}:${randomUUID()}`,
        command: {
          type: 'chat.set_model',
          tabId: chatId,
          model,
          providerType,
          ...((providerType === 'ollama' ||
            getChatHarnessOptions(model).includes(executionHarness)) && {
            executionHarness,
          }),
        },
      },
      expected && { expectedProviderType: expected },
    );
  const before = saved.providerType as AgentProviderType | undefined;
  let result = await save(before);
  if (
    before &&
    result.outcome === 'rejected' &&
    result.reason === CHAT_SET_MODEL_REJECTION_REASONS.waitForTurn
  )
    result = await save(undefined);
  if (result.outcome === 'applied' || result.outcome === 'already_applied')
    return;
  throw new WorkflowChatSendRefusedError(result.reason ?? AGENT_NOT_SAVED);
}

interface NamedAgent {
  readonly request: ChatSendMessageRequest;
  readonly runsOn?: { readonly model: ChatModel; readonly agent: TurnAgent };
}

async function withNamedAgent(
  asked: ChatSendMessageRequest,
  chat: SavedChat,
  stopped: AbortSignal,
): Promise<NamedAgent> {
  const saved = chat.agent;
  const request =
    asked.model === undefined && chat.model == null
      ? await withDefaultOllamaModel(asked, saved)
      : asked;
  const model = request.model ?? chat.model ?? undefined;
  if (!model) return { request };
  const agent = await agentOf(request, model, saved, stopped);
  return { request: { ...request, ...agent }, runsOn: { model, agent } };
}

const harnessOf = (
  { request, runsOn }: NamedAgent,
  saved: SavedAgent,
): 'claude' | 'codex' =>
  runsOn?.agent.executionHarness ??
  chatHarness(request.executionHarness) ??
  chatHarness(request.providerType) ??
  chatHarness(saved.executionHarness) ??
  chatHarness(saved.providerType) ??
  'claude';

const runOf = (named: NamedAgent, chat: SavedChat): WorkflowRun => ({
  harness: harnessOf(named, chat.agent),
  onOllama: (named.runsOn?.agent ?? chat.agent).providerType === 'ollama',
  model: named.runsOn?.model ?? named.request.model ?? chat.model ?? undefined,
  billing: named.request.billing
    ? named.request
    : (chat.billing ?? named.request),
});

function joiningTurn(
  request: ChatSendMessageRequest,
  { providerType }: SavedAgent,
): ChatSendMessageRequest {
  const { executionHarness: _harness, ...joins } = request;
  void _harness;
  return { ...joins, providerType: providerType as AgentProviderType };
}

export async function onSavedWorkflowAgent(
  asked: ChatSendMessageRequest,
  createChat: (request: ChatSendMessageRequest) => Promise<void>,
  assertGoesOn: () => void,
  assertRunsOn: (harness: 'claude' | 'codex') => Promise<void>,
  assertPaidFor: (run: WorkflowRun) => Promise<void>,
  stopped: AbortSignal = new AbortController().signal,
): Promise<ChatSendMessageRequest> {
  let chat = await readChat(asked);
  assertGoesOn();
  if (!chat) {
    const first = await withNamedAgent(asked, { agent: {} }, stopped);
    const run = runOf(first, { agent: {} });
    await assertRunsOn(run.harness);
    await assertPaidFor(run);
    assertGoesOn();
    await createChat(first.request);
    asked = first.request;
    chat = await readChat(asked);
    if (!chat) throw chatUnread();
  }
  const saved = chat.agent;
  if (asked.sendWhileRunning === 'steer' && saved.providerType) {
    const joins = joiningTurn(asked, saved);
    await assertPaidFor(runOf({ request: joins }, chat));
    assertGoesOn();
    return joins;
  }
  const named = await withNamedAgent(asked, chat, stopped);
  const { request, runsOn } = named;
  const run = runOf(named, chat);
  await assertRunsOn(run.harness);
  await assertPaidFor(run);
  assertGoesOn();
  if (runsOn && !isSaved(runsOn.agent, saved))
    await saveAgent(request, runsOn.model, runsOn.agent, saved);
  assertGoesOn();
  return request;
}
