import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import {
  mkdir,
  readFile,
  realpath,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCanopyDispatcher } from '@canopy/core-runtime';
import {
  CatalogMutationRuns,
  createCoreSkillCatalogHandlers,
} from '@canopy/core-runtime/node/catalog';
import { OperationService } from '@canopy/core-runtime/node/operations';
import { OperationLedger } from '@canopy/core-runtime/node/operations/ledger';
import {
  CORE_CATALOG_SKILL_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_SKILL_QUERY_DEFINITIONS,
  skillEntryId,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { createDesktopSkillCatalogHost } from '../../canopy-runtime/core-skill-catalog-host';
import { SKILL_CATALOG_DESKTOP_CALLER } from '../../canopy-runtime/skill-catalog-dispatch';
import { withDaemonSkillReads } from '../../lib/daemon-skill-catalog-route';
import { getDataDir } from '../../lib/paths';
import { getSkillDir } from '../../skills/paths';
import { ensureClaudeWorkspaceTrust } from '../claude-workspace-trust';
import type * as PathsModule from '../../lib/paths';
import type * as SkillRouteModule from '../../lib/daemon-skill-catalog-route';
import type * as ClientModule from '@canopy/core-client';
import type * as ConnectionModule from '../../canopy-runtime/electron-daemon-connection';

// Only host configuration and unrelated cloud/install dependencies are inert.
// Listing, path parsing, confinement, canonicalization and file reads are real.
jest.mock('../../plugins/invocable-inventory-service', () => ({}));
jest.mock('../../mcp/connection-status', () => ({}));
// The CAN-9913 skill list block drives these through `mockDaemon`; every
// other test sees a latched daemon.
const mockDaemon = {
  latched: true,
  gate: false,
  get: jest.fn<Promise<{ client: unknown }>, []>(),
  filesContext: jest.fn<Promise<unknown>, []>(),
};
jest.mock('../../canopy-runtime/electron-daemon-access', () => ({
  getElectronDaemonConnections: (): unknown => ({
    get: (): Promise<unknown> => mockDaemon.get(),
  }),
  getElectronDaemonFilesContext: (): Promise<unknown> =>
    mockDaemon.filesContext(),
}));
jest.mock('../../canopy-runtime/electron-daemon-health', () => ({
  getElectronDaemonHealth: (): unknown => ({
    isLatched: (): boolean => mockDaemon.latched,
    setConsumerEnabled: (): void => undefined,
    noteFallback: (): void => undefined,
  }),
}));
// Main compares data roots with the real helper (CAN-10542): only the
// folder main was given is faked.
jest.mock('../../lib/paths', () => ({
  getDataDir: jest.fn(),
  isSameDataRoot:
    jest.requireActual<typeof PathsModule>('../../lib/paths').isSameDataRoot,
}));
jest.mock('../../skills/skill-install-context', () => ({
  assertStoredSkillContext: jest.fn(async () => {}),
}));
jest.mock('../../skills/resource-lanes', () => ({
  skillResourceContextEnabled: (): boolean => mockDaemon.gate,
}));
jest.mock('../../canopy-cloud/shared-item-subscriptions', () => ({}));
jest.mock('../../skills/skill-discovery', () => ({}));
jest.mock('../../skills/risk', () => ({}));
jest.mock('../../skills/lock-file', () => ({
  skillLockMigrationSettled: (): Promise<void> => Promise.resolve(),
}));
jest.mock('../../pipelines/config-paths', () => ({}));

function supportsCaseNeighbors(): boolean {
  const probe = mkdtempSync(path.join(tmpdir(), 'path-identity-probe-'));
  try {
    writeFileSync(path.join(probe, 'A.ts'), 'upper', { flag: 'wx' });
    try {
      writeFileSync(path.join(probe, 'a.ts'), 'lower', { flag: 'wx' });
      return true;
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'EEXIST'
      )
        return false;
      throw error;
    }
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

const caseTest = supportsCaseNeighbors() ? it : it.skip;
const posixTest = path.sep === '/' ? it : it.skip;
const skill = { sourceId: 'local:fixture', skillName: "雪's skill" };
const reader: CanopyCallerDescriptor = {
  principalId: 'path-identity-fixture',
  clientInstanceId: 'fixture',
  authorityId: 'fixture',
  interfaceKind: 'desktop',
  grants: ['core.catalog.read'],
};
let root: string;
let operations: OperationService;
let dispatcher: ReturnType<typeof composeDispatcher>;

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- inferred from production operation definitions
function composeDispatcher() {
  const handlers = createCoreSkillCatalogHandlers({
    host: createDesktopSkillCatalogHost({
      refreshInventory: (): void => {},
    }),
    runs: new CatalogMutationRuns({ operations }),
  });
  return createCanopyDispatcher({
    profile: 'core',
    definitions: {
      queries: CORE_CATALOG_SKILL_QUERY_DEFINITIONS,
      instructions: CORE_CATALOG_SKILL_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      ...handlers,
      queries: {
        ...handlers.queries,
        ...withDaemonSkillReads(handlers.queries),
      },
      streams: {},
    },
  });
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'local-path-identity-'));
  jest.mocked(getDataDir).mockReturnValue(root);
  operations = new OperationService({
    openLedger: (): OperationLedger =>
      OperationLedger.open(path.join(root, 'ledger.sqlite')),
  });
  dispatcher = composeDispatcher();
});
afterEach(() => {
  operations.close();
  rmSync(root, { recursive: true, force: true });
});

it('persists trust for the resolved workspace and preserves other configuration', async () => {
  const target = path.join(root, "Unicode 雪's workspace");
  const link = path.join(root, 'workspace-link');
  const configPath = path.join(root, 'trust-config.json');
  await mkdir(target);
  await symlink(target, link, path.sep === '\\' ? 'junction' : 'dir');
  const untouched = { hasTrustDialogAccepted: false, preserve: 'other' };
  await writeFile(
    configPath,
    JSON.stringify({
      projects: { untouched },
      preference: 42,
    }),
  );
  const canonical = await realpath(target);
  await expect(
    ensureClaudeWorkspaceTrust(link, { configPath }),
  ).resolves.toEqual({
    trustedPath: canonical,
    updated: true,
  });
  const config: unknown = JSON.parse(await readFile(configPath, 'utf8'));
  const expectedConfig = {
    hasCompletedOnboarding: true,
    preference: 42,
    projects: { untouched, [canonical]: { hasTrustDialogAccepted: true } },
  };
  expect(config).toMatchObject(expectedConfig);
  if (path.sep === '/') {
    expect(config).toEqual(expectedConfig);
  }
  const persisted = await readFile(configPath, 'utf8');
  await expect(
    ensureClaudeWorkspaceTrust(target, { configPath }),
  ).resolves.toEqual({
    trustedPath: canonical,
    updated: false,
  });
  expect(await readFile(configPath, 'utf8')).toBe(persisted);
});

caseTest(
  'trust does not grant or overwrite a distinct case-neighbor workspace',
  async () => {
    const upper = path.join(root, 'A.ts');
    const lower = path.join(root, 'a.ts');
    const configPath = path.join(root, 'trust-config.json');
    await mkdir(upper);
    await mkdir(lower);
    const link = path.join(root, 'upper-workspace-link');
    await symlink(upper, link, path.sep === '\\' ? 'junction' : 'dir');
    const canonicalUpper = await realpath(upper);
    const canonicalLower = await realpath(lower);
    const lowerEntry = { hasTrustDialogAccepted: false, preserve: 'lower' };
    await writeFile(
      configPath,
      JSON.stringify({
        projects: { [canonicalLower]: lowerEntry },
      }),
    );
    await ensureClaudeWorkspaceTrust(link, { configPath });
    const config: unknown = JSON.parse(await readFile(configPath, 'utf8'));
    expect(config).toEqual({
      hasCompletedOnboarding: true,
      projects: {
        [canonicalLower]: lowerEntry,
        [canonicalUpper]: { hasTrustDialogAccepted: true },
      },
    });
    await expect(
      ensureClaudeWorkspaceTrust(upper, { configPath }),
    ).resolves.toEqual({ trustedPath: canonicalUpper, updated: false });
    await expect(
      ensureClaudeWorkspaceTrust(lower, { configPath }),
    ).resolves.toEqual({
      trustedPath: canonicalLower,
      updated: true,
    });
  },
);

async function seedSkill(files: string[]): Promise<string> {
  const dir = getSkillDir(skill.sourceId, skill.skillName);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'SKILL.md'), '# Skill');
  for (const name of files) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), `exact:${name}`);
  }
  return dir;
}

it('keeps local skill files readable for a non-page caller with matching IDs', async () => {
  await seedSkill(['local.txt']);
  const list = (caller: CanopyCallerDescriptor): Promise<unknown> =>
    dispatcher.query('core.catalog.skill.files.list', { skill }, { caller });
  // A latched daemon rejects a page read. The read-only caller stays local.
  await expect(list(SKILL_CATALOG_DESKTOP_CALLER)).rejects.toMatchObject({
    payload: { kind: 'unavailable' },
  });
  await expect(
    list({ ...SKILL_CATALOG_DESKTOP_CALLER, grants: reader.grants }),
  ).resolves.toMatchObject({
    files: ['SKILL.md', 'local.txt'],
  });
});

async function expectListedFilesReadable(files: string[]): Promise<void> {
  await seedSkill(files);
  const listed = await dispatcher.query(
    'core.catalog.skill.files.list',
    { skill },
    { caller: reader },
  );
  expect(listed).toEqual({
    entryId: skillEntryId(skill),
    files: ['SKILL.md', ...files.toSorted((a, b) => a.localeCompare(b))],
    truncated: false,
  });
  for (const name of listed.files) {
    await expect(
      dispatcher.query(
        'core.catalog.skill.file.read',
        { skill, filePath: name },
        { caller: reader },
      ),
    ).resolves.toEqual({
      entryId: skillEntryId(skill),
      content: name === 'SKILL.md' ? '# Skill' : `exact:${name}`,
      truncated: false,
      binary: false,
    });
  }
}

caseTest(
  'core skill listing and reading keep case-neighbor content distinct',
  async () => {
    await expectListedFilesReadable(['A.ts', 'a.ts']);
  },
);

it('core skill listing and reading preserve Unicode, spaces and apostrophes', async () => {
  await expectListedFilesReadable(["雪's file.ts", 'two words.ts']);
});

posixTest(
  'local skill reads preserve literal backslashes and colons, including nested paths',
  async () => {
    await expectListedFilesReadable([
      'literal\\name.ts',
      'literal:name.ts',
      'docs/literal\\name.ts',
    ]);
  },
);

it('core skill reads refuse traversal, NUL and symlink escapes', async () => {
  const dir = await seedSkill(['safe.txt']);
  const outside = path.join(root, 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'secret.txt'), 'must not be read');
  await symlink(
    outside,
    path.join(dir, 'escape'),
    path.sep === '\\' ? 'junction' : 'dir',
  );
  // A directory symlink works on Windows without requiring file-symlink privileges.
  const invalidPaths = [
    '../outside/secret.txt',
    '/outside/secret.txt',
    'escape/secret.txt',
  ];
  if (path.sep === '/') {
    await symlink(
      path.join(outside, 'secret.txt'),
      path.join(dir, 'literal\\escape.txt'),
    );
    invalidPaths.push('literal\\escape.txt');
  }
  for (const filePath of invalidPaths) {
    await expect(
      dispatcher.query(
        'core.catalog.skill.file.read',
        { skill, filePath },
        { caller: reader },
      ),
    ).rejects.toMatchObject({
      payload: { code: 'core.catalog.skillPathInvalid' },
    });
  }
  await expect(
    dispatcher.query(
      'core.catalog.skill.file.read',
      { skill, filePath: 'safe.txt\0' },
      { caller: reader },
    ),
  ).rejects.toThrow();
  await expect(
    dispatcher.query(
      'core.catalog.skill.files.list',
      { skill },
      { caller: reader },
    ),
  ).resolves.toMatchObject({
    files: ['SKILL.md', 'safe.txt'],
    truncated: false,
  });
});

// CAN-9913: the skill list fails closed for main's own window on an outage.
describe('core.catalog.skill.list outage for a window caller (CAN-9913)', () => {
  type Caller = CanopyCallerDescriptor;
  const state = mockDaemon;
  let pending = false;
  const inProcess = jest.fn(
    (): Promise<{ skills: [] }> => Promise.resolve({ skills: [] }),
  );
  let route: typeof SkillRouteModule;
  let ClientError: typeof ClientModule.CanopyClientError;
  let unreachable: typeof ConnectionModule.markUnreachable;
  let LEASE: string;
  let window: Caller;
  let relay: (surface: string) => Caller;
  let bridge: Caller;

  beforeAll(async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../../lib/main-process-logging', () => ({
        logMainProcessWarn: (): void => undefined,
      }));
      jest.doMock('../../skills/skill-mutations', () => ({
        skillMutationPending: (): boolean => pending,
      }));
      jest.doMock('../../skills/skill-link-log', () => ({
        skillLinkGeneration: (): number => 0,
      }));
      route = await import('../../lib/daemon-skill-catalog-route');
      ({ CanopyClientError: ClientError } =
        await import('@canopy/core-client'));
      ({ markUnreachable: unreachable } =
        await import('../../canopy-runtime/electron-daemon-connection'));
      ({ DAEMON_LEASE_REQUIRED_MESSAGE: LEASE } =
        await import('@canopy/core-runtime'));
      const { LOCAL_DESKTOP_AUTHORITY_ID } =
        await import('../../canopy-runtime/desktop-runtime-identity');
      const { remoteBridgeCaller } =
        await import('../../canopy-runtime/desktop-ipc-caller');
      window = {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-web-contents:7',
        authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
        interfaceKind: 'desktop',
        grants: ['core.catalog.read'],
      };
      relay = (surface): Caller => ({
        ...window,
        principalId: `local-desktop-renderer:${surface}`,
        clientInstanceId: 'renderer-relay:1',
      });
      bridge = remoteBridgeCaller(
        { controllerDeviceId: 'phone-1', bridgeId: 7 },
        ['core.catalog.read'],
      );
    });
  }, 60_000);

  afterAll(() => {
    state.latched = true;
    state.gate = false;
  });

  const daemon = (answer: () => Promise<unknown>): jest.Mock => {
    const query = jest.fn(answer);
    state.get.mockResolvedValue({
      client: { query, signal: new AbortController().signal },
    });
    return query;
  };
  const refuse = (payload: Record<string, unknown>) => (): Promise<never> =>
    Promise.reject(
      new ClientError({
        message: 'refused',
        retry: { kind: 'never' },
        ...payload,
      } as never),
    );

  beforeEach(() => {
    state.latched = false;
    state.gate = false;
    pending = false;
    jest.mocked(getDataDir).mockReturnValue('/data');
    state.get.mockReset();
    state.filesContext.mockReset();
    state.filesContext.mockResolvedValue({
      authorityId: 'local',
      canonicalDataRoot: '/data',
    });
    inProcess.mockClear();
  });

  const list = (caller: Caller): Promise<unknown> =>
    Promise.resolve(
      route.withDaemonSkillCatalogList(inProcess as never)(
        {},
        {
          requestId: 'skill-list-outage',
          metadata: {},
          signal: new AbortController().signal,
          caller,
        },
      ),
    );

  const outages: [string, () => void][] = [
    ['a latched daemon', () => (state.latched = true)],
    [
      'an unreachable host',
      () => state.filesContext.mockRejectedValue(new Error('no host')),
    ],
    [
      'a dial failure',
      () =>
        state.get.mockRejectedValue(
          unreachable(new Error('refused'), 'connect_timeout'),
        ),
    ],
    [
      'another data root spelling',
      () => jest.mocked(getDataDir).mockReturnValue('/other/data'),
    ],
    [
      'a lapsed lease',
      () => daemon(refuse({ kind: 'not_found', message: LEASE })),
    ],
    [
      'a lease that expired under the read',
      () =>
        daemon(
          refuse({ kind: 'not_found', message: 'The client lease expired.' }),
        ),
    ],
  ];

  it.each(['window IPC', 'main relay'])(
    'routes a served %s read to the daemon',
    async (kind) => {
      const query = daemon(() => Promise.resolve({ skills: [] }));
      await expect(
        list(kind === 'window IPC' ? window : relay('main')),
      ).resolves.toEqual({ skills: [] });
      expect(query).toHaveBeenCalledWith('core.catalog.skill.list', {});
      expect(inProcess).not.toHaveBeenCalled();
    },
  );

  describe.each(['window IPC', 'main relay'])('%s caller', (kind) => {
    it.each(outages)(
      'refuses as unavailable on %s, never reading in process',
      async (_name, arrange) => {
        arrange();
        await expect(
          list(kind === 'window IPC' ? window : relay('main')),
        ).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            message: 'Skills cannot be read right now.',
            retry: { kind: 'same_request' },
          },
        });
        expect(inProcess).not.toHaveBeenCalled();
      },
    );
  });

  it.each(outages)(
    "App Advisor's relay still reads in process on %s",
    async (_name, arrange) => {
      arrange();
      await expect(list(relay('app-advisor'))).resolves.toEqual({
        skills: [],
      });
      expect(inProcess).toHaveBeenCalledTimes(1);
    },
  );

  it.each(outages)(
    'a direct read without the option keeps the in-process fallback on %s',
    async (_name, arrange) => {
      arrange();
      await expect(
        route.listSkillsInDaemon({}, inProcess as never),
      ).resolves.toEqual({ skills: [] });
      expect(inProcess).toHaveBeenCalledTimes(1);
    },
  );

  it('a Remote Control bridge and an agent caller read in process while latched', async () => {
    state.latched = true;
    for (const caller of [
      bridge,
      { ...window, interfaceKind: 'mcp' as const },
    ]) {
      await expect(list(caller)).resolves.toEqual({ skills: [] });
    }
    expect(inProcess).toHaveBeenCalledTimes(2);
    expect(state.get).not.toHaveBeenCalled();
  });

  const keeps: [string, () => void][] = [
    ['the workspace-context gate is on', () => (state.gate = true)],
    ['a skill change is pending', () => (pending = true)],
    [
      'the gate is on while latched',
      () => Object.assign(state, { gate: true, latched: true }),
    ],
    [
      'a skill change is pending while latched',
      (): void => {
        pending = true;
        state.latched = true;
      },
    ],
    [
      'permission_denied carries the lease message',
      () => daemon(refuse({ kind: 'permission_denied', message: LEASE })),
    ],
    [
      'the daemon declines with capability_unavailable',
      () => daemon(refuse({ kind: 'capability_unavailable' })),
    ],
    [
      'the daemon lacks the operation',
      () => daemon(refuse({ kind: 'not_found' })),
    ],
    [
      "the daemon's own skillsUnavailable refusal",
      () =>
        daemon(
          refuse({
            kind: 'unavailable',
            code: 'core.catalog.skillsUnavailable',
            details: { reason: 'lock_not_current' },
          }),
        ),
    ],
  ];
  it.each(keeps)(
    'a window still reads in process when %s',
    async (_name, arrange) => {
      arrange();
      await expect(list(window)).resolves.toEqual({ skills: [] });
      expect(inProcess).toHaveBeenCalledTimes(1);
    },
  );

  // CAN-9913 evict8 Rank 3: for the skill reads, another data root and a
  // lapsed lease are daemon-down for every routed caller, as latch and
  // unreachable already are.
  const lost = outages.filter(
    ([name]) => name.includes('data root') || name.includes('lease'),
  );
  const local = {
    'core.catalog.skill.read': jest.fn(),
    'core.catalog.skill.files.list': jest.fn(),
    'core.catalog.skill.file.read': jest.fn(),
    'core.catalog.skill.discover': jest.fn(),
  };
  const read = (caller: Caller): Promise<unknown> =>
    Promise.resolve(
      route.withDaemonSkillReads(local as never)['core.catalog.skill.read'](
        { skill },
        {
          requestId: 'skill-read-outage',
          metadata: {},
          signal: new AbortController().signal,
          caller,
        },
      ),
    );
  const down = {
    payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
  };

  describe.each(['window IPC', 'Skills page', 'App Advisor relay'])(
    'skill reads for the %s caller',
    (kind) => {
      const caller = (): Caller =>
        kind === 'window IPC'
          ? window
          : kind === 'Skills page'
            ? SKILL_CATALOG_DESKTOP_CALLER
            : relay('app-advisor');
      it.each(lost)(
        'refuse as unavailable on %s, never reading in process',
        async (_name, arrange) => {
          arrange();
          await expect(read(caller())).rejects.toMatchObject(down);
          expect(local['core.catalog.skill.read']).not.toHaveBeenCalled();
        },
      );
    },
  );

  it.each(lost)(
    "main's own skill IPC reads answer down on %s",
    async (_name, arrange) => {
      const fallback = jest.fn();
      arrange();
      await expect(route.readWindowSkill(skill, fallback)).resolves.toEqual({
        success: false,
        error: 'Skills cannot be read right now.',
      });
      arrange();
      await expect(route.loadWindowSkills(fallback)).resolves.toEqual({
        success: false,
        error: 'Skills cannot be read right now.',
      });
      arrange();
      await expect(route.listWindowPublisherSkills(fallback)).rejects.toThrow(
        'Skills cannot be read right now.',
      );
      expect(fallback).not.toHaveBeenCalled();
    },
  );

  const readsLocal: [string, () => void, () => Caller][] = [
    [
      'a Remote Control bridge on another data root',
      () => jest.mocked(getDataDir).mockReturnValue('/other/data'),
      () => bridge,
    ],
    [
      'a missing operation',
      () => daemon(refuse({ kind: 'not_found' })),
      () => window,
    ],
    [
      "the daemon's own skillsUnavailable refusal",
      () =>
        daemon(
          refuse({
            kind: 'unavailable',
            code: 'core.catalog.skillsUnavailable',
            details: { reason: 'lock_not_current' },
          }),
        ),
      () => window,
    ],
  ];
  it.each(readsLocal)(
    'a skill read still runs in process for %s',
    async (_name, arrange, caller) => {
      local['core.catalog.skill.read'].mockReset().mockReturnValue('local');
      arrange();
      await expect(read(caller())).resolves.toBe('local');
      expect(local['core.catalog.skill.read']).toHaveBeenCalledTimes(1);
    },
  );
});

it('the desktop skill host hands the caller abort to the skill service (CAN-9910 D2e)', async () => {
  const updateSkill = jest.fn(() =>
    Promise.resolve({ success: true as const, data: undefined }),
  );
  const checkUpdates = jest.fn(() =>
    Promise.resolve({ success: true as const, data: {} }),
  );
  const overrides = {
    service: { updateSkill, checkUpdates },
    context: {
      assertStoredSkillContext: (): Promise<void> => Promise.resolve(),
    },
    refreshInventory: (): void => undefined,
  } as unknown as Parameters<typeof createDesktopSkillCatalogHost>[0];
  const host = createDesktopSkillCatalogHost(overrides);
  const abort = {
    signal: new AbortController().signal,
    beforeCommit: jest.fn(),
  };

  await host.update(skill, abort);
  await host.checkUpdates(abort);
  expect(updateSkill).toHaveBeenCalledWith(
    skill.sourceId,
    skill.skillName,
    abort,
  );
  expect(checkUpdates).toHaveBeenCalledWith(undefined, abort);
});
