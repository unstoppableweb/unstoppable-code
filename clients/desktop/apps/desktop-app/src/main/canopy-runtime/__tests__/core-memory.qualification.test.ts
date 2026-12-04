import { createHash } from 'node:crypto';
import * as parseRunner from '../../memory/local/parse-runner';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import {
  APP_ADVISOR_BOT_ID,
  isBotId,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import {
  recordUsageSignals,
  readUsage,
  seedEntry,
} from '../../memory/local/usage';
import { setLocalMemoryReplicaHooks } from '../../memory/local/replica-hooks';
import { createMemoryReplicaHooks } from '../../memory/sync/note-hooks';
import { MemoryReplicaRegistry } from '../../memory/sync/replica-registry';
import {
  recordMemoryUsageDeltas,
  takeMemoryUsagePush,
  settleMemoryUsagePush,
} from '../../memory/sync/outbox';
import type { DatabaseSync } from 'node:sqlite';
import type {
  MemoryChatSearchResult,
  MemoryChatExcerptResult,
} from '@canopy/protocol/canopy-core';
import { openChatSearchDatabase } from '../../chat-search/schema';
import {
  queryChatSearchDatabase,
  type AgentChatSearchFilter,
} from '../../chat-search/query';
import type { CoreMemoryChatsHost } from '../core-memory-chats-adapter';
import type * as BotsGate from '../../bots/gate';
jest.mock('../../lib/preferences-store', () => ({
  ...jest.requireActual<object>('../../lib/preferences-store'),
  readPreferencesFile: (): Promise<object> =>
    Promise.resolve({ localMemoryEnabled: true }),
}));
// CAN-8876: Labs turns Bots on by default. A case that pins the experiment
// sets this and hands Labs its choice back afterwards.
let mockBotsExperiment: boolean | undefined;
jest.mock('../../bots/gate', () => {
  const actual = jest.requireActual<typeof BotsGate>('../../bots/gate');
  return {
    ...actual,
    isBotsExperimentEnabled: (): boolean =>
      mockBotsExperiment ?? actual.isBotsExperimentEnabled(),
  };
});

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  promises as fsPromises,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isPathInside } from '@canopy/execution-engine/node/lib/path-safety';
import { getBotMemoryDir } from '../../lib/paths';
import {
  CORE_MEMORY_INSTRUCTION_DEFINITIONS,
  MEMORY_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type {
  LocalMemoryScopeRequest,
  SearchHit,
} from '@canopy/desktop-shared/types';
import type { LocalMemoryPolicy } from '../../memory/local/policy';
import {
  readMemoryFile,
  readMemoryIndex,
  searchMemory,
} from '../../memory/local/store';
import { readFirstEnableSource } from '../../memory/sync/first-enable';
import { LocalMemoryScopeReadOnlyError } from '../../memory/local/scope-manifest';
import {
  assertBotMemoryScopePathContained,
  isBotMemoryScopeDir,
  MemoryPathNotContainedError,
  readMemoryText,
  writeMemoryFileAtomically,
} from '@canopy/memory-store/memory-files';
import {
  readConsolidationState,
  recordConsolidationRun,
} from '../../memory/local/consolidation-state';
import { withMemoryWriteLock } from '../../memory/local/edit-coordination';
import { localMemoryStore } from '../../memory/local/memory-store';
import {
  deleteLocalMemoryFile,
  listLocalMemoryFiles,
  mutateLocalMemoryItem,
  readLocalMemoryDocument,
  updateLocalMemoryFile,
} from '../../memory/local/explorer';
import {
  localMemoryScopeDir,
  resolveLocalMemoryScope,
  setLocalMemoryReplicaLocator,
} from '../../memory/local/scope-resolver';
import {
  createCoreMemoryAdapter,
  type BotMemoryTurn,
  type CoreMemoryHost,
} from '../core-memory-adapter';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import { createCoreOperationAdapter } from '../core-operation-adapter';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../desktop-runtime-identity';

const caller = (
  grants: CanopyCallerDescriptor['grants'],
): CanopyCallerDescriptor => ({
  principalId: 'desktop-agent-memory',
  clientInstanceId: 'desktop-main',
  authorityId: 'local',
  interfaceKind: 'mcp',
  grants,
});
const READ = caller([MEMORY_GRANTS.read]);
const WRITE = caller([MEMORY_GRANTS.write]);
const ADVISOR_EXECUTOR = {
  principalId: 'local-desktop-user',
  interfaceKind: 'mcp',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  clientInstanceId: 'agent-action:chat-1',
} satisfies Omit<CanopyCallerDescriptor, 'grants'>;
const ADVISOR_RELAY = {
  principalId: 'local-desktop-renderer:app-advisor',
  interfaceKind: 'desktop',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  clientInstanceId: 'renderer-relay:advisor-window',
} satisfies Omit<CanopyCallerDescriptor, 'grants'>;
const CHAT = { workspaceId: 'ws', worktreeId: 'wt' };
const SOURCE = { provider: 'claude', chatId: 'chat-1' };
const meta = (key: string): { idempotencyKey: string } => ({
  idempotencyKey: key,
});

interface Calls {
  saves: { scope: LocalMemoryScopeRequest; text: string; origin?: unknown }[];
  searches: LocalMemoryScopeRequest[][];
  reads: { scope: LocalMemoryScopeRequest; fileKey: string }[];
  turns: BotMemoryTurn[];
  usage: { scope: LocalMemoryScopeRequest; keys: string[] }[];
  seeded: string[];
  changed: LocalMemoryScopeRequest[];
  policies: number;
}

function fakeHost(options: {
  enabled?: boolean;
  policy?: LocalMemoryPolicy;
  hits?: SearchHit[];
  files?: Record<string, string>;
  saveError?: Error;
  /** The host's local-turn answer; absent leaves the member off the host. */
  localTurn?: (turn: BotMemoryTurn) => Promise<boolean>;
}): { host: CoreMemoryHost; calls: Calls } {
  const calls: Calls = {
    saves: [],
    searches: [],
    reads: [],
    turns: [],
    usage: [],
    seeded: [],
    changed: [],
    policies: 0,
  };
  let saved = 0;
  const host: CoreMemoryHost = {
    enabled: () => Promise.resolve(options.enabled ?? true),
    policy: () => {
      calls.policies += 1;
      return Promise.resolve(
        options.policy ?? {
          kind: 'scoped',
          workspaceId: 'ws',
          privateMemory: false,
          owner: { organizationId: 'ORG', projectId: 'PROJ' },
        },
      );
    },
    store: {
      saveNote: (scope, note) => {
        if (options.saveError) return Promise.reject(options.saveError);
        calls.saves.push({ scope, text: note.text, origin: note.origin });
        saved += 1;
        return Promise.resolve(`inbox/note-${saved}.md`);
      },
      search: (scopes) => {
        calls.searches.push([...scopes]);
        return Promise.resolve(options.hits ?? []);
      },
      readFile: (scope, fileKey) => {
        calls.reads.push({ scope, fileKey });
        return Promise.resolve(options.files?.[fileKey]);
      },
      recordUsage: (scope, keys) => {
        calls.usage.push({ scope, keys });
        return Promise.resolve();
      },
      seedUsage: (_scope, fileKey) => {
        calls.seeded.push(fileKey);
        return Promise.resolve();
      },
    },
    changed: (scope) => calls.changed.push(scope),
  };
  const localTurn = options.localTurn;
  if (localTurn)
    host.isLocalPersonBotTurn = (turn): Promise<boolean> => {
      calls.turns.push(turn);
      return localTurn(turn);
    };
  return { host, calls };
}

let root: string;
const runtimes: DesktopCanopyDispatcher[] = [];
function runtimeWith(host: CoreMemoryHost): DesktopCanopyDispatcher {
  const runtime = createDesktopRuntime({
    operationAdapter: createCoreOperationAdapter({
      ledgerPath: () => join(root, `ledger-${runtimes.length}.sqlite`),
    }),
    memoryHost: host,
    shutdownTimeoutMs: 25,
  });
  runtimes.push(runtime);
  return runtime;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'core-memory-'));
});
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.shutdown()));
  expect(isPathInside(tmpdir(), root)).toBe(true);
  rmSync(root, { recursive: true, force: true });
});

describe('core.memory on the desktop dispatcher (CAN-5993)', () => {
  it('appends a note once per idempotency key, with its origin, and seeds its usage', async () => {
    const { host, calls } = fakeHost({});
    const runtime = runtimeWith(host);
    const params = {
      scope: CHAT,
      memory: 'workspace' as const,
      content: 'Use pnpm.',
      source: SOURCE,
      _meta: meta('k1'),
    };
    const first = await runtime.instruction(
      'core.memory.entry.append',
      params,
      { caller: WRITE, metadata: meta('k1') },
    );
    const replay = await runtime.instruction(
      'core.memory.entry.append',
      params,
      { caller: WRITE, metadata: meta('k1') },
    );
    expect(first).toEqual({ memory: 'workspace', fileKey: 'inbox/note-1.md' });
    expect(replay).toEqual(first);
    expect(calls.saves).toEqual([
      {
        scope: { scope: 'workspace', workspaceId: 'ws' },
        text: 'Use pnpm.',
        origin: { organizationId: 'org', projectId: 'proj' },
      },
    ]);
    expect(calls.seeded).toEqual(['inbox/note-1.md']);
    expect(calls.changed).toEqual([{ scope: 'workspace', workspaceId: 'ws' }]);
    await expect(
      runtime.instruction(
        'core.memory.entry.append',
        { ...params, content: 'Something else.' },
        { caller: WRITE, metadata: meta('k1') },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
    expect(calls.saves).toHaveLength(1);
  });

  it('refuses without the operation’s grant before memory is touched', async () => {
    const { host, calls } = fakeHost({});
    const runtime = runtimeWith(host);
    await expect(
      runtime.instruction(
        'core.memory.entry.append',
        {
          scope: CHAT,
          memory: 'user',
          content: 'x',
          source: SOURCE,
          _meta: meta('k2'),
        },
        { caller: READ, metadata: meta('k2') },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    await expect(
      runtime.query(
        'core.memory.search',
        { scope: CHAT, query: 'pnpm' },
        { caller: WRITE },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    expect(calls.policies).toBe(0);
    expect(calls.saves).toEqual([]);
  });

  it('keeps the tools’ refusals: disabled, unreadable project, private user memory, no project, read-only scope', async () => {
    const append = (
      host: CoreMemoryHost,
      memory: 'user' | 'workspace',
      key: string,
    ): Promise<unknown> =>
      runtimeWith(host).instruction(
        'core.memory.entry.append',
        { scope: CHAT, memory, content: 'x', source: SOURCE, _meta: meta(key) },
        { caller: WRITE, metadata: meta(key) },
      );
    await expect(
      append(fakeHost({ enabled: false }).host, 'user', 'a'),
    ).rejects.toMatchObject({
      payload: {
        code: 'core.memory.disabled',
        message: 'Local memory is disabled',
      },
    });
    await expect(
      append(
        fakeHost({ policy: { kind: 'blocked', workspaceId: 'ws' } }).host,
        'user',
        'b',
      ),
    ).rejects.toMatchObject({
      payload: { code: 'core.memory.policyUnavailable' },
    });
    await expect(
      append(
        fakeHost({
          policy: { kind: 'scoped', workspaceId: 'ws', privateMemory: true },
        }).host,
        'user',
        'c',
      ),
    ).rejects.toMatchObject({
      payload: {
        code: 'core.memory.scopeUnavailable',
        message:
          'User memory is unavailable in a private-memory project. Use workspace scope.',
      },
    });
    await expect(
      append(fakeHost({ policy: { kind: 'unscoped' } }).host, 'workspace', 'd'),
    ).rejects.toMatchObject({
      payload: {
        code: 'core.memory.scopeUnavailable',
        message:
          'Project memory is not available in this session because no project is selected; save with scope "user" instead.',
      },
    });
    const readOnly = new LocalMemoryScopeReadOnlyError();
    await expect(
      append(fakeHost({ saveError: readOnly }).host, 'user', 'e'),
    ).rejects.toMatchObject({
      payload: { code: 'core.memory.scopeReadOnly', message: readOnly.message },
    });
  });

  it.each([
    {
      name: 'custom Bot',
      botId: 'bot_01arz3ndektsv4rrffq69g5fav',
      identity: ADVISOR_RELAY,
    },
    {
      name: 'default Bot executor',
      botId: APP_ADVISOR_BOT_ID,
      identity: ADVISOR_EXECUTOR,
    },
  ] as const)(
    'refuses $name memory save, search, and read without using user memory',
    async ({ botId, identity }) => {
      const { host, calls } = fakeHost({
        policy: { kind: 'bot', botId },
        files: { 'MEMORY.md': '# User memory' },
      });
      const runtime = runtimeWith(host);
      const projectId = projectIdForBotId(botId);
      const scope = { workspaceId: projectId, worktreeId: projectId };
      const refusal = { payload: { code: 'core.memory.policyUnavailable' } };
      const metadata = meta('bot-no-user-fallback');
      await expect(
        runtime.instruction(
          'core.memory.entry.append',
          {
            scope,
            memory: 'user',
            content: 'Bot note',
            source: SOURCE,
            _meta: metadata,
          },
          { caller: { ...identity, grants: WRITE.grants }, metadata },
        ),
      ).rejects.toMatchObject(refusal);
      await expect(
        runtime.query(
          'core.memory.search',
          { scope, query: 'memory' },
          { caller: { ...identity, grants: READ.grants } },
        ),
      ).rejects.toMatchObject(refusal);
      await expect(
        runtime.query(
          'core.memory.entry.get',
          { scope, memory: 'user', fileKey: 'MEMORY.md' },
          { caller: { ...identity, grants: READ.grants } },
        ),
      ).rejects.toMatchObject(refusal);
      expect(calls.saves).toEqual([]);
      expect(calls.searches).toEqual([]);
      expect(calls.usage).toEqual([]);
      expect(calls.changed).toEqual([]);
    },
  );

  const CUSTOM_BOT_ID = 'bot_01arz3ndektsv4rrffq69g5fav';
  const botChat = (
    botId: string,
  ): { workspaceId: string; worktreeId: string } => {
    if (!isBotId(botId)) throw new Error(`Not a Bot ID: ${botId}`);
    const projectId = projectIdForBotId(botId);
    return { workspaceId: projectId, worktreeId: projectId };
  };
  type Identity = Omit<CanopyCallerDescriptor, 'grants'>;
  const GENERIC_AGENT: Identity = {
    principalId: 'desktop-agent-memory',
    clientInstanceId: 'desktop-main',
    authorityId: 'local',
    interfaceKind: 'mcp',
  };
  /** Save, search and read through every operation, each refused. */
  async function expectBotRefusals(
    runtime: DesktopCanopyDispatcher,
    scope: { workspaceId: string; worktreeId: string },
    identity: Identity,
    key: string,
    code:
      | 'core.memory.policyUnavailable'
      | 'core.memory.disabled' = 'core.memory.policyUnavailable',
  ): Promise<unknown[]> {
    const refusals: unknown[] = [];
    const caught = async (run: Promise<unknown>): Promise<void> => {
      const error = await run.then(
        () => new Error('The Bot memory call was not refused.'),
        (reason: unknown) => reason,
      );
      expect(error).toMatchObject({
        payload: { kind: 'failed_precondition', code },
      });
      refusals.push(error instanceof Error ? error.message : error);
    };
    for (const memory of ['user', 'workspace', 'bot'] as const) {
      const metadata = meta(`${key}-${memory}`);
      await caught(
        runtime.instruction(
          'core.memory.entry.append',
          {
            scope,
            memory,
            content: 'Bot note',
            source: SOURCE,
            _meta: metadata,
          },
          { caller: { ...identity, grants: WRITE.grants }, metadata },
        ),
      );
      await caught(
        runtime.query(
          'core.memory.entry.get',
          { scope, memory, fileKey: 'MEMORY.md' },
          { caller: { ...identity, grants: READ.grants } },
        ),
      );
    }
    await caught(
      runtime.query(
        'core.memory.search',
        { scope, query: 'memory' },
        { caller: { ...identity, grants: READ.grants } },
      ),
    );
    return refusals;
  }

  it.each([
    { name: 'renderer relay', identity: ADVISOR_RELAY, localTurn: undefined },
    {
      name: 'generic agent tools',
      identity: GENERIC_AGENT,
      localTurn: undefined,
    },
    {
      name: 'executor with no turn origin from the host',
      identity: ADVISOR_EXECUTOR,
      localTurn: undefined,
    },
    {
      name: 'executor on a Portal, paired-viewer or bridge turn',
      identity: ADVISOR_EXECUTOR,
      localTurn: (): Promise<boolean> => Promise.resolve(false),
    },
    {
      name: 'executor whose turn origin cannot be read',
      identity: ADVISOR_EXECUTOR,
      localTurn: (): Promise<boolean> =>
        Promise.reject(new Error('Turn origin unavailable')),
    },
  ])(
    'gives a $name caller under a Bot policy no Bot memory and no user memory (R7-D01, R8-D02, R8-D04)',
    async ({ identity, localTurn }) => {
      for (const botId of [APP_ADVISOR_BOT_ID, CUSTOM_BOT_ID]) {
        if (!isBotId(botId)) throw new Error(`Not a Bot ID: ${botId}`);
        const { host, calls } = fakeHost({
          policy: { kind: 'bot', botId },
          files: { 'MEMORY.md': '# User memory' },
          ...(localTurn ? { localTurn } : {}),
        });
        const refusals = await expectBotRefusals(
          runtimeWith(host),
          botChat(botId),
          identity,
          `refused-${botId}`,
        );
        // One answer, whatever the reason.
        expect(new Set(refusals).size).toBe(1);
        expect(calls.saves).toEqual([]);
        expect(calls.searches).toEqual([]);
        expect(calls.reads).toEqual([]);
        expect(calls.usage).toEqual([]);
        expect(calls.seeded).toEqual([]);
        expect(calls.changed).toEqual([]);
      }
    },
  );

  it('serves a Bot’s own chat on a local person’s turn its Bot scope and user memory, with the Bot only from the policy', async () => {
    const chat = botChat(CUSTOM_BOT_ID);
    const { host, calls } = fakeHost({
      policy: { kind: 'bot', botId: CUSTOM_BOT_ID },
      files: { 'topics/plants.md': '# Plants', 'MEMORY.md': '# User memory' },
      hits: [
        { scope: 'bot', fileKey: 'topics/plants.md', snippet: 'fern' },
        {
          scope: 'user',
          fileKey: 'MEMORY.md',
          snippet: 'fern',
          heading: 'Home',
        },
      ],
      localTurn: (turn) =>
        Promise.resolve(
          turn.chatId === 'chat-1' && turn.projectId === chat.workspaceId,
        ),
    });
    const runtime = runtimeWith(host);
    const executor = (
      grants: CanopyCallerDescriptor['grants'],
    ): CanopyCallerDescriptor => ({ ...ADVISOR_EXECUTOR, grants });
    const append = (memory: 'user' | 'workspace' | 'bot'): Promise<unknown> => {
      const metadata = meta(`own-${memory}`);
      return runtime.instruction(
        'core.memory.entry.append',
        {
          scope: chat,
          memory,
          content: `A ${memory} note`,
          source: SOURCE,
          _meta: metadata,
        },
        { caller: executor(WRITE.grants), metadata },
      );
    };
    await expect(append('bot')).resolves.toEqual({
      memory: 'bot',
      fileKey: 'inbox/note-1.md',
    });
    await expect(append('workspace')).resolves.toEqual({
      memory: 'workspace',
      fileKey: 'inbox/note-2.md',
    });
    await expect(append('user')).resolves.toEqual({
      memory: 'user',
      fileKey: 'inbox/note-3.md',
    });
    const bot = { scope: 'bot', botId: CUSTOM_BOT_ID } as const;
    expect(calls.saves).toEqual([
      { scope: bot, text: 'A bot note' },
      { scope: bot, text: 'A workspace note' },
      { scope: { scope: 'user' }, text: 'A user note' },
    ]);
    expect(calls.changed).toEqual([bot, bot, { scope: 'user' }]);

    await expect(
      runtime.query(
        'core.memory.search',
        { scope: chat, query: 'fern' },
        { caller: executor(READ.grants) },
      ),
    ).resolves.toEqual({
      hits: [
        {
          memory: 'bot',
          fileKey: 'topics/plants.md',
          heading: null,
          snippet: 'fern',
        },
        {
          memory: 'user',
          fileKey: 'MEMORY.md',
          heading: 'Home',
          snippet: 'fern',
        },
      ],
    });
    // The Bot's own scope first, then user memory; never a project scope.
    expect(calls.searches).toEqual([[bot, { scope: 'user' }]]);
    expect(calls.usage).toEqual([
      { scope: { scope: 'user' }, keys: ['MEMORY.md'] },
      { scope: bot, keys: ['topics/plants.md'] },
    ]);

    for (const memory of ['bot', 'workspace'] as const)
      await expect(
        runtime.query(
          'core.memory.entry.get',
          { scope: chat, memory, fileKey: 'topics/plants.md' },
          { caller: executor(READ.grants) },
        ),
      ).resolves.toEqual({
        memory,
        fileKey: 'topics/plants.md',
        content: '# Plants',
      });
    await expect(
      runtime.query(
        'core.memory.entry.get',
        { scope: chat, memory: 'user', fileKey: 'MEMORY.md' },
        { caller: executor(READ.grants) },
      ),
    ).resolves.toMatchObject({ memory: 'user', content: '# User memory' });
    expect(calls.reads).toEqual([
      { scope: bot, fileKey: 'topics/plants.md' },
      { scope: bot, fileKey: 'topics/plants.md' },
      { scope: { scope: 'user' }, fileKey: 'MEMORY.md' },
    ]);
    // The host is asked about this chat's turn, for the Bot the policy found.
    expect(new Set(calls.turns.map((turn) => JSON.stringify(turn)))).toEqual(
      new Set([
        JSON.stringify({
          botId: CUSTOM_BOT_ID,
          projectId: chat.workspaceId,
          chatId: 'chat-1',
        }),
      ]),
    );

    // Another chat of the same Bot, not on a local turn, is refused.
    await expectBotRefusals(
      runtime,
      chat,
      { ...ADVISOR_EXECUTOR, clientInstanceId: 'agent-action:chat-2' },
      'other-chat',
    );
    expect(calls.saves).toHaveLength(3);
  });

  it('answers the default Bot’s executor that memory is off with Bots off, and keeps its other callers on user memory as before (N1, R7-D06)', async () => {
    const chat = {
      workspaceId: APP_ADVISOR_PROJECT_ID,
      worktreeId: APP_ADVISOR_PROJECT_ID,
    };
    const { host, calls } = fakeHost({
      policy: { kind: 'unscoped' },
      files: { 'MEMORY.md': '# User memory' },
      localTurn: () => Promise.resolve(true),
    });
    const runtime = runtimeWith(host);
    const refusals = await expectBotRefusals(
      runtime,
      chat,
      ADVISOR_EXECUTOR,
      'bots-off',
      'core.memory.disabled',
    );
    expect(new Set(refusals)).toEqual(
      new Set([
        'Memory is off for this Bot. Do not call SaveMemory, SearchMemory or ReadMemory.',
      ]),
    );
    expect(calls.saves).toEqual([]);
    expect(calls.reads).toEqual([]);
    const metadata = meta('bots-off-generic');
    await expect(
      runtime.instruction(
        'core.memory.entry.append',
        {
          scope: chat,
          memory: 'user',
          content: 'Use pnpm.',
          source: SOURCE,
          _meta: metadata,
        },
        { caller: WRITE, metadata },
      ),
    ).resolves.toEqual({ memory: 'user', fileKey: 'inbox/note-1.md' });
    expect(calls.saves).toEqual([
      { scope: { scope: 'user' }, text: 'Use pnpm.' },
    ]);
  });

  it('refuses the Bot scope to a chat that is not a Bot’s, and keeps its user and project memory', async () => {
    for (const policy of [
      { kind: 'unscoped' },
      { kind: 'scoped', workspaceId: 'ws', privateMemory: false },
    ] as const) {
      const { host, calls } = fakeHost({
        policy,
        files: { 'MEMORY.md': '# Memory' },
      });
      const runtime = runtimeWith(host);
      const metadata = meta(`non-bot-${policy.kind}`);
      const refusal = {
        payload: {
          kind: 'failed_precondition',
          code: 'core.memory.scopeUnavailable',
          message: 'Bot memory is available only in a Bot’s own chat.',
        },
      };
      await expect(
        runtime.instruction(
          'core.memory.entry.append',
          {
            scope: CHAT,
            memory: 'bot',
            content: 'x',
            source: SOURCE,
            _meta: metadata,
          },
          { caller: WRITE, metadata },
        ),
      ).rejects.toMatchObject(refusal);
      await expect(
        runtime.query(
          'core.memory.entry.get',
          { scope: CHAT, memory: 'bot', fileKey: 'MEMORY.md' },
          { caller: READ },
        ),
      ).rejects.toMatchObject(refusal);
      expect(calls.saves).toEqual([]);
      expect(calls.reads).toEqual([]);
      await expect(
        runtime.query(
          'core.memory.entry.get',
          { scope: CHAT, memory: 'user', fileKey: 'MEMORY.md' },
          { caller: READ },
        ),
      ).resolves.toEqual({
        memory: 'user',
        fileKey: 'MEMORY.md',
        content: '# Memory',
      });
    }
  });

  it('takes no Bot ID on the wire, and chat learning never names a Bot scope', async () => {
    const { host, calls } = fakeHost({
      policy: { kind: 'bot', botId: CUSTOM_BOT_ID },
      localTurn: () => Promise.resolve(true),
    });
    const runtime = runtimeWith(host);
    const chat = botChat(CUSTOM_BOT_ID);
    const metadata = meta('bot-id-field');
    const invalid = { payload: { kind: 'invalid_argument' } };
    // A request that also names a Bot, as a caller outside TypeScript could.
    const botId = 'bot_01arz3ndektsv4rrffq69g5faw';
    const appendWithBot = {
      scope: chat,
      memory: 'bot' as const,
      content: 'x',
      source: SOURCE,
      botId,
      _meta: metadata,
    };
    const getWithBot = {
      scope: chat,
      memory: 'bot' as const,
      fileKey: 'MEMORY.md',
      botId,
    };
    const searchWithBot = { scope: chat, query: 'x', botId };
    await expect(
      runtime.instruction('core.memory.entry.append', appendWithBot, {
        caller: { ...ADVISOR_EXECUTOR, grants: WRITE.grants },
        metadata,
      }),
    ).rejects.toMatchObject(invalid);
    await expect(
      runtime.query('core.memory.entry.get', getWithBot, {
        caller: { ...ADVISOR_EXECUTOR, grants: READ.grants },
      }),
    ).rejects.toMatchObject(invalid);
    await expect(
      runtime.query('core.memory.search', searchWithBot, {
        caller: { ...ADVISOR_EXECUTOR, grants: READ.grants },
      }),
    ).rejects.toMatchObject(invalid);
    // Chat learning's own memory kind has no `bot`; the scheduler's
    // `workspace` request still parses.
    const learn =
      CORE_MEMORY_INSTRUCTION_DEFINITIONS['core.memory.chats.learn'];
    expect(learn.params.safeParse({ memory: 'bot' }).success).toBe(false);
    expect(
      learn.params.safeParse({ memory: 'workspace', workspaceId: 'ws' })
        .success,
    ).toBe(true);
    expect(calls.policies).toBe(0);
    expect(calls.saves).toEqual([]);
  });

  it('searches the scopes the policy allows and records usage as a side effect', async () => {
    const { host, calls } = fakeHost({
      policy: { kind: 'scoped', workspaceId: 'ws', privateMemory: true },
      hits: [
        {
          scope: 'workspace',
          fileKey: 'topics/build.md',
          snippet: 'pnpm',
          heading: 'Build',
        },
        { scope: 'workspace', fileKey: 'topics/build.md', snippet: 'again' },
      ],
    });
    const result = await runtimeWith(host).query(
      'core.memory.search',
      { scope: CHAT, query: 'pnpm' },
      { caller: READ },
    );
    expect(result).toEqual({
      hits: [
        {
          memory: 'workspace',
          fileKey: 'topics/build.md',
          heading: 'Build',
          snippet: 'pnpm',
        },
        {
          memory: 'workspace',
          fileKey: 'topics/build.md',
          heading: null,
          snippet: 'again',
        },
      ],
    });
    expect(calls.searches).toEqual([
      [{ scope: 'workspace', workspaceId: 'ws' }],
    ]);
    expect(calls.usage).toEqual([
      {
        scope: { scope: 'workspace', workspaceId: 'ws' },
        keys: ['topics/build.md'],
      },
    ]);
  });

  it('reads one file and records its use, and answers notFound for a missing one', async () => {
    const { host, calls } = fakeHost({
      policy: { kind: 'unscoped' },
      files: { 'MEMORY.md': '# Memory' },
    });
    const runtime = runtimeWith(host);
    await expect(
      runtime.query(
        'core.memory.entry.get',
        { scope: CHAT, memory: 'user', fileKey: 'MEMORY.md' },
        { caller: READ },
      ),
    ).resolves.toEqual({
      memory: 'user',
      fileKey: 'MEMORY.md',
      content: '# Memory',
    });
    await expect(
      runtime.query(
        'core.memory.entry.get',
        { scope: CHAT, memory: 'user', fileKey: 'topics/none.md' },
        { caller: READ },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'not_found',
        code: 'core.memory.entry.notFound',
        message: 'Local memory file not found: [user] topics/none.md.',
      },
    });
    await expect(
      runtime.query(
        'core.memory.entry.get',
        { scope: CHAT, memory: 'workspace', fileKey: 'MEMORY.md' },
        { caller: READ },
      ),
    ).rejects.toMatchObject({
      payload: {
        code: 'core.memory.scopeUnavailable',
        message:
          'Project memory is not available in this session because no project is selected.',
      },
    });
    expect(calls.usage).toEqual([
      { scope: { scope: 'user' }, keys: ['MEMORY.md'] },
    ]);
  });
});

describe('core.memory.entry.append over the real store (CAN-5993)', () => {
  it('keeps the store’s secret redaction and note size limit, and the operation refuses an oversized note', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'core-memory-store-'));
    const previous = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = dataDir;
    // CAN-8876: this case covers the store's redaction and size limit for a
    // generic caller's user note in App Advisor. With Bots on, App Advisor is
    // the default Bot and refuses a caller with no Bot chat (N1, R7-D06),
    // which has its own cases above, so this case pins Bots off.
    mockBotsExperiment = false;
    try {
      const append =
        createCoreMemoryAdapter().instructions?.['core.memory.entry.append'];
      if (!append) throw new Error('core.memory.entry.append is not served');
      const token = `ghp_${'A1b2C3d4E5'.repeat(4)}`;
      const params = {
        // App Advisor chats have no project, so user memory is the scope.
        scope: { workspaceId: APP_ADVISOR_PROJECT_ID, worktreeId: 'w' },
        memory: 'user' as const,
        content: `Deploy with ${token} and ${'x'.repeat(1900)}`,
        source: SOURCE,
        _meta: meta('real-1'),
      };
      const { fileKey } = await append(params, {
        requestId: 'r',
        caller: WRITE,
        metadata: meta('real-1'),
        signal: new AbortController().signal,
      });
      const saved = readFileSync(join(dataDir, 'memory', fileKey), 'utf8');
      expect(saved).not.toContain(token);
      expect(saved).toContain('Deploy with');
      await expect(
        runtimeWith(fakeHost({}).host).instruction(
          'core.memory.entry.append',
          { ...params, content: 'x'.repeat(2001), _meta: meta('real-2') },
          { caller: WRITE, metadata: meta('real-2') },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    } finally {
      mockBotsExperiment = undefined;
      if (previous === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previous;
      expect(isPathInside(tmpdir(), dataDir)).toBe(true);
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('saved memory consolidation and explorer status (CAN-6056)', () => {
  it('consumes a saved note, retains unlinked facts and reports health to local-memory:consolidation-status', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'memory-health-flow-'));
    const previous = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = dataDir;
    try {
      const { localMemoryStore } =
        await import('../../memory/local/memory-store');
      const { runLocalMemoryConsolidation } =
        await import('../../memory/local/consolidation-task');
      const {
        consolidationRunOutcome,
        readConsolidationState,
        recordConsolidationRun,
      } = await import('../../memory/local/consolidation-state');
      const scope = { scope: 'user' } as const;
      const scopeDir = join(dataDir, 'memory');
      const fileKey = await localMemoryStore.saveNote(scope, {
        text: 'Use focused checks before publishing.',
        source: SOURCE,
      });
      expect(fileKey).toMatch(/^inbox\//);
      mkdirSync(join(scopeDir, 'topics'), { recursive: true });
      writeFileSync(join(scopeDir, 'MEMORY.md'), '# Memory\n');
      writeFileSync(
        join(scopeDir, 'topics', 'build-notes.md'),
        '# Build notes\nUse the workspace package manager.\n',
      );
      const orphan = '# Recovery\nKeep this fact even when nothing links it.\n';
      writeFileSync(join(scopeDir, 'topics', 'recovery.md'), orphan);
      const result = await runLocalMemoryConsolidation({
        scopeDir,
        model: 'haiku',
        thinkingLevel: 'off',
        generate: () =>
          Promise.resolve({
            memoryMd:
              '[Build](topics/build_notes.md) [Missing detail](topics/missing.md)',
          }),
      });
      expect(result.status).toBe('success');
      await recordConsolidationRun(scopeDir, consolidationRunOutcome(result));
      expect(existsSync(join(scopeDir, fileKey))).toBe(false);
      expect(
        readFileSync(join(scopeDir, 'topics', 'recovery.md'), 'utf8'),
      ).toBe(orphan);
      expect(readFileSync(join(scopeDir, 'MEMORY.md'), 'utf8')).toBe(
        '[Build](topics/build-notes.md) [Missing detail](topics/missing.md)\n',
      );
      const status = await localMemoryStore.consolidationStatus(scope);
      expect(status.pendingNotes).toBe(0);
      expect(status.metrics).toMatchObject({
        topicCount: 2,
        brokenLinkCount: 1,
        orphanTopicCount: 1,
        repairedLinkCount: 1,
      });
      expect(status.metrics?.inputBytes).toBeGreaterThan(0);
      expect((await readConsolidationState(scopeDir))?.history).toHaveLength(1);
      const retry = await import('../../memory/local/consolidation-task').then(
        (module) => module.collectConsolidationInput(scopeDir),
      );
      expect(retry.linkHealth?.unresolvedLinks).toHaveLength(1);
      expect(retry.linkHealth?.unresolvedLinks).toContainEqual({
        source: 'MEMORY.md',
        target: 'topics/missing.md',
      });
    } finally {
      if (previous === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previous;
      expect(isPathInside(tmpdir(), dataDir)).toBe(true);
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
// The history operations use the same memory grant, but never grant transcript dumping.
// Real FTS projection backs these dispatcher cases; no transcript reader is injected.
describe('core.memory.chats search and bounded excerpts (CAN-6051)', () => {
  interface HistoryScope {
    workspaceId: string;
    worktreeId: string;
    chatId: string;
  }
  interface HistoryWorld {
    db: DatabaseSync;
    add(
      id: string,
      project: string,
      chat: string,
      source?: string,
      kind?: string,
      expires?: number | null,
      body?: string,
    ): void;
    runtime: DesktopCanopyDispatcher;
    scope: HistoryScope;
    search(limit?: number): Promise<MemoryChatSearchResult>;
    excerpt(
      matchId: string,
      scope?: HistoryScope,
      reader?: CanopyCallerDescriptor,
    ): Promise<MemoryChatExcerptResult>;
    queried: AgentChatSearchFilter[];
    disable(): void;
    setPolicy(value: LocalMemoryPolicy): void;
    expire(): void;
    changeDuringQuery(value: () => void): void;
  }
  function historyWorld(): HistoryWorld {
    const db = openChatSearchDatabase(join(root, 'search.sqlite'));
    const add = (
      id: string,
      project: string,
      chat: string,
      source = 'live',
      kind = 'chat',
      expires: number | null = null,
      body = 'The launch password is orchard.',
    ): void => {
      db.prepare(
        `INSERT INTO chat_docs (doc_id, project_id, worktree_id, chat_id, source, document_kind, title, updated_at, expires_at) VALUES (?, ?, 'wt', ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        project,
        chat,
        source,
        kind,
        `Title ${id}`,
        Date.now(),
        expires,
      );
      db.prepare(
        'INSERT INTO chat_fts (doc_id, title, body) VALUES (?, ?, ?)',
      ).run(id, `Title ${id}`, body);
    };
    let enabled = true;
    let clock = Date.now();
    let policy: LocalMemoryPolicy = {
      kind: 'scoped',
      workspaceId: 'ws',
      privateMemory: false,
    };
    let afterQuery: (() => void) | undefined;
    const queried: AgentChatSearchFilter[] = [];
    const host: CoreMemoryChatsHost = {
      enabled: () => Promise.resolve(enabled),
      policy: (location) =>
        Promise.resolve(
          policy.kind === 'unscoped' && location.projectId === 'cowork-default'
            ? {
                kind: 'scoped',
                workspaceId: 'cowork-default',
                privateMemory: false,
              }
            : policy,
        ),
      now: () => clock,
      query: (request, _context, filter) => {
        queried.push(filter);
        const results = queryChatSearchDatabase(db, request, clock, 0, filter);
        afterQuery?.();
        return Promise.resolve(results);
      },
    };
    const runtime = createDesktopRuntime({
      operationAdapter: createCoreOperationAdapter({
        ledgerPath: () => join(root, 'history-ledger.sqlite'),
      }),
      memoryChatsHost: host,
      shutdownTimeoutMs: 25,
    });
    runtimes.push(runtime);
    const scope = { ...CHAT, chatId: 'current' };
    const search = (limit = 10): Promise<MemoryChatSearchResult> =>
      runtime.query(
        'core.memory.chats.search',
        { scope, query: 'orchard', limit },
        { caller: READ },
      );
    const excerpt = (
      matchId: string,
      scopeOverride = scope,
      reader = READ,
    ): Promise<MemoryChatExcerptResult> =>
      runtime.query(
        'core.memory.chats.excerpt',
        { scope: scopeOverride, matchId },
        { caller: reader },
      );
    return {
      db,
      add,
      runtime,
      scope,
      search,
      excerpt,
      queried,
      disable: () => {
        enabled = false;
      },
      setPolicy: (value: LocalMemoryPolicy) => {
        policy = value;
      },
      expire: () => {
        clock += 16 * 60 * 1000;
      },
      changeDuringQuery: (value: () => void) => {
        afterQuery = value;
      },
    };
  }

  it('finds earlier real chats and visible archives, excluding the current chat, other projects, expired chats, plans and children before limiting', async () => {
    const w = historyWorld();
    try {
      for (let i = 0; i < 105; i++)
        w.add(`outside-${i}`, 'other', `outside-${i}`);
      w.add('current-live', 'ws', 'current');
      w.add('current-archive', 'ws', 'current', 'worktree-archive');
      w.add('plan', 'ws', 'plan', 'plan', 'plan');
      w.add(
        'container',
        'ws',
        'container',
        'archived-container',
        'archived-container',
      );
      w.add('expired', 'ws', 'expired', 'worktree-archive', 'chat', 1);
      w.add('child', 'ws', 'parent', 'live', 'chat-child');
      w.add('earlier', 'ws', 'earlier');
      w.add('archive', 'ws', 'archive', 'worktree-archive');
      w.add('retained', 'ws', 'retained', 'archived-container');
      w.add('cowork', 'ws', 'cowork', 'cowork-archive');
      const result = await w.search();
      expect(result.hits.map((hit) => hit.title).sort()).toEqual([
        'Title archive',
        'Title cowork',
        'Title earlier',
        'Title retained',
      ]);
      for (const hit of result.hits) {
        expect(hit.date).toMatch(/^\d{4}-/);
        expect(hit.snippet).toContain('orchard');
        const excerptResult = await w.excerpt(hit.matchId);
        expect(excerptResult.title).toBe(hit.title);
        expect(excerptResult.excerpt).toContain('orchard');
      }
      expect((await w.search(1)).hits).toHaveLength(1);
      await expect(
        w.runtime.query(
          'core.memory.chats.search',
          { scope: w.scope, query: 'orchard', limit: 11 },
          { caller: READ },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
      await expect(
        w.runtime.query(
          'core.memory.chats.search',
          { scope: w.scope, query: 'orchard', limit: 5 },
          { caller: WRITE },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    } finally {
      w.db.close();
    }
  });

  it('bounds text and binds match handles to the calling chat, policy and expiry, without offsets or raw document IDs', async () => {
    const w = historyWorld();
    try {
      w.add(
        'long',
        'ws',
        'earlier',
        'live',
        'chat',
        null,
        `${'before '.repeat(1000)}orchard ${'after '.repeat(1000)}`,
      );
      const [hit] = (await w.search()).hits;
      expect(hit).toBeDefined();
      if (!hit) throw new Error('Missing seeded match');
      const read = await w.excerpt(hit.matchId);
      expect(read.excerpt).toContain('orchard');
      expect(read.excerpt.length).toBeLessThanOrEqual(6000);
      expect(read.excerpt.length).toBeLessThan(1000);
      expect(read.excerpt.length).toBeGreaterThan(hit.snippet.length);
      await expect(
        w.excerpt(hit.matchId, { ...w.scope, chatId: 'another' }),
      ).rejects.toMatchObject({
        payload: { code: 'core.memory.chats.matchUnavailable' },
      });
      await expect(
        w.excerpt(hit.matchId, w.scope, { ...READ, principalId: 'other' }),
      ).rejects.toMatchObject({
        payload: { code: 'core.memory.chats.matchUnavailable' },
      });
      w.setPolicy({ kind: 'scoped', workspaceId: 'ws', privateMemory: true });
      await expect(w.excerpt(hit.matchId)).rejects.toMatchObject({
        payload: { code: 'core.memory.chats.matchUnavailable' },
      });
      // Private projects still read their own earlier chats.
      const [privateHit] = (await w.search()).hits;
      if (!privateHit) throw new Error('Missing private match');
      expect(await w.excerpt(privateHit.matchId)).toMatchObject({
        title: 'Title long',
      });
      w.expire();
      await expect(w.excerpt(privateHit.matchId)).rejects.toMatchObject({
        payload: { code: 'core.memory.chats.matchUnavailable' },
      });
      w.disable();
      await expect(w.search()).rejects.toMatchObject({
        payload: { code: 'core.memory.disabled' },
      });
    } finally {
      w.db.close();
    }
  });

  it('rechecks revoked policy and deleted matches, and keeps project and personal scopes separate', async () => {
    const w = historyWorld();
    try {
      w.add('project', 'ws', 'earlier');
      w.add('personal', 'cowork-default', 'personal');
      w.scope.workspaceId = APP_ADVISOR_PROJECT_ID;
      w.setPolicy({ kind: 'unscoped' });
      expect((await w.search()).hits.map((hit) => hit.title)).toEqual([
        'Title personal',
      ]);
      w.scope.workspaceId = 'ws';
      w.setPolicy({
        kind: 'scoped',
        workspaceId: 'ws',
        privateMemory: false,
        owner: { organizationId: 'org', projectId: 'project' },
      });
      const [hit] = (await w.search()).hits;
      if (!hit) throw new Error('Missing project match');
      await expect(
        w.runtime.query(
          'core.memory.chats.search',
          {
            scope: { ...w.scope, organizationId: 'another-org' },
            query: 'orchard',
            limit: 5,
          },
          { caller: READ },
        ),
      ).rejects.toMatchObject({
        payload: { code: 'core.memory.scopeUnavailable' },
      });
      w.db.prepare('DELETE FROM chat_docs WHERE doc_id = ?').run('project');
      await expect(w.excerpt(hit.matchId)).rejects.toMatchObject({
        payload: { code: 'core.memory.chats.matchUnavailable' },
      });
      w.setPolicy({ kind: 'blocked', workspaceId: 'ws' });
      await expect(w.search()).rejects.toMatchObject({
        payload: { code: 'core.memory.policyUnavailable' },
      });
      w.setPolicy({ kind: 'scoped', workspaceId: 'ws', privateMemory: false });
      w.changeDuringQuery(() => w.disable());
      await expect(w.search()).rejects.toMatchObject({
        payload: { code: 'core.memory.disabled' },
      });
    } finally {
      w.db.close();
    }
  });
});

describe('archived memory through the core dispatcher (CAN-6048)', () => {
  it('keeps live results first, opens archived notes and imports, and enforces private scope on search and reads', async () => {
    const userDir = join(root, 'user');
    const workspaceDir = join(root, 'workspace');
    const savedAt = '2026-10-01T12:00:00.000Z';
    const note = `---\ncreated: "${savedAt}"\n---\n# Build\nquartz archived detail`;
    for (const dir of [userDir, workspaceDir]) {
      mkdirSync(join(dir, 'inbox', '.consolidated'), { recursive: true });
      mkdirSync(join(dir, 'imported', '.consolidated'), { recursive: true });
      writeFileSync(join(dir, 'MEMORY.md'), 'quartz current guidance');
      writeFileSync(join(dir, 'inbox', '.consolidated', 'note.md'), note);
      writeFileSync(
        join(dir, 'inbox', '.consolidated', 'topic-pruned.md'),
        'quartz pruned',
      );
      writeFileSync(
        join(dir, 'imported', '.consolidated', 'import.md'),
        'quartz imported detail',
      );
    }
    const { host } = fakeHost({
      policy: { kind: 'scoped', workspaceId: 'ws', privateMemory: true },
    });
    const dirFor = (scope: LocalMemoryScopeRequest): string =>
      scope.scope === 'user' ? userDir : workspaceDir;
    host.store.search = (scopes, query): Promise<SearchHit[]> =>
      searchMemory(
        scopes.map((scope) => ({ scope: scope.scope, dir: dirFor(scope) })),
        query,
      );
    host.store.readFile = (scope, key): Promise<string | undefined> =>
      readMemoryFile(dirFor(scope), key);
    const runtime = runtimeWith(host);
    const result = await runtime.query(
      'core.memory.search',
      { scope: CHAT, query: 'quartz' },
      { caller: READ },
    );
    expect(result.hits.map((hit) => hit.fileKey)).toEqual([
      'MEMORY.md',
      'inbox/.consolidated/note.md',
      'imported/.consolidated/import.md',
    ]);
    expect(result.hits.every((hit) => hit.memory === 'workspace')).toBe(true);
    expect(result.hits[1].snippet).toBe(
      `[Archived; saved ${savedAt}] quartz archived detail`,
    );
    expect(result.hits[2].snippet).toMatch(/^\[Archived; saved \d{4}-/);
    for (const hit of result.hits) {
      const read = await runtime.query(
        'core.memory.entry.get',
        { scope: CHAT, memory: hit.memory, fileKey: hit.fileKey },
        { caller: READ },
      );
      expect(read.content).toContain('quartz');
    }
    await expect(
      runtime.query(
        'core.memory.entry.get',
        {
          scope: CHAT,
          memory: 'workspace',
          fileKey: 'inbox/.consolidated/topic-pruned.md',
        },
        { caller: READ },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'not_found' } });
    await expect(
      runtime.query(
        'core.memory.entry.get',
        { scope: CHAT, memory: 'user', fileKey: 'inbox/.consolidated/note.md' },
        { caller: READ },
      ),
    ).rejects.toMatchObject({
      payload: { code: 'core.memory.scopeUnavailable' },
    });
  });
});

// Cross-version usage persistence and the durable replica outbox share one use.
it('records one generic sync delta for a positive signal and reuses it on retry', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'signal-sync-'));
  const binding = {
    accountId: '11111111-1111-4111-8111-111111111111',
    scopeId: '22222222-2222-4222-8222-222222222222',
    kind: 'user' as const,
    projectId: null,
  };
  const registry = new MemoryReplicaRegistry();
  const writes: Promise<void>[] = [];
  const recorded = jest.fn(
    (counts: ReadonlyMap<string, number>, at: string) => {
      writes.push(recordMemoryUsageDeltas(dir, binding, counts, at));
    },
  );
  registry.register({
    accountId: binding.accountId,
    scope: { kind: 'user' },
    dir,
    binding,
    device: { deviceId: '33333333-3333-4333-8333-333333333333', label: 'test' },
    onLocalChange: () => undefined,
    recordUsage: recorded,
    runConsolidation: () => Promise.reject(new Error('not used')),
  });
  setLocalMemoryReplicaHooks(createMemoryReplicaHooks(registry));
  try {
    expect((await readUsage(dir)).trackingSince).toBeNull();
    await recordUsageSignals(dir, [
      { fileKey: 'topics/build.md', citationCount: 0, usageSignalCount: 0 },
    ]);
    expect(recorded).not.toHaveBeenCalled();
    expect((await readUsage(dir)).trackingSince).toBeNull();
    await recordUsageSignals(dir, [
      { fileKey: 'topics/Build.md', citationCount: 1, usageSignalCount: 1 },
      { fileKey: './topics/build.md', citationCount: 1, usageSignalCount: 0 },
    ]);
    await Promise.all(writes);
    expect(recorded).toHaveBeenCalledTimes(1);
    expect(recorded.mock.calls[0]?.[0]).toEqual(
      new Map([['topics/build.md', 1]]),
    );
    const first = await takeMemoryUsagePush(dir, binding);
    expect(first?.deltas).toHaveLength(1);
    const delta = first?.deltas[0];
    expect(delta?.fileKey).toBe('topics/build.md');
    expect(delta?.uses).toBe(1);
    expect(typeof delta?.lastUsedAt).toBe('string');
    expect(await takeMemoryUsagePush(dir, binding)).toEqual(first);
    expect(recorded).toHaveBeenCalledTimes(1);
    expect((await readUsage(dir)).entries.get('topics/build.md')).toMatchObject(
      { usageCount: 1, citationCount: 1, usageSignalCount: 1 },
    );
    expect(first).not.toBeNull();
    if (first) {
      await settleMemoryUsagePush(dir, binding, first.seq);
      await settleMemoryUsagePush(dir, binding, first.seq);
    }
    expect(await takeMemoryUsagePush(dir, binding)).toBeNull();
    expect(
      (await readUsage(dir)).entries.get('topics/build.md')?.usageCount,
    ).toBe(1);
  } finally {
    setLocalMemoryReplicaHooks(null);
    expect(isPathInside(tmpdir(), dir)).toBe(true);
    await rm(dir, { recursive: true, force: true });
  }
});

it('keeps missing signal counters unknown when legacy rows share an identity', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'signal-unknown-'));
  try {
    const now = new Date().toISOString();
    await writeFile(
      join(dir, 'usage.json'),
      JSON.stringify({
        version: 1,
        trackingSince: now,
        entries: {
          'topics/Build.md': { usageCount: 1, createdAt: now, lastUsedAt: now },
          'topics/build.md': { usageCount: 1, createdAt: now, lastUsedAt: now },
        },
      }),
    );
    const row = (await readUsage(dir)).entries.get('topics/build.md');
    expect(row?.usageCount).toBe(2);
    expect(row?.citationCount).toBeUndefined();
    expect(row?.usageSignalCount).toBeUndefined();
    await seedEntry(dir, 'topics/other.md');
    expect(
      (await readUsage(dir)).entries.get('topics/other.md')?.usageSignalCount,
    ).toBeUndefined();
    await recordUsageSignals(dir, [
      { fileKey: 'topics/other.md', citationCount: 1, usageSignalCount: 0 },
    ]);
    expect((await readUsage(dir)).entries.get('topics/other.md')).toMatchObject(
      { citationCount: 1, usageSignalCount: 0 },
    );
  } finally {
    expect(isPathInside(tmpdir(), dir)).toBe(true);
    await rm(dir, { recursive: true, force: true });
  }
});

const rawBotMemoryTestId = `bot_${'1'.repeat(26)}`;
if (!isBotId(rawBotMemoryTestId)) throw new Error('Invalid test Bot ID');
const botMemoryTestId = rawBotMemoryTestId;
const rawOtherBotMemoryTestId = `bot_${'2'.repeat(26)}`;
if (!isBotId(rawOtherBotMemoryTestId)) throw new Error('Invalid test Bot ID');
const otherBotMemoryTestId = rawOtherBotMemoryTestId;
const botMemoryTestScope: LocalMemoryScopeRequest = {
  scope: 'bot',
  botId: botMemoryTestId,
};

it('rejects malformed Bot IDs before projecting a memory path', () => {
  const previousDataDir = process.env.CANOPY_DATA_DIR;
  const tempParent = tmpdir();
  const ownedRoot = mkdtempSync(join(tempParent, 'bot-memory-malformed-id-'));
  if (!isPathInside(tempParent, ownedRoot)) {
    throw new Error('Malformed-ID test cleanup root escaped its temp parent');
  }
  const dataDir = join(ownedRoot, 'data');
  try {
    mkdirSync(dataDir);
    process.env.CANOPY_DATA_DIR = dataDir;
    const projectMalformedPath = (): unknown =>
      Reflect.apply(getBotMemoryDir, undefined, ['bot_../x']);
    expect(projectMalformedPath).toThrow('Malformed Bot ID');
  } finally {
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
    rmSync(ownedRoot, { recursive: true, force: true });
  }
});

it('keeps Bot scopes device-local while user and workspace scopes use replicas', async () => {
  const previousDataDir = process.env.CANOPY_DATA_DIR;
  process.env.CANOPY_DATA_DIR = root;
  const replicaScopes: LocalMemoryScopeRequest[] = [];
  setLocalMemoryReplicaLocator({
    signedInAccountId: () => 'account',
    replicaDir: (_accountId, scope) => {
      replicaScopes.push(scope);
      return join(
        root,
        'replicas',
        scope.scope,
        scope.scope === 'workspace' ? scope.workspaceId : 'user',
      );
    },
  });
  try {
    const bot = resolveLocalMemoryScope(botMemoryTestScope);
    expect(bot).toMatchObject({
      dir: join(root, 'bots', botMemoryTestId, 'memory'),
      location: 'device-local',
      accountId: null,
      signedInAccountId: 'account',
    });
    expect(localMemoryScopeDir(botMemoryTestScope)).toBe(
      join(root, 'bots', botMemoryTestId, 'memory'),
    );
    expect(replicaScopes).toEqual([]);
    expect(isBotMemoryScopeDir(bot.dir)).toBe(true);
    expect(isBotMemoryScopeDir(join(root, 'user'))).toBe(false);
    await expect(
      assertBotMemoryScopePathContained(join(root, 'user')),
    ).resolves.toBeUndefined();

    const user = resolveLocalMemoryScope({ scope: 'user' });
    const workspace = resolveLocalMemoryScope({
      scope: 'workspace',
      workspaceId: 'ws',
    });
    expect(user).toMatchObject({
      dir: join(root, 'replicas', 'user', 'user'),
      location: 'account-replica',
    });
    expect(workspace).toMatchObject({
      dir: join(root, 'replicas', 'workspace', 'ws'),
      location: 'account-replica',
    });
    expect(replicaScopes).toEqual([
      { scope: 'user' },
      { scope: 'workspace', workspaceId: 'ws' },
    ]);
  } finally {
    setLocalMemoryReplicaLocator(null);
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
  }
});

type BotMemoryLinkLocation = 'bots' | 'bot' | 'memory';
type BotMemoryLinkTarget = 'outside' | 'inside';
const botMemoryLinkCases: readonly [
  string,
  BotMemoryLinkLocation,
  BotMemoryLinkTarget,
][] = [
  ['bots/', 'bots', 'outside'],
  ['bots/<botId>/', 'bot', 'outside'],
  ['bots/<botId>/memory/', 'memory', 'outside'],
  ['bots/<botId>/', 'bot', 'inside'],
  ['bots/<botId>/memory/', 'memory', 'inside'],
];

async function installBotMemoryLink(
  location: BotMemoryLinkLocation,
  targetKind: BotMemoryLinkTarget,
): Promise<{
  ownedRoot: string;
  previousDataDir: string | undefined;
  linkedMemory: string;
}> {
  const previousDataDir = process.env.CANOPY_DATA_DIR;
  const tempParent = tmpdir();
  const ownedRoot = await mkdtemp(join(tempParent, 'bot-memory-golden-'));
  if (!isPathInside(tempParent, ownedRoot)) {
    throw new Error('Bot link test cleanup root escaped its temp parent');
  }
  const dataDir = join(ownedRoot, 'data');
  const externalRoot = join(ownedRoot, 'external');
  try {
    await mkdir(dataDir);
    await mkdir(externalRoot);
    process.env.CANOPY_DATA_DIR = dataDir;
    const botsRoot = join(dataDir, 'bots');
    const botRoot = join(botsRoot, botMemoryTestId);
    const memoryRoot = join(botRoot, 'memory');

    let linkTarget: string;
    let linkedMemory: string;
    if (targetKind === 'outside') {
      linkTarget = externalRoot;
      linkedMemory =
        location === 'bots'
          ? join(externalRoot, botMemoryTestId, 'memory')
          : location === 'bot'
            ? join(externalRoot, 'memory')
            : externalRoot;
    } else {
      const otherBotRoot = join(botsRoot, otherBotMemoryTestId);
      linkedMemory = join(otherBotRoot, 'memory');
      linkTarget = location === 'bot' ? otherBotRoot : linkedMemory;
    }

    await mkdir(linkedMemory, { recursive: true });
    await writeFile(join(linkedMemory, 'MEMORY.md'), 'target Bot memory');

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    if (location === 'bots') {
      await symlink(linkTarget, botsRoot, linkType);
    } else if (location === 'bot') {
      await mkdir(botsRoot, { recursive: true });
      await symlink(linkTarget, botRoot, linkType);
    } else {
      await mkdir(botRoot, { recursive: true });
      await symlink(linkTarget, memoryRoot, linkType);
    }
    return { ownedRoot, previousDataDir, linkedMemory };
  } catch (error) {
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
    await rm(ownedRoot, { recursive: true, force: true });
    throw error;
  }
}

it.each(botMemoryLinkCases)(
  'refuses Bot memory reads and writes when %s links to %s',
  async (_label, location, targetKind) => {
    const { ownedRoot, previousDataDir, linkedMemory } =
      await installBotMemoryLink(location, targetKind);
    try {
      const outcomes = await Promise.allSettled([
        localMemoryStore.readIndex(botMemoryTestScope),
        localMemoryStore.saveNote(botMemoryTestScope, {
          text: 'Keep this Bot-only fact.',
          source: { provider: 'claude', chatId: 'bot-memory-link-golden' },
        }),
      ]);
      expect(outcomes).toHaveLength(2);
      for (const outcome of outcomes) {
        expect(outcome.status).toBe('rejected');
        if (outcome.status === 'rejected') {
          expect(outcome.reason).toBeInstanceOf(MemoryPathNotContainedError);
        }
      }
      expect(await readFile(join(linkedMemory, 'MEMORY.md'), 'utf8')).toBe(
        'target Bot memory',
      );
      expect(existsSync(join(linkedMemory, 'inbox'))).toBe(false);
    } finally {
      if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previousDataDir;
      await rm(ownedRoot, { recursive: true, force: true });
    }
  },
);

describe('local memory filesystem isolation (HOLD-2)', () => {
  const userScope = { scope: 'user' } satisfies LocalMemoryScopeRequest;
  const botText = '# Bot memory\nThis fact stays in Bot memory.\n';
  const userText = '# User memory\nThis fact belongs to the user.\n';
  const directoryLink = process.platform === 'win32' ? 'junction' : 'dir';
  let previousDataDir: string | undefined;
  let dataDir: string;
  let userDir: string;
  let botDir: string;

  beforeEach(async () => {
    previousDataDir = process.env.CANOPY_DATA_DIR;
    dataDir = join(await realpath(root), 'data');
    userDir = join(dataDir, 'memory');
    botDir = join(dataDir, 'bots', botMemoryTestId, 'memory');
    await mkdir(botDir, { recursive: true });
    process.env.CANOPY_DATA_DIR = dataDir;
  });

  afterEach(() => {
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
  });

  it.each([
    userScope,
    { scope: 'workspace', workspaceId: 'hold2-fixture' },
  ] satisfies LocalMemoryScopeRequest[])(
    'refuses a $scope memory root linked into Bot storage',
    async (scope) => {
      const scopeDir =
        scope.scope === 'user'
          ? userDir
          : join(dataDir, 'workspaces', scope.workspaceId, 'memory');
      const linkTarget =
        scope.scope === 'user' ? botDir : join(dataDir, 'bots');
      const botIndex = join(linkTarget, 'MEMORY.md');
      await writeFile(botIndex, botText);
      await mkdir(dirname(scopeDir), { recursive: true });
      await symlink(linkTarget, scopeDir, directoryLink);

      await expect(localMemoryStore.readIndex(scope)).rejects.toBeInstanceOf(
        MemoryPathNotContainedError,
      );
      await expect(readFirstEnableSource(scopeDir)).rejects.toBeInstanceOf(
        MemoryPathNotContainedError,
      );
      await expect(
        writeMemoryFileAtomically(
          scopeDir,
          join(scopeDir, 'MEMORY.md'),
          userText,
        ),
      ).rejects.toBeInstanceOf(MemoryPathNotContainedError);
      expect(await readFile(botIndex, 'utf8')).toBe(botText);
    },
  );

  it('refuses a user index leaf linked into Bot storage without replacing it', async () => {
    const botIndex = join(botDir, 'MEMORY.md');
    const userIndex = join(userDir, 'MEMORY.md');
    await mkdir(userDir);
    await writeFile(botIndex, botText);
    await symlink(botIndex, userIndex, 'file');

    await expect(localMemoryStore.readIndex(userScope)).rejects.toBeInstanceOf(
      MemoryPathNotContainedError,
    );
    await expect(
      writeMemoryFileAtomically(userDir, userIndex, userText),
    ).rejects.toBeInstanceOf(MemoryPathNotContainedError);
    expect((await lstat(userIndex)).isSymbolicLink()).toBe(true);
    expect(await readFile(botIndex, 'utf8')).toBe(botText);
  });

  it('reads user memory through a dotfiles root and leaf outside Bot storage', async () => {
    const dotfilesMemory = join(await realpath(root), '.dotfiles', 'memory');
    const dotfilesIndex = join(dotfilesMemory, 'index.md');
    await mkdir(dotfilesMemory, { recursive: true });
    await writeFile(dotfilesIndex, userText);
    await symlink(dotfilesIndex, join(dotfilesMemory, 'MEMORY.md'), 'file');
    await symlink(dotfilesMemory, userDir, directoryLink);

    const result = await localMemoryStore.readIndex(userScope);
    expect(result?.text).toContain(userText.trim());
  });

  it.each(['inside', 'outside'])(
    'refuses a Bot index leaf linked %s its memory root',
    async (location) => {
      const target = join(location === 'inside' ? botDir : dataDir, 'index.md');
      await writeFile(target, botText);
      await symlink(target, join(botDir, 'MEMORY.md'), 'file');

      await expect(readMemoryIndex(botDir)).rejects.toBeInstanceOf(
        MemoryPathNotContainedError,
      );
      await expect(readFirstEnableSource(botDir)).rejects.toBeInstanceOf(
        MemoryPathNotContainedError,
      );
    },
  );

  it('refuses a Bot topic behind a directory link even within its memory root', async () => {
    const topicSource = join(botDir, 'topic-source');
    const topics = join(botDir, 'topics');
    await mkdir(topicSource);
    await writeFile(join(topicSource, 'fixture.md'), botText);
    await symlink(topicSource, topics, directoryLink);

    await expect(
      readMemoryText(join(topics, 'fixture.md'), botDir),
    ).rejects.toBeInstanceOf(MemoryPathNotContainedError);
  });

  describe.each([
    ['user', 'memory'],
    ['project', join('workspaces', 'hold2-explorer', 'memory')],
  ])('the Memory Explorer in a %s scope refuses links', (_label, relDir) => {
    const refusal = 'Memory links cannot be edited.';
    const outsideText = '# Outside\nNot memory.\n';
    const sha = (text: string): string =>
      createHash('sha256').update(text).digest('hex');
    let scopeDir: string;
    let outsideDir: string;
    let outsideFile: string;

    let parse: jest.SpyInstance;
    beforeEach(async () => {
      // The parse worker's script is not built under Jest; the refusals
      // under test come before any parse.
      parse = jest
        .spyOn(parseRunner, 'parseMemoryDocumentInWorker')
        .mockImplementation((fileKey, content) =>
          Promise.resolve({
            fileKey,
            revision: sha(content),
            items: [],
          }),
        );
      scopeDir = join(dataDir, relDir);
      outsideDir = join(await realpath(root), 'outside');
      outsideFile = join(outsideDir, 'note.md');
      await mkdir(outsideDir, { recursive: true });
      await mkdir(join(scopeDir, 'topics'), { recursive: true });
      await mkdir(join(scopeDir, 'inbox'), { recursive: true });
      await writeFile(outsideFile, outsideText);
    });

    afterEach(() => parse.mockRestore());

    async function expectAllRefused(fileKey: string): Promise<void> {
      const request = { fileKey, revision: sha(outsideText) };
      await expect(readLocalMemoryDocument(scopeDir, fileKey)).rejects.toThrow(
        refusal,
      );
      await expect(
        updateLocalMemoryFile(scopeDir, { ...request, body: 'Replaced.' }),
      ).rejects.toThrow(refusal);
      await expect(
        mutateLocalMemoryItem(scopeDir, { ...request, itemId: '0:1' }),
      ).rejects.toThrow(refusal);
      // The index is never deletable; its refusal is not about links.
      if (fileKey !== 'MEMORY.md') {
        await expect(deleteLocalMemoryFile(scopeDir, request)).rejects.toThrow(
          refusal,
        );
      }
      expect(await readFile(outsideFile, 'utf8')).toBe(outsideText);
    }

    it.each(['topics', 'inbox'])(
      'refuses a %s file linked outside the memory folder',
      async (folder) => {
        const leaf = join(scopeDir, folder, 'linked.md');
        await symlink(outsideFile, leaf, 'file');
        await expectAllRefused(`${folder}/linked.md`);
        expect((await lstat(leaf)).isSymbolicLink()).toBe(true);
      },
    );

    it('refuses a topic linked to a file inside the memory folder', async () => {
      const real = join(scopeDir, 'topics', 'real.md');
      const leaf = join(scopeDir, 'topics', 'alias.md');
      await writeFile(real, outsideText);
      await symlink(real, leaf, 'file');
      await expectAllRefused('topics/alias.md');
      expect((await lstat(leaf)).isSymbolicLink()).toBe(true);
      expect(await readFile(real, 'utf8')).toBe(outsideText);
    });

    it('refuses a linked index without replacing the link', async () => {
      const index = join(scopeDir, 'MEMORY.md');
      await symlink(outsideFile, index, 'file');
      await expectAllRefused('MEMORY.md');
      expect((await lstat(index)).isSymbolicLink()).toBe(true);
    });

    it.each(['topics', 'inbox'])(
      'refuses a %s folder relinked outside the memory folder',
      async (folder) => {
        await rm(join(scopeDir, folder), { recursive: true });
        await symlink(outsideDir, join(scopeDir, folder), directoryLink);
        await expectAllRefused(`${folder}/note.md`);
        expect(await readdir(outsideDir)).toEqual(['note.md']);
      },
    );

    it.each(['MEMORY.md', 'topics/gone.md'])(
      'fails %s linked to a missing target as a missing file',
      async (fileKey) => {
        const leaf = join(scopeDir, fileKey);
        await symlink(join(outsideDir, 'gone.md'), leaf, 'file');
        const request = { fileKey, revision: sha(outsideText) };
        await expect(
          readLocalMemoryDocument(scopeDir, fileKey),
        ).rejects.toHaveProperty('code', 'ENOENT');
        await expect(
          updateLocalMemoryFile(scopeDir, { ...request, body: 'Replaced.' }),
        ).rejects.toHaveProperty('code', 'ENOENT');
        expect(
          (await listLocalMemoryFiles(scopeDir)).map((file) => file.fileKey),
        ).toEqual([]);
        expect((await lstat(leaf)).isSymbolicLink()).toBe(true);
        expect(await readdir(outsideDir)).toEqual(['note.md']);
      },
    );

    it('lists no linked file or folder', async () => {
      await writeFile(join(scopeDir, 'topics', 'plain.md'), '# Plain\n');
      await symlink(outsideFile, join(scopeDir, 'topics', 'linked.md'), 'file');
      await rm(join(scopeDir, 'inbox'), { recursive: true });
      await symlink(outsideDir, join(scopeDir, 'inbox'), directoryLink);
      const files = await listLocalMemoryFiles(scopeDir);
      expect(files.map((file) => file.fileKey)).toEqual(['topics/plain.md']);
    });
  });

  describe.each([
    ['user', userScope],
    ['project', { scope: 'workspace', workspaceId: 'hold2-missing' }],
  ] satisfies [string, LocalMemoryScopeRequest][])(
    'a %s scope reads an unresolvable link as a missing file',
    (_label, scope) => {
      let scopeDir: string;
      let gone: string;
      const query = 'unresolvable fixture';

      beforeEach(async () => {
        scopeDir =
          scope.scope === 'workspace'
            ? join(dataDir, 'workspaces', scope.workspaceId, 'memory')
            : userDir;
        gone = join(await realpath(root), 'gone');
        await mkdir(join(scopeDir, 'topics'), { recursive: true });
        await mkdir(join(scopeDir, 'inbox'), { recursive: true });
        await writeFile(
          join(scopeDir, 'MEMORY.md'),
          '# Index\nUnresolvable fixture index.\n',
        );
        await writeFile(
          join(scopeDir, 'topics', 'kept.md'),
          '# Kept\nUnresolvable fixture topic.\n',
        );
        await writeFile(
          join(scopeDir, 'inbox', '20261127-000000-note.md'),
          'Unresolvable fixture note.\n',
        );
      });

      it.each([
        ['MEMORY.md', 'a missing target'],
        ['topics', 'a missing target'],
        ['inbox', 'a missing target'],
        ['MEMORY.md', 'a link loop'],
        ['topics', 'a link loop'],
        ['inbox', 'a link loop'],
      ])('recalls and searches with %s linked to %s', async (entry, kind) => {
        const linkPath = join(scopeDir, entry);
        await rm(linkPath, { recursive: true });
        // A loop links the entry to itself; the other kind to a path that
        // was moved or deleted.
        const target = kind === 'a link loop' ? linkPath : join(gone, entry);
        await symlink(
          target,
          linkPath,
          entry === 'MEMORY.md' ? 'file' : directoryLink,
        );

        const index = await localMemoryStore.readIndex(scope);
        const recent = await localMemoryStore.readRecentNotes(scope);
        const hits = await localMemoryStore.search([scope], query);

        expect(index.text).toBe(
          entry === 'MEMORY.md' ? '' : '# Index\nUnresolvable fixture index.',
        );
        expect(recent.map((note) => note.fileKey)).toEqual(
          entry === 'inbox' ? [] : ['inbox/20261127-000000-note.md'],
        );
        expect(hits.map((hit) => hit.fileKey).sort()).toEqual(
          [
            'MEMORY.md',
            'inbox/20261127-000000-note.md',
            'topics/kept.md',
          ].filter((fileKey) => !fileKey.startsWith(entry)),
        );
      });
    },
  );

  it.each(['resolves', 'would resolve'])(
    'refuses a project topics folder link that %s into Bot storage',
    async (kind) => {
      const scope = {
        scope: 'workspace',
        workspaceId: 'hold2-into-bots',
      } satisfies LocalMemoryScopeRequest;
      const scopeDir = join(dataDir, 'workspaces', scope.workspaceId, 'memory');
      const botTopics = join(botDir, 'topics');
      if (kind === 'resolves') {
        await mkdir(botTopics);
        await writeFile(join(botTopics, 'bot.md'), botText);
      }
      await mkdir(scopeDir, { recursive: true });
      await symlink(botTopics, join(scopeDir, 'topics'), directoryLink);

      await expect(
        localMemoryStore.search([scope], 'Bot memory'),
      ).rejects.toBeInstanceOf(MemoryPathNotContainedError);
      await expect(
        writeMemoryFileAtomically(
          scopeDir,
          join(scopeDir, 'topics', 'user.md'),
          userText,
        ),
      ).rejects.toBeInstanceOf(MemoryPathNotContainedError);
      expect(await readdir(botDir)).toEqual(
        kind === 'resolves' ? ['topics'] : [],
      );
      if (kind === 'resolves') {
        expect(await readdir(botTopics)).toEqual(['bot.md']);
      }
    },
  );

  it.each(['MEMORY.md', 'topics'])(
    'refuses a Bot %s link whose target is missing',
    async (entry) => {
      await symlink(
        join(dataDir, 'gone', entry),
        join(botDir, entry),
        entry === 'MEMORY.md' ? 'file' : directoryLink,
      );

      if (entry === 'MEMORY.md') {
        await expect(readMemoryIndex(botDir)).rejects.toBeInstanceOf(
          MemoryPathNotContainedError,
        );
      }
      await expect(
        searchMemory([{ scope: 'bot', dir: botDir }], 'Bot memory'),
      ).rejects.toBeInstanceOf(MemoryPathNotContainedError);
    },
  );

  it('keeps a consolidation outcome recorded outside the scope lock when a locked write runs before its commit', async () => {
    await mkdir(userDir, { recursive: true });
    const realRename = fsPromises.rename;
    let interleaved = false;
    const rename = jest
      .spyOn(fsPromises, 'rename')
      .mockImplementation(async (from, to) => {
        if (!interleaved) {
          interleaved = true;
          // Any locked write on the scope sweeps abandoned write temp files
          // before it runs; the recorder holds no lock, so its temp file
          // must not look abandoned.
          await withMemoryWriteLock(userDir, () => Promise.resolve());
        }
        await realRename(from, to);
      });
    try {
      await recordConsolidationRun(userDir, {
        result: 'success',
        inputHash: 'a'.repeat(64),
        at: '2026-11-27T00:00:00.000Z',
      });
    } finally {
      rename.mockRestore();
    }
    expect(interleaved).toBe(true);
    expect((await readConsolidationState(userDir))?.lastInputHash).toBe(
      'a'.repeat(64),
    );
    expect(
      (await readdir(userDir)).filter((name) => name.endsWith('.tmp')),
    ).toEqual([]);
  });

  it('reads a user file a write replaced between the check and the open', async () => {
    const target = join(userDir, 'MEMORY.md');
    const replacement = join(userDir, '.replacement.tmp');
    await mkdir(userDir);
    await writeFile(target, userText);
    await writeFile(replacement, 'Replaced user memory.\n');

    const realOpen = fsPromises.open;
    let replaced = false;
    const open = jest
      .spyOn(fsPromises, 'open')
      .mockImplementation(async (path, ...options) => {
        if (path === target && !replaced) {
          // An atomic write lands after the check, before the open.
          replaced = true;
          await fsPromises.rename(replacement, target);
        }
        return realOpen(path, ...options);
      });
    try {
      await expect(readMemoryText(target, userDir)).resolves.toBe(
        'Replaced user memory.\n',
      );
      expect(replaced).toBe(true);
    } finally {
      open.mockRestore();
    }
  });

  it('refuses an opened file whose inode differs from the checked file', async () => {
    const target = join(userDir, 'MEMORY.md');
    const replacement = join(userDir, 'replacement.md');
    await mkdir(userDir);
    await writeFile(target, userText);
    await writeFile(replacement, 'Different file contents.');
    await expect(readMemoryText(target, userDir)).resolves.toBe(userText);

    const realOpen = fsPromises.open;
    const replacementHandle = await realOpen(replacement, 'r');
    const open = jest
      .spyOn(fsPromises, 'open')
      .mockImplementation((path, ...options) =>
        path === target
          ? Promise.resolve(replacementHandle)
          : realOpen(path, ...options),
      );
    const readReplacement = jest.spyOn(replacementHandle, 'readFile');
    try {
      expect((await replacementHandle.stat({ bigint: true })).ino).not.toBe(
        (await fsPromises.stat(target, { bigint: true })).ino,
      );
      await expect(readMemoryText(target, userDir)).rejects.toBeInstanceOf(
        MemoryPathNotContainedError,
      );
      expect(open.mock.calls.some(([path]) => path === target)).toBe(true);
      expect(readReplacement).not.toHaveBeenCalled();
    } finally {
      readReplacement.mockRestore();
      open.mockRestore();
      await replacementHandle.close();
    }
  });
});
