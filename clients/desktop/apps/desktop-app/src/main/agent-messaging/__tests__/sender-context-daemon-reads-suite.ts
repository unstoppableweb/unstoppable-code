import { tmpdir } from 'node:os';
import { projectHostedTurnSettings } from '@canopy/core-runtime/node/chat/hosted-turn-settings';
import type {
  ApprovalMode,
  ApprovalRule,
  ChatSendMessageRequest,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { TRUSTED_SEND_INTENT } from '../../canopy-runtime/__tests__/trusted-host-send-connection-suite';
import type { BotLivenessSource } from '@canopy/protocol/bot-liveness';
import {
  CORE_CHAT_COPILOT_SECRETS_REVISION,
  CORE_CHAT_HOSTED_TURN_ARCHIVED_REVISION,
  CORE_CHAT_HOSTED_TURN_QUERY_DEFINITIONS,
  WorkerPipelineOwnerRequestSchema,
  type CoreChatHostedTurnSettingsGetResult,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_BOT_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { DEFAULT_COWORK_WORKSPACE_ID } from '@canopy/protocol/ui-labels';
import type { AgentPortError } from '@canopy/agent-actions';
import type * as EnvironmentPort from '../../agent-actions/desktop-environment-port';
import type * as DiscoveryErrors from '../../project-discovery/errors';
import type * as SenderContextModule from '../sender-context';
import { forgetDoMock } from '../../../__tests__/forgetDoMock';

interface StoredChat {
  readonly id: string;
  readonly stale?: boolean;
  readonly readOnly?: boolean;
  readonly noFacts?: boolean;
}

const SENDER = {
  projectId: 'sender-p',
  worktreeId: '11111111-1111-4111-8111-111111111111',
  chatId: 's',
};
const TARGET = {
  projectId: 'target-p',
  worktreeId: '22222222-2222-4222-8222-222222222222',
  chatId: 't',
};
const isTarget = (projectId: string): boolean =>
  projectId === TARGET.projectId || projectId === DEFAULT_COWORK_WORKSPACE_ID;
const BOT_PROJECT = 'app-advisor';
const CUSTOM_BOT: BotId = `bot_${'0'.repeat(26)}`;
const EMPTY_ENTRY = 'empty-w';
const LIVE: Record<string, StoredChat> = {
  [SENDER.projectId]: { id: SENDER.chatId },
  [BOT_PROJECT]: { id: SENDER.chatId },
  [projectIdForBotId(CUSTOM_BOT)]: { id: SENDER.chatId },
  [TARGET.projectId]: { id: TARGET.chatId },
  [DEFAULT_COWORK_WORKSPACE_ID]: { id: TARGET.chatId },
};
const CREATED = '2026-12-21T00:00:00.000Z';
const ENTRIES = {
  version: 1,
  entries: [
    { id: EMPTY_ENTRY, createdAt: CREATED },
    { id: SENDER.worktreeId, createdAt: CREATED },
    { id: TARGET.worktreeId, createdAt: CREATED },
  ],
};

interface AdmissionErrors {
  readonly UnreadApprovalsError: typeof EnvironmentPort.UnreadApprovalsError;
  readonly AgentPortError: typeof AgentPortError;
}

type SenderKind = 'code' | 'cowork' | 'bot' | 'pipeline';

interface WorkflowBot {
  readonly botId: BotId;
  readonly saved: BotLivenessSource | 'unreadable';
}

function capturedSender(
  kind: SenderKind,
  workflowBot?: WorkflowBot,
): {
  readonly sender: Record<string, unknown>;
  readonly owner: Record<string, unknown>;
  readonly agentOrigin?: Record<string, unknown>;
} {
  if (kind === 'pipeline')
    return {
      sender: { kind, executionId: 'run', pipelineId: 'flow', stepId: 'step' },
      owner: { kind: 'personal' },
      agentOrigin: {
        ...SENDER,
        ...(workflowBot && { projectId: projectIdForBotId(workflowBot.botId) }),
      },
    };
  const chat = { taskId: SENDER.worktreeId, chatId: SENDER.chatId };
  if (kind === 'bot')
    return {
      sender: { kind, botId: 'app_advisor', ...chat },
      owner: { kind: 'none' },
    };
  return {
    sender: {
      kind: 'project',
      projectType: kind,
      projectId: SENDER.projectId,
      ...chat,
    },
    owner: { kind: 'personal' },
  };
}

type StoredApprovals = Pick<
  Partial<PersistedChatTab>,
  'approvalMode' | 'sessionApprovalRules'
>;

interface SavedApprovals {
  sender: {
    readonly state: 'open' | 'archived' | 'gone' | 'unreachable';
    readonly has?: StoredApprovals;
  };
  target: StoredApprovals;
  unreadTargetRules?: boolean;
  revision: number;
}

const DENIES_PUSH: ApprovalRule = {
  id: 'deny-push',
  behavior: 'deny',
  target: { kind: 'command', pattern: 'git push' },
  createdAt: CREATED,
  origin: 'prompt',
};
const DENIES_UNSERVABLE: ApprovalRule = {
  ...DENIES_PUSH,
  target: { kind: 'command', pattern: 'x'.repeat(16_385) },
};
const SETTINGS = 'core.chat.hostedTurnSettings.get';

const storedTab = (id: string, has: StoredApprovals): PersistedChatTab => ({
  id,
  title: id,
  createdAt: CREATED,
  messages: [],
  providerType: 'codex',
  model: 'gpt-5.4',
  ...has,
});

function answerSettings(
  { sender, revision }: SavedApprovals,
  params: unknown,
): CoreChatHostedTurnSettingsGetResult {
  const query = CORE_CHAT_HOSTED_TURN_QUERY_DEFINITIONS[SETTINGS];
  const asked = query.params.parse(params);
  if (sender.state === 'unreachable') throw new Error('It is restarting.');
  if (
    asked.includeArchived &&
    revision < CORE_CHAT_HOSTED_TURN_ARCHIVED_REVISION
  )
    throw new Error('This revision knows no archived chats.');
  if (
    sender.state === 'gone' ||
    (sender.state === 'archived' && !asked.includeArchived)
  )
    return { chat: null };
  return query.result.parse({
    chat: {
      ...projectHostedTurnSettings(storedTab(asked.chatId, sender.has ?? {})),
      ...(sender.state === 'archived' && { archived: true }),
    },
  });
}

function approvalMocks(saved: SavedApprovals): Record<string, () => unknown> {
  const noRules = { rules: [], unreadable: false };
  return {
    '../../lib/chat-tabs-reader': overriding('../../lib/chat-tabs-reader', {
      readChatTabsFile: (projectId: string) => {
        if (projectId === TARGET.projectId)
          return Promise.resolve({
            tabs: [storedTab(TARGET.chatId, saved.target)],
          });
        const { state, has } = saved.sender;
        return Promise.resolve({
          tabs: state === 'open' ? [storedTab(SENDER.chatId, has ?? {})] : [],
        });
      },
    }),
    '../../lib/resolve-worktree': overriding('../../lib/resolve-worktree', {
      resolveWorktreeCwd: () => tmpdir(),
    }),
    '../../approvals/approval-rule-sources': overriding(
      '../../approvals/approval-rule-sources',
      {
        readWorkspaceApprovalRuleTier: (projectId: string) =>
          Promise.resolve({
            ...noRules,
            unreadable:
              saved.unreadTargetRules === true &&
              projectId === TARGET.projectId,
          }),
        readGlobalApprovalRuleTier: () => Promise.resolve(noRules),
        protectedApprovalFileWritePaths: () => Promise.resolve([]),
        protectedApprovalWriteOnlyPaths: () => Promise.resolve([]),
        resolvePersistedApprovalMode: (
          _projectId: string,
          _worktreeId: string,
          mode: ApprovalMode = 'auto',
        ) => Promise.resolve(mode),
      },
    ),
    '../../integration/claude-terminal-session-service': overriding(
      '../../integration/claude-terminal-session-service',
      {
        getClaudeTerminalSessionService: () => ({
          getState: () => undefined,
        }),
      },
    ),
    '../../canopy-runtime/daemon-chat-hosted-turn-settings': overriding(
      '../../canopy-runtime/daemon-chat-hosted-turn-settings',
      {},
    ),
    '../../canopy-runtime/daemon-chat-session': overriding(
      '../../canopy-runtime/daemon-chat-session',
      {
        openDaemonChatSession: () =>
          Promise.resolve({
            manifest: {
              schemaRevisions: new Map([[SETTINGS, saved.revision]]),
            },
            query: (_operation: string, params: unknown) =>
              Promise.resolve().then(() => answerSettings(saved, params)),
          }),
      },
    ),
  };
}

function overriding(
  path: string,
  overrides: Record<string, unknown>,
): () => unknown {
  return () =>
    new Proxy(jest.requireActual<Record<string, unknown>>(path), {
      get: (actual, name): unknown =>
        Reflect.get(Object.hasOwn(overrides, name) ? overrides : actual, name),
    });
}

function daemonSnapshot(
  { workspaceId, worktreeId }: { workspaceId: string; worktreeId: string },
  chats: Record<string, StoredChat>,
  archived: readonly string[],
): unknown {
  const empty =
    worktreeId === EMPTY_ENTRY ||
    (worktreeId === TARGET.worktreeId) !== isTarget(workspaceId);
  const chat = empty ? undefined : chats[workspaceId];
  const facts = chat?.stale
    ? {
        staleSession: { droppedMessageLength: 4, droppedFileReferenceCount: 0 },
      }
    : {};
  return {
    workspaceId,
    worktreeId,
    revision: 1,
    tabs: {
      activeTabId: chat?.id ?? '',
      items: chat
        ? [
            {
              chatId: chat.id,
              kind: 'chat',
              title: `Chat ${chat.id}`,
              createdAt: '2026-12-21T00:00:00.000Z',
              readOnly: chat.readOnly === true,
              unread: false,
              todos: [],
              taskTodos: [],
              ...(!chat.noFacts && { facts }),
            },
          ]
        : [],
    },
    archives: empty
      ? []
      : archived.map((chatId) => ({ chatId, title: chatId })),
    runtimeByChatId: {},
    queue: [],
  };
}

async function ownerAnswer(
  request: ChatSendMessageRequest,
  {
    targetProjectId,
    aborted,
  }: { readonly targetProjectId?: string; readonly aborted?: boolean } = {},
): Promise<unknown> {
  const { answerAgentSendCheckOwnerRequest } =
    await import('../../canopy-runtime/agent-send-check-owner-responder');
  const { result } = await answerAgentSendCheckOwnerRequest(
    {
      request: WorkerPipelineOwnerRequestSchema.parse({
        action: 'owner.chat.agentSend.check',
        projectId: targetProjectId ?? request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
        messageId: request.userMessageId,
        agentSend: {
          agentSent: request.agentSent,
          provenance: request.agentSenderProvenance,
          hiddenContext: request.hiddenContext,
          ...(request.agentSendSetup && { setup: request.agentSendSetup }),
        },
      }),
    },
    aborted ? AbortSignal.abort() : new AbortController().signal,
  );
  return result.status === 'owner' &&
    result.value.kind === 'chat.agentSend.check'
    ? result.value.answer
    : result;
}

async function recheck(
  options: {
    readonly chats?: Record<string, StoredChat>;
    readonly archived?: readonly string[];
    readonly unreachable?: boolean;
    readonly unreadEntries?: boolean;
    readonly tasks?: {
      readonly of: 'sender' | 'target';
      readonly read: 'unreadable' | 'partial';
    };
    readonly missesSenderTaskOnce?: boolean;
    readonly unloadedProjects?: readonly string[];
    readonly toChats?: boolean;
    readonly archivedTask?: boolean;
    readonly unreadArchive?: boolean;
    readonly missingProject?: boolean;
    readonly target?: Record<string, unknown>;
    readonly targetProjectId?: string;
    readonly setup?: boolean;
    readonly admitsOnlyNewTask?: boolean;
    readonly inTerminal?: boolean;
    readonly admits?: (errors: AdmissionErrors) => Error;
    readonly authorizes?: (errors: typeof DiscoveryErrors) => Error;
    readonly authorityMoves?: boolean;
    readonly approvalsMove?: boolean;
    readonly aborted?: boolean;
    readonly sender?: SenderKind;
    readonly workflowBot?: WorkflowBot;
    readonly coworkTarget?: boolean;
    readonly saved?: SavedApprovals;
    readonly deliver?: (
      request: ChatSendMessageRequest,
      withAuthority: typeof SenderContextModule.withAgentSenderAuthority,
      revalidate: typeof SenderContextModule.revalidateAgentSenderRequest,
    ) => Promise<void>;
  } = {},
): Promise<{
  readonly error: unknown;
  readonly answer: unknown;
  readonly mainReads: jest.Mock;
}> {
  const chats = options.chats ?? LIVE;
  const archived = options.archived ?? [];
  const kind = options.sender ?? 'code';
  const mainReads = jest.fn(() => Promise.reject(new Error('daemon_owned')));
  const entries = {
    ...ENTRIES,
    entries: ENTRIES.entries.filter(
      ({ id }) => !options.archivedTask || id !== SENDER.worktreeId,
    ),
  };
  let missesNextList = false;
  const missesList = (): boolean => {
    const misses = missesNextList;
    missesNextList = false;
    return misses;
  };
  const daemon = jest.fn(
    (
      _operation: string,
      { scope }: { scope: { workspaceId: string; worktreeId: string } },
    ) => {
      if (kind === 'code' && scope.workspaceId === SENDER.projectId)
        missesNextList = options.missesSenderTaskOnce === true;
      return Promise.resolve(daemonSnapshot(scope, chats, archived));
    },
  );
  let generation = 0;
  const mocks: Record<string, () => unknown> = {
    '../../services/chat-state-construction-gate': overriding(
      '../../services/chat-state-construction-gate',
      { isChatStateConstructionAdmitted: () => false },
    ),
    '../../lib/chat-tabs-reader': overriding('../../lib/chat-tabs-reader', {
      readChatTabsFile: mainReads,
    }),
    '../../lib/chat-archives': overriding('../../lib/chat-archives', {
      readChatArchivesFile: mainReads,
    }),
    '../../lib/cowork-work-entries-file': overriding(
      '../../lib/cowork-work-entries-file',
      {
        readWorkEntriesFile: () =>
          Promise.resolve(
            options.missesSenderTaskOnce
              ? { ...entries, entries: [] }
              : entries,
          ),
      },
    ),
    '../../lib/work-entry-repository': overriding(
      '../../lib/work-entry-repository',
      {
        workEntryRepository: {
          readStrict: () =>
            options.unreadEntries
              ? Promise.reject(new Error('The task list cannot be read.'))
              : Promise.resolve(entries),
          readIfPresent: () => Promise.resolve(entries),
        },
      },
    ),
    '../../bots/store-runtime': overriding('../../bots/store-runtime', {
      readBotRegistryLoadState: (_store: unknown, botId: BotId) => {
        const saved =
          options.workflowBot?.botId === botId
            ? options.workflowBot.saved
            : undefined;
        return Promise.resolve(
          saved === 'unreadable'
            ? { status: saved, record: null }
            : { status: 'loaded', record: saved ?? null },
        );
      },
    }),
    '../../canopy-runtime/desktop-runtime': overriding(
      '../../canopy-runtime/desktop-runtime',
      {
        getActiveDesktopRuntimeIfAccepting: () =>
          options.unreachable
            ? undefined
            : { daemonChatStatePort: {}, query: daemon },
        ...(options.unloadedProjects && {
          getActiveDesktopRuntime: () => ({
            queryWorkspaceListForLegacyIpc: () =>
              Promise.resolve({
                legacyAuthority: { authority: 'ok' },
                legacyResult: {
                  items: [],
                  warnings: options.unloadedProjects?.map((workspaceId) => ({
                    workspaceId,
                    message: 'Its settings cannot be read.',
                  })),
                },
              }),
          }),
        }),
      },
    ),
    '../../pipeline-editor/workflow-scope-access': overriding(
      '../../pipeline-editor/workflow-scope-access',
      { assertWorkflowChatScopeAccess: () => Promise.resolve() },
    ),
    '../../services/background-execution-context': overriding(
      '../../services/background-execution-context',
      {
        resolveBackgroundWorkspaceTarget: (projectId: string) =>
          Promise.resolve({
            workspaceType:
              (kind === 'cowork' && projectId === SENDER.projectId) ||
              (options.coworkTarget && isTarget(projectId))
                ? 'cowork'
                : 'single-repo',
          }),
      },
    ),
    '../../lib/workspace-persistence': overriding(
      '../../lib/workspace-persistence',
      {
        readWorkspaceWorktreesDetailed: (projectId: string) =>
          Promise.resolve({
            authority:
              options.tasks &&
              projectId ===
                { sender: SENDER, target: TARGET }[options.tasks.of].projectId
                ? options.tasks.read
                : projectId === SENDER.projectId && missesList()
                  ? 'unreadable'
                  : 'ok',
            worktrees: [
              ...(options.archivedTask ? [] : [{ uuid: SENDER.worktreeId }]),
              { uuid: TARGET.worktreeId, ...options.target },
            ],
          }),
      },
    ),
    '../../lib/project-owner': overriding('../../lib/project-owner', {
      resolveProjectSavedOwner: ({ projectId }: { projectId: string }) =>
        Promise.resolve({
          kind:
            options.missingProject && projectId === SENDER.projectId
              ? 'unknown'
              : 'personal',
        }),
      isMissingProjectTarget: () =>
        Promise.resolve(options.missingProject === true),
    }),
    '../../lib/archived-containers': overriding(
      '../../lib/archived-containers',
      {
        readArchivedContainerManifest: () =>
          options.unreadArchive
            ? Promise.reject(new Error('The archive cannot be read.'))
            : Promise.resolve(
                options.archivedTask
                  ? { archivedAt: CREATED, lockedAt: CREATED }
                  : null,
              ),
        archivedContainerHoldsChatReadOnly: () => Promise.resolve(true),
      },
    ),
    '../../services/watcher-delivery-authority': overriding(
      '../../services/watcher-delivery-authority',
      {
        watcherDeliveryAuthorityGeneration: () =>
          options.authorityMoves ? (generation += 1) : generation,
      },
    ),
    '../../lib/sidebar-items': overriding('../../lib/sidebar-items', {
      readWorkspaceIndexEntry: () => Promise.resolve({ name: 'Project' }),
    }),
    ...(options.unloadedProjects
      ? {
          '../../lib/workspace-context-service': overriding(
            '../../lib/workspace-context-service',
            {
              getWorkspaceContextService: () => ({
                accountUnavailable: () => false,
                initialize: () => Promise.resolve(),
                whenIdle: () => Promise.resolve(),
                getState: () => ({ organizations: [] }),
              }),
            },
          ),
        }
      : {
          '../../project-discovery/owner-policy': overriding(
            '../../project-discovery/owner-policy',
            {
              requireAuthorizedProject: async () => {
                if (!options.authorizes) return {};
                throw options.authorizes(
                  await import('../../project-discovery/errors'),
                );
              },
            },
          ),
        }),
    '../../services/agent-chat-admission-reads': overriding(
      '../../services/agent-chat-admission-reads',
      {
        isDaemonChatTerminalDriven: () =>
          Promise.resolve(options.inTerminal === true),
      },
    ),
    '../../agent-actions/desktop-environment-port': overriding(
      '../../agent-actions/desktop-environment-port',
      {
        createDesktopEnvironmentPort: () => {
          const admission = async (): Promise<void> => {
            if (options.approvalsMove)
              (
                await import('../../approvals/rule-revisions')
              ).markChatApprovalStateChanged(SENDER);
            if (!options.admits) return;
            throw options.admits({
              ...(await import('@canopy/agent-actions')),
              ...(await import('../../agent-actions/desktop-environment-port')),
            });
          };
          return {
            agentMessageAdmission: async (): Promise<void> => {
              if (!options.admitsOnlyNewTask) return admission();
              const { AgentPortError: Refusal } =
                await import('@canopy/agent-actions');
              throw new Refusal('authorization_conflict', 'Another folder.');
            },
            agentStartedChatMessageAdmission: admission,
          };
        },
      },
    ),
    ...(options.saved && approvalMocks(options.saved)),
  };
  if (options.saved)
    delete mocks['../../agent-actions/desktop-environment-port'];
  for (const [path, factory] of Object.entries(mocks))
    jest.doMock(path, factory);
  let error: unknown;
  let answer: unknown;
  try {
    jest.resetModules();
    await jest.isolateModulesAsync(async () => {
      const {
        rebindAgentSenderRequest,
        revalidateAgentSenderRequest,
        withAgentSenderAuthority,
      } = await import('../sender-context');
      const { sender, ...evidence } = capturedSender(kind, options.workflowBot);
      const target = {
        ...TARGET,
        ...(options.toChats && { projectId: DEFAULT_COWORK_WORKSPACE_ID }),
      };
      const request: ChatSendMessageRequest = {
        ...target,
        userMessageId: 'input-1',
        text: 'stored prompt',
        ...(options.setup && {
          agentSendSetup: { version: 1 as const, startedChat: true as const },
        }),
        ...rebindAgentSenderRequest(
          {
            agentSent: { sender, chatTitle: 'S', projectLabel: 'P' },
            provenance: {
              version: 1,
              capturedAt: '2026-12-21T00:00:00.000Z',
              acceptedInputId: 'input-0',
              sender,
              ...evidence,
            },
          },
          'input-1',
          target.projectId,
        ),
      };
      error = await (
        options.deliver?.(
          request,
          withAgentSenderAuthority,
          revalidateAgentSenderRequest,
        ) ?? revalidateAgentSenderRequest(request)
      ).then(
        () => undefined,
        (reason: unknown) => reason,
      );
      if (options.deliver) return;
      missesNextList = false;
      answer = await ownerAnswer(request, options);
    });
  } finally {
    for (const path of Object.keys(mocks)) forgetDoMock(jest, path);
  }
  return { error, answer, mainReads };
}

export function registerSenderContextDaemonReadsGolden(): void {
  describe('stored agent prompt rechecks read chats from their owner', () => {
    it('refuses a stale, read-only or missing target chat, and one whose facts are missing', async () => {
      for (const target of [
        { id: TARGET.chatId, stale: true },
        { id: TARGET.chatId, readOnly: true },
        { id: 'another-chat' },
        { id: TARGET.chatId, noFacts: true },
      ]) {
        const { error } = await recheck({
          chats: { ...LIVE, [TARGET.projectId]: target },
        });
        expect(error).toMatchObject({ code: 'not_found' });
      }
    });

    it.each([
      ['saves and starts once', { id: TARGET.chatId }, 2],
      ['never sends', { id: TARGET.chatId, stale: true }, 0],
    ] as const)(
      "CAN-9912: the trusted connection %s an agent's message that main's own check decides on",
      async (_what, target, calls) => {
        const instruction = jest.fn((_operation: string, params: unknown) =>
          Promise.resolve({
            commandId: 'c-1',
            revision: 1,
            outcome: 'applied',
            messageId: Reflect.get(Object(params), 'messageId') as unknown,
            launchReceipt: { attemptRef: 'attempt-1', admissionGeneration: 1 },
          }),
        );
        const { error } = await recheck({
          chats: { ...LIVE, [TARGET.projectId]: target },
          deliver: async (request, withAuthority) => {
            const session =
              await import('../../canopy-runtime/daemon-chat-session');
            jest
              .spyOn(session, 'openDaemonChatSession')
              .mockResolvedValue({ instruction, manifest: {} } as never);
            const { connectTrustedMainSends } =
              await import('../../canopy-runtime/daemon-trusted-host-connection');
            const connection = await connectTrustedMainSends();
            const message = {
              scope: {
                workspaceId: request.projectId,
                worktreeId: request.worktreeId,
              },
              chatId: request.chatId,
              messageId: request.userMessageId,
            };
            const save = (setup?: object): Promise<unknown> =>
              connection.instruction('core.chat.message.send', {
                ...message,
                commandId: 'c-1',
                _meta: { idempotencyKey: 'c-1' },
                text: request.text,
                launchIntent: TRUSTED_SEND_INTENT,
                agentSend: {
                  version: 1,
                  agentSent: request.agentSent,
                  provenance: request.agentSenderProvenance,
                  hiddenContext: request.hiddenContext,
                  ...(setup && { setup }),
                },
              } as never);
            await expect(save()).rejects.toMatchObject({
              payload: { details: { reason: 'agent_sender_unverifiable' } },
            });
            await withAuthority(request, async () => {
              const { bindVerifiedAgentIntent } =
                await import('../../canopy-runtime/daemon-host-send-trust');
              bindVerifiedAgentIntent(
                request.userMessageId,
                TRUSTED_SEND_INTENT,
              );
              await expect(
                save({ version: 1, startedChat: true }),
              ).rejects.toMatchObject({
                payload: { details: { reason: 'agent_sender_unverifiable' } },
              });
              await save();
              await connection.instruction('core.chat.turn.launch', {
                ...message,
                receipt: { attemptRef: 'attempt-1', admissionGeneration: 1 },
                launchRequestId: 'launch-1',
                intent: TRUSTED_SEND_INTENT,
                revision: 1,
                _meta: { idempotencyKey: 'launch-1' },
              } as never);
            });
            await expect(save()).rejects.toMatchObject({
              payload: { details: { reason: 'agent_sender_unverifiable' } },
            });
          },
        });
        if (calls === 0) expect(error).toMatchObject({ code: 'not_found' });
        else expect(error).toBeUndefined();
        expect(instruction).toHaveBeenCalledTimes(calls);
      },
    );

    it.each(['code', 'cowork', 'bot'] as const)(
      'accepts a %s sender that is live or archived, and refuses one that is gone',
      async (sender) => {
        const chats = { [TARGET.projectId]: { id: TARGET.chatId } };
        for (const options of [{}, { chats, archived: [SENDER.chatId] }]) {
          const accepted = await recheck({ sender, ...options });
          expect(accepted.error).toBeUndefined();
          expect(accepted.mainReads).not.toHaveBeenCalled();
        }
        const gone = await recheck({ sender, chats });
        expect(gone.error).toMatchObject({ code: 'not_found' });
        expect(gone.error).not.toHaveProperty('cause');
      },
      30_000,
    );

    const gone = { [TARGET.projectId]: { id: TARGET.chatId } };
    it.each<
      [
        string,
        Parameters<typeof recheck>[0],
        string | undefined,
        'allowed' | 'refused' | 'unknown',
      ]
    >([
      ['a sender that may still send', {}, undefined, 'allowed'],
      ['a sender chat that is gone', { chats: gone }, 'not_found', 'refused'],
      [
        'a Bot whose chat was archived',
        { sender: 'bot', chats: gone, archived: [SENDER.chatId] },
        undefined,
        'allowed',
      ],
      [
        'a sender whose task was archived',
        { chats: gone, archivedTask: true },
        'owner_context_unavailable',
        'refused',
      ],
      [
        'a Bot whose task was archived',
        { sender: 'bot', chats: gone, archivedTask: true },
        undefined,
        'refused',
      ],
      ...(['code', 'bot'] as const).map(
        (
          sender,
        ): [string, Parameters<typeof recheck>[0], string, 'unknown'] => [
          `a ${sender} sender whose archived task cannot be read`,
          { sender, chats: gone, archivedTask: true, unreadArchive: true },
          'not_found',
          'unknown',
        ],
      ),
      [
        'a sender whose project was deleted',
        { missingProject: true },
        'owner_context_unavailable',
        'refused',
      ],
      [
        'a workflow whose author is gone',
        { sender: 'pipeline', chats: gone },
        'agent_origin_unavailable',
        'refused',
      ],
      [
        'a workflow whose author cannot be read',
        { sender: 'pipeline', unreachable: true },
        'authorization_conflict',
        'unknown',
      ],
      ...(
        [
          ['a live Bot', CUSTOM_BOT, {}, 'allowed'],
          [
            'an archived Bot',
            CUSTOM_BOT,
            { archive: { state: 'archived' } },
            'refused',
          ],
          ['a deleted Bot', CUSTOM_BOT, { deletedAt: CREATED }, 'refused'],
          ['a Bot that cannot be read', CUSTOM_BOT, 'unreadable', 'unknown'],
          [
            'the built-in Bot, also when the saved Bots cannot be read',
            APP_ADVISOR_BOT_ID,
            'unreadable',
            'allowed',
          ],
        ] as const
      ).map(
        ([author, botId, saved, status]): [
          string,
          Parameters<typeof recheck>[0],
          undefined,
          typeof status,
        ] => [
          `a message to a Cowork chat from a workflow of ${author}`,
          {
            sender: 'pipeline',
            workflowBot: { botId, saved },
            coworkTarget: true,
          },
          undefined,
          status,
        ],
      ),
      [
        'a sender whose chat cannot be read',
        { unreachable: true },
        'owner_context_unavailable',
        'unknown',
      ],
      [
        'a sender whose tasks cannot be read',
        { tasks: { of: 'sender', read: 'unreadable' } },
        'not_found',
        'unknown',
      ],
      [
        'a sender whose tasks can only be read in part',
        { tasks: { of: 'sender', read: 'partial' } },
        'not_found',
        'unknown',
      ],
      [
        'a target whose tasks can only be read in part',
        { tasks: { of: 'target', read: 'partial' } },
        'not_found',
        'unknown',
      ],
      [
        'a cowork sender whose tasks cannot be read',
        { sender: 'cowork', unreadEntries: true },
        'not_found',
        'unknown',
      ],
      [
        'a Bot sender whose tasks cannot be read',
        { sender: 'bot', unreadEntries: true },
        'not_found',
        'unknown',
      ],
      [
        'a code sender that archived its chat, when only the look for its archive cannot read its tasks',
        {
          chats: gone,
          archived: [SENDER.chatId],
          missesSenderTaskOnce: true,
        },
        'not_found',
        'unknown',
      ],
      ...(['cowork', 'bot'] as const).map(
        (
          sender,
        ): [string, Parameters<typeof recheck>[0], undefined, 'allowed'] => [
          `a ${sender} sender that archived its chat, when the first look for its archive misses its task`,
          {
            sender,
            chats: gone,
            archived: [SENDER.chatId],
            missesSenderTaskOnce: true,
          },
          undefined,
          'allowed',
        ],
      ),
      [
        'a target with broader approvals',
        {
          admits: ({ AgentPortError: Refusal }): Error =>
            new Refusal('authorization_conflict', 'Broader approvals.'),
        },
        'authorization_conflict',
        'refused',
      ],
      [
        'approval rules that cannot be read',
        {
          admits: ({ UnreadApprovalsError }): Error =>
            new UnreadApprovalsError(
              'authorization_conflict',
              'Unreadable approvals.',
            ),
        },
        'authorization_conflict',
        'unknown',
      ],
      [
        'a target project the sender may not see',
        {
          authorizes: ({ DiscoveryError }): Error =>
            new DiscoveryError('not_found', 'Project was not found.'),
        },
        'not_found',
        'refused',
      ],
      [
        'a target project whose owner cannot be read',
        {
          authorizes: ({ UnreadProjectError }): Error =>
            new UnreadProjectError(),
        },
        'not_found',
        'unknown',
      ],
      [
        'a target project whose settings cannot be read',
        { unloadedProjects: [TARGET.projectId] },
        'not_found',
        'unknown',
      ],
      [
        'the Chats project, when its settings cannot be read',
        {
          unloadedProjects: [DEFAULT_COWORK_WORKSPACE_ID],
          toChats: true,
          coworkTarget: true,
        },
        'not_found',
        'unknown',
      ],
      [
        'a target project that is gone',
        { unloadedProjects: ['another-p'] },
        'not_found',
        'refused',
      ],
      [
        'a project list that was read in part',
        {
          authorizes: ({ DiscoveryError }): Error =>
            new DiscoveryError('execution_failed', 'Read in part.'),
        },
        'not_found',
        'unknown',
      ],
      [
        'a target task whose setup failed',
        { target: { healthIssue: 'git-error' } },
        'target_not_ready',
        'refused',
      ],
      [
        'a target task that is being set up',
        { target: { setupPhase: 'git-pending' } },
        'target_not_ready',
        'unknown',
      ],
      [
        'a new task that is being set up for this message',
        { target: { setupPhase: 'git-pending' }, setup: true },
        undefined,
        'unknown',
      ],
      [
        'a first message that only the approvals of its new task let through',
        { setup: true, admitsOnlyNewTask: true },
        undefined,
        'allowed',
      ],
      [
        'a first message whose new chat was moved to a Claude Code terminal',
        { setup: true, inTerminal: true },
        undefined,
        'unknown',
      ],
      [
        'rules that change during every check',
        { authorityMoves: true },
        undefined,
        'unknown',
      ],
      [
        'tool approvals that change during every check',
        { approvalsMove: true },
        undefined,
        'unknown',
      ],
      [
        'a question core-daemon withdrew',
        { aborted: true },
        undefined,
        'unknown',
      ],
      [
        'a Bot chat, also when the sender would pass',
        { targetProjectId: BOT_PROJECT },
        undefined,
        'unknown',
      ],
      [
        'a Bot chat, also when the sender is gone',
        { targetProjectId: BOT_PROJECT, chats: gone },
        'not_found',
        'unknown',
      ],
    ])(
      '%s keeps its direct refusal, and core-daemon is told whether that is final',
      async (_what, options, code, status) => {
        const { error, answer } = await recheck(options);
        const [onlyWaiting, reason] = options?.workflowBot
          ? ['agent_origin_unavailable', 'Bot that set up this workflow was']
          : ['owner_context_unavailable', 'task was archived'];
        const waiting: unknown = expect.stringContaining(reason);
        expect(Reflect.get(Object(error), 'code')).toBe(code);
        expect(answer).toMatchObject({
          status,
          ...(status === 'refused' &&
            !options?.missingProject && {
              code: code ?? onlyWaiting,
              message: error instanceof Error ? error.message : waiting,
            }),
        });
      },
    );

    it.each(['code', 'cowork'] as const)(
      "checks a waiting message of a %s chat that was archived against that chat's own approvals",
      async (sender) => {
        const archived = { state: 'archived' } as const;
        const full = { approvalMode: 'full-access' } as const;
        const saved: SavedApprovals = {
          sender: { ...archived, has: full },
          target: full,
          unreadTargetRules: false,
          revision: CORE_CHAT_HOSTED_TURN_ARCHIVED_REVISION,
        };
        const cases: readonly [
          string,
          Partial<SavedApprovals>,
          Record<string, unknown>,
        ][] = [
          ['as broad as the target', {}, { status: 'allowed' }],
          [
            'narrower than the target',
            { sender: { ...archived, has: { approvalMode: 'ask' } } },
            {
              status: 'refused',
              code: 'authorization_conflict',
              message: expect.stringContaining('limited to Ask now'),
            },
          ],
          [
            'with a deny rule the target lacks',
            {
              sender: {
                ...archived,
                has: { ...full, sessionApprovalRules: [DENIES_PUSH] },
              },
            },
            {
              status: 'refused',
              code: 'authorization_conflict',
              message: expect.stringContaining('lacks a deny rule'),
            },
          ],
          [
            'with no mode of its own, under the default of its project',
            { sender: archived, target: { approvalMode: 'auto' } },
            { status: 'allowed' },
          ],
          [
            'with no mode of its own, to a target above that default',
            { sender: archived },
            {
              status: 'refused',
              code: 'authorization_conflict',
              message: expect.stringContaining('limited to Auto now'),
            },
          ],
          [
            'opened again since the first read',
            { sender: { state: 'open', has: full } },
            { status: 'allowed' },
          ],
          [
            'that cannot be read now',
            { sender: { state: 'unreachable' } },
            { status: 'unknown' },
          ],
          [
            "while the target's approval rules cannot be read",
            { unreadTargetRules: true },
            { status: 'unknown', code: 'authorization_conflict' },
          ],
          [
            'in an older core-daemon',
            { revision: CORE_CHAT_COPILOT_SECRETS_REVISION },
            { status: 'unknown' },
          ],
          [
            'deleted since the first read',
            { sender: { state: 'gone' } },
            {
              status: 'refused',
              code: 'owner_context_unavailable',
              message: expect.stringContaining('no longer exists'),
            },
          ],
          [
            'with saved rules that cannot be used',
            {
              sender: {
                ...archived,
                has: { ...full, sessionApprovalRules: [DENIES_UNSERVABLE] },
              },
            },
            {
              status: 'refused',
              code: 'owner_context_unavailable',
              message: expect.stringContaining('can’t be used'),
            },
          ],
        ];
        const answers: Record<string, unknown> = {};
        const { error } = await recheck({
          sender,
          chats: gone,
          archived: [SENDER.chatId],
          saved,
          deliver: async (request, _withAuthority, revalidate) => {
            const first = { ...saved };
            for (const [name, change] of cases) {
              Object.assign(saved, first, change);
              answers[name] = await ownerAnswer(request);
            }
            Object.assign(saved, first, { target: { approvalMode: 'ask' } });
            answers['the first message of a new task'] = await ownerAnswer({
              ...request,
              agentSendSetup: { version: 1, startedChat: true },
            });
            Object.assign(saved, first);
            await expect(revalidate(request)).rejects.toMatchObject({
              code: 'owner_context_unavailable',
            });
          },
        });
        expect(error).toBeUndefined();
        expect(answers).toEqual({
          ...Object.fromEntries(
            cases.map(([name, , answer]): [string, unknown] => [
              name,
              expect.objectContaining(answer),
            ]),
          ),
          'the first message of a new task': { status: 'allowed' },
        });
      },
      60_000,
    );

    it.each([
      ['code', 'owner_context_unavailable'],
      ['cowork', 'owner_context_unavailable'],
      ['bot', 'owner_context_unavailable'],
      ['pipeline', 'authorization_conflict'],
    ] as const)(
      'fails typed for a %s sender while core-daemon is unreachable, naming that as the cause, and never reads main instead',
      async (sender, code) => {
        const { error, mainReads } = await recheck({
          sender,
          unreachable: true,
        });
        expect(error).toMatchObject({ name: 'AgentSenderContextError', code });
        const { cause } = error as {
          cause?: { payload?: { kind?: string } };
        };
        expect(cause?.payload?.kind).toBe('unavailable');
        expect(mainReads).not.toHaveBeenCalled();
      },
    );
  });
}
