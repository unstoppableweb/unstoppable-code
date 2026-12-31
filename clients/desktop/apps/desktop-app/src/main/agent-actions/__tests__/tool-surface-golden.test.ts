// Freezes the exact name, description, and JSON input schema every agent
// surface advertises for the shared agent action tools. A change here is a
// model-visible tool contract change on that surface.

jest.mock('../../canopy-tools/core', () => ({
  executeCanopyInjectedTool: jest.fn(),
}));
jest.mock('../../canopy-tools/session-runtime', () => ({
  loadWorktreeScriptOutput: jest.fn(),
  saveLocalMemory: jest.fn(),
  searchLocalMemory: jest.fn(),
  readLocalMemory: jest.fn(),
  loadGitPreferences: jest.fn(),
  loadWorktreePipelineYaml: jest.fn(),
  getFileCommentsInSession: jest.fn(),
}));
jest.mock('../../services/chat-state-service', () => ({
  getChatStateService: (): object => ({
    upsertPendingQuestion: jest.fn(),
    consumePendingQuestion: jest.fn(),
    getState: jest.fn(),
  }),
}));
jest.mock('../../approvals/approval-service', () => ({
  createApprovalSession: jest.fn(() => ({
    check: jest.fn(),
    dispose: jest.fn(),
  })),
}));
jest.mock('../../feature-flags', (): unknown => ({
  getFeatureFlagService: (): object => ({ isEnabled: (): boolean => true }),
}));

import { createServer } from 'node:http';
import {
  CANOPY_INJECTED_TOOL_REGISTRY,
  type CanopyInjectedToolKey,
} from '@canopy/execution-engine/lib/canopy-injected-tools';
import type { CanopyInjectedToolSurface } from '@canopy/execution-engine/lib/canopy-injected-tool-surfaces';
import { buildCanopyDynamicToolSpecs } from '@canopy/core-runtime/node/agent/providers/codex';
import {
  createDelegateCanopyTools,
  DELEGATE_SCRIPT_ACTION_TYPES,
} from '../../agents/delegation/canopy-tools';
import { windowAgentInterfacePort } from '../../agent-host-adapters/window-agent-interface-port';
import { McpHttpProxyService } from '../../mcp/http-proxy-service';
import { z } from 'zod/v4';
import {
  canopyToolUnavailable,
  executeCanopyToolCall,
  RESIDENT_CANOPY_TOOL_KEYS,
} from '@canopy/execution-engine/node/canopy-tools/execute';
import * as executorSchemas from '@canopy/execution-engine/node/canopy-tools/input-schemas';
import * as desktopDefinitions from '../../canopy-tools/definitions';
import type * as DesktopCanopyTools from '../../canopy-tools/core';
import { ledgerUnavailableResult } from '@canopy/execution-engine/node/ledger-tools/runtime';
import {
  saveCanopyToolMemory,
  searchCanopyToolMemory,
} from '@canopy/execution-engine/node/canopy-tools/session-operations';
import { MEMORY_GRANTS } from '@canopy/protocol/canopy-core';
import { scoreAgentActionCatalogEntry } from '@canopy/agent-actions';
import { APP_ADVISOR_ACTION_CATALOG } from '@canopy/desktop-shared/lib/app-advisor-actions';
import { APP_ADVISOR_WATCHER_CATALOG } from '@canopy/desktop-shared/lib/app-advisor-watchers';
import { SUPPORTED_HOOK_TRIGGERS } from '@canopy/desktop-shared/hooks';
import {
  SETUP_WATCHERS_DESCRIPTION,
  searchActionsJsonSchema,
  setupWatchersSchema,
} from '../../app-advisor/definitions';
import {
  dispatchAdvisorRecordsAction,
  type AdvisorRecordsActionHost,
  type PersonConfirmation,
} from '../../app-advisor/advisor-records-actions';
import type { ArchiveContainerSummary } from '@canopy/protocol/canopy-core';

const AGENT_ACTION_TOOL_KEYS: readonly CanopyInjectedToolKey[] = [
  'search_actions',
  'dispatch_action',
  'search_watchers',
  'setup_watchers',
  'delete_watchers',
  'start_forked_agent',
  'start_branched_agent',
];

interface FrozenTool {
  key: CanopyInjectedToolKey;
  name: string;
  description: string;
  inputSchema: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function keyForName(name: string): CanopyInjectedToolKey | undefined {
  return AGENT_ACTION_TOOL_KEYS.find((key) => {
    const entry = CANOPY_INJECTED_TOOL_REGISTRY[key];
    return entry.displayName === name || entry.codexToolName === name;
  });
}

function freeze(tools: readonly unknown[]): FrozenTool[] {
  return tools.flatMap((tool): FrozenTool[] => {
    if (!isRecord(tool) || typeof tool.name !== 'string') return [];
    const key = keyForName(tool.name);
    if (!key || typeof tool.description !== 'string') return [];
    return [
      {
        key,
        name: tool.name,
        description: tool.description,
        inputSchema: JSON.stringify(tool.inputSchema),
      },
    ];
  });
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (address === null || typeof address === 'string') {
          reject(new Error('Expected TCP server address.'));
          return;
        }
        resolve(address.port);
      });
    });
  });
}

describe('agent action tool surface golden', () => {
  let service: McpHttpProxyService;

  beforeEach(() => {
    service = new McpHttpProxyService();
  });

  afterEach(async () => {
    await service.shutdown();
  });

  async function listMcpTools(
    toolSurface: CanopyInjectedToolSurface,
  ): Promise<FrozenTool[]> {
    const sessionKey = `golden-${toolSurface}`;
    await service.ensureStarted(await getFreePort());
    await service.registerCanopyWorktreeSessionRoute({
      sessionKey,
      projectId: 'project-1',
      worktreeId: 'wt-1',
      chatId: 'chat-1',
      chatTurn: false,
      cwd: '/mock/worktree',
      sdkSessionId: 'sdk-1',
      authToken: 'secret-token',
      createdAt: 0,
      hookHandler: jest.fn(),
      toolSurface,
    });
    const response = await fetch(service.getCanopyWorktreeMcpUrl(sessionKey), {
      method: 'POST',
      headers: {
        Authorization: 'Bearer secret-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    const payload: unknown = await response.json();
    if (!isRecord(payload) || !isRecord(payload.result)) return [];
    const tools = payload.result.tools;
    return Array.isArray(tools) ? freeze(tools) : [];
  }

  it.each<CanopyInjectedToolSurface>([
    'native-sdk',
    'native-sdk-standalone',
    'cursor-acp',
    'cursor-acp-standalone',
  ])('freezes the %s MCP surface', async (surface) => {
    expect(await listMcpTools(surface)).toMatchSnapshot();
  });

  it('freezes the managed-delegate surface', () => {
    const tools = createDelegateCanopyTools(
      {
        projectId: 'project',
        worktreeId: 'worktree',
        chatId: 'root-chat',
        delegationId: 'delegation',
        provider: 'claude',
        isolated: false,
        parentCwd: '/worktrees/project',
        executionCwd: '/worktrees/project',
        codeGraphAvailable: false,
        interfaces: () => windowAgentInterfacePort(() => null),
        authorizeCommand: (): Promise<boolean> => Promise.resolve(false),
      },
      (): Promise<boolean> => Promise.resolve(true),
    ).tools;
    expect({
      allowedActionTypes: DELEGATE_SCRIPT_ACTION_TYPES,
      tools: freeze(tools).map((tool) => ({
        ...tool,
        codexName: tools.find((entry) => entry.key === tool.key)?.codexName,
      })),
    }).toMatchSnapshot();
  });

  it.each(['worktree', 'cowork'] as const)(
    'freezes the Codex %s dynamic tools',
    (mode) => {
      expect(
        freeze(
          buildCanopyDynamicToolSpecs({ includeChatVisuals: false, mode }),
        ),
      ).toMatchSnapshot();
    },
  );
});

// CAN-9911 A8: the daemon-resident executor parses with its own input
// schemas, declared beside its ports. Until the desktop tool definitions move
// beside them, each one must accept and produce exactly what the advertised
// desktop definition does, refinements and transforms included.
const EXECUTOR_SCHEMA_FIXTURES: Record<
  keyof typeof executorSchemas,
  readonly unknown[]
> = {
  askUserQuestionSchema: [
    { questions: [{ question: 'Pick', options: ['a', 'b'] }] },
    {
      questions: [
        { question: 'Pick', options: ['a', 'a'], control: 'buttons' },
      ],
    },
    { questions: [{ question: 'Name', options: [], control: 'text' }] },
    {
      questions: [
        {
          question: 'Name',
          options: ['x'],
          control: 'text',
          multiSelect: true,
        },
      ],
    },
    { questions: 'nope' },
  ],
  getScriptOutputSchema: [
    { scriptId: 'dev' },
    { scriptId: 'dev', repo: 'workspace-root', maxLines: 2000 },
    { scriptId: 'dev', maxLines: 2001 },
    {},
  ],
  getGitPreferencesSchema: [{ type: 'commit-message' }, { type: 'other' }],
  saveMemorySchema: [
    { text: 'remember', scope: 'user' },
    { text: '', scope: 'team' },
  ],
  searchMemorySchema: [{ query: 'q' }, {}],
  readMemorySchema: [{ scope: 'workspace', file: 'a.md' }, { scope: 'x' }],
  readPipelineYamlSchema: [
    { pipelineId: 'p', startLine: 2, endLine: 1 },
    { pipelineId: 'p', ranges: [{ startLine: 5, endLine: 3 }] },
    { pipelineId: 'p', pattern: 'x', context: 201 },
    { pipelineId: 'p', ranges: [{ startLine: 1 }], ignoreCase: true },
  ],
  showFilesSchema: [
    { files: [{ path: 'a.ts', view: 'diff', line: 0 }] },
    { files: [{ path: 'a.ts', view: 'rich', line: 3 }] },
    {
      files: [{ path: 'a.ts', annotations: [{ startLine: 1, title: 't' }] }],
    },
    { files: [] },
  ],
  getFileCommentsSchema: [{}, { threadId: 't1' }, { threadId: 1 }],
  respondToFileCommentSchema: [
    { threadId: 't', body: 'b', resolve: true },
    { threadId: 't' },
  ],
  searchChatsSchema: [
    { query: '  q  ' },
    { query: 'q', limit: 11 },
    { query: 'q', extra: true },
  ],
  readChatExcerptSchema: [
    { matchId: '6f1c1b5e-2a4b-4c4f-9a59-3a0f7d0f6f11' },
    { matchId: 'not-a-uuid' },
  ],
};

function parseOutcome(
  schema: z.ZodType,
  input: unknown,
): { ok: boolean; value: string } {
  const result = schema.safeParse(input);
  return result.success
    ? { ok: true, value: JSON.stringify(result.data) }
    : {
        ok: false,
        value: JSON.stringify(
          result.error.issues.map((issue) => [issue.path, issue.message]),
        ),
      };
}

// Copy edits to Orchestrator tool text must leave the values an agent sends
// unchanged: every payload the text tells an agent to send is accepted
// (CAN-10203).
describe('Orchestrator tool text advertises accepted wire values', () => {
  function setupAccepted(payload: unknown): boolean {
    return setupWatchersSchema.safeParse(payload).success;
  }

  it('accepts every exact setup shape the watcher catalog gives', () => {
    const shapes = APP_ADVISOR_WATCHER_CATALOG.flatMap((entry) => {
      const match = /exact setup shape: (\{.*?\}\]\})/.exec(
        entry.usageGuidance,
      );
      return match ? [{ trigger: entry.trigger, shape: match[1] }] : [];
    });
    expect(shapes.map(({ trigger }) => trigger)).toContain('automation_run');
    for (const { trigger, shape } of shapes) {
      const payload: unknown = JSON.parse(shape);
      expect({ trigger, accepted: setupAccepted(payload) }).toEqual({
        trigger,
        accepted: true,
      });
    }
  });

  it('accepts every SetupWatchers target shape its description gives', () => {
    const shapes = [
      ...SETUP_WATCHERS_DESCRIPTION.matchAll(
        /for (\w+) use \{kind: "([^"]+)",([^}]*)\}/g,
      ),
    ];
    expect(shapes.map((match) => match[1])).toContain('automation_run');
    for (const [, trigger, kind, fields] of shapes) {
      const target: Record<string, string> = { kind };
      for (const field of fields.split(',')) {
        if (field.endsWith('?')) continue;
        target[field] =
          field === 'triggerName' ? SUPPORTED_HOOK_TRIGGERS[0] : 'id-1';
      }
      expect({
        trigger,
        accepted: setupAccepted({ watchers: [{ trigger, target }] }),
      }).toEqual({ trigger, accepted: true });
    }
  });

  it('finds actions for every SearchActions category its description names', () => {
    const properties = isRecord(searchActionsJsonSchema)
      ? searchActionsJsonSchema.properties
      : undefined;
    const category =
      isRecord(properties) && isRecord(properties.category)
        ? properties.category.description
        : undefined;
    const text = typeof category === 'string' ? category : '';
    const listed = /such as (.*?)\. Common/.exec(text)?.[1] ?? '';
    const aliases = /aliases such as (.*?) are accepted/.exec(text)?.[1] ?? '';
    const names = [
      ...listed.replace(/\([^)]*\)/g, '').split(/,\s*(?:or\s+)?/),
      ...aliases.split(/,\s*|\s+and\s+/),
    ]
      .map((name) => name.trim())
      .filter(Boolean);
    expect(names).toEqual(expect.arrayContaining(['watchers', 'watcher']));
    for (const name of names) {
      expect({
        category: name,
        found: APP_ADVISOR_ACTION_CATALOG.some(
          (entry) =>
            scoreAgentActionCatalogEntry(entry, { category: name }) > 0,
        ),
      }).toEqual({ category: name, found: true });
    }
  });
});

describe('daemon-resident Canopy tool executor (CAN-9911 A8)', () => {
  it.each(Object.keys(EXECUTOR_SCHEMA_FIXTURES))(
    '%s matches the desktop definition',
    (name) => {
      const key = name as keyof typeof executorSchemas;
      const executorSchema: z.ZodType = executorSchemas[key];
      const desktopSchema: z.ZodType = desktopDefinitions[key];
      expect(
        z.toJSONSchema(executorSchema, { io: 'input', unrepresentable: 'any' }),
      ).toEqual(
        z.toJSONSchema(desktopSchema, { io: 'input', unrepresentable: 'any' }),
      );
      for (const input of EXECUTOR_SCHEMA_FIXTURES[key]) {
        expect(parseOutcome(executorSchema, input)).toEqual(
          parseOutcome(desktopSchema, input),
        );
      }
    },
  );

  it('fails closed for every family a host does not bind', async () => {
    const keys = Object.keys(
      CANOPY_INJECTED_TOOL_REGISTRY,
    ) as CanopyInjectedToolKey[];
    const resident = new Set<CanopyInjectedToolKey>(RESIDENT_CANOPY_TOOL_KEYS);
    for (const key of keys.filter((entry) => !resident.has(entry))) {
      await expect(
        executeCanopyToolCall(key, {}, { runtime: {} }),
      ).resolves.toEqual(canopyToolUnavailable());
    }
    await expect(
      executeCanopyToolCall('search_memory', { query: 'q' }, { runtime: {} }),
    ).resolves.toEqual({
      text: 'SearchMemory is unavailable in this chat.',
      isError: true,
    });
  });

  it('runs a resident family over the bound runtime callbacks', async () => {
    const saveLocalMemory = jest.fn((request: unknown) =>
      Promise.resolve(JSON.stringify(request)),
    );
    await expect(
      executeCanopyToolCall(
        'save_memory',
        { text: 'remember', scope: 'user' },
        { runtime: { saveLocalMemory } },
        { invocationId: 'call-1' },
      ),
    ).resolves.toEqual({
      text: JSON.stringify({
        text: 'remember',
        scope: 'user',
        invocationId: 'call-1',
      }),
    });
  });

  it('runs resident families through the desktop binding (CAN-9911 A8-2)', async () => {
    const { executeCanopyInjectedTool: executeDesktop } = jest.requireActual<
      typeof DesktopCanopyTools
    >('../../canopy-tools/core');
    const runtime: {
      requestUserAnswers: jest.Mock;
      loadScriptOutput: jest.Mock;
      saveLocalMemory: jest.Mock;
    } = {
      requestUserAnswers: jest.fn(),
      loadScriptOutput: jest.fn(),
      saveLocalMemory: jest.fn(function (
        this: unknown,
        request: unknown,
      ): Promise<string> {
        return Promise.resolve(
          this === runtime ? JSON.stringify(request) : 'unbound',
        );
      }),
    };
    await expect(
      executeDesktop('save_memory', { text: 't', scope: 'user' }, runtime, {
        invocationId: 'call-2',
      }),
    ).resolves.toEqual({
      text: JSON.stringify({
        text: 't',
        scope: 'user',
        invocationId: 'call-2',
      }),
    });
    // No durable watcher scope: the watcher output reader is not bound.
    await expect(
      executeDesktop('get_script_output', { scriptId: 'watcher:x' }, runtime),
    ).resolves.toEqual({
      text: 'Watcher output requires this chat’s durable scope.',
      isError: true,
    });
    expect(runtime.loadScriptOutput).not.toHaveBeenCalled();
    // A session that did not pass the Ledger gate keeps its old answer.
    await expect(
      executeDesktop('search_ledger_entries', {}, runtime),
    ).resolves.toEqual(ledgerUnavailableResult('no_ledger_scope'));
    // A session that passed it runs the Ledger tools over its own runtime.
    const signal = new AbortController().signal;
    const ledgerRuntime = {
      execute: jest.fn().mockResolvedValue({ text: 'ledger result' }),
    };
    await expect(
      executeDesktop(
        'search_ledger_entries',
        { query: 'q' },
        { ...runtime, ledgerRuntime },
        { invocationId: 'call-4', signal },
      ),
    ).resolves.toEqual({ text: 'ledger result' });
    expect(ledgerRuntime.execute).toHaveBeenCalledWith(
      'search_ledger_entries',
      { query: 'q' },
      { invocationId: 'call-4', signal },
    );
  });

  it('runs the memory tools over the host dispatcher as their own principal', async () => {
    const query = jest.fn().mockResolvedValue({ hits: [] });
    const instruction = jest.fn().mockResolvedValue({ fileKey: 'user/a.md' });
    const memory = { query, instruction };
    const host = { clientInstanceId: 'host-1', authorityId: 'authority-1' };
    const caller = (grant: string): object => ({
      principalId: 'desktop-agent-memory',
      clientInstanceId: 'host-1',
      authorityId: 'authority-1',
      interfaceKind: 'mcp',
      grants: [grant],
    });
    await expect(
      searchCanopyToolMemory(memory, host, {
        query: 'q',
        projectId: 'p',
        worktreeId: 'w',
      }),
    ).resolves.toBe('No local memory found for "q".');
    expect(query).toHaveBeenCalledWith(
      'core.memory.search',
      { scope: { workspaceId: 'p', worktreeId: 'w' }, query: 'q' },
      { caller: caller(MEMORY_GRANTS.read) },
    );
    await expect(
      saveCanopyToolMemory(memory, host, {
        text: 'remember',
        scope: 'user',
        projectId: 'p',
        worktreeId: 'w',
        provider: 'claude',
        chatId: 'chat-1',
        invocationId: 'call-3',
      }),
    ).resolves.toBe('Saved user memory to user/a.md');
    const idempotencyKey = 'agent-memory-save:chat-1:call-3';
    expect(instruction).toHaveBeenCalledWith(
      'core.memory.entry.append',
      {
        scope: { workspaceId: 'p', worktreeId: 'w' },
        memory: 'user',
        content: 'remember',
        source: { provider: 'claude', chatId: 'chat-1' },
        _meta: { idempotencyKey },
      },
      { caller: caller(MEMORY_GRANTS.write), metadata: { idempotencyKey } },
    );
  });
});

// CAN-10676: an agent clears many archives with ONE person confirmation, and
// writes only what the card showed.
describe('archived.set_locked batch consent and archived.list paging', () => {
  const NOW = Date.parse('2026-12-21T12:00:00.000Z');
  const DAY = 24 * 60 * 60 * 1000;
  const archive = (
    id: string,
    daysAgo: number,
    locked = true,
  ): ArchiveContainerSummary => ({
    archiveId: id,
    kind: 'worktree',
    workspaceId: 'ws',
    workspaceName: 'Project',
    revision: null,
    name: id,
    branchName: null,
    archivedAt: new Date(NOW - daysAgo * DAY).toISOString(),
    expiresAt: null,
    locked,
    lockedAt: locked ? new Date(NOW - daysAgo * DAY).toISOString() : null,
    chatCount: 0,
    archivedChatCount: 0,
    executionCount: 0,
    partiallyRestored: false,
  });
  /** Reads disk afresh each call, as production does; writes change lockedAt. */
  const archiveHost = (
    initial: ArchiveContainerSummary[],
    answer: (
      stored: Map<string, ArchiveContainerSummary>,
    ) => PersonConfirmation = () => 'confirmed',
  ): {
    host: AdvisorRecordsActionHost;
    stored: Map<string, ArchiveContainerSummary>;
    cards: string[];
    writes: string[];
  } => {
    const stored = new Map(initial.map((entry) => [entry.archiveId, entry]));
    const cards: string[] = [];
    const writes: string[] = [];
    const unused = jest.fn();
    return {
      stored,
      cards,
      writes,
      host: {
        chatId: 'chat',
        callKey: 'call',
        now: () => NOW,
        searchFeed: unused,
        addFeedEntry: unused,
        listWatchers: unused,
        deleteOwnWatcher: unused,
        deleteWatcher: unused,
        readArchivedChat: unused,
        restoreArchive: unused,
        confirm: (question) => {
          cards.push(question);
          return Promise.resolve(answer(stored));
        },
        listArchive: (workspaceId) =>
          Promise.resolve({
            workspaceId,
            containers: [...stored.values()].map((entry) => ({ ...entry })),
          }),
        setArchiveLocked: (_workspaceId, archiveId, locked) => {
          writes.push(archiveId);
          const current = stored.get(archiveId);
          if (current === undefined)
            return Promise.reject(new Error('not found'));
          const next = {
            ...current,
            locked,
            lockedAt: locked
              ? new Date(NOW + writes.length).toISOString()
              : null,
          };
          stored.set(archiveId, next);
          return Promise.resolve(next);
        },
      },
    };
  };

  it('asks once for a batch and writes every item', async () => {
    const { host, cards, stored } = archiveHost([
      archive('a', 10),
      archive('b', 20),
      archive('c', 30),
    ]);
    await expect(
      dispatchAdvisorRecordsAction(
        {
          type: 'archived.set_locked',
          workspaceId: 'ws',
          containerIds: ['a', 'b', 'c'],
          locked: false,
        },
        host,
      ),
    ).resolves.toMatchObject({ ok: true, result: { changed: 3 } });
    expect(cards).toHaveLength(1);
    expect([...stored.values()].some((entry) => entry.locked)).toBe(false);
  });

  it('olderThanDays unlocks only locked archives older than N, after one card', async () => {
    const { host, cards, writes } = archiveHost([
      archive('old-locked-1', 30),
      archive('old-locked-2', 20),
      archive('old-unlocked', 25, false),
      archive('new-locked', 2),
    ]);
    await expect(
      dispatchAdvisorRecordsAction(
        {
          type: 'archived.set_locked',
          workspaceId: 'ws',
          olderThanDays: 7,
          locked: false,
        },
        host,
      ),
    ).resolves.toMatchObject({
      ok: true,
      result: { matched: 3, changed: 2, unchanged: 1 },
    });
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatch(/^Unlock 2 archived items/);
    expect(writes.sort()).toEqual(['old-locked-1', 'old-locked-2']);
  });

  it('skips an item changed or restored after the card, and declining writes nothing', async () => {
    const { host, writes } = archiveHost(
      [archive('a', 10), archive('b', 20), archive('c', 30)],
      (stored) => {
        stored.delete('a');
        const b = stored.get('b');
        if (b) stored.set('b', { ...b, lockedAt: new Date(NOW).toISOString() });
        return 'confirmed';
      },
    );
    await expect(
      dispatchAdvisorRecordsAction(
        {
          type: 'archived.set_locked',
          workspaceId: 'ws',
          olderThanDays: 0,
          locked: false,
        },
        host,
      ),
    ).resolves.toMatchObject({
      ok: true,
      result: {
        changed: 1,
        // Oldest first: c is written, b changed, a was restored.
        skipped: [
          { containerId: 'b', reason: 'changed' },
          { containerId: 'a', reason: 'gone' },
        ],
      },
    });
    expect(writes).toEqual(['c']);

    const declined = archiveHost([archive('d', 10)], () => 'declined');
    await expect(
      dispatchAdvisorRecordsAction(
        {
          type: 'archived.set_locked',
          workspaceId: 'ws',
          containerIds: ['d'],
          locked: false,
        },
        declined.host,
      ),
    ).resolves.toMatchObject({ ok: false });
    expect(declined.writes).toEqual([]);
  });

  it('pages the list with a whole-set summary and a cursor bound to its filters', async () => {
    const { host } = archiveHost(
      Array.from({ length: 120 }, (_, index) =>
        archive(
          `c${String(index).padStart(3, '0')}`,
          index % 40,
          index % 3 === 0,
        ),
      ),
    );
    const seen: string[] = [];
    const sizes: number[] = [];
    let cursor: string | undefined;
    do {
      const page = await dispatchAdvisorRecordsAction(
        {
          type: 'archived.list',
          workspaceId: 'ws',
          ...(cursor === undefined ? {} : { cursor }),
        },
        host,
      );
      expect(page).toMatchObject({
        ok: true,
        result: { summary: { total: 120, locked: 40 } },
      });
      const result = z
        .object({
          containers: z.array(z.object({ id: z.string() })),
          nextCursor: z.string().nullable(),
        })
        .parse(page.result);
      sizes.push(result.containers.length);
      seen.push(...result.containers.map((entry) => entry.id));
      cursor = result.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(sizes).toEqual([50, 50, 20]);
    expect(new Set(seen).size).toBe(120);

    const first = await dispatchAdvisorRecordsAction(
      { type: 'archived.list', workspaceId: 'ws', limit: 2, olderThanDays: 7 },
      host,
    );
    const next = z.object({ nextCursor: z.string() }).parse(first.result);
    await expect(
      dispatchAdvisorRecordsAction(
        {
          type: 'archived.list',
          workspaceId: 'ws',
          cursor: next.nextCursor,
          olderThanDays: 30,
        },
        host,
      ),
    ).resolves.toMatchObject({ ok: false, error: { code: 'invalid_payload' } });
  });
});
