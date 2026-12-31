import {
  isAgentModel,
  type ChatSendMessageRequest,
} from '@canopy/desktop-shared/types';
import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
} from '@canopy/core-runtime/runtime/errors';
import { chatHasNativeBackgroundWork } from '@canopy/core-runtime/node/agent/session';
import {
  GOOGLE_RUNS_NO_BOTS,
  runsBotAgentInWorker,
  WORKER_RUNS_BOT_TURNS,
} from '@canopy/core-runtime/node/agent/worker-turn-surface';
import {
  CORE_CHAT_MESSAGE_SEND_BOT_AUTOMATION_OWNER_REVISION,
  CORE_CHAT_MESSAGE_SEND_BOT_AUTOMATION_REVISION,
  CoreChatMessageSendResultSchema,
  type CanopyCallerDescriptor,
  type VoiceBridgeIdentity,
} from '@canopy/protocol/canopy-core';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import { getBotHomeDirForProjectId } from '../lib/paths';
import { browserHandoffs } from '../browser/browser-handoffs';
import { BOT_PAYER_REFUSALS, botPayer } from '../bots/bot-payer';
import { noteDaemonBotTurnProject } from '../bots/turn-context';
import { agentSendOnWire } from '../canopy-runtime/agent-send-wire';
import type { LocalComposerPress } from '../canopy-runtime/local-composer-press';
import type { DaemonHostChatFeature } from '../canopy-runtime/daemon-host-chat-send';
import {
  isMainOnlyChatModel,
  isPersonsMessage,
  type ChatSenderFacts,
} from '../canopy-runtime/chat-send-route-facts';
import { typedChatDaemonError } from '../canopy-runtime/daemon-chat-session';
import { DAEMON_SEND_FIELDS } from '../canopy-runtime/chat-send-wire-fields';
import {
  sendRepeatingWhileBusy,
  whileSendIsWanted,
} from '../canopy-runtime/service-overload-repeat';
import { MessageRefusedBeforeSaveError } from '../lib/message-refusal';
import type { ChatPairingCheck } from '../services/chat-dispatch-authorization';
import {
  assertAutomationMayUseBotChat,
  withOwnerAdvice,
} from './bot-automation-owner';
import { botTurnPayer } from './bot-turn-payer';
import { isStartedByPerson } from './bot-turn-starter';
import {
  resolveBotTurnSelection,
  type BotTurnSelection,
} from './bot-turn-selection';

export interface DaemonBotTurnSend {
  readonly caller?: () => CanopyCallerDescriptor | undefined;
  readonly localComposer?: LocalComposerPress;
  readonly onPromptHandedOff?: (request: ChatSendMessageRequest) => void;
}

type BotSaveStep = 'asked' | 'refused' | 'unanswered' | 'saved';

const REFUSED_KINDS: ReadonlySet<string> = new Set([
  'invalid_argument',
  'permission_denied',
  'failed_precondition',
  'capability_unavailable',
  'not_found',
  'conflict',
]);

const saveStepOf = (error: unknown): BotSaveStep =>
  error instanceof CanopyOperationError && REFUSED_KINDS.has(error.payload.kind)
    ? 'refused'
    : 'unanswered';

export interface DaemonBotTurnChecks {
  readonly feature: DaemonHostChatFeature | undefined;
  readonly remoteBridge: VoiceBridgeIdentity | undefined;
  readonly canCommit: ChatPairingCheck | undefined;
  readonly beforeSave: () => Promise<void>;
  readonly onSave?: (step: BotSaveStep) => void;
  readonly assertCurrent: () => void;
}

export async function daemonBotTurnSelection(
  request: ChatSendMessageRequest,
): Promise<BotTurnSelection | undefined> {
  if (!WORKER_RUNS_BOT_TURNS) return undefined;
  const selection = await resolveBotTurnSelection(request);
  await assertAutomationMayUseBotChat(request, selection);
  if (await staysInApp(request, selection)) return undefined;
  return (await needsNewerService(request, selection)) ? undefined : selection;
}

async function needsNewerService(
  request: ChatSendMessageRequest,
  { executionHarness }: BotTurnSelection,
): Promise<boolean> {
  if (
    !request.automationDispatch &&
    (executionHarness === 'claude' || (await isStartedByPerson(request)))
  )
    return false;
  const { daemonSendsOlderThan } =
    await import('../canopy-runtime/settings-agent-variables');
  return daemonSendsOlderThan(
    request.automationDispatch
      ? CORE_CHAT_MESSAGE_SEND_BOT_AUTOMATION_OWNER_REVISION
      : CORE_CHAT_MESSAGE_SEND_BOT_AUTOMATION_REVISION,
  );
}

type BotTurnChat = Pick<
  ChatSendMessageRequest,
  'projectId' | 'worktreeId' | 'chatId' | 'automationDispatch'
> &
  ChatSenderFacts;

async function paysOnlyInApp(
  request: BotTurnChat,
  model: string,
  agent: 'claude' | 'codex',
): Promise<boolean> {
  const { executionContext } = request.automationDispatch ?? {};
  const workOwner =
    executionContext === undefined
      ? null
      : parseWorkspaceContext(executionContext);
  const payer = await botPayer(
    agent,
    { ...request, ...(workOwner && { workOwner }) },
    model,
  );
  if (payer === 'app' || payer === 'core-daemon') return payer === 'app';
  const appMayHoldIt = payer !== 'damaged' && !isPersonsMessage(request);
  if (appMayHoldIt) return true;
  throw new MessageRefusedBeforeSaveError(BOT_PAYER_REFUSALS[payer]);
}

async function staysInApp(
  request: BotTurnChat,
  selection: BotTurnSelection,
): Promise<boolean> {
  const { model, providerType, executionHarness } = selection;
  if (executionHarness === 'copilot' && isPersonsMessage(request)) {
    const { assertCopilotServiceTakesSends } =
      await import('../copilot/service-refusal');
    await assertCopilotServiceTakesSends();
  }
  const inWorker = runsBotAgentInWorker({
    model,
    providerType,
    executionHarness,
  });
  if (!inWorker && executionHarness === 'antigravity')
    throw new Error(GOOGLE_RUNS_NO_BOTS);
  if (
    !inWorker ||
    isMainOnlyChatModel(model) ||
    chatHasNativeBackgroundWork(
      request.projectId,
      request.worktreeId,
      request.chatId,
    )
  )
    return true;
  const { keptByServiceLogins } =
    await import('../canopy-runtime/daemon-login-kind');
  const kept = await keptByServiceLogins(async () =>
    (await needsAppFacts(request, selection)) ? 'needs_app' : undefined,
  );
  return kept !== undefined;
}

async function needsAppFacts(
  request: BotTurnChat,
  { model, providerType, executionHarness }: BotTurnSelection,
): Promise<boolean> {
  const [{ variablesNeedApp }, { ownPluginsNeedApp }, { botChatNeedsApp }] =
    await Promise.all([
      import('../canopy-runtime/settings-agent-variables'),
      import('../canopy-runtime/own-plugins-need-app'),
      import('./bot-chat-needs-app'),
    ]);
  const { projectId } = request;
  const paidAgent =
    providerType !== 'ollama' &&
    (executionHarness === 'claude' || executionHarness === 'codex')
      ? executionHarness
      : undefined;
  const paidClaude = paidAgent === 'claude';
  if (paidClaude && isAgentModel(model)) {
    const { agentRunsAs } = await import('../canopy-runtime/agent-chat-route');
    if (typeof (await agentRunsAs(model, 'claude', projectId)) === 'string')
      return true;
  }
  const needs = await Promise.all([
    paidAgent
      ? paysOnlyInApp(request, model, paidAgent)
      : botChatNeedsApp(request, { model, executionHarness }),
    variablesNeedApp(projectId, executionHarness, { ownKeyIsLent: paidClaude }),
    executionHarness === 'claude' &&
      ownPluginsNeedApp(projectId, getBotHomeDirForProjectId(projectId)),
  ]);
  return needs.includes(true);
}

function wireRequest(
  request: ChatSendMessageRequest,
  selection: BotTurnSelection,
): ChatSendMessageRequest {
  const { projectId, worktreeId, chatId, userMessageId, text } = request;
  const carried = Object.fromEntries(
    Object.entries(request).filter(
      ([field]) =>
        DAEMON_SEND_FIELDS.has(field) && field !== 'pluginSelections',
    ),
  );
  return {
    ...carried,
    projectId,
    worktreeId,
    chatId,
    userMessageId,
    text,
    ...selection,
  };
}

const HOST_FACTS = [
  'autoResume',
  'resumesInterruptedTurn',
  'hiddenContext',
  'watcherFired',
  'internalRow',
  'agentSent',
  'managedDelegationDeliveryId',
  'botModeOrigins',
  'initiationSource',
  'remoteInput',
] as const satisfies readonly (keyof ChatSendMessageRequest)[];

function hostFacts(
  request: ChatSendMessageRequest,
): Partial<ChatSendMessageRequest> {
  return Object.fromEntries(
    HOST_FACTS.flatMap((field) =>
      request[field] === undefined ? [] : [[field, request[field]]],
    ),
  );
}

type AgentSendWire = Extract<
  ReturnType<typeof agentSendOnWire>,
  { success: true }
>['data'];

function automationOnWire(
  request: ChatSendMessageRequest,
  {
    packageOverlay: _package,
    sharedConnectionWrites: _writes,
    artifactRepublishAutomationId: _republish,
    ...automationDispatch
  }: NonNullable<ChatSendMessageRequest['automationDispatch']>,
): AgentSendWire {
  void _package;
  void _writes;
  void _republish;
  const wire = agentSendOnWire({ ...request, automationDispatch }, true);
  if (!wire.success) throw unserved();
  return wire.data;
}

const unserved = (): Error =>
  canopyCapabilityUnavailableError(
    'A Bot cannot take this message on the background service yet.',
  );

export async function sendBotTurnToDaemon(
  request: ChatSendMessageRequest,
  selection: BotTurnSelection,
  send: DaemonBotTurnSend,
  checks: DaemonBotTurnChecks,
): Promise<'dispatched' | 'already_accepted'> {
  const [
    { agentSenderOf, routeChatSendToDaemon },
    { daemonHostChatCaller },
    { desktopPeer },
    { getDesktopCanopyRuntime },
    { findPreparedBotTurnRoot },
    { chatTurnApprovalRevision },
    { resolveCommittedChatApprovalMode },
    { resolveWorktreeCwd },
    { LOCAL_DESKTOP_AUTHORITY_ID },
    { assertDaemonRunsBotChat },
  ] = await Promise.all([
    import('../canopy-runtime/daemon-chat-send-launch'),
    import('../canopy-runtime/daemon-host-chat-send'),
    import('../canopy-runtime/daemon-chat-main-hosted-peer'),
    import('../canopy-runtime/desktop-runtime-access'),
    import('./bot-turn-home'),
    import('../agent-runs/turn-approval-revision'),
    import('../lib/chat-turn-approval-authority'),
    import('../lib/resolve-worktree'),
    import('../canopy-runtime/desktop-runtime-identity'),
    import('../lib/stored-send-settings'),
  ]);
  const { feature } = checks;
  if (feature === undefined && request.watcherFired) throw unserved();
  const bridge = checks.remoteBridge;
  const { automationDispatch } = request;
  const sender =
    feature === undefined
      ? agentSenderOf({
          ...request,
          turnOverride: undefined,
          automationDispatch: undefined,
        })
      : { kind: 'none' as const };
  if (
    sender.kind === 'invalid' ||
    (bridge && sender.kind !== 'none') ||
    (automationDispatch && sender.kind !== 'proven')
  )
    throw unserved();
  const device = bridge && (await import('./bot-device-send'));
  if (bridge && device) {
    await device.assertDeviceMayOpen(request, selection, bridge);
    request = device.asDeviceOpening(request);
  }
  const proven = 'agentSend' in sender ? sender.agentSend : undefined;
  const agentSend = automationDispatch
    ? automationOnWire(request, automationDispatch)
    : proven;
  const handoffs = browserHandoffs.captureOrigin({
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    chatTabId: request.chatId,
  });
  if (request.contextProjectId !== undefined)
    noteDaemonBotTurnProject(request.userMessageId, request.contextProjectId);
  const mainCaller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'desktop-main-chat',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: ['core.chat.read', 'core.chat.write'],
  };
  const payer =
    feature === undefined
      ? await botTurnPayer(
          request,
          selection,
          !bridge && !agentSend,
          send.localComposer !== undefined,
        )
      : {};
  const connection = new AbortController();
  let saved = false;
  let stopped = false;
  const stillAllowed = (): boolean => {
    try {
      checks.assertCurrent();
      return true;
    } catch {
      return false;
    }
  };
  try {
    const answer = await routeChatSendToDaemon(
      {
        ...wireRequest(request, selection),
        ...payer,
        ...(feature !== undefined && hostFacts(request)),
      },
      {
        ...(!bridge &&
          send.localComposer && { localComposer: send.localComposer }),
        caller: () =>
          feature === undefined
            ? ((agentSend || bridge ? undefined : send.caller?.()) ??
              mainCaller)
            : daemonHostChatCaller(feature),
        ...(feature !== undefined && {
          trustedHostSend: { feature, initiator: 'local' as const },
        }),
        send: async (params, options) => {
          await checks.beforeSave();
          checks.assertCurrent();
          const save = async <T>(run: () => Promise<T>): Promise<T> => {
            checks.onSave?.('asked');
            const sent = await run().catch((thrown: unknown) => {
              const error = typedChatDaemonError(thrown);
              checks.onSave?.(saveStepOf(error));
              throw device
                ? device.deviceSaveRefusal(error)
                : withOwnerAdvice(error);
            });
            checks.onSave?.('saved');
            saved = true;
            return sent;
          };
          const saveWhileCurrent = <T>(run: () => Promise<T>): Promise<T> =>
            whileSendIsWanted(
              {
                assertWanted: checks.assertCurrent,
                recheck: checks.beforeSave,
              },
              () => save(run),
            );
          if (!agentSend && !bridge)
            return saveWhileCurrent(() =>
              getDesktopCanopyRuntime().instruction(
                'core.chat.message.send',
                params,
                options,
              ),
            );
          const client = await desktopPeer.connect(connection.signal);
          checks.assertCurrent();
          const sent = {
            ...params,
            ...(agentSend && { agentSend }),
            ...(bridge && { remoteBridge: bridge }),
            ...(request.botModeOrigins !== undefined && {
              botModeOrigins: request.botModeOrigins,
            }),
          };
          return saveWhileCurrent(async () =>
            CoreChatMessageSendResultSchema.parse(
              await sendRepeatingWhileBusy(
                { chatId: params.chatId, messageId: params.messageId },
                () => client.instruction('core.chat.message.send', sent),
              ),
            ),
          );
        },
        stillAllowed,
        assertCanRun: assertDaemonRunsBotChat,
        findWorkerRoot: findPreparedBotTurnRoot,
        resolveCwd: resolveWorktreeCwd,
        approvalRevision: chatTurnApprovalRevision,
        committedApprovalMode: resolveCommittedChatApprovalMode,
        unnamedTakesCommittedMode: true,
        onStopped: () => {
          stopped = true;
        },
        ...(send.onPromptHandedOff && {
          onPromptHandedOff: send.onPromptHandedOff,
        }),
      },
    ).catch((error: unknown) => {
      throw device
        ? device.deviceSendRefusal(error, { saved, allowed: stillAllowed() })
        : error;
    });
    if (answer === undefined) throw unserved();
    if (stopped && (feature !== undefined || agentSend))
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        message: 'This message was stopped.',
        retry: { kind: 'never' },
      });
    if (feature === undefined && !agentSend)
      for (const id of handoffs) browserHandoffs.release(id);
    return answer.disposition === 'already_accepted'
      ? 'already_accepted'
      : 'dispatched';
  } finally {
    connection.abort();
  }
}
