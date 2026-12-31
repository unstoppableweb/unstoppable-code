import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import { TRUSTED_SEND_INTENT } from '../../canopy-runtime/__tests__/trusted-host-send-connection-suite';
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
const BOT_PROJECT = 'app-advisor';
const EMPTY_ENTRY = 'empty-w';
const LIVE: Record<string, StoredChat> = {
  [SENDER.projectId]: { id: SENDER.chatId },
  [BOT_PROJECT]: { id: SENDER.chatId },
  [TARGET.projectId]: { id: TARGET.chatId },
};
const CREATED = '2026-12-21T00:00:00.000Z';

type SenderKind = 'code' | 'cowork' | 'bot' | 'pipeline';

function capturedSender(kind: SenderKind): {
  readonly sender: Record<string, unknown>;
  readonly owner: Record<string, unknown>;
  readonly agentOrigin?: Record<string, unknown>;
} {
  if (kind === 'pipeline')
    return {
      sender: { kind, executionId: 'run', pipelineId: 'flow', stepId: 'step' },
      owner: { kind: 'personal' },
      agentOrigin: SENDER,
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
  const empty = worktreeId === EMPTY_ENTRY;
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

async function recheck(
  options: {
    readonly chats?: Record<string, StoredChat>;
    readonly archived?: readonly string[];
    readonly unreachable?: boolean;
    readonly sender?: SenderKind;
    readonly deliver?: (
      request: ChatSendMessageRequest,
      withAuthority: typeof SenderContextModule.withAgentSenderAuthority,
    ) => Promise<void>;
  } = {},
): Promise<{
  readonly error: unknown;
  readonly mainReads: jest.Mock;
}> {
  const chats = options.chats ?? LIVE;
  const archived = options.archived ?? [];
  const kind = options.sender ?? 'code';
  const mainReads = jest.fn(() => Promise.reject(new Error('daemon_owned')));
  const daemon = jest.fn(
    (
      _operation: string,
      { scope }: { scope: { workspaceId: string; worktreeId: string } },
    ) => Promise.resolve(daemonSnapshot(scope, chats, archived)),
  );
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
          Promise.resolve({
            version: 1,
            entries: [
              { id: EMPTY_ENTRY, createdAt: CREATED },
              { id: SENDER.worktreeId, createdAt: CREATED },
            ],
          }),
      },
    ),
    '../../canopy-runtime/desktop-runtime': overriding(
      '../../canopy-runtime/desktop-runtime',
      {
        getActiveDesktopRuntimeIfAccepting: () =>
          options.unreachable
            ? undefined
            : { daemonChatStatePort: {}, query: daemon },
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
              kind === 'cowork' && projectId === SENDER.projectId
                ? 'cowork'
                : 'single-repo',
          }),
      },
    ),
    '../../lib/workspace-persistence': overriding(
      '../../lib/workspace-persistence',
      {
        readWorkspaceWorktreesDetailed: () =>
          Promise.resolve({
            authority: 'ok',
            worktrees: [
              { uuid: SENDER.worktreeId },
              { uuid: TARGET.worktreeId },
            ],
          }),
      },
    ),
    '../../lib/project-owner': overriding('../../lib/project-owner', {
      resolveProjectSavedOwner: () => Promise.resolve({ kind: 'personal' }),
    }),
    '../../lib/sidebar-items': overriding('../../lib/sidebar-items', {
      readWorkspaceIndexEntry: () => Promise.resolve({ name: 'Project' }),
    }),
    '../../project-discovery/owner-policy': overriding(
      '../../project-discovery/owner-policy',
      { requireAuthorizedProject: () => Promise.resolve({}) },
    ),
    '../../agent-actions/desktop-project-bot-port': overriding(
      '../../agent-actions/desktop-project-bot-port',
      { readmitQueuedProjectMessage: () => Promise.resolve() },
    ),
  };
  for (const [path, factory] of Object.entries(mocks))
    jest.doMock(path, factory);
  let error: unknown;
  try {
    jest.resetModules();
    await jest.isolateModulesAsync(async () => {
      const {
        rebindAgentSenderRequest,
        revalidateAgentSenderRequest,
        withAgentSenderAuthority,
      } = await import('../sender-context');
      const { sender, ...evidence } = capturedSender(kind);
      const request: ChatSendMessageRequest = {
        ...TARGET,
        userMessageId: 'input-1',
        text: 'stored prompt',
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
          TARGET.projectId,
        ),
      };
      error = await (
        options.deliver?.(request, withAgentSenderAuthority) ??
        revalidateAgentSenderRequest(request)
      ).then(
        () => undefined,
        (reason: unknown) => reason,
      );
    });
  } finally {
    for (const path of Object.keys(mocks)) forgetDoMock(jest, path);
  }
  return { error, mainReads };
}

export function registerSenderContextDaemonReadsGolden(): void {
  describe('CAN-9905: stored agent prompt rechecks read chats from their owner', () => {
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
            const save = (): Promise<unknown> =>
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
