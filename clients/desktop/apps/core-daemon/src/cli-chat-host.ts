import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type {
  RecordedWorkOwnership,
  WorkOwnershipReader,
} from '@canopy/core-runtime/node/agent/host-requests';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  chatTurnLaunchRevisionOf,
  CORE_CHAT_CLI_GRANTS,
  CORE_CHAT_CLI_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_CLI_QUERY_DEFINITIONS,
  CORE_CHAT_CLI_REFUSED_CODE,
  CoreChatLifecycleResultSchema,
  CoreChatMessageSendParamsSchema,
  CoreChatMessageSendResultSchema,
  CoreChatTurnLaunchIntentSchema,
  CoreChatTurnLaunchResultSchema,
  type CoreChatCliNewestTryParams,
  type CoreChatCliNewestTryResult,
  type CoreChatCliRefusal,
  type CoreChatCliSendParams,
  type CoreChatCliSendResult,
  type CoreChatCliStopParams,
  type CoreChatCliStopResult,
  type CoreChatScope,
  type CoreChatTurnLaunchIntent,
  type CoreChatTurnLaunchRefusal,
} from '@canopy/protocol/canopy-core';
import { chatInheritsProjectDefaults } from '@canopy/protocol/plugins/selections';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import type { DaemonChatFileRoots } from './chat-host-file-roots';
import { ChatTurnLaunchAttemptsView } from './chat-host-ports';
import { getProviderForModel } from './chat-repository-port';
import {
  launchRefusalOf,
  readChatTurnLaunchReceipt,
  sentMessageState,
  type SentMessageState,
} from './chat-turn-launch';
import {
  answeredWithoutApp,
  noAppRefusal,
  type NoAppAnswerer,
  type NoAppRefusalCode,
} from './no-app-answers';
import {
  isOrdinaryWorktree,
  isUnapprovableWorkspace,
} from './scoped-caller-places';
import type { PersistedChatTab } from './voice-chat-reads';

export const DAEMON_CLI_CHAT_OPERATIONS = [
  'core.chat.cli.send',
  'core.chat.cli.stop',
  'core.chat.cli.newestTry.get',
] as const;

export interface DaemonCliChatOptions {
  readonly dataRoot: string;
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly requireWriter: () => void;
  readonly launching?: (attemptRef: string) => boolean;
  readonly appConnected: () => boolean;
  readonly newestTry?: (
    chat: CoreChatScope & { readonly chatId: string },
    messageId: string,
  ) => CoreChatCliNewestTryResult;
  readonly startsRetry?: (
    chat: CoreChatScope & { readonly chatId: string },
    messageId: string,
  ) => boolean;
  readonly stopRetry?: (
    chat: CoreChatScope & { readonly chatId: string },
    messageId: string,
    context: CanopyHandlerContext,
  ) => Promise<boolean>;
  readonly workOwnership?: WorkOwnershipReader;
  readonly answersWithoutApp?: () => Pick<NoAppAnswerer, 'decide'> | undefined;
  readonly fileRoots?: DaemonChatFileRoots;
  readonly approvalRevision?: (
    chat: CoreChatScope & { readonly chatId: string },
  ) => number | null;
  readonly lifecycle: RuntimeModule;
  readonly messaging: RuntimeModule;
  readonly launch: RuntimeModule;
  readonly cancel: RuntimeModule;
}

const MESSAGES: Readonly<Record<CoreChatCliRefusal, string>> = {
  login_session_required:
    'Chat from the CLI works only in an SSH or console login on the server, while the background service runs there. Log in to the server, then try again.',
  app_connected:
    'The desktop app is connected to this service. Send the message in the app, or quit the app and try again.',
  place_unsupported:
    'Chat from the CLI works only in a task of one of your own projects. Choose another task.',
  organization_work:
    'This work belongs to an organization. Chat from the CLI works only in your own projects. Use the desktop app for this one.',
  owner_unknown:
    "The record of who owns this project is missing or can't be read, so nothing was sent. Open the project in the desktop app.",
  chat_unavailable:
    "This chat isn't in this task, or it can't take messages. Choose another chat or start a new one.",
  agent_unsupported:
    'Chat from the CLI works only with Claude models. Choose a Claude model, or a chat that uses one.',
  turn_unavailable: "The service can't start an answer on its own right now.",
  not_accepted: 'The message was not accepted. Try again with a new message.',
};

const SAVED_WITHOUT_ANSWER =
  'Your message is saved in the chat, but no answer started. Check the chat before you send it again.';

const CAUSES_OF_LAUNCH_REFUSALS: Partial<
  Record<CoreChatTurnLaunchRefusal, string>
> = {
  native_auth: "The service couldn't use the agent of this chat.",
  model_policy_blocked: "The organization's rules don't allow this model.",
  model_policy_unavailable:
    "The service couldn't confirm that this model can run here.",
  billing_usage_limit: 'You reached your usage limit.',
  billing_choice_changed: 'What pays for this chat changed.',
  billing_choice_missing:
    "The service couldn't confirm what pays for this chat.",
  cwd_unbound: "The service couldn't open the folder of this chat.",
};

const CAUSES_OF_CLI_REFUSALS: Partial<Record<CoreChatCliRefusal, string>> = {
  app_connected: 'The desktop app is connected to this service.',
  organization_work: 'This work belongs to an organization.',
  owner_unknown:
    "The record of who owns this project is missing or can't be read.",
  agent_unsupported: 'Chat from the CLI works only with Claude models.',
};

const noAppCause = (code: NoAppRefusalCode): string =>
  code === 'sign_in_missing'
    ? "The agent isn't signed in on this computer."
    : noAppRefusal(code).reason;

const TURN_CHECK_MS = 60_000;

class CliChatRefusal extends CanopyOperationError {
  constructor(
    payload: ConstructorParameters<typeof CanopyOperationError>[0],
    readonly causeWhenSaved: string | undefined,
  ) {
    super(payload);
  }
}

function refused(
  reason: CoreChatCliRefusal,
  message = MESSAGES[reason],
  cause?: NoAppRefusalCode,
): CanopyOperationError {
  return new CliChatRefusal(
    {
      kind:
        reason === 'login_session_required'
          ? 'permission_denied'
          : 'failed_precondition',
      code: CORE_CHAT_CLI_REFUSED_CODE,
      message,
      details: { reason, ...(cause !== undefined && { cause }) },
      retry: { kind: 'never' },
    },
    cause === undefined ? CAUSES_OF_CLI_REFUSALS[reason] : noAppCause(cause),
  );
}

function savedWithoutAnswer(cause: string | undefined): CoreChatCliSendResult {
  return {
    outcome: 'not_started',
    message:
      cause === undefined
        ? SAVED_WITHOUT_ANSWER
        : `${cause} ${SAVED_WITHOUT_ANSWER}`,
  };
}

function causeOf(error: unknown): string | undefined {
  if (error instanceof CliChatRefusal) return error.causeWhenSaved;
  const reason = launchRefusalOf(error);
  return reason && CAUSES_OF_LAUNCH_REFUSALS[reason];
}

const saidBy = (error: unknown): string | undefined =>
  error instanceof CanopyOperationError ? error.payload.message : undefined;

function usesClaude(tab: PersistedChatTab): boolean {
  const provider =
    tab.providerType ??
    (tab.model === undefined ? undefined : getProviderForModel(tab.model));
  return provider === 'claude';
}

export function createDaemonCliChatModule(
  options: DaemonCliChatOptions,
): RuntimeModule {
  const repository = (): ChatStateV2Repository => {
    const live = options.getRepository();
    if (!live)
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The chats of this service are not ready. Try again.',
        retry: { kind: 'never' },
      });
    return live;
  };

  const contextOf = (
    caller: CanopyHandlerContext['caller'],
    metadata: CanopyHandlerContext['metadata'] = {},
  ): CanopyHandlerContext => ({
    caller: { ...caller, grants: ['core.chat.write'] },
    requestId: randomUUID(),
    signal: new AbortController().signal,
    metadata,
  });

  const call = (
    module: RuntimeModule,
    name: string,
    params: object,
    caller: CanopyHandlerContext['caller'],
    metadata: { readonly idempotencyKey?: string } = {},
  ): Promise<unknown> => {
    const handler = module.handlers.instructions[name];
    if (!handler) throw new Error(`${name} is not served.`);
    return Promise.resolve(handler(params, contextOf(caller, metadata)));
  };

  const requireOwnProject = async (projectId: string): Promise<void> => {
    let owner: RecordedWorkOwnership;
    try {
      owner = (await options.workOwnership?.(projectId)) ?? { kind: 'unknown' };
    } catch {
      owner = { kind: 'unknown', unreadable: true };
    }
    if (owner.kind === 'organization') throw refused('organization_work');
    if (owner.kind !== 'personal') throw refused('owner_unknown');
  };

  const admit = async (
    { projectId, worktreeId }: CoreChatScope,
    { caller }: CanopyHandlerContext,
  ): Promise<void> => {
    if (!caller.grants.includes(CORE_CHAT_CLI_GRANTS.loginSession))
      throw refused('login_session_required');
    options.requireWriter();
    if (
      isUnapprovableWorkspace(projectId) ||
      !isOrdinaryWorktree({ workspaceId: projectId, worktreeId })
    )
      throw refused('place_unsupported');
    await requireOwnProject(projectId);
  };

  const tabOf = async (
    { projectId, worktreeId }: CoreChatScope,
    chatId: string,
  ): Promise<PersistedChatTab | undefined> => {
    const { tabsFile } = await repository().getState(
      { projectId, worktreeId },
      { chatIds: [chatId] },
      { initializeIfMissing: false },
    );
    return tabsFile.tabs.find(({ id }) => id === chatId);
  };

  const requireOwnChat = (tab: PersistedChatTab | undefined): void => {
    if (!tab || tab.readOnly || (tab.kind ?? 'chat') !== 'chat')
      throw refused('chat_unavailable');
    if (
      tab.executionContext !== undefined &&
      parseWorkspaceContext(tab.executionContext)?.kind !== 'personal'
    )
      throw refused('organization_work');
  };

  const stateOf = ({
    scope,
    chatId,
    messageId,
  }: CoreChatCliStopParams): Promise<SentMessageState> =>
    sentMessageState(
      repository(),
      scope,
      chatId,
      messageId,
      options.launching ?? ((): boolean => false),
    );

  const settled = async (
    params: CoreChatCliSendParams,
    cause?: string,
  ): Promise<CoreChatCliSendResult> => {
    const { _meta, scope, chatId, messageId } = params;
    const state = await stateOf({ _meta, scope, chatId, messageId }).catch(
      (): SentMessageState => 'unknown',
    );
    if (state === 'taken') return { outcome: 'started' };
    if (state === 'unknown') return { outcome: 'unknown' };
    if (state !== 'not_running') return { outcome: 'queued' };
    return savedWithoutAnswer(cause);
  };

  const rootOf = async (
    scope: CoreChatScope,
    tab: PersistedChatTab | undefined,
  ): Promise<string | null> =>
    (await options.fileRoots?.voiceRoot?.(scope, tab?.selectedRepoId)) ?? null;

  const savedState = async (
    params: CoreChatCliSendParams,
    isInChat: boolean,
  ): Promise<CoreChatCliSendResult | undefined> => {
    const { scope, chatId, messageId } = params;
    const receipt = await readChatTurnLaunchReceipt(
      repository(),
      scope,
      chatId,
      messageId,
    );
    if (receipt) return settled(params);
    return isInChat ? { outcome: 'unknown' } : undefined;
  };

  const savedDespiteError = async (
    params: CoreChatCliSendParams,
  ): Promise<CoreChatCliSendResult | undefined> => {
    try {
      const tab = await tabOf(params.scope, params.chatId);
      return await savedState(
        params,
        tab?.messages.some(({ id }) => id === params.messageId) === true,
      );
    } catch {
      return { outcome: 'unknown' };
    }
  };

  const requireTurn = async (
    { scope, chatId, newChat }: CoreChatCliSendParams,
    tab: PersistedChatTab | undefined,
    signal: AbortSignal,
  ): Promise<void> => {
    if (options.appConnected()) throw refused('app_connected');
    if (!tab && !newChat) throw refused('chat_unavailable');
    const model = tab ? tab.model : newChat?.model;
    if (
      model === undefined ||
      (tab ? !usesClaude(tab) : getProviderForModel(model) !== 'claude')
    )
      throw refused('agent_unsupported');
    const root = await rootOf(scope, tab);
    if (
      root === null ||
      options.approvalRevision?.({ ...scope, chatId }) == null
    )
      throw refused('place_unsupported');
    const folder = join(options.dataRoot, 'workspaces', scope.projectId);
    const runFolder =
      (await options.fileRoots?.resolveTurnRoot?.(scope, root)) ?? folder;
    const answer = await answeredWithoutApp(
      async () =>
        (await options.answersWithoutApp?.()?.decide(
          {
            owner: { kind: 'personal' },
            project: { projectId: scope.projectId, folder },
            runFolder,
            agent: 'claude',
            model,
            ...(tab?.pluginSelections && { picks: tab.pluginSelections }),
            ...(tab?.disabledGlobalPluginSelections && {
              turnedOff: tab.disabledGlobalPluginSelections,
            }),
            inheritsProjectDefaults: chatInheritsProjectDefaults(tab),
          },
          signal,
        )) ?? noAppRefusal('shell_unreadable'),
      'shell_unreadable',
      AbortSignal.any([signal, AbortSignal.timeout(TURN_CHECK_MS)]),
    );
    if (answer.kind === 'refused')
      throw refused(
        'turn_unavailable',
        `${answer.reason} Nothing was sent.`,
        answer.code,
      );
  };

  const create = async (
    { scope, chatId, newChat }: CoreChatCliSendParams,
    caller: CanopyHandlerContext['caller'],
  ): Promise<void> => {
    if (!newChat) throw refused('chat_unavailable');
    const _meta = { idempotencyKey: `cli-create-${chatId}` };
    const created = CoreChatLifecycleResultSchema.safeParse(
      await call(
        options.lifecycle,
        'core.chat.create',
        {
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          commandId: _meta.idempotencyKey,
          action: {
            type: 'chat.create_tab',
            tabId: chatId,
            providerType: 'claude',
            model: newChat.model,
            approvalMode: 'ask',
          },
          _meta,
        },
        caller,
        _meta,
      ),
    );
    if (!created.success || created.data.outcome === 'rejected')
      throw refused('not_accepted');
  };

  const send = async (
    params: CoreChatCliSendParams,
    context: CanopyHandlerContext,
  ): Promise<CoreChatCliSendResult> => {
    const { scope, chatId, messageId, text } = params;
    const { caller } = context;
    await admit(scope, context);
    const found = await tabOf(scope, chatId);
    if (found) requireOwnChat(found);
    const saved = await savedState(
      params,
      found?.messages.some(({ id }) => id === messageId) === true,
    );
    if (saved && saved.outcome !== 'not_started') return saved;
    try {
      await requireTurn(params, found, context.signal);
    } catch (error) {
      if (!saved || saidBy(error) === undefined) throw error;
      return savedWithoutAnswer(causeOf(error));
    }
    if (!found) await create(params, caller);
    const tab = await tabOf(scope, chatId);
    requireOwnChat(tab);
    if (!tab || !usesClaude(tab)) throw refused('agent_unsupported');
    const cwdRootId = await rootOf(scope, tab);
    const policyRevision = options.approvalRevision?.({ ...scope, chatId });
    if (!cwdRootId || policyRevision == null)
      throw refused('place_unsupported');
    const intent: CoreChatTurnLaunchIntent =
      CoreChatTurnLaunchIntentSchema.parse({
        cwdRootId,
        inputMode: 'typed',
        model: {
          selectedModelId: tab.model ?? null,
          thinkingLevel: tab.modelConfig?.thinkingLevel ?? null,
          speed: tab.modelConfig?.speed ?? null,
          contextWindow: tab.modelConfig?.contextWindow ?? null,
        },
        approval: { mode: 'ask', policyRevision },
        mode: { planMode: null, codexProposalMode: null },
        resume: true,
        reseed: true,
      });
    const place = {
      workspaceId: scope.projectId,
      worktreeId: scope.worktreeId,
    };
    const _meta = { idempotencyKey: `cli-send-${messageId}` };
    let sent: ReturnType<typeof CoreChatMessageSendResultSchema.parse>;
    try {
      sent = CoreChatMessageSendResultSchema.parse(
        await call(
          options.messaging,
          'core.chat.message.send',
          CoreChatMessageSendParamsSchema.parse({
            scope: place,
            chatId,
            commandId: _meta.idempotencyKey,
            messageId,
            text,
            launchIntent: intent,
            _meta,
          }),
          caller,
          _meta,
        ),
      );
    } catch (error) {
      const said = saidBy(error);
      const saved = await savedDespiteError(params);
      if (saved) return saved;
      if (said === undefined) throw error;
      throw refused('not_accepted', said);
    }
    if (
      (sent.outcome !== 'applied' && sent.outcome !== 'already_applied') ||
      sent.messageId !== messageId
    )
      throw refused('not_accepted');
    if (sent.outcome === 'already_applied') {
      const before = await savedState(params, true);
      if (before && before.outcome !== 'not_started') return before;
    }
    if (!sent.launchReceipt) return settled(params);
    try {
      await requireOwnProject(scope.projectId);
      const launchRequestId = randomUUID();
      const launched = CoreChatTurnLaunchResultSchema.parse(
        await call(
          options.launch,
          'core.chat.turn.launch',
          {
            scope: place,
            chatId,
            messageId,
            receipt: sent.launchReceipt,
            launchRequestId,
            intent,
            revision: chatTurnLaunchRevisionOf(intent),
            _meta: { idempotencyKey: launchRequestId },
          },
          caller,
          { idempotencyKey: launchRequestId },
        ),
      );
      switch (launched.disposition) {
        case 'accepted':
        case 'pending':
        case 'main_hosted':
          return { outcome: 'started' };
        case 'parked':
          return { outcome: 'queued' };
        case 'rejected':
        case 'stopped':
          return await settled(
            params,
            CAUSES_OF_LAUNCH_REFUSALS[launched.reason],
          );
        case 'accept_failed':
        case 'outcome_unknown':
          return { outcome: 'unknown' };
      }
    } catch (error) {
      return settled(params, causeOf(error));
    }
  };

  const stopStartingRetry = async (
    params: CoreChatCliStopParams,
    { caller }: CanopyHandlerContext,
  ): Promise<CoreChatCliStopResult['outcome'] | 'runs'> => {
    const { scope, chatId, messageId } = params;
    const chat = { ...scope, chatId };
    if (options.startsRetry?.(chat, messageId) !== true) return 'not_running';
    if (await options.stopRetry?.(chat, messageId, contextOf(caller)))
      return 'stopped';
    const state = await stateOf(params);
    if (state === 'not_running') return 'stopped';
    if (state === 'taken') return 'runs';
    return state === 'unknown' ? 'unconfirmed' : 'still_queued';
  };

  const stop = async (
    params: CoreChatCliStopParams,
    context: CanopyHandlerContext,
  ): Promise<CoreChatCliStopResult> => {
    const { scope, chatId, messageId } = params;
    await admit(scope, context);
    requireOwnChat(await tabOf(scope, chatId));
    const state = await stateOf(params);
    if (state === 'not_running') {
      const outcome = await stopStartingRetry(params, context);
      if (outcome !== 'runs') return { outcome };
    }
    if (typeof state === 'object') return { outcome: 'still_queued' };
    try {
      await call(
        options.cancel,
        'core.chat.turn.cancel',
        { chatId, turnId: messageId, reason: 'user' },
        context.caller,
      );
    } catch (error) {
      const said = saidBy(error);
      if (said === undefined) throw error;
      throw refused('not_accepted', said);
    }
    return { outcome: 'stopped' };
  };

  const newestTry = async (
    { scope, chatId, messageId }: CoreChatCliNewestTryParams,
    context: CanopyHandlerContext,
  ): Promise<CoreChatCliNewestTryResult> => {
    await admit(scope, context);
    requireOwnChat(await tabOf(scope, chatId));
    const known = options.newestTry?.({ ...scope, chatId }, messageId) ?? {
      laterTries: [],
      retry: 'undecided' as const,
    };
    if (known.retry !== 'undecided') return known;
    const newest = known.laterTries[known.laterTries.length - 1] ?? messageId;
    const attempts = new ChatTurnLaunchAttemptsView(
      await repository().getTurnLaunchAttempts(scope),
      0,
    );
    const state = attempts.forMessage(chatId, newest)?.state;
    const neverRan = state === 'rejected' || state === 'stopped';
    return neverRan ? { ...known, retry: 'none' } : known;
  };

  return defineRuntimeModule({
    name: 'core.daemon.cli-chat',
    plane: 'core',
    definitions: {
      queries: {
        'core.chat.cli.newestTry.get':
          CORE_CHAT_CLI_QUERY_DEFINITIONS['core.chat.cli.newestTry.get'],
      },
      instructions: {
        'core.chat.cli.send':
          CORE_CHAT_CLI_INSTRUCTION_DEFINITIONS['core.chat.cli.send'],
        'core.chat.cli.stop':
          CORE_CHAT_CLI_INSTRUCTION_DEFINITIONS['core.chat.cli.stop'],
      },
      streams: {},
    },
    handlers: {
      queries: { 'core.chat.cli.newestTry.get': newestTry },
      instructions: {
        'core.chat.cli.send': send,
        'core.chat.cli.stop': stop,
      },
      streams: {},
    },
  });
}
