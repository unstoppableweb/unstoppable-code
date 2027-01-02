import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir } from 'node:fs/promises';
import {
  isWorkflowAssistantScopeId,
  PIPELINE_EDITOR_PROJECT_ID,
  type ChatCancelRequest,
  type ChatSendMessageRequest,
} from '@canopy/desktop-shared/types';
import {
  BOT_MODE_ORIGINS_FLOOR,
  type BotModeOrigins,
  type StoredBotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import { CORE_CHAT_MESSAGE_SEND_LAUNCHED_BOTS_REVISION } from '@canopy/protocol/canopy-core';
import { WORKFLOW_ASSISTANT_APP_TOKEN_MESSAGE } from '@canopy/protocol/chat-targets';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import {
  getAppManagedWorkflowAssistantHomeDir,
  resolveAppManagedTurnRoot,
} from '../agent-runs/app-managed-turn-root';
import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
} from '@canopy/core-runtime';
import {
  TURN_VARIABLES_UNREADABLE,
  TURN_VARIABLES_WITHHELD,
} from '@canopy/core-runtime/user-environment';
import { AgentModelSelectionError } from '@canopy/execution-engine/lib/agent-model-selection';
import type { DaemonChatSendLaunchDependencies } from '../canopy-runtime/daemon-chat-send-launch';
import { CREDITS_CANNOT_PAY_MESSAGE } from '@canopy/core-runtime/node/agent/tools-on-turns';
import type { UnservedTurnBilling } from '../canopy-runtime/electron-daemon-owner';
import { updateDaemonChatPlugins } from '../canopy-runtime/daemon-chat-sessions-route';
import { readHostedTurnSettings } from '../canopy-runtime/daemon-chat-hosted-turn-settings';
import { assertDaemonAppliesSessionRules } from '../canopy-runtime/daemon-chat-session-rule-route';
import {
  daemonSendsOlderThan,
  daemonTurnVariables,
  type DaemonTurnVariables,
} from '../canopy-runtime/settings-agent-variables';
import { SERVICE_BUSY_SEND_MESSAGE } from '../canopy-runtime/service-overload-repeat';
import { checkWindowSend } from '../canopy-runtime/window-send-admission';
import { isRefusedBeforeSave } from '../agent-runs/background-service-refusal';
import {
  beginChatTurnPreparation,
  cancelChatTurnPreparations,
  type PendingChatTurnPreparation,
} from '../lib/chat-turn-preparation';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { assertTurnModelGatewayRoute } from '../lib/model-gateway-turn';
import { NoDispatchableModelError } from '../lib/default-model-lane-resolver';
import { getPipelineEditorHomeDir } from '../lib/paths';
import { cancelTransientRetryForChat } from '../lib/transient-error-retry-service';
import {
  resolveWorkflowTurnIdentity,
  runWithWorkflowTurnOwner,
  WorkflowChatScopeAccessError,
  WorkflowTurnOwnerChangedError,
} from './workflow-scope-access';
import {
  namedWorkflowFiles,
  workflowPluginsMatch,
} from './workflow-chat-sends';
import { onSavedWorkflowAgent, type WorkflowRun } from './send-agent';
import {
  WorkflowChatSendRefusedError,
  workflowSendStopped,
} from './workflow-send-refusal';

const PLUGINS_CHANGED =
  "Can't steer this turn with the selected plugins. Queue the message to use the chat's saved plugins.";

export async function resolvePipelineEditorCwd(
  worktreeId: string,
): Promise<string> {
  const home = getAppManagedWorkflowAssistantHomeDir({
    workspaceId: PIPELINE_EDITOR_PROJECT_ID,
    worktreeId,
  });
  if (home !== null) {
    await mkdir(home, { recursive: true, mode: 0o700 });
    return home;
  }
  const cwd = getPipelineEditorHomeDir();
  await mkdir(cwd, { recursive: true });
  return cwd;
}

async function savePickedPlugins(
  request: ChatSendMessageRequest,
): Promise<void> {
  const picked = request.pluginSelections;
  if (!picked) return;
  const match = await workflowPluginsMatch(request, picked);
  if (match === true) return;
  if (request.sendWhileRunning === 'steer')
    throw new WorkflowChatSendRefusedError(
      match === 'busy' ? SERVICE_BUSY_SEND_MESSAGE : PLUGINS_CHANGED,
    );
  const { projectId, worktreeId, chatId } = request;
  const read = await readHostedTurnSettings(request);
  await updateDaemonChatPlugins({
    projectId,
    worktreeId,
    chatId,
    pluginSelections: picked,
    basedOnChatPlugins: {
      pluginSelections:
        read.status === 'read' ? read.stored.pluginSelections : undefined,
    },
  });
}

interface WorkflowAssistantSend {
  readonly request: ChatSendMessageRequest;
  readonly cwd: string;
  readonly owner: WorkOwner;
  readonly launch: Pick<
    DaemonChatSendLaunchDependencies,
    'assertCanRun' | 'botModeOrigins' | 'findWorkerRoot' | 'resolveCwd'
  >;
}

type SendChat = Pick<
  ChatSendMessageRequest,
  'projectId' | 'worktreeId' | 'chatId' | 'userMessageId'
>;

interface SendPlace {
  readonly preparation: PendingChatTurnPreparation;
  readonly stopped: AbortSignal;
  readonly reached: Promise<void>;
  readonly leave: () => void;
}

const lastPlaces = new Map<string, Promise<void>>();
const ownPlace = new AsyncLocalStorage<SendPlace>();

function takePlace({
  projectId,
  worktreeId,
  chatId,
  userMessageId,
}: SendChat): SendPlace {
  const chat = { projectId, worktreeId, chatId };
  const key = JSON.stringify(chat);
  const stop = new AbortController();
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  let leave!: () => void;
  const left = new Promise<void>((resolve) => {
    leave = resolve;
  });
  const preparation = beginChatTurnPreparation({
    ...chat,
    userMessageId,
    onCancel: () => {
      stop.abort();
      reach();
      return Promise.resolve();
    },
  });
  const earlier = lastPlaces.get(key) ?? Promise.resolve();
  void earlier.then(reach);
  const allLeft = earlier.then(() => left);
  lastPlaces.set(key, allLeft);
  void allLeft.then(() => {
    if (lastPlaces.get(key) === allLeft) lastPlaces.delete(key);
  });
  return {
    preparation,
    stopped: stop.signal,
    reached,
    leave: () => {
      preparation.finish();
      leave();
    },
  };
}

export async function inWorkflowSendOrder<T>(
  request: SendChat,
  send: () => Promise<T>,
): Promise<T> {
  const place = takePlace(request);
  try {
    return await ownPlace.run(place, send);
  } finally {
    place.leave();
  }
}

async function inTurn<T>(
  request: SendChat,
  run: (
    preparation: PendingChatTurnPreparation,
    stopped: AbortSignal,
  ) => Promise<T>,
): Promise<T> {
  const place = ownPlace.getStore();
  if (!place) return inWorkflowSendOrder(request, () => inTurn(request, run));
  const { preparation, stopped, reached } = place;
  try {
    await reached;
    const prepared = await run(preparation, stopped);
    if (preparation.cancelled) throw workflowSendStopped();
    return prepared;
  } finally {
    preparation.finish();
  }
}

export function stopPreparingWorkflowSend(
  target: ChatCancelRequest,
  expectedUserMessageId: string | undefined,
): boolean {
  if (target.projectId !== PIPELINE_EDITOR_PROJECT_ID) return false;
  let found = false;
  void cancelChatTurnPreparations(target, ({ cancelled, userMessageId }) => {
    const owned =
      !cancelled &&
      (expectedUserMessageId === undefined ||
        userMessageId === expectedUserMessageId);
    found ||= owned;
    return owned;
  });
  return found;
}

const VARIABLES_REFUSED: Readonly<
  Record<Exclude<DaemonTurnVariables, 'given'>, string>
> = {
  unreadable: TURN_VARIABLES_UNREADABLE,
  only_in_old_file: TURN_VARIABLES_UNREADABLE,
  home_for_codex: TURN_VARIABLES_WITHHELD,
  withheld: TURN_VARIABLES_WITHHELD,
  older_service:
    "This message wasn't sent, because the background service is an older version that can't give the Workflow Assistant the environment variables from your Settings. Restart the app, then send again.",
};

async function assertGetsVariables(harness: 'claude' | 'codex'): Promise<void> {
  const variables = await daemonTurnVariables(
    PIPELINE_EDITOR_PROJECT_ID,
    harness,
  );
  if (variables !== 'given')
    throw new WorkflowChatSendRefusedError(VARIABLES_REFUSED[variables]);
}

const UNPAID: Readonly<Partial<Record<UnservedTurnBilling, string>>> = {
  app_token: WORKFLOW_ASSISTANT_APP_TOKEN_MESSAGE,
  credits_cannot_pay: CREDITS_CANNOT_PAY_MESSAGE,
  billed_route:
    "This message wasn't sent, because this chat's AI Credits, gateway or account proxy can't pay for it on the background service. Check the chat's billing choice or choose another model, then send again.",
  own_key:
    "This message wasn't sent, because the Workflow Assistant can't use your own Claude key on the background service. Choose a model of another provider, then send again.",
};

const PAYER_UNCHECKED =
  "This message wasn't sent, because the app couldn't check what would pay for it. Send it again in a moment. If it keeps happening, choose another model or restart the app.";

const PAYER_CHECK_MS = 15_000;

async function readUnservedBilling(
  { projectId, worktreeId, chatId }: SendChat,
  { model, billing }: WorkflowRun,
  stopped: AbortSignal,
): Promise<UnservedTurnBilling | undefined> {
  const { DaemonOwnerNotConnectedError, unservedTurnBilling } =
    await import('../canopy-runtime/electron-daemon-owner');
  const late = new AbortController();
  const timer = setTimeout(
    () => late.abort(new Error('The payer check took too long.')),
    PAYER_CHECK_MS,
  );
  const until = AbortSignal.any([stopped, late.signal]);
  const read = (): Promise<UnservedTurnBilling | undefined> =>
    unservedTurnBilling(
      'claude',
      {
        projectId,
        worktreeId,
        chatId,
        aiCreditsRouting: billing.aiCreditsRouting,
        subscriptionBillingOverride: billing.subscriptionBillingOverride,
      },
      model ?? '',
      until,
    );
  try {
    return await read().catch((error: unknown) => {
      if (until.aborted || error instanceof DaemonOwnerNotConnectedError)
        throw error;
      return read();
    });
  } finally {
    clearTimeout(timer);
  }
}

async function assertPaidFor(
  chat: SendChat,
  run: WorkflowRun,
  stopped: AbortSignal,
  assertGoesOn: () => void,
): Promise<void> {
  if (run.harness !== 'claude' || run.onOllama) return;
  let unserved: UnservedTurnBilling | undefined;
  try {
    unserved = await readUnservedBilling(chat, run, stopped);
  } catch (error) {
    assertGoesOn();
    logMainProcessWarn(
      "[workflow-send] Couldn't check what pays for a message, so it was refused",
      { error: error instanceof Error ? error.name : 'unknown' },
    );
    throw new WorkflowChatSendRefusedError(PAYER_UNCHECKED);
  }
  assertGoesOn();
  const why = unserved && UNPAID[unserved];
  if (why) throw new WorkflowChatSendRefusedError(why);
}

async function createChat(
  request: ChatSendMessageRequest,
  assertGoesOn: () => void,
): Promise<void> {
  const { ensureHostedChat } = await import('../services/chat-service');
  const { executionHarnessChoice: _choice, ...named } = request;
  void _choice;
  await ensureHostedChat(
    named,
    { beforeCommit: assertGoesOn },
    new AbortController().signal,
    true,
  );
}

function asSendRefusal(error: unknown): unknown {
  if (
    error instanceof WorkflowChatSendRefusedError ||
    isRefusedBeforeSave(error)
  )
    return error;
  return error instanceof WorkflowChatScopeAccessError ||
    error instanceof WorkflowTurnOwnerChangedError ||
    error instanceof NoDispatchableModelError ||
    error instanceof AgentModelSelectionError ||
    (error instanceof CanopyOperationError &&
      error.payload.kind === 'capability_unavailable')
    ? Object.assign(new WorkflowChatSendRefusedError(error.message), {
        cause: error,
      })
    : error;
}

const BOTS_NEED_NEWER_SERVICE =
  "The background service is older than the app, so it can't check what a Bot may do here. Nothing was sent. Restart the app, then try again.";

async function botsBehind(
  { initiationSource }: ChatSendMessageRequest,
  named: BotModeOrigins | undefined,
): Promise<StoredBotModeOrigins | undefined> {
  if (initiationSource !== 'app_advisor') return undefined;
  if (await daemonSendsOlderThan(CORE_CHAT_MESSAGE_SEND_LAUNCHED_BOTS_REVISION))
    throw new WorkflowChatSendRefusedError(BOTS_NEED_NEWER_SERVICE);
  return named ?? BOT_MODE_ORIGINS_FLOOR;
}

export async function prepareWorkflowAssistantSend(
  request: ChatSendMessageRequest,
  namedBots?: BotModeOrigins,
): Promise<WorkflowAssistantSend> {
  const { projectId, worktreeId, chatId, userMessageId } = request;
  if (
    projectId !== PIPELINE_EDITOR_PROJECT_ID ||
    !isWorkflowAssistantScopeId(worktreeId)
  )
    throw canopyCapabilityUnavailableError();
  cancelTransientRetryForChat({ projectId, worktreeId, chatId }, 'manual-send');
  return inTurn(request, async (preparation, stopped) => {
    const assertGoesOn = (): void => {
      checkWindowSend(userMessageId);
      if (preparation.cancelled) throw workflowSendStopped();
    };
    try {
      const turn = await resolveWorkflowTurnIdentity(
        { projectId, worktreeId },
        userMessageId,
      );
      return await runWithWorkflowTurnOwner(turn, async () => {
        assertGoesOn();
        const botModeOrigins = await botsBehind(request, namedBots);
        assertGoesOn();
        const cwd = await resolvePipelineEditorCwd(worktreeId);
        const named = await namedWorkflowFiles(worktreeId, request);
        assertGoesOn();
        const onAgent = await onSavedWorkflowAgent(
          named,
          (first) => createChat(first, assertGoesOn),
          assertGoesOn,
          assertGetsVariables,
          (run) => assertPaidFor(named, run, stopped, assertGoesOn),
          stopped,
        );
        await assertTurnModelGatewayRoute(
          onAgent.model,
          onAgent.providerType,
          turn.originOwner,
          'before-save',
          { deferToPolicy: true },
        );
        await assertDaemonAppliesSessionRules(onAgent);
        assertGoesOn();
        await savePickedPlugins(onAgent);
        assertGoesOn();
        const {
          assistantMode: _mode,
          pluginSelections: _plugins,
          sdkSessionId: _session,
          startFreshSession: _fresh,
          executionHarnessChoice: _choice,
          planMode: _plan,
          ...sent
        } = onAgent;
        void [_mode, _plugins, _session, _fresh, _choice, _plan];
        return {
          request:
            botModeOrigins === undefined
              ? sent
              : { ...sent, initiationSource: 'user' },
          cwd,
          owner: turn.originOwner,
          launch: {
            ...(botModeOrigins !== undefined && { botModeOrigins }),
            assertCanRun: () => runWithWorkflowTurnOwner(turn, () => undefined),
            findWorkerRoot: (scope) => resolveAppManagedTurnRoot(scope),
            resolveCwd: () => cwd,
          },
        };
      });
    } catch (error) {
      throw asSendRefusal(error);
    }
  });
}
