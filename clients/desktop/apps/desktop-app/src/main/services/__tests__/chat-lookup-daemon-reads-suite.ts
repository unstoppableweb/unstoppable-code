import { COWORK_HOME_WORKTREE_ID } from '@canopy/protocol/chat-targets';
import { forgetDoMock } from '../../../__tests__/forgetDoMock';
import type * as WorkEntriesModule from '../../lib/cowork-work-entries';
import type * as ScopeReadsModule from '../session-chat-scope-reads';
import type * as StandaloneModule from '../standalone-chat-service';
import { registerChatMessageLookupDaemonGolden } from './chat-message-lookup-daemon-suite';

const PROJECT = 'cowork-p';
const ENTRY = 'entry-w';
const OTHER_ENTRY = 'other-w';
const CREATED = '2026-12-21T00:00:00.000Z';

interface Scope {
  readonly live?: readonly string[];
  readonly archived?: readonly string[];
}

const SCOPES: Readonly<Record<string, Scope>> = {
  [ENTRY]: { live: ['live-c'], archived: ['archived-c'] },
  [COWORK_HOME_WORKTREE_ID]: { archived: ['pre-entry-c'] },
};

interface Graph {
  readonly entries: typeof WorkEntriesModule;
  readonly standalone: typeof StandaloneModule;
  readonly scopeReads: typeof ScopeReadsModule;
  readonly daemonReads: jest.Mock;
}

function overriding(
  path: string,
  overrides: Record<string, unknown>,
): () => unknown {
  return () => ({
    ...jest.requireActual<Record<string, unknown>>(path),
    ...overrides,
  });
}

function overridingOnUse(
  path: string,
  overrides: Record<string, unknown>,
): () => unknown {
  return () =>
    new Proxy(overrides, {
      get: (own, key) => {
        if (key === '__esModule') return true;
        return Reflect.has(own, key)
          ? (Reflect.get(own, key) as unknown)
          : (Reflect.get(
              jest.requireActual<Record<string, unknown>>(path),
              key,
            ) as unknown);
      },
    });
}

async function withDaemonChats(
  use: (graph: Graph) => Promise<void>,
  options: {
    readonly failing?: boolean;
    readonly access?: () => Promise<void>;
    readonly runtimeByChatId?: Readonly<Record<string, unknown>>;
    readonly mocks?: Readonly<Record<string, () => unknown>>;
  } = {},
): Promise<void> {
  const mainReads = jest.fn(() => Promise.reject(new Error('daemon_owned')));
  const daemonReads = jest.fn(
    (
      _operation: string,
      { scope }: { scope: { workspaceId: string; worktreeId: string } },
    ) => {
      if (options.failing)
        return Promise.reject(new Error('The chats could not be read.'));
      const { live = [], archived = [] } = SCOPES[scope.worktreeId] ?? {};
      return Promise.resolve({
        ...scope,
        revision: 1,
        tabs: {
          activeTabId: live[0] ?? '',
          items: live.map((chatId) => ({
            chatId,
            kind: 'chat',
            title: chatId,
            createdAt: CREATED,
          })),
        },
        archives: archived.map((chatId) => ({ chatId, title: chatId })),
        runtimeByChatId: options.runtimeByChatId ?? {},
        queue: [],
      });
    },
  );
  const registry = {
    version: 1,
    entries: [OTHER_ENTRY, ENTRY].map((id) => ({ id, createdAt: CREATED })),
  };
  const mocks: Record<string, () => unknown> = {
    '../chat-state-construction-gate': overriding(
      '../chat-state-construction-gate',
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
      { readWorkEntriesFile: () => Promise.resolve(registry) },
    ),
    '../../lib/cowork-workspace-crud': overriding(
      '../../lib/cowork-workspace-crud',
      {
        listCoworkWorkspacesAsChatProjects: () =>
          Promise.resolve([{ id: PROJECT, name: 'Cowork' }]),
      },
    ),
    '../../lib/standalone-history-index': () => ({
      listHistoryChatIds: () => Promise.resolve([]),
    }),
    '../../lib/archived-containers': overriding(
      '../../lib/archived-containers',
      { listArchivedContainerManifests: () => Promise.resolve([]) },
    ),
    '../../canopy-runtime/desktop-runtime': overriding(
      '../../canopy-runtime/desktop-runtime',
      {
        getActiveDesktopRuntimeIfAccepting: () => ({
          daemonChatStatePort: {},
          query: daemonReads,
        }),
      },
    ),
    '../../pipeline-editor/workflow-scope-access': overriding(
      '../../pipeline-editor/workflow-scope-access',
      {
        assertWorkflowChatScopeAccess:
          options.access ?? ((): Promise<void> => Promise.resolve()),
      },
    ),
    ...options.mocks,
  };
  for (const [path, factory] of Object.entries(mocks))
    jest.doMock(path, factory);
  try {
    await jest.isolateModulesAsync(async () => {
      await use({
        entries: await import('../../lib/cowork-work-entries'),
        standalone: await import('../standalone-chat-service'),
        scopeReads: await import('../session-chat-scope-reads'),
        daemonReads,
      });
    });
  } finally {
    for (const path of Object.keys(mocks)) forgetDoMock(jest, path);
  }
  expect(mainReads).not.toHaveBeenCalled();
}

function coworkListMocks(
  runningChatIds: readonly string[],
): Record<string, () => unknown> {
  return {
    '../../lib/cowork-work-entries': overridingOnUse(
      '../../lib/cowork-work-entries',
      {
        listWorkEntryChatSummaries: () =>
          Promise.resolve([
            {
              entryId: ENTRY,
              title: 'Entry',
              order: 0,
              createdAt: CREATED,
              chats: [{ id: 'live-c', title: 'Chat', createdAt: CREATED }],
            },
          ]),
      },
    ),
    '../../automations/service': overridingOnUse('../../automations/service', {
      getAutomationsService: () => ({
        getScheduledMessagesIndex: () => Promise.resolve(new Map()),
      }),
    }),
    '../../canopy-runtime/daemon-chat-session': overridingOnUse(
      '../../canopy-runtime/daemon-chat-session',
      {
        resolveDaemonChatRoute: () => () => 'daemon',
        daemonChatRouteSession: () =>
          Promise.resolve({
            query: (
              _operation: string,
              { runningTurnsOnly }: { runningTurnsOnly?: true },
            ) =>
              Promise.resolve({
                snapshots: [],
                ...(runningTurnsOnly && {
                  runningTurns: runningChatIds.map((chatId) => ({
                    chatId,
                    userMessageId: 'sent-m',
                  })),
                }),
              }),
          }),
      },
    ),
  };
}

const STEERING = {
  provider: 'claude',
  generation: 'g-1',
  steer: true,
  withdraw: false,
  interrupt: true,
};

function turnIn(phase: 'foreground' | 'background' | 'idle'): {
  readonly 'live-c': unknown;
} {
  return {
    'live-c': {
      status: phase === 'foreground' ? 'streaming' : 'idle',
      queuedMessageIds: [],
      activeTurnId: 'sent-m',
      steeringCapabilities: STEERING,
      turn: {
        phase,
        background: { delegations: { live: 0, queued: 0 }, tasks: 0 },
      },
    },
  };
}

export function registerChatLookupDaemonReadsGolden(): void {
  registerChatMessageLookupDaemonGolden();
  describe('a chat is found by its ID in the process that owns it', () => {
    it('resolves a linked Cowork chat: live, archived, archived before Work Entries, new', () =>
      withDaemonChats(async ({ standalone }) => {
        const resolve = (
          chatId: string,
        ): ReturnType<typeof standalone.resolveStandaloneChatTarget> =>
          standalone.resolveStandaloneChatTarget({
            projectLocalId: PROJECT,
            chatId,
          });
        await expect(resolve('live-c')).resolves.toMatchObject({
          entryId: ENTRY,
          isArchived: false,
        });
        await expect(resolve('archived-c')).resolves.toMatchObject({
          entryId: null,
          archivedInEntryId: ENTRY,
          isArchived: true,
        });
        await expect(resolve('pre-entry-c')).resolves.toMatchObject({
          entryId: null,
          archivedInEntryId: null,
          isArchived: true,
        });
        await expect(resolve('gone-c')).resolves.toMatchObject({
          entryId: null,
          archivedInEntryId: null,
          isArchived: false,
        });
      }));

    it.each([
      ['a running turn', ['live-c'], turnIn('foreground'), true, 'sent-m'],
      ['a turn listed before its state is', ['live-c'], {}, true, undefined],
      [
        'background work only',
        ['live-c'],
        turnIn('background'),
        false,
        undefined,
      ],
      ['no turn', [], turnIn('idle'), false, undefined],
    ])(
      'tells a paired client which turn core-daemon runs in a Cowork chat: %s',
      (_what, runningChatIds, runtimeByChatId, turnActive, turnId) =>
        withDaemonChats(
          async ({ standalone }) => {
            const [chat, ...others] = await standalone.listStandaloneChats({
              projectIds: [PROJECT],
            });
            expect(others).toEqual([]);
            const shown =
              chat && standalone.projectStandaloneChatSnapshot(chat);
            expect(shown).toMatchObject({ localId: 'live-c', turnActive });
            expect([shown?.runningTurnId, shown?.steeringCapabilities]).toEqual(
              [turnId, turnId && STEERING],
            );
          },
          { runtimeByChatId, mocks: coworkListMocks(runningChatIds) },
        ),
    );

    it('never answers "missing" for a failed read', () =>
      withDaemonChats(
        async ({ entries, standalone }) => {
          await expect(
            entries.workEntryHoldsChat(PROJECT, ENTRY, 'gone-c'),
          ).rejects.toThrow();
          await expect(
            standalone.resolveStandaloneChatTarget({
              projectLocalId: PROJECT,
              chatId: 'gone-c',
            }),
          ).rejects.toThrow();
          await expect(
            standalone.resolveStandaloneChatTarget(
              { projectLocalId: PROJECT, workEntryId: ENTRY, chatId: 'gone-c' },
              { forArchive: true },
            ),
          ).rejects.toThrow('could not be read');
        },
        { failing: true },
      ));

    it.each([
      ['refuses a workflow scope of another owner before it reads', 0],
      ['drops the answer when the owner changes during the read', 1],
    ])('%s', (_name, allowed) => {
      let checks = 0;
      return withDaemonChats(
        async ({ scopeReads, daemonReads }) => {
          await expect(
            scopeReads.readSessionChatIds(PROJECT, ENTRY),
          ).rejects.toThrow('Another owner.');
          expect(daemonReads).toHaveBeenCalledTimes(allowed);
        },
        {
          access: () =>
            (checks += 1) <= allowed
              ? Promise.resolve()
              : Promise.reject(new Error('Another owner.')),
        },
      );
    });
  });
}
