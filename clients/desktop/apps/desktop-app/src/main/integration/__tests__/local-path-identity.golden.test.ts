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
import { z } from 'zod';
import {
  createCanopyDispatcher,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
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
import { SKILL_CATALOG_DESKTOP_CALLER } from '../../canopy-runtime/skill-catalog-caller';
import * as route from '../../lib/daemon-skill-catalog-route';
import { CanopyClientError } from '@canopy/core-client';
import { remoteBridgeCaller } from '../../canopy-runtime/desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import { markUnreachable } from '../../canopy-runtime/electron-daemon-connection';
import { getDataDir } from '../../lib/paths';
import { getSkillDir } from '../../skills/paths';
import { ensureClaudeWorkspaceTrust } from '../claude-workspace-trust';
import type * as PathsModule from '../../lib/paths';
import type * as SkillMutationsModule from '../../skills/skill-mutations';

jest.mock('../../plugins/invocable-inventory-service', () => ({}));
jest.mock('../../mcp/connection-status', () => ({}));
const mockDaemon: {
  latched: boolean;
  pending: boolean;
  context?: object;
  get: jest.Mock<Promise<{ client: unknown }>, []>;
  filesContext: jest.Mock<Promise<unknown>, []>;
} = {
  latched: true,
  pending: false,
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
jest.mock('../../lib/paths', () => ({
  getDataDir: jest.fn(),
  isSameDataRoot:
    jest.requireActual<typeof PathsModule>('../../lib/paths').isSameDataRoot,
}));
jest.mock('../../skills/skill-install-context', () => ({
  assertStoredSkillContext: jest.fn(async () => {}),
}));
jest.mock('../../skills/resource-lanes', () => ({
  skillExpectedContext: (): Promise<unknown> =>
    Promise.resolve(mockDaemon.context),
}));
jest.mock('../../canopy-cloud/shared-item-subscriptions', () => ({}));
jest.mock('../../skills/skill-discovery', () => ({}));
jest.mock('../../skills/risk', () => ({}));
jest.mock('../../skills/lock-file', () => ({
  skillLockMigrationSettled: (): Promise<void> => Promise.resolve(),
}));
jest.mock('../../pipelines/config-paths', () => ({}));
jest.mock('../../lib/main-process-logging', () => ({
  logMainProcessWarn: (): void => undefined,
}));
jest.mock('../../skills/skill-mutations', () => ({
  ...jest.requireActual<typeof SkillMutationsModule>(
    '../../skills/skill-mutations',
  ),
  skillMutationPending: (): boolean => mockDaemon.pending,
}));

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

const caseNeighbors = supportsCaseNeighbors() ? ['A.ts', 'a.ts'] : [];
const posixNames =
  path.sep === '/'
    ? ['literal\\name.ts', 'literal:name.ts', 'docs/literal\\name.ts']
    : [];
const folderLink = path.sep === '\\' ? 'junction' : 'dir';
const skill = { sourceId: 'local:fixture', skillName: "雪's skill" };
const reader: CanopyCallerDescriptor = {
  principalId: 'path-identity-fixture',
  clientInstanceId: 'fixture',
  authorityId: 'fixture',
  interfaceKind: 'desktop',
  grants: ['core.catalog.read'],
};
let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'local-path-identity-'));
  jest.mocked(getDataDir).mockReturnValue(root);
  Object.assign(mockDaemon, {
    latched: true,
    pending: false,
    context: undefined,
  });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

it('trusts only the real folder behind a link, once, and leaves other folders and settings alone', async () => {
  const configPath = path.join(root, 'trust-config.json');
  const [name = "Unicode 雪's workspace", neighbor = 'other'] = caseNeighbors;
  const target = path.join(root, name);
  const link = path.join(root, 'workspace-link');
  await mkdir(target);
  await mkdir(path.join(root, neighbor));
  await symlink(target, link, folderLink);
  const trustedPath = await realpath(target);
  const other = await realpath(path.join(root, neighbor));
  const untouched = { hasTrustDialogAccepted: false, preserve: 'other' };
  await writeFile(
    configPath,
    JSON.stringify({ projects: { [other]: untouched }, preference: 42 }),
  );
  await expect(
    ensureClaudeWorkspaceTrust(link, { configPath }),
  ).resolves.toEqual({ trustedPath, updated: true });
  const saved = await readFile(configPath, 'utf8');
  expect(JSON.parse(saved)).toMatchObject({
    hasCompletedOnboarding: true,
    preference: 42,
    projects: {
      [other]: untouched,
      [trustedPath]: { hasTrustDialogAccepted: true },
    },
  });
  const { projects } = z
    .object({ projects: z.record(z.string(), z.unknown()) })
    .parse(JSON.parse(saved));
  if (path.sep === '/') expect(Object.keys(projects)).toHaveLength(2);
  await expect(
    ensureClaudeWorkspaceTrust(target, { configPath }),
  ).resolves.toEqual({ trustedPath, updated: false });
  expect(await readFile(configPath, 'utf8')).toBe(saved);
  await expect(
    ensureClaudeWorkspaceTrust(other, { configPath }),
  ).resolves.toEqual({ trustedPath: other, updated: true });
});

describe('the files of a local skill', () => {
  let operations: OperationService;
  let query: (
    operation: 'files.list' | 'file.read',
    params?: { filePath: string },
    caller?: CanopyCallerDescriptor,
  ) => Promise<unknown>;

  beforeEach(() => {
    operations = new OperationService({
      openLedger: (): OperationLedger =>
        OperationLedger.open(path.join(root, 'ledger.sqlite')),
    });
    const handlers = createCoreSkillCatalogHandlers({
      host: createDesktopSkillCatalogHost(),
      runs: new CatalogMutationRuns({ operations }),
    });
    const dispatcher = createCanopyDispatcher({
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
          ...route.withDaemonSkillReads(handlers.queries),
        },
        streams: {},
      },
    });
    query = (
      operation,
      params,
      caller = reader,
    ):
      | Promise<{ entryId: string; files: string[]; truncated: boolean }>
      | Promise<{
          entryId: string;
          content: string;
          truncated: boolean;
          binary: boolean;
        }> =>
      operation === 'files.list'
        ? dispatcher.query(
            'core.catalog.skill.files.list',
            { skill },
            { caller },
          )
        : dispatcher.query(
            'core.catalog.skill.file.read',
            { skill, filePath: params?.filePath ?? '' },
            { caller },
          );
  });
  afterEach(() => operations.close());

  async function seedSkill(files: string[]): Promise<string> {
    const dir = getSkillDir(skill.sourceId, skill.skillName);
    for (const name of ['SKILL.md', ...files]) {
      await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await writeFile(path.join(dir, name), `exact:${name}`);
    }
    return dir;
  }

  it('are listed and read by their exact names, but not by a window the background service serves', async () => {
    const files = [
      "雪's file.ts",
      'two words.ts',
      ...caseNeighbors,
      ...posixNames,
    ];
    await seedSkill(files);
    const entryId = skillEntryId(skill);
    const listed = {
      entryId,
      files: ['SKILL.md', ...files.toSorted((a, b) => a.localeCompare(b))],
      truncated: false,
    };
    await expect(query('files.list')).resolves.toEqual(listed);
    for (const filePath of listed.files)
      await expect(query('file.read', { filePath })).resolves.toEqual({
        entryId,
        content: `exact:${filePath}`,
        truncated: false,
        binary: false,
      });
    const page = SKILL_CATALOG_DESKTOP_CALLER;
    await expect(query('files.list', undefined, page)).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    await expect(
      query('files.list', undefined, { ...page, grants: reader.grants }),
    ).resolves.toEqual(listed);
  });

  it('never include anything outside its folder', async () => {
    const dir = await seedSkill(['safe.txt']);
    const outside = path.join(root, 'outside');
    await mkdir(outside);
    await writeFile(path.join(outside, 'secret.txt'), 'must not be read');
    await symlink(outside, path.join(dir, 'escape'), folderLink);
    const escapes = [
      '../outside/secret.txt',
      '/outside/secret.txt',
      'escape/secret.txt',
    ];
    if (path.sep === '/') {
      escapes.push('literal\\escape.txt');
      await symlink(
        path.join(outside, 'secret.txt'),
        path.join(dir, 'literal\\escape.txt'),
      );
    }
    for (const filePath of escapes)
      await expect(query('file.read', { filePath })).rejects.toMatchObject({
        payload: { code: 'core.catalog.skillPathInvalid' },
      });
    await expect(
      query('file.read', { filePath: 'safe.txt\0' }),
    ).rejects.toThrow();
    await expect(query('files.list')).resolves.toMatchObject({
      files: ['SKILL.md', 'safe.txt'],
      truncated: true,
    });
  });
});

describe('skills served by the background service', () => {
  type Arrange = () => unknown;
  const window: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:7',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: ['core.catalog.read'],
  };
  const relay = (surface: string): CanopyCallerDescriptor => ({
    ...window,
    principalId: `local-desktop-renderer:${surface}`,
    clientInstanceId: 'renderer-relay:1',
  });
  const bridge = remoteBridgeCaller(
    { controllerDeviceId: 'phone-1', bridgeId: 7 },
    ['core.catalog.read'],
  );
  const organization = {
    accountId: 'account-a',
    revision: 4,
    context: { kind: 'organization', organizationId: 'org-1' },
  };
  const inApp = { skills: [{ skillName: 'read in the app' }] };
  const install = {
    remoteId: 'remote-1',
    shareScope: 'organization',
    ownerContext: organization.context,
    authorizedAt: '2026-12-01T00:00:00.000Z',
  };
  const served = {
    skills: [
      {
        entryId: 'skill:custom:app/org-skill',
        sourceId: 'custom:app',
        skillName: 'org-skill',
        description: '',
        source: '',
        origin: 'custom',
        installedAt: '',
        updatedAt: '',
        updateAvailable: false,
        version: null,
        shareState: { install },
      },
    ],
  };
  const inProcess: jest.Mock = jest.fn(() => Promise.resolve(inApp));
  const local = {
    'core.catalog.skill.read': inProcess,
    'core.catalog.skill.files.list': inProcess,
    'core.catalog.skill.file.read': inProcess,
    'core.catalog.skill.discover': inProcess,
  };
  const call = (caller: CanopyCallerDescriptor): CanopyHandlerContext => ({
    requestId: 'skill-list-outage',
    metadata: {},
    signal: new AbortController().signal,
    caller,
  });
  const list = async (caller: CanopyCallerDescriptor): Promise<unknown> =>
    route.withDaemonSkillCatalogList(inProcess)({}, call(caller));
  const read = async (caller: CanopyCallerDescriptor): Promise<unknown> =>
    route
      .withDaemonSkillReads(local)
      ['core.catalog.skill.read']({ skill }, call(caller));

  const daemon = (
    answer: () => Promise<unknown> = () => Promise.resolve(served),
    revision = 2,
  ): jest.Mock => {
    const query = jest.fn(answer);
    mockDaemon.get.mockResolvedValue({
      client: {
        query,
        signal: new AbortController().signal,
        manifest: {
          schemaRevisions: new Map([['core.catalog.skill.list', revision]]),
        },
      },
    });
    return query;
  };
  const refusing = (
    payload: Partial<ConstructorParameters<typeof CanopyClientError>[0]>,
  ): jest.Mock =>
    daemon(() =>
      Promise.reject(
        new CanopyClientError({
          kind: 'internal',
          message: 'refused',
          retry: { kind: 'never' },
          ...payload,
        }),
      ),
    );
  const unavailable = (reason: string): jest.Mock =>
    refusing({
      kind: 'unavailable',
      code: 'core.catalog.skillsUnavailable',
      details: { reason },
    });

  beforeEach(() => {
    mockDaemon.latched = false;
    jest.mocked(getDataDir).mockReturnValue('/data');
    mockDaemon.get.mockReset();
    mockDaemon.filesContext.mockReset().mockResolvedValue({
      authorityId: 'local',
      canonicalDataRoot: '/data',
    });
    inProcess.mockClear();
  });

  it('are read there by every window, in the current workspace', async () => {
    mockDaemon.context = organization;
    const query = daemon();
    for (const caller of [window, relay('main')])
      await expect(list(caller)).resolves.toMatchObject({
        skills: [{ skillName: 'org-skill' }],
      });
    await read(window);
    await route.loadWindowSkills(inProcess);
    await route.readWindowSkill(skill, inProcess);
    const expectedContext = organization;
    expect(query.mock.calls).toEqual([
      ['core.catalog.skill.list', { expectedContext }],
      ['core.catalog.skill.list', { expectedContext }],
      ['core.catalog.skill.read', { skill, expectedContext }],
      ['core.catalog.skill.list', { expectedContext, includeShareState: true }],
      ['core.catalog.skill.read', { skill, expectedContext }],
    ]);
    expect(inProcess).not.toHaveBeenCalled();
  });

  it.each<[string, Arrange, 'also single skills'?]>([
    ['was given up on', (): boolean => (mockDaemon.latched = true)],
    [
      'has no host',
      (): jest.Mock =>
        mockDaemon.filesContext.mockRejectedValue(new Error('no host')),
    ],
    [
      'does not answer',
      (): jest.Mock =>
        mockDaemon.get.mockRejectedValue(
          markUnreachable(new Error('refused'), 'connect_timeout'),
        ),
    ],
    [
      'serves another data folder',
      (): jest.MockedFunctionDeep<() => string> =>
        jest.mocked(getDataDir).mockReturnValue('/other/data'),
      'also single skills',
    ],
    [
      'dropped the session',
      (): jest.Mock =>
        refusing({ kind: 'not_found', message: DAEMON_LEASE_REQUIRED_MESSAGE }),
      'also single skills',
    ],
    [
      'dropped the session during the read',
      (): jest.Mock =>
        refusing({ kind: 'not_found', message: 'The client lease expired.' }),
      'also single skills',
    ],
  ])(
    'say they cannot be read in a window, and stay readable elsewhere, when it %s',
    async (_name, arrange, single = undefined) => {
      const message = 'Skills cannot be read right now.';
      const down = {
        payload: {
          kind: 'unavailable',
          message,
          retry: { kind: 'same_request' },
        },
      };
      arrange();
      for (const caller of [window, relay('main')])
        await expect(list(caller)).rejects.toMatchObject(down);
      if (single) {
        for (const caller of [
          window,
          SKILL_CATALOG_DESKTOP_CALLER,
          relay('app-advisor'),
        ])
          await expect(read(caller)).rejects.toMatchObject(down);
        const failed = { success: false, error: message };
        await expect(route.readWindowSkill(skill, inProcess)).resolves.toEqual(
          failed,
        );
        await expect(route.loadWindowSkills(inProcess)).resolves.toEqual(
          failed,
        );
        await expect(
          route.listWindowPublisherSkills(inProcess),
        ).rejects.toThrow(message);
      }
      expect(inProcess).not.toHaveBeenCalled();
      const agent = { ...window, interfaceKind: 'mcp' as const };
      for (const caller of [relay('app-advisor'), bridge, agent])
        await expect(list(caller)).resolves.toEqual(inApp);
      await expect(read(bridge)).resolves.toEqual(inApp);
      await expect(route.listSkillsInDaemon({}, inProcess)).resolves.toEqual(
        inApp,
      );
    },
  );

  it.each<[string, Arrange, 'also single skills'?]>([
    [
      'a skill change is under way',
      (): void => {
        mockDaemon.pending = true;
        daemon();
      },
    ],
    [
      'a skill change is under way and the service was given up on',
      (): void => {
        mockDaemon.pending = true;
        mockDaemon.latched = true;
      },
    ],
    [
      'the service is too old to check the workspace',
      (): jest.Mock => daemon(undefined, 1),
    ],
    [
      'the service is in another workspace',
      (): jest.Mock => unavailable('context_not_current'),
    ],
    [
      'the workspace changes during the read',
      (): void => {
        mockDaemon.context = organization;
        daemon(() => {
          mockDaemon.context = { ...organization, revision: 5 };
          return Promise.resolve(served);
        });
      },
    ],
    [
      'the service denies permission',
      (): jest.Mock =>
        refusing({
          kind: 'permission_denied',
          message: DAEMON_LEASE_REQUIRED_MESSAGE,
        }),
    ],
    [
      'the service cannot serve them',
      (): jest.Mock => refusing({ kind: 'capability_unavailable' }),
    ],
    [
      'the service does not know the request',
      (): jest.Mock => refusing({ kind: 'not_found' }),
      'also single skills',
    ],
    [
      'the service has an old skill list',
      (): jest.Mock => unavailable('lock_not_current'),
      'also single skills',
    ],
  ])(
    'are read in the app when %s',
    async (_name, arrange, single = undefined) => {
      arrange();
      await expect(list(window)).resolves.toEqual(inApp);
      if (single) await expect(read(window)).resolves.toEqual(inApp);
    },
  );

  it('stay refused, not read in the app, for the wrong workspace or an owner nobody could check', async () => {
    mockDaemon.context = organization;
    unavailable('owner_unreadable');
    await expect(read(window)).rejects.toMatchObject({
      payload: { code: 'core.catalog.skillsUnavailable' },
    });
    refusing({
      kind: 'failed_precondition',
      code: 'core.catalog.skillContextRefused',
      details: { reason: 'context-mismatch' },
    });
    await expect(read(window)).rejects.toMatchObject({
      payload: { code: 'core.catalog.skillContextRefused' },
    });
    await expect(route.readWindowSkill(skill, inProcess)).rejects.toThrow(
      'Skill unavailable (context-mismatch)',
    );
    expect(inProcess).not.toHaveBeenCalled();
  });

  it('show who shared them', async () => {
    daemon();
    await expect(route.loadWindowSkills(inProcess)).resolves.toMatchObject({
      success: true,
      data: [{ name: 'org-skill', custom: true, installedFromShare: install }],
    });
  });
});
