jest.mock('electron', () => ({
  app: { isPackaged: false, getPath: (): string => '/tmp' },
  BrowserWindow: { getAllWindows: (): [] => [] },
  ipcMain: { on: jest.fn(), removeHandler: jest.fn(), handle: jest.fn() },
}));

const mockQueries: Array<{ name: string; params: unknown; options: unknown }> =
  [];
let mockPages: Array<{
  messages: Array<{ id: string }>;
  before?: number;
  transcriptRevision: number;
}> = [];
let mockSnapshot: unknown;
jest.mock('../../canopy-runtime/desktop-runtime', () => ({
  getActiveDesktopRuntime: (): object => ({
    queryChatStateForLegacyIpc: (params: unknown, options: unknown): object => {
      mockQueries.push({ name: 'core.chat.snapshot.get', params, options });
      return Promise.resolve({ legacyResult: mockSnapshot });
    },
    queryChatTranscriptPageForLegacyIpc: (
      params: unknown,
      options: unknown,
    ): object => {
      mockQueries.push({ name: 'core.chat.transcript.page', params, options });
      return Promise.resolve({ legacyResult: mockPages.shift() });
    },
    query: (name: string, params: unknown, options: unknown): object => {
      mockQueries.push({ name, params, options });
      return Promise.resolve({
        worktreeId: 'entry-1',
        archivedInWorktreeId: null,
      });
    },
  }),
}));

const mockItemReads: unknown[][] = [];
jest.mock('../../canopy-runtime/workspace-item-notes-dispatch', () => ({
  listTextItemsForIpc: (...args: unknown[]): Promise<[]> => {
    mockItemReads.push(['list', ...args.slice(1)]);
    return Promise.resolve([]);
  },
  readTextItemForIpc: (...args: unknown[]): Promise<object> => {
    mockItemReads.push(['get', ...args.slice(1)]);
    return Promise.resolve({});
  },
}));
jest.mock('../../canopy-runtime/workspace-item-attachments-dispatch', () => ({
  listAttachmentsForIpc: (...args: unknown[]): Promise<[]> => {
    mockItemReads.push(['attachments', ...args.slice(1)]);
    return Promise.resolve([]);
  },
}));

const mockFileReads: string[] = [];
jest.mock('../../ipc/file-preview', () => ({
  readLocalFileContent: (absolutePath: string): Promise<object> => {
    mockFileReads.push(absolutePath);
    return Promise.resolve({ kind: 'text' });
  },
}));
jest.mock('../../ipc/chat-projects', () => ({
  listChatProjects: (): Promise<object> => Promise.resolve({ projects: [] }),
  loadChatProjectClaudeMd: (): Promise<object> =>
    Promise.resolve({ content: '' }),
}));
jest.mock('../../ipc/standalone-chat', () => ({
  initStandaloneChat: (): Promise<void> => Promise.resolve(),
  listChats: (): Promise<object> => Promise.resolve({ chats: [] }),
  loadWorkspace: (): Promise<object> => Promise.resolve({ archives: [] }),
  readArchive: (): Promise<object> => Promise.resolve({}),
}));
jest.mock('../../ipc/work-entries', () => ({
  assertWorkEntryWorkspace: (projectId: string): string => projectId,
}));
const mockReadMcpIndex = jest.fn<Promise<object>, []>();
jest.mock('../../ipc/mcp-servers', () => ({
  readMcpServersIndexForPresentation: (): Promise<object> => mockReadMcpIndex(),
}));
jest.mock('../../plugins/plugin-service', () => ({
  loadMarketplacesForPresentation: (): Promise<object> =>
    Promise.resolve({ success: true, data: { marketplaces: [] } }),
}));
const mockSkill = { sourceId: 'user', name: 'review', description: 'Reviews' };
jest.mock('../../skills/skill-service', () => ({
  loadSkills: (): object => ({ success: true, data: [mockSkill] }),
}));
jest.mock('../../skills/skill-install-context', () => ({
  annotateSharedSkillInstalls: <T>(rows: T[]): Promise<T[]> =>
    Promise.resolve(rows),
  filterStoredSkillContexts: <T>(rows: T[]): Promise<T[]> =>
    Promise.resolve(rows),
}));
jest.mock('../../collections/collection-store', () => ({
  readCollectionIndex: (): Promise<object> =>
    Promise.resolve({ collections: [] }),
}));
import type * as AgentSessionModule from '@canopy/core-runtime/node/agent/session';
jest.mock('@canopy/core-runtime/node/agent/session', () => ({
  ...jest.requireActual<typeof AgentSessionModule>(
    '@canopy/core-runtime/node/agent/session',
  ),
  getActiveChatIds: (): Set<string> => new Set(),
}));

const mockListWorkflowScopes = jest.fn();
const mockWorkflowTabs = jest.fn();
jest.mock('../../pipeline-editor/workflow-chat-registry', () => ({
  getWorkflowChatRegistry: (): object => ({
    listActiveWorkflowScopes: mockListWorkflowScopes,
  }),
}));
jest.mock('../../services/chat-state-service', () => ({
  getChatStateService: (): object => ({
    getCompatibilityTabs: mockWorkflowTabs,
  }),
}));

let mockSelectionRevision = 9;
const mockResolveWorkflowScope = jest
  .fn<Promise<{ scopeId: string }>, [unknown]>()
  .mockResolvedValue({ scopeId: 'wf-00000000-0000-4000-8000-000000000002' });
import type * as WorkflowScopeResolution from '../../pipeline-editor/workflow-scope-resolution';
import type * as WorkflowScopeAccess from '../../pipeline-editor/workflow-scope-access';
import type { WorkspaceContext } from '@canopy/desktop-shared/types';
jest.mock('../../pipeline-editor/workflow-scope-resolution', () => ({
  ...jest.requireActual<typeof WorkflowScopeResolution>(
    '../../pipeline-editor/workflow-scope-resolution',
  ),
  resolveWorkflowChatScopeForRenderer: (
    request: unknown,
  ): Promise<{ scopeId: string }> => mockResolveWorkflowScope(request),
}));
jest.mock('../../pipeline-editor/workflow-scope-access', () => ({
  ...jest.requireActual<typeof WorkflowScopeAccess>(
    '../../pipeline-editor/workflow-scope-access',
  ),
  assertWorkflowChatScopeAccess: (): Promise<void> => Promise.resolve(),
  selectedWorkflowOwnerNow: (): WorkspaceContext => ({ kind: 'personal' }),
  selectedWorkflowSelectionRevisionNow: (): number => mockSelectionRevision,
}));

import {
  mainAdvisorChatReadHost,
  resolvePipelineAssistantTarget,
} from '../advisor-chat-read-host';
import { dispatchAdvisorChatRead } from '../advisor-chat-reads';

function host(): ReturnType<typeof mainAdvisorChatReadHost> {
  return mainAdvisorChatReadHost({
    chatId: 'advisor-chat',
    readUiState: () => Promise.resolve(null),
  });
}

function runtimeRecord(status: string): object {
  return { status, updatedAt: '2026-11-08T00:00:00.000Z', turnId: 't' };
}

beforeEach(() => {
  mockQueries.length = 0;
  mockFileReads.length = 0;
  mockItemReads.length = 0;
  mockPages = [];
  mockSnapshot = undefined;
  mockSelectionRevision = 9;
  mockResolveWorkflowScope.mockClear();
  mockListWorkflowScopes.mockReset();
  mockWorkflowTabs.mockReset();
  mockReadMcpIndex.mockReset().mockResolvedValue({ servers: [] });
});

describe('App Advisor chat read host (CAN-5999)', () => {
  it('resolves a named chat from the selected owner’s workflow scopes without an open editor', async () => {
    mockListWorkflowScopes.mockResolvedValue([
      {
        scopeId: 'owner-workflow',
        locator: { kind: 'user', pipelineId: 'named-workflow' },
      },
    ]);
    mockWorkflowTabs.mockResolvedValue({
      tabs: [{ id: 'named-chat', kind: 'chat' }],
    });
    const target = await resolvePipelineAssistantTarget(
      undefined,
      'named-chat',
    );
    expect(target.worktreeId).toBe('owner-workflow');
    expect(mockListWorkflowScopes).toHaveBeenCalledWith({ kind: 'personal' });
    expect(target.isCurrent?.()).toBe(true);
    mockSelectionRevision += 1;
    expect(target.isCurrent?.()).toBe(false);
  });

  it('returns the workflow locator for a named renderer action', async () => {
    const { resolveWorkflowChatScopeForRenderer: resolve } = jest.requireActual<
      typeof WorkflowScopeResolution
    >('../../pipeline-editor/workflow-scope-resolution');
    mockListWorkflowScopes.mockResolvedValue([
      {
        scopeId: 'owner-workflow',
        locator: { kind: 'user', pipelineId: 'named-workflow' },
      },
    ]);
    mockWorkflowTabs.mockResolvedValue({
      tabs: [{ id: 'named-chat', kind: 'chat' }],
    });
    await expect(
      resolve({
        locator: { kind: 'chat', chatId: 'named-chat' },
        expectedOwner: 'personal',
      }),
    ).resolves.toEqual({
      scopeId: 'owner-workflow',
      workflowLocator: { kind: 'user', pipelineId: 'named-workflow' },
      selectionRevision: 9,
    });
  });

  it('refuses a named chat that matches more than one owner workflow scope', async () => {
    mockListWorkflowScopes.mockResolvedValue([
      {
        scopeId: 'workflow-one',
        locator: { kind: 'user', pipelineId: 'workflow-one' },
      },
      {
        scopeId: 'workflow-two',
        locator: { kind: 'user', pipelineId: 'workflow-two' },
      },
    ]);
    mockWorkflowTabs.mockResolvedValue({
      tabs: [{ id: 'named-chat', kind: 'chat' }],
    });
    await expect(
      resolvePipelineAssistantTarget(undefined, 'named-chat'),
    ).rejects.toThrow('could not be uniquely identified');
  });

  it('resolves only the open workflow locator through main', async () => {
    await expect(
      resolvePipelineAssistantTarget(() =>
        Promise.resolve({
          locator: { kind: 'draft', draftKey: 'draft-test' },
          ownerKey: 'personal',
          selectionRevision: 9,
          routeKey: 'draft-test',
        }),
      ),
    ).resolves.toMatchObject({
      worktreeId: 'wf-00000000-0000-4000-8000-000000000002',
    });
    expect(mockResolveWorkflowScope.mock.calls).toEqual([
      [
        {
          locator: { kind: 'draft', draftKey: 'draft-test' },
          expectedOwner: 'personal',
        },
      ],
    ]);
  });

  it('refuses a stale workflow route instead of resolving the Library', async () => {
    await expect(
      resolvePipelineAssistantTarget(() => {
        mockSelectionRevision += 1;
        return Promise.resolve({
          locator: { kind: 'user', pipelineId: 'old-workflow' },
          ownerKey: 'personal',
          selectionRevision: 9,
          routeKey: 'old-workflow',
        });
      }),
    ).rejects.toThrow('selection changed');
    expect(mockResolveWorkflowScope).not.toHaveBeenCalled();
  });

  it('refuses a stale renderer that still reports the Library', async () => {
    await expect(
      resolvePipelineAssistantTarget(() =>
        Promise.resolve({
          locator: { kind: 'library' },
          ownerKey: 'personal',
          selectionRevision: 8,
          routeKey: 'library',
        }),
      ),
    ).rejects.toThrow('selection changed');
    expect(mockResolveWorkflowScope).not.toHaveBeenCalled();
  });

  it('does not load a Library scope when the current renderer reports no open workflow', async () => {
    await expect(resolvePipelineAssistantTarget()).rejects.toThrow(
      'Open a workflow',
    );
    await expect(
      resolvePipelineAssistantTarget(() =>
        Promise.resolve({
          locator: { kind: 'library' },
          ownerKey: 'personal',
          selectionRevision: 9,
          routeKey: 'library',
        }),
      ),
    ).rejects.toThrow('Open a workflow');
    expect(mockResolveWorkflowScope).not.toHaveBeenCalled();
  });

  it('refuses a locator that now resolves to a different scope from the mounted assistant', async () => {
    await expect(
      resolvePipelineAssistantTarget(() =>
        Promise.resolve({
          locator: { kind: 'draft', draftKey: 'shown' },
          ownerKey: 'personal',
          selectionRevision: 9,
          routeKey: 'mounted',
          displayedScopeId: 'wf-00000000-0000-4000-8000-000000000001',
        }),
      ),
    ).rejects.toThrow('selection changed');
  });

  it('refuses a failed live lookup and detects a different editor under the same owner', async () => {
    await expect(
      resolvePipelineAssistantTarget(() => Promise.resolve(undefined)),
    ).rejects.toThrow();
    expect(mockResolveWorkflowScope).not.toHaveBeenCalled();

    let draftKey = 'first-draft';
    const resolved = await resolvePipelineAssistantTarget(() =>
      Promise.resolve({
        locator: { kind: 'draft', draftKey },
        ownerKey: 'personal',
        selectionRevision: 9,
        routeKey: draftKey,
      }),
    );
    await expect(resolved.isRouteCurrent?.()).resolves.toBe(true);
    draftKey = 'second-draft';
    await expect(resolved.isRouteCurrent?.()).resolves.toBe(false);
  });

  it('reads a scope through core.chat.snapshot.get as the Advisor chat with only core.chat.read', async () => {
    mockSnapshot = {
      projectId: 'proj',
      worktreeId: 'wt',
      tabsFile: {
        activeTabId: 'a',
        tabs: [
          { id: 'a', title: 'A', messages: [] },
          { id: 'b', title: 'B', messages: [] },
        ],
      },
      runtimeByChatId: {
        a: runtimeRecord('streaming'),
        b: { ...runtimeRecord('failed'), error: { code: 'provider_error' } },
      },
      queue: [{ chatId: 'a', queue: [{ id: 'q1' }] }],
    };
    const state = await host().readTabs('proj', 'wt');

    expect(state).toMatchObject({
      activeTabId: 'a',
      tabs: [
        { id: 'a', status: 'streaming', queuedMessages: [{ id: 'q1' }] },
        { id: 'b', status: 'error', queuedMessages: [] },
      ],
    });
    expect(mockQueries).toEqual([
      {
        name: 'core.chat.snapshot.get',
        params: { scope: { workspaceId: 'proj', worktreeId: 'wt' } },
        options: {
          caller: {
            principalId: 'local-desktop-user',
            clientInstanceId: 'agent-action:advisor-chat',
            authorityId: 'local-desktop',
            interfaceKind: 'mcp',
            grants: ['core.chat.read'],
          },
        },
      },
    ]);
  });

  it('pages a whole transcript oldest first, pinned to its revision', async () => {
    mockPages = [
      { messages: [{ id: 'm3' }], before: 2, transcriptRevision: 7 },
      { messages: [{ id: 'm1' }, { id: 'm2' }], transcriptRevision: 7 },
    ];
    const messages = await host().readMessages('proj', 'wt', 'chat');

    expect(messages.map((message) => message.id)).toEqual(['m1', 'm2', 'm3']);
    expect(mockQueries.map((query) => query.params)).toEqual([
      { scope: { workspaceId: 'proj', worktreeId: 'wt', chatId: 'chat' } },
      {
        scope: { workspaceId: 'proj', worktreeId: 'wt', chatId: 'chat' },
        before: 2,
        transcriptRevision: 7,
      },
    ]);
  });

  it('reads only the latest page for a recent-messages read', async () => {
    mockPages = [
      { messages: [{ id: 'm9' }], before: 8, transcriptRevision: 3 },
    ];
    const messages = await host().readRecentMessages('proj', 'wt', 'chat');

    expect(messages.map((message) => message.id)).toEqual(['m9']);
    expect(mockQueries).toHaveLength(1);
    expect(mockQueries[0]).toMatchObject({
      name: 'core.chat.transcript.page',
      options: { caller: { grants: ['core.chat.read'] } },
    });
  });

  it('refuses a transcript whose paging does not advance', async () => {
    mockPages = [
      { messages: [], before: 4, transcriptRevision: 1 },
      { messages: [], before: 4, transcriptRevision: 1 },
    ];

    await expect(host().readMessages('proj', 'wt', 'chat')).rejects.toThrow(
      'Transcript pagination did not advance.',
    );
  });

  it('locates a Cowork chat with only core.chat.read', async () => {
    await expect(host().locateCoworkChat('cw', 'chat')).resolves.toEqual({
      entryId: 'entry-1',
      archivedInEntryId: null,
    });
    expect(mockQueries[0]).toMatchObject({
      name: 'core.chat.locate',
      params: { scope: { workspaceId: 'cw' }, chatId: 'chat' },
      options: { caller: { grants: ['core.chat.read'] } },
    });
  });

  it('reads only an absolute attachment path', async () => {
    const reader = host();
    await reader.readFileContent('/home/cw/attachments/spec.md');
    expect(() => reader.readFileContent('relative/spec.md')).toThrow();
    expect(mockFileReads).toEqual(['/home/cw/attachments/spec.md']);
  });

  it('reads notes, prompts and attachments through core.workspace.item.list and core.workspace.item.get with only core.workspace.read', async () => {
    const reader = host();
    await reader.listNotes('cw');
    await reader.readNote('cw', 'n1');
    await reader.listPrompts('cw');
    await reader.listAttachments('cw');

    const caller = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'agent-action:advisor-chat',
      authorityId: 'local-desktop',
      interfaceKind: 'mcp',
      grants: ['core.workspace.read'],
    };
    expect(mockItemReads).toEqual([
      ['list', caller, 'note', 'cw'],
      ['get', caller, 'note', 'cw', 'n1'],
      ['list', caller, 'prompt', 'cw'],
      ['attachments', caller, 'cw', 'home'],
    ]);
  });

  it('lists skills, plugins and collections without the MCP read, which an outage refuses (CAN-10242)', async () => {
    mockReadMcpIndex.mockRejectedValue(new Error('daemon outage'));
    const listed = [
      ['skill', [{ kind: 'skill', key: 'user/review' }]],
      ['plugin', []],
      ['collection', []],
    ] as const;
    for (const [kind, rows] of listed) {
      await expect(
        dispatchAdvisorChatRead(
          { type: 'worktree-chat.list_plugins', kind },
          host(),
          kind,
        ),
      ).resolves.toMatchObject({
        ok: true,
        result: { kind, totalMatches: rows.length, rows },
      });
    }
    expect(mockReadMcpIndex).not.toHaveBeenCalled();
  });

  it('refuses an unfiltered or MCP plugin list with the MCP read’s refusal, never a list without MCP (CAN-10242)', async () => {
    mockReadMcpIndex.mockRejectedValue(new Error('daemon outage'));
    for (const kind of [undefined, 'mcp'] as const) {
      await expect(
        dispatchAdvisorChatRead(
          { type: 'worktree-chat.list_plugins', ...(kind ? { kind } : {}) },
          host(),
          String(kind),
        ),
      ).resolves.toEqual({
        ok: false,
        error: { code: 'execution_failed', message: 'daemon outage' },
        requestId: String(kind),
      });
    }
    expect(mockReadMcpIndex).toHaveBeenCalledTimes(2);
  });
});
