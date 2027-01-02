import { randomUUID } from 'node:crypto';
import type { BrowserWindow } from 'electron';
import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
} from '@canopy/core-runtime/runtime/errors';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import {
  emptyPluginSelections,
  normalizePluginSelections,
} from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { assertFileReferencePaths } from '@canopy/core-runtime/node/chat/host-attachment-prompt';
import {
  CHAT_SCOPE_DELETING_REASON,
  isChatCreateToRepeat,
} from '@canopy/core-runtime/node/chat/state/lib/chat-set-model-reducer';
import {
  getModelSource,
  hasAnySelections,
  IPC_CHANNELS,
  isTerminalBackedInterfaceMode,
  type ApprovalMode,
  type ChatSendMessageRequest,
  type FileReference,
  type PersistedChatMessage,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { pluginSelectionsEqual } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import {
  CORE_CHAT_SEED_NOTICE_MAX_LENGTH,
  CoreChatCreateParamsSchema,
  CoreChatMessageSendHostAttachmentsSchema,
  CoreChatSourceBannerSeedSchema,
  CoreChatUpdateParamsSchema,
  type CanopyCallerDescriptor,
  type CanopyInstructionParams,
} from '@canopy/protocol/canopy-core';
import type { StoredBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import {
  chatTurnApprovalRevision,
  chatTurnPolicyTierRevision,
} from '../agent-runs/turn-approval-revision';
import { findWorkerRoot } from '../agent-runs/turn-runs';
import { appNamedPayer } from '../canopy-runtime/app-named-payer';
import { PICKED_ROUTE } from '../canopy-runtime/chat-send-route-facts';
import { chatLifecycleRoutesToDaemon } from '../canopy-runtime/daemon-chat-lifecycle-route';
import {
  isDaemonSendStopped,
  replayNotSentKind,
  routeChatSendToDaemon,
} from '../canopy-runtime/daemon-chat-send-launch';
import { HOOK_CHAT_FEATURE } from '../canopy-runtime/daemon-chat-seed-trust';
import { assertDaemonChatWriter } from '../canopy-runtime/daemon-chat-session';
import type { DaemonHostChatFeature } from '../canopy-runtime/daemon-host-chat-send';
import { getDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { logMainProcessWarn } from './main-process-logging';
import { lessPermissiveApprovalMode } from './approval-mode-resolution';
import { readRepeatingWhileBusy } from '../canopy-runtime/service-overload-repeat';
import { desktopChatReader, readChatSnapshot } from './chat-snapshot-reader';
import {
  bindWorkOwner,
  namesUnknownAccount,
  readWorkOwner,
} from './main-prompt-account';
import type { MainPromptMainReason } from './main-prompt-daemon-turn';
import type { MainPromptTerminalOutcome } from './main-prompt-terminal';
import {
  isOutcomeUnknown,
  isServiceAway,
} from './rebase-resolution-launch-error';
import { resolveWorktreeCwd } from './resolve-worktree';
import {
  withMainPromptStopWatch,
  type MainPromptStart,
  type MainPromptStopWatch,
} from '../services/main-prompt-stop-watch';
import { sendToWindow } from './window-send';
import { isCoworkWorkspace } from './workspace-registry';

type CreateParams = CanopyInstructionParams<'core.chat.create'>;

type PromptRoute = 'main' | 'daemon' | 'terminal';

export type MainPromptSource = 'hook' | 'person';

export interface MainPromptChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly tab: PersistedChatTab;
  readonly userMessageId: string;
  readonly text: string;
  readonly botModeOrigins?: StoredBotModeOrigins;
}

export interface MainPromptChatHost {
  readonly caller: CanopyCallerDescriptor | undefined;
  readonly getWindow: () => BrowserWindow | null;
  readonly requiresWindow: boolean;
  readonly activateTab: boolean;
  readonly source: MainPromptSource;
  readonly approvalCeiling?: () => Promise<ApprovalMode>;
  readonly confirmSend?: () => Promise<ApprovalMode | undefined>;
  readonly willWait?: (error: unknown) => boolean;
  readonly onStopped?: () => void;
  readonly beforeCreate?: (create: {
    readonly approvalMode: ApprovalMode | undefined;
    readonly save: boolean;
  }) => Promise<boolean>;
  readonly onTurnRefused?: () => void;
  readonly refreshForRetry?: () => Promise<MainPromptChat>;
  readonly onCreated?: () => void | Promise<void>;
}

export type MainPromptOutcome = 'started' | 'removed' | 'cancelled';

export interface AdmittedMainPromptChat {
  readonly start: (replayOf?: MainPromptChat) => Promise<MainPromptOutcome>;
}

const CREATE_UNCONFIRMED = 'create_unconfirmed';

const CREATE_NOT_SAVED = 'create_not_saved';

const SCOPE_DELETING = 'scope_deleting';

function createRefusalReason(created: {
  readonly outcome: string;
  readonly reason?: string;
}): string {
  if (!isChatCreateToRepeat(created)) return 'create_refused';
  return created.reason === CHAT_SCOPE_DELETING_REASON
    ? SCOPE_DELETING
    : CREATE_NOT_SAVED;
}

export function mainPromptFeatureCaller(
  feature: string,
): CanopyCallerDescriptor {
  return {
    principalId: 'local-desktop-user',
    clientInstanceId: `desktop-main:${feature}`,
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: ['core.chat.write'],
  };
}

function refused(
  reason: string,
  message: string,
  kind:
    | 'capability_unavailable'
    | 'failed_precondition' = 'capability_unavailable',
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    message,
    details: { reason, operation: 'core.chat.create' },
    retry: { kind: 'never' },
  });
}

function mentionedFiles({
  tab,
  userMessageId,
}: Pick<MainPromptChat, 'tab' | 'userMessageId'>): FileReference[] {
  return (
    tab.messages
      .find(({ id }) => id === userMessageId)
      ?.blocks.flatMap((block) =>
        block.type === 'file_references' ? block.references : [],
      ) ?? []
  );
}

function startsInTerminal({
  providerType,
  interfaceMode,
}: PersistedChatTab): boolean {
  return (
    providerType === 'claude' && isTerminalBackedInterfaceMode(interfaceMode)
  );
}

function assertServed(
  chat: MainPromptChat,
  route: PromptRoute,
  source: MainPromptSource,
): void {
  const { tab } = chat;
  const fileReferences = mentionedFiles(chat);
  if (fileReferences.length > 0) {
    try {
      assertFileReferencePaths(fileReferences);
      CoreChatMessageSendHostAttachmentsSchema.parse({ fileReferences });
    } catch {
      throw refused(
        'file_references_unserved',
        'The files this prompt references cannot be sent with it.',
      );
    }
  }
  if (route === 'terminal') assertTerminalServed(chat, source);
  if (route === 'daemon') assertDaemonServed(tab);
}

function assertTerminalServed(
  { projectId, tab }: MainPromptChat,
  source: MainPromptSource,
): void {
  if (source === 'hook' && isCoworkWorkspace(projectId)) throw scopeUnserved();
  if (
    source !== 'hook' ||
    namesUnknownAccount(tab) ||
    (tab.model !== undefined &&
      (getModelSource(tab.model) ?? 'claude-managed') !== 'claude-managed')
  )
    throw refused(
      'terminal_unserved',
      'This chat cannot start in the Claude Code terminal.',
    );
}

function assertDaemonServed(tab: PersistedChatTab): void {
  if (tab.executionContext !== undefined && tab.executionContext !== 'personal')
    throw refused(
      'account_unserved',
      'A chat that runs for an organization cannot be started automatically yet.',
    );
  if (
    (tab.executionHarness !== 'claude' && tab.executionHarness !== 'codex') ||
    tab.providerType !== tab.executionHarness
  )
    throw refused(
      'harness_unserved',
      'Only Claude and Codex chats can be started automatically yet.',
    );
}

function withSeedMessages(chat: MainPromptChat): MainPromptChat {
  const system = chat.tab.messages.filter(({ role }) => role === 'system');
  const [banner, notice] = system;
  if (banner?.blocks[0]?.type !== 'hook_info') return chat;
  const text = (notice?.blocks ?? [])
    .map((block) => (block.type === 'text' ? block.text : ''))
    .filter(Boolean)
    .join('\n\n');
  const seed: PersistedChatMessage[] = [
    banner,
    ...(text
      ? [
          {
            id: notice?.id ?? `${banner.id}-notice`,
            role: 'system' as const,
            blocks: [
              {
                type: 'text' as const,
                text:
                  text.length > CORE_CHAT_SEED_NOTICE_MAX_LENGTH
                    ? `${text.slice(0, CORE_CHAT_SEED_NOTICE_MAX_LENGTH - 1)}…`
                    : text,
              },
            ],
            timestamp: banner.timestamp,
          },
        ]
      : []),
  ];
  return {
    ...chat,
    tab: {
      ...chat.tab,
      messages: [
        ...seed,
        ...chat.tab.messages.filter(({ role }) => role !== 'system'),
      ],
    },
  };
}

function assignedHarness({
  model,
  executionHarness,
}: PersistedChatTab): PersistedChatTab['executionHarness'] {
  const source = model === undefined ? undefined : getModelSource(model);
  return source === 'ai-gateway' || source === 'ollama'
    ? executionHarness
    : undefined;
}

function createParams(chat: MainPromptChat, activate: boolean): CreateParams {
  const { tab } = chat;
  const banner = CoreChatSourceBannerSeedSchema.safeParse(
    tab.messages.filter(({ role }) => role === 'system'),
  );
  if (!banner.success)
    throw refused(
      'seed_unserved',
      'This chat has no source banner it can be created with.',
    );
  const commandId = `main-prompt-create:${tab.id}`;
  const executionHarness = assignedHarness(tab);
  const modelConfig =
    tab.modelConfig ??
    (tab.thinkingLevel ? { thinkingLevel: tab.thinkingLevel } : undefined);
  const params = CoreChatCreateParamsSchema.safeParse({
    projectId: chat.projectId,
    worktreeId: chat.worktreeId,
    commandId,
    _meta: { idempotencyKey: commandId },
    action: {
      type: 'chat.create_tab',
      tabId: tab.id,
      seedTab: { id: tab.id, title: tab.title, messages: [...banner.data] },
      title: tab.title,
      ...(tab.providerType && { providerType: tab.providerType }),
      ...(tab.model && { model: tab.model }),
      ...(executionHarness && { executionHarness }),
      ...(modelConfig && { modelConfig }),
      ...(tab.planMode === true && { planMode: true }),
      ...(tab.approvalMode && { approvalMode: tab.approvalMode }),
      ...(tab.pluginSelections &&
        hasAnySelections(tab.pluginSelections) && {
          pluginSelections: tab.pluginSelections,
        }),
      ...(tab.deferredToolsAllowed !== undefined && {
        deferredToolsAllowed: tab.deferredToolsAllowed,
      }),
      ...(tab.selectedRepoId && { selectedRepoId: tab.selectedRepoId }),
      ...(!activate && { activate: false }),
    },
  });
  if (!params.success)
    throw refused(
      'create_fields_unserved',
      'This chat has settings it cannot be created with yet.',
    );
  return params.data;
}

function promptRequest(
  chat: MainPromptChat,
  source: MainPromptSource,
): ChatSendMessageRequest {
  const { tab } = chat;
  const thinkingLevel = tab.modelConfig?.thinkingLevel ?? tab.thinkingLevel;
  const fileReferences = mentionedFiles(chat);
  return {
    projectId: chat.projectId,
    worktreeId: chat.worktreeId,
    chatId: tab.id,
    userMessageId: chat.userMessageId,
    text: chat.text,
    ...(fileReferences.length > 0 && { fileReferences }),
    ...(tab.model && { model: tab.model }),
    ...(thinkingLevel && { thinkingLevel }),
    ...(tab.executionHarness === 'codex' &&
      tab.modelConfig && { modelConfig: tab.modelConfig }),
    ...(tab.planMode === true && { planMode: true }),
    ...(tab.approvalMode && { approvalMode: tab.approvalMode }),
    deferredToolsAllowed: tab.deferredToolsAllowed !== false,
    ...(tab.selectedRepoId && { selectedRepoId: tab.selectedRepoId }),
    ...(source === 'hook' && {
      initiationSource: 'hook' as const,
      ...(chat.botModeOrigins !== undefined && {
        botModeOrigins: chat.botModeOrigins,
      }),
    }),
  };
}

function mainPromptRequest(
  chat: MainPromptChat,
  source: MainPromptSource,
): ChatSendMessageRequest {
  const { tab } = chat;
  const thinkingLevel = tab.modelConfig?.thinkingLevel ?? tab.thinkingLevel;
  const fileReferences = mentionedFiles(chat);
  return {
    projectId: chat.projectId,
    worktreeId: chat.worktreeId,
    chatId: tab.id,
    userMessageId: chat.userMessageId,
    text: chat.text,
    ...(fileReferences.length > 0 && { fileReferences }),
    ...(tab.model && { model: tab.model }),
    ...(thinkingLevel && { thinkingLevel }),
    ...(tab.executionHarness === 'codex' &&
      tab.modelConfig && { modelConfig: tab.modelConfig }),
    ...(tab.providerType && { providerType: tab.providerType }),
    ...(tab.executionHarness && { executionHarness: tab.executionHarness }),
    ...(tab.planMode === true && { planMode: true }),
    ...(tab.approvalMode && { approvalMode: tab.approvalMode }),
    ...(tab.deferredToolsAllowed !== undefined && {
      deferredToolsAllowed: tab.deferredToolsAllowed,
    }),
    ...(tab.selectedRepoId && { selectedRepoId: tab.selectedRepoId }),
    ...(source === 'hook' && {
      initiationSource: 'hook' as const,
      ...(chat.botModeOrigins !== undefined && {
        botModeOrigins: chat.botModeOrigins,
      }),
      ...(tab.pluginSelections &&
        hasAnySelections(tab.pluginSelections) && {
          pluginSelections: tab.pluginSelections,
        }),
    }),
  };
}

async function pickPromptRoute(
  chat: MainPromptChat,
  source: MainPromptSource,
): Promise<{
  readonly route: PromptRoute;
  readonly keptBy?: MainPromptMainReason;
}> {
  const { projectId, worktreeId, tab } = chat;
  if (startsInTerminal(tab)) return { route: 'terminal' };
  const [{ mainPromptMainReason }, { isMainHostedForwardRoute }] =
    await Promise.all([
      import('./main-prompt-daemon-turn'),
      import('../canopy-runtime/daemon-chat-provider-event-route'),
    ]);
  const keptBy = await mainPromptMainReason(chat, source);
  const inMain = isMainHostedForwardRoute({
    send: {
      projectId,
      worktreeId,
      deferredToolsAllowed: tab.deferredToolsAllowed,
      [PICKED_ROUTE]: keptBy === undefined ? 'daemon' : 'main',
    },
  });
  return { route: inMain ? 'main' : 'daemon', keptBy };
}

export async function promptRoute(
  chat: MainPromptChat,
  source: MainPromptSource,
): Promise<PromptRoute> {
  return (await pickPromptRoute(chat, source)).route;
}

function mainHostFeatureOf(
  source: MainPromptSource,
): DaemonHostChatFeature | undefined {
  return source === 'hook' ? HOOK_CHAT_FEATURE : undefined;
}

function scopeUnserved(): CanopyOperationError {
  return refused(
    'scope_unserved',
    'Chats cannot be started automatically in this workspace yet.',
  );
}

async function assertMainServed(
  chat: MainPromptChat,
  source: MainPromptSource,
): Promise<void> {
  if (source === 'hook' && isCoworkWorkspace(chat.projectId))
    throw scopeUnserved();
  const [{ hasMainHostedPeer }, { mainHostedHostSend }] = await Promise.all([
    import('../canopy-runtime/daemon-chat-main-hosted-peer'),
    import('../canopy-runtime/daemon-host-chat-send'),
  ]);
  if (!hasMainHostedPeer())
    throw refused(
      'main_route_unserved',
      'This chat cannot be started automatically yet.',
    );
  const feature = mainHostFeatureOf(source);
  if (feature) mainHostedHostSend(mainPromptRequest(chat, source), feature);
}

async function assertMainAdmits(
  chat: MainPromptChat,
  { source, onTurnRefused }: MainPromptChatHost,
  owner: WorkOwner | undefined,
  open: boolean,
): Promise<void> {
  const [
    { assertMainHostedSendAdmitted },
    { withMainHostedChatReads },
    { assertMainHostedTurnMayStart },
  ] = await Promise.all([
    import('../services/main-hosted-send-checks'),
    import('./chat-tabs-reader'),
    import('../services/chat-service'),
  ]);
  const request = mainPromptRequest(chat, source);
  await withMainHostedChatReads(request, async () => {
    if (!open) await assertMainHostedSendAdmitted(request);
    try {
      await assertMainHostedTurnMayStart(request, {
        hostFeature: mainHostFeatureOf(source),
        ...(chat.tab.executionContext !== undefined && {
          owner: (): Promise<WorkOwner | undefined> => Promise.resolve(owner),
        }),
        ...(!open && { newChat: true }),
      });
    } catch (error) {
      onTurnRefused?.();
      throw error;
    }
  });
}

async function hasWorkerRoot({
  projectId,
  worktreeId,
  tab,
}: MainPromptChat): Promise<boolean> {
  let cwd: string;
  try {
    cwd = resolveWorktreeCwd(projectId, worktreeId, tab.selectedRepoId);
  } catch {
    return false;
  }
  return (
    (await findWorkerRoot({ workspaceId: projectId, worktreeId }, cwd, {
      needsFolder: true,
    })) !== null
  );
}

async function atCurrentMode(
  chat: MainPromptChat,
  { approvalCeiling }: Pick<MainPromptChatHost, 'approvalCeiling'>,
): Promise<MainPromptChat> {
  if (!approvalCeiling) return chat;
  const ceiling = await approvalCeiling();
  const { approvalMode } = chat.tab;
  return {
    ...chat,
    tab: {
      ...chat.tab,
      approvalMode: approvalMode
        ? lessPermissiveApprovalMode(approvalMode, ceiling)
        : ceiling,
    },
  };
}

async function atSendMode(
  chat: MainPromptChat,
  host: MainPromptChatHost,
): Promise<MainPromptChat> {
  const current = await atCurrentMode(chat, host);
  const confirmed = await host.confirmSend?.();
  return confirmed === undefined
    ? current
    : atCurrentMode(current, {
        approvalCeiling: () => Promise.resolve(confirmed),
      });
}

export async function admitMainPromptChat(
  chat: MainPromptChat,
  host: MainPromptChatHost,
): Promise<AdmittedMainPromptChat> {
  const { caller } = host;
  assertDaemonChatWriter(caller, 'core.chat.create');
  if (caller === undefined) throw canopyCapabilityUnavailableError();
  const { route, keptBy } = await pickPromptRoute(chat, host.source);
  if (route === 'main' && keptBy)
    logMainProcessWarn(
      `[main-prompt-chat] Chat ${chat.tab.id} can't go to core-daemon: ${keptBy}`,
    );
  const requested = withSeedMessages(chat);
  assertServed(requested, route, host.source);
  const window = host.getWindow();
  if (host.requiresWindow && (window === null || window.isDestroyed()))
    throw refused(
      'window_unavailable',
      'This chat needs an open window before it can start.',
      'failed_precondition',
    );
  if (
    !chatLifecycleRoutesToDaemon()(
      'core.chat.create',
      createParams(requested, host.activateTab),
      caller,
    )
  )
    throw scopeUnserved();
  if (!(await hasWorkerRoot(requested)))
    throw refused(
      'cwd_unbound',
      'This chat has no folder to run in.',
      'failed_precondition',
    );
  if (route === 'main') await assertMainServed(requested, host.source);
  return {
    start: (replayOf) =>
      startAdmitted(
        requested,
        host,
        caller,
        route,
        replayOf && withSeedMessages(replayOf),
      ),
  };
}

async function isOpen({
  projectId,
  worktreeId,
  tab,
}: MainPromptChat): Promise<boolean> {
  const { tabs } = await readRepeatingWhileBusy(() =>
    readChatSnapshot(
      { projectId, worktreeId },
      desktopChatReader('main-prompt-chat'),
      tab.id,
    ),
  );
  return tabs.items.some(({ chatId }) => chatId === tab.id);
}

function isConflict(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError && error.payload.kind === 'conflict'
  );
}

interface StartProgress {
  created: boolean;
  announced: boolean;
  sentInMain?: { readonly probed: boolean };
  inTerminal?: true;
  retrying: boolean;
  stop: MainPromptStopWatch;
  readonly owner: WorkOwner | undefined;
}

function promptNotRun(): CanopyOperationError {
  return refused(
    'not_admitted',
    "The chat was created, but its prompt didn't run.",
    'failed_precondition',
  );
}

function promptStopped(): CanopyOperationError {
  return refused(
    'stopped',
    'This chat was stopped before its prompt was sent.',
    'failed_precondition',
  );
}

function isPromptNotRun(error: unknown): boolean {
  if (!(error instanceof CanopyOperationError)) return false;
  const { details } = error.payload;
  return (
    typeof details === 'object' &&
    details !== null &&
    'reason' in details &&
    details.reason === 'not_admitted'
  );
}

function showPromptFailure(
  chat: MainPromptChat,
  host: MainPromptChatHost,
  error: unknown,
): void {
  if (host.source === 'hook' && isServiceAway(error)) return;
  sendChatEvent(chat, host, {
    type: 'error',
    error: error instanceof Error ? error.message : String(error),
  });
}

function showPromptStopped(
  chat: MainPromptChat,
  host: MainPromptChatHost,
): void {
  sendChatEvent(chat, host, {
    type: 'result',
    is_error: false,
    result: 'Cancelled',
    canopy_turn_user_message_id: chat.userMessageId,
  });
}

function sendChatEvent(
  { projectId, worktreeId, tab }: MainPromptChat,
  host: MainPromptChatHost,
  data: Readonly<Record<string, unknown>>,
): void {
  sendToWindow(host.getWindow(), IPC_CHANNELS.chatEvent, {
    projectId,
    worktreeId,
    chatId: tab.id,
    data,
  });
}

const APPROVAL_MOVED = 'The approval settings changed while it was starting.';

async function startAdmitted(
  requested: MainPromptChat,
  host: MainPromptChatHost,
  caller: CanopyCallerDescriptor,
  route: PromptRoute,
  replayOf: MainPromptChat | undefined,
): Promise<MainPromptOutcome> {
  const chat = await atCurrentMode(requested, host);
  if ((await promptRoute(chat, host.source)) !== route)
    throw refused(
      'route_changed',
      'Where this chat runs changed while it was starting.',
      'failed_precondition',
    );
  const open = replayOf !== undefined && (await isOpen(chat));
  const params = createParams(
    open && replayOf ? replayOf : chat,
    host.activateTab,
  );
  const owner = await readWorkOwner(chat);
  if (route === 'main') await assertMainAdmits(chat, host, owner, open);
  if (
    host.beforeCreate &&
    !(await host.beforeCreate({
      approvalMode: chat.tab.approvalMode,
      save: !open,
    }))
  )
    return 'cancelled';
  const earlier =
    replayOf === undefined ? undefined : open ? 'open' : 'not_open';
  const start = async (
    stop: MainPromptStopWatch,
  ): Promise<MainPromptOutcome> => {
    try {
      return await startWatched(
        chat,
        params,
        host,
        caller,
        route,
        earlier,
        stop,
        owner,
      );
    } catch (error) {
      if (stop.stopped) host.onStopped?.();
      throw error;
    }
  };
  return route !== 'daemon'
    ? withMainPromptStopWatch(promptTarget(chat), start)
    : start({ stopped: false, pressed: false });
}

function promptTarget({
  projectId,
  worktreeId,
  tab,
  userMessageId,
}: MainPromptChat): MainPromptStart {
  return { projectId, worktreeId, chatId: tab.id, userMessageId };
}

async function startWatched(
  chat: MainPromptChat,
  params: CreateParams,
  host: MainPromptChatHost,
  caller: CanopyCallerDescriptor,
  route: PromptRoute,
  earlier: 'open' | 'not_open' | undefined,
  stop: MainPromptStopWatch,
  owner: WorkOwner | undefined,
): Promise<MainPromptOutcome> {
  const progress: StartProgress = {
    created: false,
    announced: false,
    retrying: earlier === 'open',
    stop,
    owner,
  };
  try {
    return await createAndSend(
      chat,
      params,
      host,
      caller,
      route,
      progress,
      earlier,
    );
  } catch (error) {
    if (!isOutcomeUnknown(error))
      throw host.source === 'hook' &&
        progress.stop.stopped &&
        isServiceAway(error)
        ? promptStopped()
        : error;
    if (progress.sentInMain && !progress.sentInMain.probed) throw error;
    if (progress.inTerminal) throw error;
    if (progress.stop.stopped) throw error;
    progress.retrying = true;
    try {
      const retryChat = host.refreshForRetry
        ? await atCurrentMode(
            withSeedMessages(await host.refreshForRetry()),
            host,
          )
        : chat;
      return await createAndSend(
        retryChat,
        params,
        host,
        caller,
        route,
        progress,
        earlier === 'open' ? 'open' : undefined,
      );
    } catch (second) {
      throw route !== 'daemon' && isPromptNotRun(second) ? second : error;
    }
  }
}

function createdWithPlugins(
  { action }: CreateParams,
  { pluginSelections }: PersistedChatTab,
): boolean {
  const created =
    'pluginSelections' in action ? action.pluginSelections : undefined;
  return pluginSelectionsEqual(
    normalizePluginSelections(created),
    normalizePluginSelections(pluginSelections),
  );
}

async function savePluginsOnOpenChat(
  { projectId, worktreeId, tab }: MainPromptChat,
  caller: CanopyCallerDescriptor,
): Promise<'saved' | 'removed'> {
  const commandId = `plugins-${randomUUID()}`;
  const params = CoreChatUpdateParamsSchema.parse({
    projectId,
    worktreeId,
    commandId,
    action: {
      type: 'chat.patch_tab_settings',
      tabId: tab.id,
      patch: {
        pluginSelections: tab.pluginSelections ?? emptyPluginSelections(),
      },
    },
    _meta: { idempotencyKey: commandId },
  });
  const saved = await getDesktopCanopyRuntime().instruction(
    'core.chat.update',
    params,
    { caller, metadata: { idempotencyKey: commandId } },
  );
  if (saved.outcome === 'not_found') return 'removed';
  if (saved.outcome !== 'applied' && saved.outcome !== 'already_applied')
    throw refused(
      'plugins_not_saved',
      "The chat's plugins could not be saved.",
      'failed_precondition',
    );
  return 'saved';
}

async function createAndSend(
  chat: MainPromptChat,
  params: CreateParams,
  host: MainPromptChatHost,
  caller: CanopyCallerDescriptor,
  route: PromptRoute,
  progress: StartProgress,
  earlier: 'open' | 'not_open' | undefined,
): Promise<MainPromptOutcome> {
  const { projectId, worktreeId, tab } = chat;
  const created = await getDesktopCanopyRuntime()
    .instruction('core.chat.create', params, {
      caller,
      metadata: { idempotencyKey: params.commandId },
    })
    .catch((error: unknown) => {
      if (earlier === undefined || !isConflict(error)) throw error;
      if (earlier === 'not_open' && host.refreshForRetry)
        throw refused(
          CREATE_UNCONFIRMED,
          'An earlier try to create this chat is not settled yet.',
          'failed_precondition',
        );
      return { outcome: 'conflict' as const };
    });
  const { outcome } = created;
  if (
    outcome === 'not_found' ||
    (earlier === 'not_open' &&
      (outcome === 'already_applied' || outcome === 'conflict'))
  )
    return 'removed';
  if (
    outcome !== 'applied' &&
    outcome !== 'already_applied' &&
    !(earlier === 'open' && outcome === 'conflict')
  )
    throw refused(
      createRefusalReason(created),
      'The chat could not be created.',
      'failed_precondition',
    );
  if (!progress.created) {
    progress.created = true;
    await host.onCreated?.();
    if (tab.autoArchive === true)
      logMainProcessWarn(
        `[main-prompt-chat] Chat ${tab.id} will not archive itself when done.`,
      );
  }
  const announce = (): void => {
    if (progress.announced) return;
    progress.announced = true;
    sendToWindow(host.getWindow(), IPC_CHANNELS.chatHookTabStarted, {
      projectId,
      worktreeId,
      chatId: tab.id,
      tab: { ...tab, autoArchive: undefined },
      activateTab: host.activateTab,
    });
  };
  if (route === 'terminal')
    return startInTerminal(chat, host, caller, progress, announce);
  announce();
  if (route === 'main') return sendInMain(chat, host, progress);
  if (host.source === 'hook') {
    if (
      tab.executionContext !== undefined &&
      progress.owner?.kind !== 'personal'
    )
      throw refused(
        'account_changed',
        "This chat's account could not be confirmed.",
        'failed_precondition',
      );
    await bindWorkOwner(chat, progress.owner);
  }
  if (
    (outcome === 'conflict' || !createdWithPlugins(params, tab)) &&
    (await savePluginsOnOpenChat(chat, caller)) === 'removed'
  )
    return 'removed';
  const request = promptRequest(chat, host.source);
  const payer =
    host.source === 'person' &&
    tab.model &&
    (tab.executionHarness === 'claude' || tab.executionHarness === 'codex')
      ? await appNamedPayer(request, tab.executionHarness, tab.model, {
          aiCreditsRouting: tab.aiCreditsRouting,
          subscriptionBillingOverride: tab.subscriptionBillingOverride,
        })
      : {};
  const sent = await routeChatSendToDaemon(
    { ...request, ...payer },
    {
      caller: () => caller,
      send: (sendParams, options) =>
        getDesktopCanopyRuntime().instruction(
          'core.chat.message.send',
          sendParams,
          options,
        ),
      findWorkerRoot,
      resolveCwd: resolveWorktreeCwd,
      approvalRevision: chatTurnApprovalRevision,
      policyTierRevision: chatTurnPolicyTierRevision,
      ...((host.approvalCeiling || host.confirmSend) && {
        committedApprovalMode: async (): Promise<ApprovalMode> => {
          try {
            return (await atSendMode(chat, host)).tab.approvalMode ?? 'ask';
          } catch (error) {
            if (
              isDaemonSendStopped({
                ...promptTarget(chat),
                expectedUserMessageId: chat.userMessageId,
              })
            )
              host.onStopped?.();
            throw error;
          }
        },
      }),
      ...(host.source === 'hook' && {
        trustedHostSend: { feature: HOOK_CHAT_FEATURE, initiator: 'local' },
      }),
      ...(host.onStopped && {
        onStopped: (): void => {
          progress.stop = { stopped: true, pressed: false };
          host.onStopped?.();
        },
      }),
    },
  );
  if (sent === undefined)
    throw refused(
      'route_changed',
      'The chat was created but its first turn could not start.',
    );
  return 'started';
}

async function startInTerminal(
  chat: MainPromptChat,
  host: MainPromptChatHost,
  caller: CanopyCallerDescriptor,
  progress: StartProgress,
  announce: () => void,
): Promise<MainPromptOutcome> {
  const { stop } = progress;
  const failed = (error: unknown): unknown => {
    if (stop.stopped || !host.willWait?.(error))
      showPromptFailure(chat, host, error);
    return error;
  };
  let outcome: MainPromptTerminalOutcome;
  try {
    const { startMainPromptTerminal } = await import('./main-prompt-terminal');
    outcome = await startMainPromptTerminal({
      ...chat,
      checkedOwner: progress.owner,
      fileReferences: mentionedFiles(chat),
      caller,
      getWindow: host.getWindow,
      ...(host.approvalCeiling && { approvalCeiling: host.approvalCeiling }),
      ...(host.confirmSend && { confirmSend: host.confirmSend }),
      stop,
      onLaunching: announce,
      onHandOver: () => {
        progress.inTerminal = true;
      },
    });
  } catch (error) {
    if (isOutcomeUnknown(error)) throw error;
    announce();
    if (stop.pressed && isServiceAway(error)) {
      showPromptStopped(chat, host);
      if (!progress.retrying) return 'started';
      throw error;
    }
    throw failed(error);
  }
  if (outcome === 'removed') return 'removed';
  announce();
  if (outcome === 'started') return 'started';
  if (outcome === 'stopped' && stop.pressed) {
    showPromptStopped(chat, host);
    return 'started';
  }
  if (outcome === 'stopped' && progress.inTerminal) return 'started';
  throw failed(promptNotRun());
}

async function sendInMain(
  chat: MainPromptChat,
  host: MainPromptChatHost,
  progress: StartProgress,
): Promise<MainPromptOutcome> {
  const feature = mainHostFeatureOf(host.source);
  const target = promptTarget(chat);
  const [
    { withChatSendAdmission },
    { withoutBranchNaming },
    { dispatchLocalWorktreeChatMessage },
    { MainHostedPromptNotSentError, unsentMainHostedPrompt, unsentPromptOf },
  ] = await Promise.all([
    import('../services/chat-send-admission'),
    import('../services/chat-send-branch-naming'),
    import('../services/chat-service'),
    import('../canopy-runtime/daemon-chat-provider-event-route'),
  ]);
  let tiersAtRead: number;
  let request: ChatSendMessageRequest;
  try {
    await bindWorkOwner(chat, progress.owner);
    tiersAtRead = chatTurnPolicyTierRevision(target);
    request = mainPromptRequest(await atSendMode(chat, host), host.source);
  } catch (error) {
    if (progress.sentInMain || !host.willWait?.(error))
      showPromptFailure(chat, host, error);
    else if (progress.stop.pressed) {
      showPromptStopped(chat, host);
      if (!progress.retrying) return 'started';
    } else if (progress.stop.stopped)
      showPromptFailure(chat, host, promptNotRun());
    throw error;
  }
  let turnRead = false;
  const failedUnsent = (): CanopyOperationError => {
    const error = promptNotRun();
    showPromptFailure(chat, host, error);
    return error;
  };
  const promptEnd = (): 'unsent' | 'unconfirmed' | undefined => {
    const answer = unsentMainHostedPrompt(target);
    if (answer === undefined) return undefined;
    return answer instanceof MainHostedPromptNotSentError
      ? 'unsent'
      : 'unconfirmed';
  };
  const endQuietly = (): 'started' => {
    if (unsentPromptOf(target) === undefined) showPromptStopped(chat, host);
    return 'started';
  };
  const { stop } = progress;
  const pressedStop = (): boolean =>
    stop.pressed || unsentPromptOf(target)?.pressed === true;
  progress.sentInMain = { probed: feature !== undefined };
  try {
    await withChatSendAdmission(
      target,
      () => {
        turnRead = true;
        return host.approvalCeiling !== undefined &&
          chatTurnPolicyTierRevision(target) !== tiersAtRead
          ? APPROVAL_MOVED
          : undefined;
      },
      () =>
        withoutBranchNaming(target, () =>
          dispatchLocalWorktreeChatMessage(
            request,
            undefined,
            false,
            undefined,
            feature,
            undefined,
            undefined,
            chat.tab.executionContext,
          ),
        ),
    );
  } catch (error) {
    if (host.source === 'hook' && replayNotSentKind(error) === 'unknown')
      throw error;
    const end = promptEnd();
    if (end === 'unconfirmed')
      throw isOutcomeUnknown(error) ? error : new CanopyOutcomeUnknownError();
    const unsent = end === 'unsent';
    if (unsent && pressedStop()) return endQuietly();
    if (turnRead && !unsent) {
      logMainProcessWarn(
        `[main-prompt-chat] The first turn of chat ${target.chatId} ended with an error.`,
        error,
      );
      return 'started';
    }
    if (
      unsent &&
      (isOutcomeUnknown(error) ||
        (host.source === 'hook' && isServiceAway(error)))
    )
      throw failedUnsent();
    if (stop.pressed && !isOutcomeUnknown(error)) {
      if (!progress.retrying) return endQuietly();
      showPromptStopped(chat, host);
      throw error;
    }
    if (!isOutcomeUnknown(error)) showPromptFailure(chat, host, error);
    throw error;
  }
  const end = promptEnd();
  if (end === 'unconfirmed') throw new CanopyOutcomeUnknownError();
  if (!turnRead && end === 'unsent') {
    if (pressedStop()) return endQuietly();
    throw failedUnsent();
  }
  return 'started';
}
