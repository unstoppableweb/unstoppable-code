import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import {
  botIdForProjectId,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { MEMORY_GRANTS } from '@canopy/protocol/canopy-core';
import { isPathInside } from '@canopy/execution-engine/node/lib/path-safety';
import type { LocalMemoryPolicy } from '../../memory/local/policy';
import type { DesktopCanopyDispatcher } from '../../canopy-runtime/desktop-runtime';
import type * as AgentCoreOperationsModule from '../../canopy-tools/agent-core-operations';
import type * as VisibilityModule from '../visibility';
import type * as PolicyModule from '../../memory/local/policy';

/**
 * The world the memory code answers from: the `bots` experiment, each saved
 * project's memory policy, the account's organizations and the Bot registry
 * (a real registry file, read through the real Bot visibility rules).
 */
interface MockWorld {
  enabled: boolean;
  saved: Set<string>;
  projects: Map<string, LocalMemoryPolicy>;
  members: Set<string>;
  visibility: ReturnType<typeof VisibilityModule.createBotVisibility> | null;
}
const mockWorld: MockWorld = {
  enabled: true,
  saved: new Set(),
  projects: new Map(),
  members: new Set(),
  visibility: null,
};
let mockRuntime: DesktopCanopyDispatcher | null = null;

async function mockBotAdmitted(botId: string): Promise<boolean> {
  if (!mockWorld.enabled || mockWorld.visibility === null) return false;
  return (await mockWorld.visibility.readVisibleBots()).some(
    (bot) => bot.botId === botId,
  );
}

async function mockPolicy(location: {
  projectId: string;
}): Promise<LocalMemoryPolicy> {
  const botId = botIdForProjectId(location.projectId);
  if (botId !== null)
    return (await mockBotAdmitted(botId))
      ? { kind: 'bot', botId }
      : { kind: 'blocked', workspaceId: location.projectId };
  return mockWorld.projects.get(location.projectId) ?? { kind: 'unscoped' };
}

jest.mock('../../lib/preferences-store', () => ({
  ...jest.requireActual<object>('../../lib/preferences-store'),
  readPreferencesFile: (): Promise<object> =>
    Promise.resolve({ localMemoryEnabled: true }),
}));
jest.mock('../../canopy-tools/active-agent-core-operations', () => {
  const { agentCoreOperations } = jest.requireActual<
    typeof AgentCoreOperationsModule
  >('../../canopy-tools/agent-core-operations');
  return {
    activeAgentCoreOperations: (
      family: Parameters<typeof agentCoreOperations>[0],
    ): ReturnType<typeof agentCoreOperations> =>
      agentCoreOperations(family, () => {
        if (mockRuntime === null) throw new Error('No runtime');
        return mockRuntime;
      }),
  };
});
// The memory policy, as the store and the pinned-read access see it.
jest.mock('../../memory/local/policy', () => {
  const actual = jest.requireActual<typeof PolicyModule>(
    '../../memory/local/policy',
  );
  return {
    ...actual,
    resolveLocalMemoryPolicy: (location: {
      projectId: string;
    }): Promise<LocalMemoryPolicy> => mockPolicy(location),
    isBotMemoryAdmitted: (botId: string): Promise<boolean> =>
      mockBotAdmitted(botId),
    assertBotMemoryAdmitted: async (botId: string): Promise<void> => {
      if (!(await mockBotAdmitted(botId)))
        throw new actual.BotMemoryUnavailableError();
    },
  };
});
// Pins come from the real registry through the real visibility rules.
jest.mock('../visibility', () => ({
  ...jest.requireActual<object>('../visibility'),
  readBotPinnedProjectIds: (botId: string): Promise<string[]> =>
    mockWorld.visibility === null
      ? Promise.resolve([])
      : mockWorld.visibility.pinnedProjectIds(botId),
}));
jest.mock('../../lib/app-advisor-project-agent-access', () => ({
  ...jest.requireActual<object>('../../lib/app-advisor-project-agent-access'),
  isCurrentOrganizationMember: (organizationId: string): Promise<boolean> =>
    Promise.resolve(mockWorld.members.has(organizationId)),
}));

import { createCoreOperationAdapter } from '../../canopy-runtime/core-operation-adapter';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import type { CoreMemoryHost } from '../../canopy-runtime/core-memory-adapter';
import { createDesktopRuntime } from '../../canopy-runtime/desktop-runtime';
import { localMemoryStore } from '../../memory/local/memory-store';
import { desktopBotPinnedMemoryAccess } from '../../memory/local/bot-pinned-memory';
import { getWorkspaceMemoryDir } from '../../lib/paths';
import { createBotRegistryStore } from '../registry-store';
import { createBotVisibility } from '../visibility';
import { runBotChatMemoryTool } from '../memory-tools';

const SOURCE = { provider: 'claude', chatId: 'seed-chat' };
const BOT_CHAT = 'bot-chat-1';
const NOT_AVAILABLE = 'This project’s memory is not available here.';

let root: string;
let suffix = 0;
let bots = 0;
const runtimes: DesktopCanopyDispatcher[] = [];
/**
 * Runs once, right after the store's next read, or its next search of a
 * project's memory, returns and before the memory code answers.
 */
const after: {
  search?: () => Promise<void> | void;
  read?: () => Promise<void> | void;
} = {};

function projectId(name: string): string {
  return `pinned-${name}-${suffix}`;
}

/** A saved local project with its memory policy. */
function saveProject(
  id: string,
  options: { privateMemory?: boolean; organizationId?: string } = {},
): void {
  mockWorld.saved.add(id);
  mockWorld.projects.set(id, {
    kind: 'scoped',
    workspaceId: id,
    privateMemory: options.privateMemory === true,
    ...(options.organizationId === undefined
      ? {}
      : {
          owner: {
            organizationId: options.organizationId,
            projectId: `${id}-hosted`,
          },
        }),
  });
}

function setPrivate(id: string, privateMemory: boolean): void {
  const policy = mockWorld.projects.get(id);
  if (policy?.kind !== 'scoped') throw new Error(`No project ${id}`);
  mockWorld.projects.set(id, { ...policy, privateMemory });
}

async function seed(id: string, text: string): Promise<string> {
  return localMemoryStore.saveNote(
    { scope: 'workspace', workspaceId: id },
    { text, source: SOURCE },
  );
}

/** Every file in a project's memory folder with its bytes, usage included. */
function folder(id: string): Record<string, string> {
  const dir = getWorkspaceMemoryDir(id);
  if (!existsSync(dir)) return {};
  const files: Record<string, string> = {};
  for (const entry of readdirSync(dir, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files[relative(dir, path)] = readFileSync(path, 'utf8');
  }
  return files;
}

function useRuntime(): DesktopCanopyDispatcher {
  const host: CoreMemoryHost = {
    enabled: () => Promise.resolve(true),
    policy: (location) => mockPolicy(location),
    // The person typed this turn here; turn origins have their own golden.
    isLocalPersonBotTurn: () => Promise.resolve(true),
    pinnedMemory: desktopBotPinnedMemoryAccess(),
    memoryBots: () =>
      mockWorld.visibility === null
        ? Promise.resolve([])
        : mockWorld.visibility.memoryBotIds(),
    store: {
      saveNote: (...args) => localMemoryStore.saveNote(...args),
      search: async (scopes, query) => {
        const hits = await localMemoryStore.search(scopes, query);
        if (scopes.some((scope) => scope.scope === 'workspace')) {
          const hook = after.search;
          after.search = undefined;
          await hook?.();
        }
        return hits;
      },
      readFile: async (...args) => {
        const content = await localMemoryStore.readFile(...args);
        const hook = after.read;
        after.read = undefined;
        await hook?.();
        return content;
      },
      recordUsage: (...args) => localMemoryStore.recordUsage(...args),
      seedUsage: (...args) => localMemoryStore.seedUsage(...args),
    },
    changed: () => undefined,
  };
  const runtime = createDesktopRuntime({
    operationAdapter: createCoreOperationAdapter({
      ledgerPath: () => join(root, `ledger-${runtimes.length}.sqlite`),
    }),
    memoryHost: host,
    shutdownTimeoutMs: 25,
  });
  runtimes.push(runtime);
  mockRuntime = runtime;
  return runtime;
}

function registry(): ReturnType<typeof createBotRegistryStore> {
  const store = createBotRegistryStore({
    filePath: join(root, 'bots.json'),
    now: () => new Date(),
    isEnabled: () => mockWorld.enabled,
    projectExists: (id) => Promise.resolve(mockWorld.saved.has(id)),
    log: () => undefined,
  });
  mockWorld.visibility = createBotVisibility({
    store,
    isEnabled: () => mockWorld.enabled,
    projectExists: (id) => Promise.resolve(mockWorld.saved.has(id)),
  });
  return store;
}

async function newBot(
  store: ReturnType<typeof createBotRegistryStore>,
  pins: readonly string[],
): Promise<{ botId: BotId; projectId: string; revision: number }> {
  bots += 1;
  const record = await store.create({ name: `Researcher ${bots}`, pins });
  return {
    botId: record.botId,
    projectId: projectIdForBotId(record.botId),
    revision: record.revision,
  };
}

const tool = (
  key: Parameters<typeof runBotChatMemoryTool>[0],
  args: unknown,
  botProject: string,
): ReturnType<typeof runBotChatMemoryTool> =>
  runBotChatMemoryTool(key, args, {
    projectId: botProject,
    worktreeId: botProject,
    chatId: BOT_CHAT,
    provider: 'claude',
    invocationId: `call-${Math.random()}`,
  });

type MemoryGrant = (typeof MEMORY_GRANTS)[keyof typeof MEMORY_GRANTS];
interface AgentCaller {
  principalId: string;
  clientInstanceId: string;
  authorityId: string;
  interfaceKind: 'mcp';
  grants: MemoryGrant[];
}

const executor = (grant: MemoryGrant): AgentCaller => ({
  principalId: 'local-desktop-user',
  clientInstanceId: `agent-action:${BOT_CHAT}`,
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'mcp' as const,
  grants: [grant],
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'bot-pinned-memory-'));
  suffix += 1;
  mockWorld.enabled = true;
  mockWorld.saved = new Set();
  mockWorld.projects = new Map();
  mockWorld.members = new Set();
  mockWorld.visibility = null;
  after.search = undefined;
  after.read = undefined;
});
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.shutdown()));
  mockRuntime = null;
  expect(isPathInside(tmpdir(), root)).toBe(true);
  rmSync(root, { recursive: true, force: true });
});

describe('A Bot reads its pinned projects’ memory (CAN-8669)', () => {
  it('finds a pinned project’s note labelled with its project and reads it, without changing the project’s files (R4-D08)', async () => {
    const pinned = projectId('open');
    saveProject(pinned);
    const fileKey = await seed(
      pinned,
      'The release train leaves on Thursdays.',
    );
    const store = registry();
    const bot = await newBot(store, [pinned]);
    const runtime = useRuntime();
    await localMemoryStore.saveNote(
      { scope: 'bot', botId: bot.botId },
      { text: 'My own note about the release train.', source: SOURCE },
    );
    const before = folder(pinned);
    expect(Object.keys(before).length).toBeGreaterThan(0);

    const result = await runtime.query(
      'core.memory.search',
      {
        scope: { workspaceId: bot.projectId, worktreeId: bot.projectId },
        query: 'release train',
      },
      { caller: executor(MEMORY_GRANTS.read) },
    );
    // The Bot's own memory first, then the pinned project, labelled.
    expect(result.hits.map((entry) => [entry.memory, entry.projectId])).toEqual(
      [
        ['bot', undefined],
        ['workspace', pinned],
      ],
    );
    expect(result.hits[1]?.fileKey).toBe(fileKey);

    const search = await tool(
      'search_memory',
      { query: 'release train' },
      bot.projectId,
    );
    expect(search.isError).toBeUndefined();
    expect(search.text).toContain(`[project ${pinned}, read-only] ${fileKey}`);
    expect(search.text).toContain('The release train leaves on Thursdays.');

    const read = await tool(
      'read_memory',
      { scope: 'project', project: pinned, file: fileKey },
      bot.projectId,
    );
    expect(read.isError).toBeUndefined();
    expect(read.text).toContain('The release train leaves on Thursdays.');
    // Pinned reads record no usage: every byte in the folder is unchanged.
    expect(folder(pinned)).toEqual(before);

    // ReadMemory names a project exactly with scope "project".
    expect(
      await tool(
        'read_memory',
        { scope: 'project', file: fileKey },
        bot.projectId,
      ),
    ).toEqual({ text: 'Invalid arguments for ReadMemory.', isError: true });
    expect(
      await tool(
        'read_memory',
        { scope: 'bot', project: pinned, file: fileKey },
        bot.projectId,
      ),
    ).toEqual({ text: 'Invalid arguments for ReadMemory.', isError: true });
  });

  it('skips a pinned project with private memory on and never reads a project the Bot is not pinned to, also when its ID is named; an unpin applies on the next call', async () => {
    const open = projectId('open');
    const secret = projectId('private');
    const other = projectId('unpinned');
    saveProject(open);
    saveProject(secret, { privateMemory: true });
    saveProject(other);
    const openKey = await seed(open, 'Cobalt is the staging colour.');
    const secretKey = await seed(secret, 'Cobalt private roadmap.');
    const otherKey = await seed(other, 'Cobalt in another project.');
    const store = registry();
    const bot = await newBot(store, [open, secret]);
    useRuntime();
    const before = { secret: folder(secret), other: folder(other) };

    const search = await tool(
      'search_memory',
      { query: 'Cobalt' },
      bot.projectId,
    );
    expect(search.text).toContain(`[project ${open}, read-only] ${openKey}`);
    expect(search.text).not.toContain(secret);
    expect(search.text).not.toContain(other);
    expect(search.text).not.toContain('private roadmap');
    expect(search.text).not.toContain('another project');

    for (const [project, file] of [
      [secret, secretKey],
      [other, otherKey],
    ] as const)
      expect(
        await tool(
          'read_memory',
          { scope: 'project', project, file },
          bot.projectId,
        ),
      ).toEqual({ text: NOT_AVAILABLE, isError: true });
    // A Bot's own scope can't be named as a project either.
    expect(
      await tool(
        'read_memory',
        { scope: 'project', project: bot.projectId, file: 'MEMORY.md' },
        bot.projectId,
      ),
    ).toEqual({ text: NOT_AVAILABLE, isError: true });
    expect(folder(secret)).toEqual(before.secret);
    expect(folder(other)).toEqual(before.other);

    await store.setPins(bot.botId, bot.revision, [secret]);
    const unpinned = await tool(
      'search_memory',
      { query: 'Cobalt' },
      bot.projectId,
    );
    expect(unpinned.text).not.toContain(open);
    expect(
      await tool(
        'read_memory',
        { scope: 'project', project: open, file: openKey },
        bot.projectId,
      ),
    ).toEqual({ text: NOT_AVAILABLE, isError: true });
  });

  it('never writes project memory: SaveMemory writes only the Bot’s and the person’s memory, and a save cannot name a project', async () => {
    const pinned = projectId('open');
    saveProject(pinned);
    await seed(pinned, 'Seeded project note.');
    const store = registry();
    const bot = await newBot(store, [pinned]);
    const runtime = useRuntime();
    const before = folder(pinned);

    for (const scope of ['bot', 'user'] as const)
      expect(
        (
          await tool(
            'save_memory',
            { text: `Save into ${scope}.`, scope },
            bot.projectId,
          )
        ).text,
      ).toMatch(new RegExp(`^Saved ${scope} memory to inbox/`));
    expect(
      await tool(
        'save_memory',
        { text: 'Into the project.', scope: 'project' },
        bot.projectId,
      ),
    ).toEqual({ text: 'Invalid arguments for SaveMemory.', isError: true });
    // The wire has no project to write to: the request is refused as invalid.
    const appendIntoProject = {
      scope: { workspaceId: bot.projectId, worktreeId: bot.projectId },
      memory: 'workspace' as const,
      projectId: pinned,
      content: 'Into the project.',
      source: { provider: 'claude' as const, chatId: BOT_CHAT },
      _meta: { idempotencyKey: 'pinned-write' },
    };
    await expect(
      runtime.instruction('core.memory.entry.append', appendIntoProject, {
        caller: executor(MEMORY_GRANTS.write),
        metadata: { idempotencyKey: 'pinned-write' },
      }),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    expect(folder(pinned)).toEqual(before);
  });

  it('fails closed when access goes: organization membership lost, the pin removed or private memory turned on between the read and its answer, the Bot deleted, or Bots turned off (R3-D08)', async () => {
    const orgProject = projectId('org');
    saveProject(orgProject, { organizationId: 'org-north' });
    mockWorld.members.add('org-north');
    const key = await seed(orgProject, 'Saffron is the launch code name.');
    const store = registry();
    const bot = await newBot(store, [orgProject]);
    useRuntime();
    const read = (): ReturnType<typeof runBotChatMemoryTool> =>
      tool(
        'read_memory',
        { scope: 'project', project: orgProject, file: key },
        bot.projectId,
      );
    const search = (): ReturnType<typeof runBotChatMemoryTool> =>
      tool('search_memory', { query: 'Saffron' }, bot.projectId);

    expect((await read()).text).toContain('Saffron');
    expect((await search()).text).toContain(orgProject);

    // The pin and the files stay; the account left the organization.
    mockWorld.members.delete('org-north');
    expect(await read()).toEqual({ text: NOT_AVAILABLE, isError: true });
    expect((await search()).text).not.toContain('launch code');
    mockWorld.members.add('org-north');

    // Private memory turned on while the file was read.
    after.read = (): void => setPrivate(orgProject, true);
    expect(await read()).toEqual({ text: NOT_AVAILABLE, isError: true });
    setPrivate(orgProject, false);

    // The account left the organization while the project was searched.
    after.search = (): void => {
      mockWorld.members.delete('org-north');
    };
    expect((await search()).text).not.toContain('launch code');
    mockWorld.members.add('org-north');
    expect((await search()).text).toContain('launch code');

    // The pin removed while the file was read: the unpin commits first.
    const current = await mockWorld.visibility?.readVisibleBot(bot.botId);
    if (current === undefined) throw new Error('No Bot');
    after.read = async (): Promise<void> => {
      await store.setPins(bot.botId, current.revision, []);
    };
    expect(await read()).toEqual({ text: NOT_AVAILABLE, isError: true });
    expect(await read()).toEqual({ text: NOT_AVAILABLE, isError: true });
    expect((await search()).text).not.toContain('launch code');

    // Bots turned off: a custom Bot's memory call is refused as before.
    const second = await newBot(store, [orgProject]);
    mockWorld.enabled = false;
    const off = await tool(
      'read_memory',
      { scope: 'project', project: orgProject, file: key },
      second.projectId,
    );
    expect(off.isError).toBe(true);
    expect(off.text).not.toContain('launch code');
    mockWorld.enabled = true;
    expect(
      (await tool('search_memory', { query: 'Saffron' }, second.projectId))
        .text,
    ).toContain(orgProject);

    // The Bot deleted.
    const record = await mockWorld.visibility?.readVisibleBot(second.botId);
    if (record === undefined) throw new Error('No Bot');
    await store.delete(second.botId, record.revision);
    const deleted = await tool(
      'search_memory',
      { query: 'Saffron' },
      second.projectId,
    );
    expect(deleted.isError).toBe(true);
    expect(deleted.text).not.toContain('launch code');
  });

  it('leaves every other chat unchanged: no pinned reads outside a Bot chat, and a project ID is refused there', async () => {
    const own = projectId('own');
    const pinned = projectId('open');
    saveProject(own);
    saveProject(pinned);
    await seed(own, 'Juniper own project note.');
    await seed(pinned, 'Juniper pinned note.');
    const store = registry();
    await newBot(store, [pinned]);
    const runtime = useRuntime();
    const scope = { workspaceId: own, worktreeId: own };

    const result = await runtime.query(
      'core.memory.search',
      { scope, query: 'Juniper' },
      { caller: executor(MEMORY_GRANTS.read) },
    );
    expect(result.hits.map((entry) => [entry.memory, entry.projectId])).toEqual(
      [['workspace', undefined]],
    );
    await expect(
      runtime.query(
        'core.memory.entry.get',
        { scope, memory: 'workspace', projectId: pinned, fileKey: 'MEMORY.md' },
        { caller: executor(MEMORY_GRANTS.read) },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        code: 'core.memory.scopeUnavailable',
        message: NOT_AVAILABLE,
      },
    });
  });

  it('lists each Bot’s memory scope while Bots is on, none while it is off, and never for an agent', async () => {
    const store = registry();
    const first = await newBot(store, []);
    const second = await newBot(store, []);
    const runtime = useRuntime();
    const renderer = {
      principalId: 'local-desktop-renderer:settings',
      clientInstanceId: 'electron-web-contents:1',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'desktop' as const,
      grants: [MEMORY_GRANTS.read],
    };

    const listed = await runtime.query(
      'core.memory.scopes.list',
      {},
      { caller: renderer },
    );
    expect(listed.botIds).toEqual(
      expect.arrayContaining([first.botId, second.botId]),
    );
    const record = await mockWorld.visibility?.readVisibleBot(second.botId);
    if (record === undefined) throw new Error('No Bot');
    await store.delete(second.botId, record.revision);
    expect(
      (await runtime.query('core.memory.scopes.list', {}, { caller: renderer }))
        .botIds,
    ).not.toContain(second.botId);

    mockWorld.enabled = false;
    expect(
      await runtime.query('core.memory.scopes.list', {}, { caller: renderer }),
    ).toEqual({ botIds: [] });
    mockWorld.enabled = true;

    await expect(
      runtime.query(
        'core.memory.scopes.list',
        {},
        { caller: executor(MEMORY_GRANTS.read) },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
  });
});
