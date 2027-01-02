import type {
  WorkerAgentTurnLaunch,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { parseBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import {
  APP_ADVISOR_WORKTREE_ID,
  isBotProjectId,
  isWorkflowAssistantScopeId,
  PIPELINE_EDITOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { isSlackAmbientMessageId } from '@canopy/protocol/remote-control/channels';
import { OLLAMA_MODEL_PREFIX } from '../ollama/model-entries';

export type WorkerTurnSurface = WorkerAgentTurnLaunch['surface'];

type AppChatSurface = Extract<
  WorkerTurnSurface,
  'app_advisor' | 'pipeline_editor'
>;

export function appChatSurfaceOf({
  workspaceId,
  worktreeId,
}: Pick<
  WorkerAgentTurnScope,
  'workspaceId' | 'worktreeId'
>): AppChatSurface | null {
  if (isBotProjectId(workspaceId))
    return worktreeId === APP_ADVISOR_WORKTREE_ID ? null : 'app_advisor';
  return workspaceId === PIPELINE_EDITOR_PROJECT_ID &&
    isWorkflowAssistantScopeId(worktreeId)
    ? 'pipeline_editor'
    : null;
}

export function isServedTurnSurface(
  scope: Pick<WorkerAgentTurnScope, 'workspaceId' | 'worktreeId'>,
  surface: WorkerTurnSurface,
): boolean {
  const appChat = appChatSurfaceOf(scope);
  return appChat === null && isBotProjectId(scope.workspaceId)
    ? false
    : surface === (appChat ?? 'worktree');
}

export function keepsNoProviderSession(
  scope: Pick<WorkerAgentTurnScope, 'workspaceId' | 'worktreeId'>,
): boolean {
  return appChatSurfaceOf(scope) === 'pipeline_editor';
}

export function reportsTurnFailure(
  provider: string,
  scope: Pick<WorkerAgentTurnScope, 'workspaceId' | 'worktreeId'>,
): boolean {
  return (
    provider === 'claude' ||
    (provider === 'codex' && !isBotProjectId(scope.workspaceId))
  );
}

export const GOOGLE_RUNS_NO_BOTS =
  'Google subscription models are currently available in workspace chats.';

const BOT_AGENTS: ReadonlySet<string> = new Set([
  'claude',
  'codex',
  'cursor',
  'copilot',
  'opencode',
  'antigravity',
]);

export function runsBotsInWorker(provider: string): boolean {
  return BOT_AGENTS.has(provider);
}

export interface BotAgent {
  readonly providerType?: string | null;
  readonly executionHarness?: string | null;
  readonly model?: string | null;
}

const OWN_MODELS: ReadonlyMap<string, RegExp> = new Map([
  ['codex', /^gpt-[^@]+$/],
  ['opencode', /^opencode:/],
  ['cursor', /^(cursor-default$|cursor:)/],
  ['copilot', /^copilot:/],
]);

export function runsBotAgentInWorker({
  providerType,
  executionHarness,
  model,
}: BotAgent): boolean {
  const onOllama =
    providerType === 'ollama' ||
    (!providerType && model?.startsWith(OLLAMA_MODEL_PREFIX) === true);
  if (onOllama)
    return (
      (executionHarness === 'claude' || executionHarness === 'codex') &&
      (!model || model.startsWith(OLLAMA_MODEL_PREFIX))
    );
  const agent = executionHarness ?? providerType ?? '';
  if (agent === 'claude')
    return model?.startsWith(OLLAMA_MODEL_PREFIX) !== true;
  const ownModel = OWN_MODELS.get(agent);
  return ownModel !== undefined && (!model || ownModel.test(model));
}

export const WORKER_RUNS_BOT_TURNS: boolean = true;

const FIELDS_OF_OTHER_SENDERS = [
  'agentSent',
  'agentSenderProvenance',
  'agentSendSetup',
  'watcherFired',
  'watcherDeliveryId',
  'managedDelegationDeliveryId',
  'delegationNoticeBatchId',
  'internalRow',
  'automationDispatch',
  'automationName',
  'nativeAutomationScheduleId',
  'nativeAutomationRunInputId',
  'botModeOriginsUnrecorded',
] as const;
const CONTEXT_OF_OTHER_SENDERS: ReadonlySet<unknown> = new Set([
  'canopy-watcher-event',
  'agent-sender-context',
]);

export function isBotFreeOrigins(value: unknown): boolean {
  const parsed = parseBotModeOrigins(value);
  return (
    parsed.kind === 'none' ||
    (parsed.kind === 'set' && parsed.origins.length === 0)
  );
}

export function sentByPerson(
  request: Readonly<Record<string, unknown>>,
): boolean {
  const { userMessageId, initiationSource, hiddenContext } = request;
  return (
    !(
      typeof userMessageId === 'string' &&
      isSlackAmbientMessageId(userMessageId)
    ) &&
    (initiationSource === undefined || initiationSource === 'user') &&
    isBotFreeOrigins(request.botModeOrigins) &&
    !CONTEXT_OF_OTHER_SENDERS.has(Reflect.get(Object(hiddenContext), 'kind')) &&
    FIELDS_OF_OTHER_SENDERS.every((field) => request[field] === undefined)
  );
}
