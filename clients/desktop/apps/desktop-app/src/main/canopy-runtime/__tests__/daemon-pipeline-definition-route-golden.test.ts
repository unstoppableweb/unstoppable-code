import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type * as HookSourcePaths from '../../lib/paths';
import type * as HookSourceWorkspacePersistence from '../../lib/workspace-persistence';
import type * as HookSourceCoreInitiatedWorkSourceAdapter from '../core-initiated-work-source-adapter';
import type * as HookSourceHookSourceDispatch from '../hook-source-dispatch';
import type * as HookSourceCoreRuntime from '@canopy/core-runtime';
import type * as HookSourceDaemonHookSources from '@canopy/core-runtime/node/initiated-work/daemon-hook-sources';
import type * as HookSourceHookSources from '@canopy/core-runtime/node/initiated-work/hook-sources';
import type * as HookSourceCanopyJsonPort from '@canopy/core-runtime/node/script/canopy-json-port';
import type * as HookSourceCanopyJson from '@canopy/desktop-shared/node/lib/canopy-json';
import type * as HookSourceDesktopSharedTypes from '@canopy/desktop-shared/types';
import type * as HookSourceCanopyPaths from '@canopy/execution-engine/canopy-paths';
import type * as HookSourceProtocol from '@canopy/protocol/canopy-core';
import type * as HookSourceNodeFs from 'node:fs';
import type * as HookSourceNodeOs from 'node:os';
import { connectCanopyClient } from '@canopy/core-client/node';
import {
  createCanopyDispatcher,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import { pipelineDefinitionReplaysPath } from '@canopy/core-runtime/node/pipeline';
import { resetResolvedCanopyDataDirCache } from '@canopy/execution-engine/canopy-paths';
import {
  GOLDEN_BUNDLED_PIPELINE_ID,
  GOLDEN_INVALID_PIPELINE_YAML,
} from '@canopy/execution-engine/node/pipelines/__tests__/golden-fixtures';
import * as store from '@canopy/execution-engine/pipelines/store';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import {
  PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
  PIPELINE_DEFINITION_QUERY_DEFINITIONS,
  PIPELINE_GRANTS,
  type CanopyCallerDescriptor,
  type PipelineDefinitionDeleteParams,
} from '@canopy/protocol/canopy-core';
import type { Pipeline } from '@canopy/execution-engine/types/pipeline';
import {
  startCanopyDaemon,
  type RunningCanopyDaemon,
} from '../../../../../core-daemon/src/daemon';
import {
  DEFINITIONS_DAEMON_OWNED,
  storeDefinitionSources,
} from '../../../../../core-daemon/src/__tests__/pipeline-definition-fixtures';
import {
  createPipelineGoldenWorld,
  GOLDEN_WORKSPACE_ID,
  GOLDEN_WORKTREE_ID,
  type GoldenWorld,
} from '../../__tests__/pipeline-golden/world';
import { getPipelineDefinitionReplaysFilePath } from '../../lib/paths';
import {
  readPipelineLocalMetadata,
  recordUserPipelineOwner,
} from '../../pipelines/pipeline-local-metadata-store';
import * as resourceLanes from '../../pipelines/resource-lanes';
import { createCorePipelineDefinitionAdapter } from '../core-pipeline-definition-adapter';
import { createDaemonPipelineDefinitionRoute } from '../daemon-pipeline-definition-route';
import {
  ELECTRON_DAEMON_DEFINITIONS,
  type ElectronDaemonClient,
} from '../electron-daemon-host';

/*
 * CAN-5092 S1b: the unselected Electron route to the daemon's workflow
 * definitions. Against a production daemon it refuses locally and falls
 * back to nothing. Against a daemon switched on by the trusted seam, over
 * the same seeded store and replay receipts, it answers as Electron main's
 * own adapter does for the bundled and user definitions with resource
 * contexts off. What the daemon does not serve yet is pinned as a gap.
 */

jest.setTimeout(120_000);

const posix = process.platform === 'win32' ? describe.skip : describe;
const CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'definition-route',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: [PIPELINE_GRANTS.read, PIPELINE_GRANTS.write],
};

let world: GoldenWorld;
let seed: string;
let daemon: RunningCanopyDaemon | undefined;
let client: ElectronDaemonClient | undefined;
let contexts: jest.SpyInstance;

const SEEDED_RECEIPT = {
  operation: 'core.pipeline.definition.delete',
  key: 'a'.repeat(64),
  fingerprint: 'b'.repeat(64),
  receipt: { kind: 'result', result: { definitionId: 'gone', revision: 1 } },
};

beforeAll(async () => {
  world = await createPipelineGoldenWorld();
  chmodSync(world.dataDir, 0o700);
  writeFileSync(
    pipelineDefinitionReplaysPath(world.dataDir),
    `${JSON.stringify({ version: 1, entries: [SEEDED_RECEIPT], expired: [] })}\n`,
  );
  seed = join(world.root, 'seed');
  cpSync(join(world.dataDir, 'pipelines'), join(seed, 'pipelines'), {
    recursive: true,
  });
  cpSync(
    pipelineDefinitionReplaysPath(world.dataDir),
    join(seed, 'replays.json'),
  );
});
afterAll(async () => {
  await world.dispose();
});
beforeEach(() => {
  contexts = jest
    .spyOn(resourceLanes, 'pipelineResourceContextEnabled')
    .mockReturnValue(false);
});
afterEach(async () => {
  contexts.mockRestore();
  await client?.close();
  client = undefined;
  await daemon?.stop('test');
  daemon = undefined;
});

/**
 * CAN-9076 golden: the daemon's hook source reader answers
 * `core.initiatedWork.source.get` exactly as Electron main's for the same
 * files. One data root and one source checkout go through both: a project
 * and its worktree checkout, a project root from its baseline and from a
 * worktree, a repository with all three layers from its checkout and from a
 * worktree, an organization-owned project, an unknown repository, an invalid
 * repository canopy.json and an invalid target ID. Each answer, or refusal,
 * is compared whole. Main's window projection reads the daemon's layers back
 * as the host-typed layers its in-process read captures, so `hook:source-info`
 * answers a window alike from either host, and the daemon's read changes no
 * file under the data root.
 *
 * This desktop test can't import the daemon's canopy.json filler
 * (apps/core-daemon), so it passes the same desktop-shared reads, as the
 * script definition parity golden does.
 */
describe('hook source get parity, desktop and daemon (CAN-9076)', () => {
  type CanopyHandlerContext = HookSourceCoreRuntime.CanopyHandlerContext;
  type CanopyJsonSourcePort = HookSourceCanopyJsonPort.CanopyJsonSourcePort;
  type HookSourceInfoRequest =
    HookSourceDesktopSharedTypes.HookSourceInfoRequest;
  type CoreHookSourceTarget = HookSourceProtocol.CoreHookSourceTarget;
  type CoreInitiatedWorkSourceGetParams =
    HookSourceProtocol.CoreInitiatedWorkSourceGetParams;
  type CoreInitiatedWorkSourceGetResult =
    HookSourceProtocol.CoreInitiatedWorkSourceGetResult;
  type HookSourceDispatcher = HookSourceHookSourceDispatch.HookSourceDispatcher;

  const {
    mkdirSync,
    mkdtempSync,
    readdirSync,
    realpathSync,
    renameSync,
    statSync,
  } = jest.requireActual<typeof HookSourceNodeFs>('node:fs');
  const { tmpdir } = jest.requireActual<typeof HookSourceNodeOs>('node:os');
  const { createCoreInitiatedWorkSourceHandlers } = jest.requireActual<
    typeof HookSourceHookSources
  >('@canopy/core-runtime/node/initiated-work/hook-sources');
  const {
    createCoreInitiatedWorkSourceReadModule,
    createDaemonHookSourceHost,
  } = jest.requireActual<typeof HookSourceDaemonHookSources>(
    '@canopy/core-runtime/node/initiated-work/daemon-hook-sources',
  );
  const {
    findExistingProjectConfigFile,
    getProjectConfigFileCandidates,
    readCanopyJson,
    validateCanopyJson,
  } = jest.requireActual<typeof HookSourceCanopyJson>(
    '@canopy/desktop-shared/node/lib/canopy-json',
  );
  const { getCanopyDataDir } = jest.requireActual<typeof HookSourceCanopyPaths>(
    '@canopy/execution-engine/canopy-paths',
  );
  const { getRepoShadowsRootDir, getWorkspaceDir, getWorkspaceWorktreeDir } =
    jest.requireActual<typeof HookSourcePaths>('../../lib/paths');
  const { desktopWorkspaceConfigNormalizer } = jest.requireActual<
    typeof HookSourceWorkspacePersistence
  >('../../lib/workspace-persistence');
  const { captureHookSourceProjection, desktopHookSourceHost } =
    jest.requireActual<typeof HookSourceCoreInitiatedWorkSourceAdapter>(
      '../core-initiated-work-source-adapter',
    );
  const { getHookSourceInfoThroughCore, hostHookSourceLayers } =
    jest.requireActual<typeof HookSourceHookSourceDispatch>(
      '../hook-source-dispatch',
    );

  const TRIGGER = 'pr:create';
  const ORGANIZATION = '11111111-1111-4111-8111-111111111111';
  const context = {
    requestId: 'hook-source-parity-golden',
    caller: {
      principalId: 'local-desktop-user',
      clientInstanceId: 'hook-source-parity-golden',
      authorityId: 'local',
      interfaceKind: 'desktop',
      grants: ['core.initiatedWork.read'],
    },
    metadata: {},
    signal: new AbortController().signal,
  } as unknown as CanopyHandlerContext;

  const canopyJson: CanopyJsonSourcePort = {
    candidates: (dirPath) => getProjectConfigFileCandidates(dirPath),
    async read(dirPath) {
      const path = (await findExistingProjectConfigFile(dirPath)) ?? '';
      try {
        const file = await readCanopyJson(dirPath);
        return file === null
          ? { kind: 'missing' }
          : { kind: 'valid', path, file };
      } catch (error) {
        return {
          kind: 'invalid',
          path,
          message: error instanceof Error ? error.message : String(error),
        };
      }
    },
    async readCandidate(filePath) {
      let raw: string;
      try {
        raw = await readFile(filePath, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          return { kind: 'missing' };
        throw error;
      }
      const parsed: unknown = JSON.parse(raw);
      return { kind: 'present', file: validateCanopyJson(parsed, filePath) };
    },
    repoEntry: (rootFile, repoId) =>
      rootFile.repos?.find((repo) => repo.id === repoId),
  };

  const command = (text: string): Record<string, unknown> => ({
    type: 'command',
    command: text,
  });
  const chat = (prompt: string): Record<string, unknown> => ({
    type: 'chat',
    prompt,
  });

  let source = '';
  const touched: string[] = [];

  /** Writes `contents` to `file` as an editor or the W5 log does: temp, then rename. */
  function replaceFile(file: string, contents: unknown): void {
    mkdirSync(join(file, '..'), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(contents));
    renameSync(temp, file);
  }

  function writeWorkspace(id: string, manifest: Record<string, unknown>): void {
    touched.push(getWorkspaceDir(id));
    replaceFile(join(getWorkspaceDir(id), 'workspace.json'), {
      version: 1,
      ...manifest,
    });
  }

  /** A completed `repo_shadows` baseline for the source checkout. */
  function writeShadow(file: Record<string, unknown>): void {
    const key = createHash('sha256').update(source).digest('hex').slice(0, 16);
    const dir = join(getRepoShadowsRootDir(), key);
    replaceFile(join(dir, 'checkout', 'canopy.json'), file);
    replaceFile(join(dir, 'meta.json'), {
      version: 1,
      repoPath: source,
      defaultBranch: 'main',
      lastSyncAt: new Date().toISOString(),
    });
  }

  type Outcome =
    | { readonly ok: CoreInitiatedWorkSourceGetResult }
    | { readonly error: { message: string; payload?: unknown } };

  async function outcome(
    read: () => Promise<CoreInitiatedWorkSourceGetResult>,
  ): Promise<Outcome> {
    try {
      return { ok: await read() };
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      const payload: unknown = Reflect.get(error, 'payload');
      return {
        error: {
          message: error.message,
          ...(payload !== undefined && { payload }),
        },
      };
    }
  }

  function daemonGetHandler(): (
    params: CoreInitiatedWorkSourceGetParams,
  ) => Promise<CoreInitiatedWorkSourceGetResult> {
    const get = createCoreInitiatedWorkSourceReadModule(
      createDaemonHookSourceHost({
        dataRoot: getCanopyDataDir(),
        canopyJson,
        normalizer: desktopWorkspaceConfigNormalizer,
      }),
    ).handlers.queries['core.initiatedWork.source.get'];
    if (!get) throw new Error('the daemon module serves no get');
    return (params) =>
      get(params, context) as Promise<CoreInitiatedWorkSourceGetResult>;
  }

  function daemonGet(): (
    target: CoreHookSourceTarget,
  ) => Promise<CoreInitiatedWorkSourceGetResult> {
    const get = daemonGetHandler();
    return (target) =>
      get({ sourceKind: 'hook', target, triggerName: TRIGGER });
  }

  /** A dispatcher whose `core.initiatedWork.source.get` is `get`. */
  function dispatcherOf(
    get: (
      params: CoreInitiatedWorkSourceGetParams,
    ) => Promise<CoreInitiatedWorkSourceGetResult>,
  ): HookSourceDispatcher {
    return {
      query: (operation: string, params: CoreInitiatedWorkSourceGetParams) => {
        if (operation !== 'core.initiatedWork.source.get')
          throw new Error(operation);
        return get(params);
      },
    } as unknown as HookSourceDispatcher;
  }

  /** Both answers, and main's capture of the in-process host-typed layers. */
  async function both(target: CoreHookSourceTarget): Promise<{
    desktop: Outcome;
    daemon: Outcome;
  }> {
    const get = createCoreInitiatedWorkSourceHandlers(desktopHookSourceHost)
      .queries['core.initiatedWork.source.get'];
    let captured: unknown;
    const desktop = await outcome(async () => {
      const { result, projection } = await captureHookSourceProjection(
        async () =>
          get({ sourceKind: 'hook', target, triggerName: TRIGGER }, context),
      );
      captured = projection.layers;
      return result;
    });
    const daemon = await outcome(() => daemonGet()(target));
    if ('ok' in daemon && 'ok' in desktop)
      expect(hostHookSourceLayers(daemon.ok.layers)).toEqual(captured);
    return { desktop, daemon };
  }

  async function expectSame(target: CoreHookSourceTarget): Promise<Outcome> {
    const { desktop, daemon } = await both(target);
    expect(daemon).toEqual(desktop);
    return daemon;
  }

  function okOf(result: Outcome): CoreInitiatedWorkSourceGetResult {
    if (!('ok' in result)) throw new Error(JSON.stringify(result.error));
    return result.ok;
  }

  /** Each layer's key and status, most specific first. */
  function statusesOf(result: Outcome): string[][] {
    return okOf(result).layers.map(({ sourceKey, status }) => [
      sourceKey,
      status,
    ]);
  }

  /** Every file under `dir` with its modification time. */
  function snapshot(dir: string): Record<string, number> {
    const files: Record<string, number> = {};
    const walk = (at: string): void => {
      for (const entry of readdirSync(at, { withFileTypes: true })) {
        const path = join(at, entry.name);
        if (entry.isDirectory()) walk(path);
        else files[path] = statSync(path).mtimeMs;
      }
    };
    walk(dir);
    return files;
  }

  beforeEach(() => {
    source = realpathSync(mkdtempSync(join(tmpdir(), 'can9076-')));
    mkdirSync(join(source, 'api'), { recursive: true });
    replaceFile(join(source, 'canopy.json'), {
      version: 1,
      hooks: { [TRIGGER]: [command('echo project source')] },
    });
    replaceFile(join(source, 'api', 'canopy.json'), {
      version: 1,
      hooks: { [TRIGGER]: [chat('Review the API change')] },
    });
    writeShadow({
      version: 1,
      hooks: { [TRIGGER]: [command('echo root baseline')] },
      repos: [
        {
          id: 'api',
          name: 'API',
          url: 'https://example.invalid/api.git',
          hooks: { [TRIGGER]: [command('echo manifest entry')] },
        },
      ],
    });
    writeWorkspace('hooks-project', {
      type: 'single-repo',
      repoPath: source,
      repos: [],
      hooks: { [TRIGGER]: [command('echo project local')] },
    });
    writeWorkspace('hooks-multi', {
      type: 'multi-repo',
      sourceRepoPath: source,
      hooks: { 'pr:update:comments': [command('echo root local')] },
      repos: [
        {
          id: 'api',
          name: 'API',
          repoPath: join(source, 'api'),
          hooks: { [TRIGGER]: null },
        },
      ],
    });
  });

  afterEach(() => {
    rmSync(source, { recursive: true, force: true });
    for (const dir of touched.splice(0))
      rmSync(dir, { recursive: true, force: true });
    rmSync(getRepoShadowsRootDir(), { recursive: true, force: true });
  });

  it('P1 a project target from its checkout and local hooks', async () => {
    expect(
      statusesOf(
        await expectSame({ kind: 'project', workspaceId: 'hooks-project' }),
      ),
    ).toEqual([
      ['local-override', 'active'],
      ['repo-canopy', 'overridden'],
    ]);
  });

  it("P2 a project target's worktree checkout", async () => {
    replaceFile(
      join(getWorkspaceWorktreeDir('hooks-project', 'wt-1'), 'canopy.json'),
      { version: 1, hooks: { [TRIGGER]: [command('echo worktree')] } },
    );
    await expectSame({
      kind: 'project',
      workspaceId: 'hooks-project',
      worktreeId: 'wt-1',
    });
  });

  it('P3 a project root from its baseline', async () => {
    expect(
      statusesOf(
        await expectSame({
          kind: 'workspace-root',
          workspaceId: 'hooks-multi',
        }),
      ),
    ).toEqual([['workspace-hook', 'active']]);
  });

  it("P4 a project root's worktree", async () => {
    replaceFile(
      join(getWorkspaceWorktreeDir('hooks-multi', 'wt-2'), 'canopy.json'),
      { version: 1, hooks: { [TRIGGER]: [command('echo root worktree')] } },
    );
    await expectSame({
      kind: 'workspace-root',
      workspaceId: 'hooks-multi',
      worktreeId: 'wt-2',
    });
  });

  it('P5 a repository with its checkout, manifest entry and a disabled local layer', async () => {
    const result = await expectSame({
      kind: 'workspace-repo',
      workspaceId: 'hooks-multi',
      repoId: 'api',
    });
    expect(statusesOf(result)).toEqual([
      ['local-override', 'disabled'],
      ['workspace-manifest', 'overridden'],
      ['repo-canopy', 'overridden'],
    ]);
  });

  it("P6 a repository's worktree checkout", async () => {
    const worktree = getWorkspaceWorktreeDir('hooks-multi', 'wt-3');
    replaceFile(join(worktree, 'canopy.json'), {
      version: 1,
      repos: [
        {
          id: 'api',
          name: 'API',
          url: 'https://example.invalid/api.git',
          hooks: { [TRIGGER]: [command('echo worktree manifest')] },
        },
      ],
    });
    replaceFile(join(worktree, 'repos', 'api', 'canopy.json'), {
      version: 1,
      hooks: { [TRIGGER]: [chat('Review in the worktree')] },
    });
    await expectSame({
      kind: 'workspace-repo',
      workspaceId: 'hooks-multi',
      repoId: 'api',
      worktreeId: 'wt-3',
    });
  });

  it('P7 an organization-owned project, which the read never binds or writes', async () => {
    writeWorkspace('hooks-owned', {
      type: 'single-repo',
      repoPath: source,
      repos: [],
      owner: {
        type: 'organization',
        organizationId: ORGANIZATION,
        projectId: '22222222-2222-4222-8222-222222222222',
        instanceId: '33333333-3333-4333-8333-333333333333',
        bindingGeneration: 1,
      },
      hooks: { [TRIGGER]: [command('echo owned local')] },
    });
    const before = snapshot(getCanopyDataDir());
    await expectSame({ kind: 'project', workspaceId: 'hooks-owned' });
    expect(snapshot(getCanopyDataDir())).toEqual(before);
  });

  it('P8 an unknown repository refuses alike', async () => {
    const result = await expectSame({
      kind: 'workspace-repo',
      workspaceId: 'hooks-multi',
      repoId: 'gone',
    });
    expect(result).toEqual({
      error: { message: 'Repo gone not found in project hooks-multi' },
    });
  });

  it("P9 an invalid repository canopy.json refuses with main's message", async () => {
    writeFileSync(
      join(source, 'api', 'canopy.json'),
      '{"version": 1, "hooks": 7}',
    );
    const result = await expectSame({
      kind: 'workspace-repo',
      workspaceId: 'hooks-multi',
      repoId: 'api',
    });
    expect('error' in result).toBe(true);
  });

  it('P10 an invalid target ID refuses as an invalid target', async () => {
    const result = await expectSame({
      kind: 'workspace-root',
      workspaceId: '../escape',
    });
    expect(result).toMatchObject({
      error: {
        payload: {
          kind: 'invalid_argument',
          code: 'core.initiatedWork.source.invalidTarget',
        },
      },
    });
  });

  it.each<[string, HookSourceInfoRequest]>([
    [
      'a project',
      { target: 'project', projectId: 'hooks-project', triggerName: TRIGGER },
    ],
    [
      'a project root',
      {
        target: 'workspace-root',
        workspaceId: 'hooks-multi',
        triggerName: TRIGGER,
      },
    ],
    [
      'a repository',
      {
        target: 'workspace-repo',
        workspaceId: 'hooks-multi',
        repoId: 'api',
        triggerName: TRIGGER,
      },
    ],
  ])(
    'P11 hook:source-info answers a window alike for %s from the daemon and in process',
    async (_label, request) => {
      const inProcess = createCoreInitiatedWorkSourceHandlers(
        desktopHookSourceHost,
      ).queries['core.initiatedWork.source.get'];
      const fromMain = await getHookSourceInfoThroughCore(
        dispatcherOf(async (params) => inProcess(params, context)),
        context.caller,
        request,
      );
      const fromDaemon = await getHookSourceInfoThroughCore(
        dispatcherOf(daemonGetHandler()),
        context.caller,
        request,
      );
      expect(fromDaemon).toEqual(fromMain);
      expect(fromDaemon.layers.length).toBeGreaterThan(0);
    },
  );

  it("P12 the daemon's read writes nothing under the data root", async () => {
    const before = snapshot(getCanopyDataDir());
    const get = daemonGet();
    await get({ kind: 'project', workspaceId: 'hooks-project' });
    await get({ kind: 'workspace-root', workspaceId: 'hooks-multi' });
    await get({
      kind: 'workspace-repo',
      workspaceId: 'hooks-multi',
      repoId: 'api',
    });
    expect(snapshot(getCanopyDataDir())).toEqual(before);
  });
});

/** The seeded store and receipts, before any host wrote. */
function reseed(): void {
  rmSync(join(world.dataDir, 'pipelines'), { recursive: true, force: true });
  cpSync(join(seed, 'pipelines'), join(world.dataDir, 'pipelines'), {
    recursive: true,
  });
  cpSync(
    join(seed, 'replays.json'),
    pipelineDefinitionReplaysPath(world.dataDir),
  );
  resetResolvedCanopyDataDirCache();
}

async function startDaemon(switchedOn: boolean): Promise<ElectronDaemonClient> {
  daemon = await startCanopyDaemon({
    dataRoot: world.dataDir,
    runtimeMode: 'dev',
    buildVersion: 'test',
    brandId: 'canopy',
    secureDataRoot: join(world.root, 'daemon-secure'),
    coworkManagedDirName: '.canopy',
    environment: process.env,
    ...(switchedOn && {
      pipelineDefinitions: {
        ownership: DEFINITIONS_DAEMON_OWNED,
        sources: storeDefinitionSources,
      },
    }),
  });
  const { descriptor } = daemon;
  client = await connectCanopyClient({
    endpoint: {
      kind: 'socket',
      path: descriptor.endpoint.path,
      auth: {
        secret: await readFile(descriptor.tokenRef, 'utf8'),
        dataRootHash: createHash('sha256').update(world.dataDir).digest('hex'),
      },
    },
    clientName: 'definition-route',
    clientVersion: '0',
    definitions: ELECTRON_DAEMON_DEFINITIONS,
  });
  await client.instruction('core.client.lease.acquire', {
    clientInstanceId: 'definition-route',
    interfaceKind: 'desktop',
    label: 'Definition route',
    interactive: false,
    foreground: false,
    renewalIntervalMs: 1000,
    _meta: { idempotencyKey: 'definition-route-lease' },
  });
  return client;
}

function electron(): CanopyDispatcher<
  typeof PIPELINE_DEFINITION_QUERY_DEFINITIONS,
  typeof PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
  Record<never, never>
> {
  const adapter = createCorePipelineDefinitionAdapter();
  return createCanopyDispatcher({
    profile: 'core',
    definitions: {
      queries: PIPELINE_DEFINITION_QUERY_DEFINITIONS,
      instructions: PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: adapter.queries,
      instructions: adapter.instructions,
      streams: {},
    },
  });
}

const userPipeline = (name: string): Pipeline => ({
  ...parsePipelineText(
    readFileSync(
      join(seed, 'pipelines', `${world.userPipelineId}.yaml`),
      'utf8',
    ),
  ),
  name,
});

/** Ids and times a fresh write mints differ by host; everything else must not. */
function normalize(value: unknown, minted: readonly string[] = []): unknown {
  return JSON.parse(
    JSON.stringify(value, (key, field: unknown) =>
      (key === 'createdAt' || key === 'updatedAt') && typeof field === 'string'
        ? '<time>'
        : typeof field === 'string' && minted.includes(field)
          ? '<minted>'
          : field,
    ),
  );
}

function receipts(): unknown[] {
  const parsed: unknown = JSON.parse(
    readFileSync(pipelineDefinitionReplaysPath(world.dataDir), 'utf8'),
  );
  if (
    typeof parsed === 'object' &&
    parsed !== null &&
    'entries' in parsed &&
    Array.isArray(parsed.entries)
  )
    return parsed.entries;
  throw new Error('The replay receipts are unreadable.');
}

interface Case {
  readonly name: string;
  readonly run: (
    host: 'electron' | 'daemon',
  ) => Promise<{ result: unknown; minted?: readonly string[] }>;
  readonly writes?: boolean;
}

import type * as ArchiveListArchiveIoEngine from '../../archive/archive-io-engine';
import type * as ArchiveListCoreArchiveAdapter from '../core-archive-adapter';
import type * as ArchiveListArchivedContainers from '../../lib/archived-containers';
import type * as ArchiveListPaths from '../../lib/paths';
import type * as ArchiveListArchivedContainerRetention from '../../lib/archived-container-retention';
import type * as ArchiveListNodeCrypto from 'node:crypto';
import type * as ArchiveListNodeFs from 'node:fs';
import type * as ArchiveListPromises from 'node:fs/promises';
import type * as ArchiveListNodeOs from 'node:os';
import type * as ArchiveListNodePath from 'node:path';
import type * as ArchiveListDesktopSharedNodeArchiveArchivedContainerManifestReader from '@canopy/desktop-shared/node/archive/archived-container-manifest-reader';
import type * as ArchiveListDesktopSharedLibArchivedContainerContracts from '@canopy/desktop-shared/lib/archived-container-contracts';
import type * as ArchiveListCoreRuntimeNodeArchiveDaemonArchiveReads from '@canopy/core-runtime/node/archive/daemon-archive-reads';
import type * as ArchiveListDesktopRuntimeIdentity from '../desktop-runtime-identity';
import type * as ArchiveListArchiveReadsSource from '../../../../../core-daemon/src/archive-reads-source';
import type * as ArchiveListCoreRuntime from '@canopy/core-runtime';
import type * as ArchiveListProtocolCanopyCore from '@canopy/protocol/canopy-core';
import type * as ArchiveListDesktopSharedTypes from '@canopy/desktop-shared/types';
import type * as ArchiveListArchiveIoProtocol from '../../archive/archive-io-protocol';

/**
 * CAN-4098: the daemon lists a project's archived containers from the same
 * manifests Electron main lists. Over one real data root, main's in-process
 * `core.archive.container.list` and the daemon's read-only module answer
 * alike: live, locked and partly restored containers are listed newest first,
 * and an expired container, a corrupt or manifest-less directory, a manifest
 * filed under another id and a manifest whose Git state identity main rejects
 * are not. The project's name is read the same way for a present, renamed and
 * deleted project. The daemon's list leaves every file's bytes and
 * modification time unchanged, purges nothing and schedules no disk-usage
 * measurement; main's sweep still purges the expired container. A list that
 * races an archive commit sees the old or the new manifest, never a partial
 * one, and a container committed before the list is in it.
 */
describe('archived container list parity on the daemon (CAN-9100)', () => {
  type CanopyHandlerContext = ArchiveListCoreRuntime.CanopyHandlerContext;
  type RuntimeModule = ArchiveListCoreRuntime.RuntimeModule;
  type ArchiveContainerListResult =
    ArchiveListProtocolCanopyCore.ArchiveContainerListResult;
  type CanopyCallerDescriptor =
    ArchiveListProtocolCanopyCore.CanopyCallerDescriptor;
  type ArchivedContainerManifestV1 =
    ArchiveListDesktopSharedTypes.ArchivedContainerManifestV1;
  type ArchiveIoOperationRequest =
    ArchiveListArchiveIoProtocol.ArchiveIoOperationRequest;
  type ArchiveIoOperationType =
    ArchiveListArchiveIoProtocol.ArchiveIoOperationType;
  type ArchiveIoResultMap = ArchiveListArchiveIoProtocol.ArchiveIoResultMap;
  type ArchiveEngine = typeof ArchiveListArchiveIoEngine;
  type Adapter = typeof ArchiveListCoreArchiveAdapter;
  type Archives = typeof ArchiveListArchivedContainers;
  type Paths = typeof ArchiveListPaths;
  type Retention = typeof ArchiveListArchivedContainerRetention;
  const { createHash } =
    jest.requireActual<typeof ArchiveListNodeCrypto>('node:crypto');
  const {
    existsSync,
    lstatSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
  } = jest.requireActual<typeof ArchiveListNodeFs>('node:fs');
  const { mkdir, writeFile } =
    jest.requireActual<typeof ArchiveListPromises>('node:fs/promises');
  const { tmpdir } = jest.requireActual<typeof ArchiveListNodeOs>('node:os');
  const nodePath = jest.requireActual<typeof ArchiveListNodePath>('node:path');
  const join = (...parts: string[]): string => nodePath.join(...parts);
  const relative = (from: string, to: string): string =>
    nodePath.relative(from, to);
  const { isArchivedContainerManifest } = jest.requireActual<
    typeof ArchiveListDesktopSharedNodeArchiveArchivedContainerManifestReader
  >('@canopy/desktop-shared/node/archive/archived-container-manifest-reader');
  const { isArchivedContainerManifest: isArchivedContainerManifestContract } =
    jest.requireActual<
      typeof ArchiveListDesktopSharedLibArchivedContainerContracts
    >('@canopy/desktop-shared/lib/archived-container-contracts');
  const { createCoreArchiveListReadModule } = jest.requireActual<
    typeof ArchiveListCoreRuntimeNodeArchiveDaemonArchiveReads
  >('@canopy/core-runtime/node/archive/daemon-archive-reads');
  const { LOCAL_DESKTOP_AUTHORITY_ID } = jest.requireActual<
    typeof ArchiveListDesktopRuntimeIdentity
  >('../desktop-runtime-identity');
  const { createDaemonArchiveListHost } = jest.requireActual<
    typeof ArchiveListArchiveReadsSource
  >('../../../../../core-daemon/src/archive-reads-source');

  const mockMeasure = jest.fn();

  // Main's archive modules load per test from a fresh registry over these
  // mocks; both are undone after each test.
  beforeEach(() => {
    // The archive I/O utility process runs its engine in this process instead.
    jest.doMock('../../archive/archive-io-runner', () => ({
      ...jest.requireActual<object>('../../archive/archive-io-runner'),
      runArchiveIoRequest: (
        request: ArchiveIoOperationRequest,
      ): Promise<ArchiveIoResultMap[ArchiveIoOperationType]> =>
        jest
          .requireActual<ArchiveEngine>('../../archive/archive-io-engine')
          .executeArchiveIoRequest(request, new AbortController().signal, {
            progress: () => {},
            child: { started: () => {}, exited: () => {} },
          }),
    }));
    // The chat search index is derived and rebuildable; its worker needs a build.
    jest.doMock('../../chat-search/service', () => ({
      getChatSearchService: (): object => ({
        worktreeContainerPurged: (): Promise<void> => Promise.resolve(),
      }),
    }));
    jest.doMock('../../ledger/lifecycle', () => ({
      ...jest.requireActual<object>('../../ledger/lifecycle'),
      recordLedgerRestoreIntent: (): Promise<string> =>
        Promise.resolve('no_ledger'),
      notifyLedgerContainerPurged: (): void => undefined,
      notifyLedgerContainerRestored: (): void => undefined,
    }));
    jest.doMock('../../bots/gate', () => ({
      isBotsExperimentEnabled: (): boolean => true,
    }));
    jest.doMock('../../lib/desktop-telemetry', () => ({
      recordWorkspaceCrudTelemetry: jest.fn(),
      recordWorktreeCrudTelemetry: jest.fn(),
    }));
    jest.doMock('../../lib/archived-container-disk-usage', () => ({
      scheduleArchivedContainerDiskUsage: (...args: unknown[]): void => {
        mockMeasure(...args);
      },
    }));
  });
  afterEach(() => {
    jest.dontMock('../../archive/archive-io-runner');
    jest.dontMock('../../chat-search/service');
    jest.dontMock('../../ledger/lifecycle');
    jest.dontMock('../../bots/gate');
    jest.dontMock('../../lib/desktop-telemetry');
    jest.dontMock('../../lib/archived-container-disk-usage');
  });

  const DAY_MS = 24 * 60 * 60 * 1_000;
  const PROJECT = 'parity-project';
  const PAST = new Date(Date.now() - 30 * DAY_MS).toISOString();
  const FUTURE = new Date(Date.now() + 30 * DAY_MS).toISOString();

  // Not a window or relay caller, so main answers in process.
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'archive-list-daemon-golden',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: ['core.archive.read'],
  };
  const context = {
    requestId: 'archive-list-daemon-golden',
    caller,
    metadata: {},
    signal: new AbortController().signal,
  } as unknown as CanopyHandlerContext;

  let dataDir: string;
  let previousDataDir: string | undefined;
  let paths: Paths;
  let archives: Archives;
  let retention: Retention;
  let adapter: Adapter;
  let daemonModule: RuntimeModule;

  function manifest(
    id: string,
    overrides: Partial<ArchivedContainerManifestV1> = {},
  ): ArchivedContainerManifestV1 {
    return {
      version: 1,
      kind: 'worktree',
      id,
      projectId: PROJECT,
      name: `Archive ${id}`,
      createdAt: '2026-11-01T00:00:00.000Z',
      archivedAt: '2026-11-02T00:00:00.000Z',
      retentionDays: 60,
      expiresAt: FUTURE,
      chatCount: 1,
      archivedChatCount: 0,
      executionCount: 0,
      branchName: `feature/${id}`,
      ...overrides,
    };
  }

  /** A version 2 worktree manifest; `referenceRepoPath` picks main's verdict. */
  function manifestV2(id: string, referenceRepoPath: string): unknown {
    return {
      ...manifest(id, { archivedAt: '2026-11-05T00:00:00.000Z' }),
      version: 2,
      workspaceType: 'single-repo',
      originalWorktree: {
        id,
        branchName: `feature/${id}`,
        createdAt: '2026-11-01T00:00:00.000Z',
      },
      gitState: {
        version: 1,
        diffFormatVersion: 1,
        repositories: [
          {
            repoId: '__single_repo__',
            repoName: 'Source',
            relativePath: '.',
            referenceRepoPath,
            comparisonBaseCommit: 'a'.repeat(40),
            headCommit: 'a'.repeat(40),
            indexSnapshotCommit: 'a'.repeat(40),
            worktreeSnapshotCommit: 'a'.repeat(40),
            snapshotRef: `refs/app/archived-containers/${PROJECT}/${id}/__single_repo__`,
          },
        ],
      },
      gitChanges: {
        status: 'unavailable',
        capturedAt: '2026-11-01T00:00:00.000Z',
      },
      pullRequestMetadata: {
        capturedAt: '2026-11-01T00:00:00.000Z',
        repositories: [
          {
            repoId: '__single_repo__',
            repoName: 'Source',
            status: 'unavailable',
          },
        ],
      },
    };
  }

  async function archive(
    id: string,
    overrides: Partial<ArchivedContainerManifestV1> = {},
  ): Promise<void> {
    await mkdir(paths.getArchivedContainerDir(PROJECT, id), {
      recursive: true,
    });
    await archives.commitArchivedContainer(manifest(id, overrides));
  }

  /** Writes `body` as `id`'s manifest without main's commit. */
  async function rawManifest(id: string, body: string): Promise<void> {
    await mkdir(paths.getArchivedContainerDir(PROJECT, id), {
      recursive: true,
    });
    await writeFile(paths.getArchivedContainerManifestPath(PROJECT, id), body);
  }

  async function writeIndex(
    workspaces: { id: string; name: string }[],
  ): Promise<void> {
    await mkdir(join(dataDir, 'workspaces'), { recursive: true });
    await writeFile(
      join(dataDir, 'workspaces', 'index.json'),
      JSON.stringify({
        version: 1,
        workspaces: workspaces.map((entry) => ({
          ...entry,
          type: 'single-repo',
          color: 'blue',
        })),
      }),
    );
  }

  async function mainList(
    workspaceId = PROJECT,
  ): Promise<ArchiveContainerListResult> {
    const query =
      adapter.createCoreArchiveAdapter().queries?.[
        'core.archive.container.list'
      ];
    if (!query) throw new Error('The desktop list query is missing.');
    return query({ workspaceId }, context);
  }

  async function daemonList(
    workspaceId = PROJECT,
  ): Promise<ArchiveContainerListResult> {
    const query: unknown = Reflect.get(
      daemonModule.handlers.queries,
      'core.archive.container.list',
    );
    if (typeof query !== 'function')
      throw new Error('The daemon list query is missing.');
    return Promise.resolve(
      Reflect.apply(query, undefined, [{ workspaceId }, context]),
    ) as Promise<ArchiveContainerListResult>;
  }

  /** Every entry under the project's folder: its kind, bytes and modification time. */
  function snapshot(): Record<string, string> {
    const root = join(dataDir, 'workspaces', PROJECT);
    const entries: Record<string, string> = {};
    const walk = (directory: string): void => {
      for (const name of readdirSync(directory)) {
        const path = join(directory, name);
        const stat = lstatSync(path);
        const key = relative(root, path);
        if (stat.isDirectory()) {
          entries[key] = `dir ${stat.mtimeMs}`;
          walk(path);
        } else {
          entries[key] = `file ${stat.mtimeMs} ${createHash('sha256')
            .update(readFileSync(path))
            .digest('hex')}`;
        }
      }
    };
    walk(root);
    return entries;
  }

  beforeEach(async () => {
    mockMeasure.mockReset();
    dataDir = mkdtempSync(join(tmpdir(), 'archive-list-daemon-golden-'));
    previousDataDir = process.env['CANOPY_DATA_DIR'];
    process.env['CANOPY_DATA_DIR'] = dataDir;
    await jest.isolateModulesAsync(async () => {
      paths = await import('../../lib/paths');
      archives = await import('../../lib/archived-containers');
      retention = await import('../../lib/archived-container-retention');
      adapter = await import('../core-archive-adapter');
    });
    daemonModule = createCoreArchiveListReadModule(
      createDaemonArchiveListHost({ dataRoot: dataDir }),
    );
    await mkdir(join(paths.getWorkspacesRootDir(), PROJECT), {
      recursive: true,
    });
    await writeIndex([{ id: PROJECT, name: 'Parity project' }]);
  });

  afterEach(() => {
    if (previousDataDir === undefined) delete process.env['CANOPY_DATA_DIR'];
    else process.env['CANOPY_DATA_DIR'] = previousDataDir;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("rejects the Git state fixture on main's identity check, past the shared contract", () => {
    const rejected = manifestV2('v2-relative-source', 'relative/source');
    expect(isArchivedContainerManifestContract(rejected)).toBe(true);
    expect(isArchivedContainerManifest(rejected)).toBe(false);
    expect(
      isArchivedContainerManifest(manifestV2('v2-absolute', dataDir)),
    ).toBe(true);
  });

  it('lists what main lists, skips what main skips, and writes nothing', async () => {
    await archive('live-older', { archivedAt: '2026-11-02T00:00:00.000Z' });
    await archive('live-newer', { archivedAt: '2026-11-03T00:00:00.000Z' });
    await archive('locked', {
      archivedAt: '2026-11-04T00:00:00.000Z',
      lockedAt: '2026-11-04T01:00:00.000Z',
    });
    await archive('partly-restored', {
      archivedAt: '2026-11-01T00:00:00.000Z',
      restoredTo: {
        kind: 'worktree',
        id: 'restored-worktree',
        restoredAt: '2026-11-06T00:00:00.000Z',
        createdAt: '2026-11-06T00:00:00.000Z',
      },
    });
    await archive('expired', { expiresAt: PAST });
    await rawManifest(
      'v2-accepted',
      JSON.stringify(manifestV2('v2-accepted', dataDir)),
    );
    await rawManifest(
      'v2-rejected',
      JSON.stringify(manifestV2('v2-rejected', 'relative/source')),
    );
    await rawManifest('corrupt', '{"version": 1, "id": ');
    await rawManifest(
      'filed-elsewhere',
      JSON.stringify(manifest('another-id')),
    );
    await mkdir(paths.getArchivedContainerDir(PROJECT, 'manifest-less'), {
      recursive: true,
    });

    const before = snapshot();
    const daemon = await daemonList();
    expect(snapshot()).toEqual(before);
    expect(mockMeasure).not.toHaveBeenCalled();
    expect(existsSync(paths.getArchivedContainerDir(PROJECT, 'expired'))).toBe(
      true,
    );

    expect(daemon.workspaceId).toBe(PROJECT);
    expect(daemon.containers.map((entry) => entry.archiveId)).toEqual([
      'v2-accepted',
      'locked',
      'live-newer',
      'live-older',
      'partly-restored',
    ]);
    expect(daemon).toEqual(await mainList());
    // Main's own list still measures; the daemon's never does.
    expect(mockMeasure).toHaveBeenCalled();
  });

  it("leaves an expired container for main's sweep, which still purges it", async () => {
    await archive('kept', {});
    await archive('expired', { expiresAt: PAST });

    expect(
      (await daemonList()).containers.map((entry) => entry.archiveId),
    ).toEqual(['kept']);
    expect(existsSync(paths.getArchivedContainerDir(PROJECT, 'expired'))).toBe(
      true,
    );

    await retention.applyArchivedContainerRetention(Date.now());

    expect(existsSync(paths.getArchivedContainerDir(PROJECT, 'expired'))).toBe(
      false,
    );
    expect(existsSync(paths.getArchivedContainerDir(PROJECT, 'kept'))).toBe(
      true,
    );
    expect(await daemonList()).toEqual(await mainList());
  });

  it('names the project as main does when it is present, renamed and deleted', async () => {
    await archive('named', {});
    const names = async (): Promise<[string, string]> => [
      (await daemonList()).containers[0]?.workspaceName ?? '',
      (await mainList()).containers[0]?.workspaceName ?? '',
    ];

    expect(await names()).toEqual(['Parity project', 'Parity project']);

    await writeIndex([{ id: PROJECT, name: 'Renamed project' }]);
    expect(await names()).toEqual(['Renamed project', 'Renamed project']);

    await writeIndex([{ id: 'another-project', name: 'Another' }]);
    expect(await names()).toEqual([PROJECT, PROJECT]);
  });

  it('lists a container committed before the list', async () => {
    expect((await daemonList()).containers).toEqual([]);
    await archive('just-archived', {});
    expect(
      (await daemonList()).containers.map((entry) => entry.archiveId),
    ).toEqual(['just-archived']);
  });

  it('sees the old or the new manifest while main commits, never a partial one', async () => {
    await archive('racing', { name: 'Before' });
    const seen = new Set<string>();
    for (let round = 0; round < 20; round += 1) {
      const name = round % 2 === 0 ? 'After' : 'Before';
      const [listed] = await Promise.all([
        daemonList(),
        archives.commitArchivedContainer(manifest('racing', { name })),
      ]);
      expect(listed.containers).toHaveLength(1);
      const [entry] = listed.containers;
      expect(['Before', 'After']).toContain(entry?.name);
      seen.add(entry?.name ?? '');
    }
    expect(seen.size).toBeGreaterThan(0);
  });
});

posix('daemon pipeline definition route (CAN-5092 S1b)', () => {
  it('opens nothing when constructed and refuses without a session', async () => {
    const session = jest.fn((): ElectronDaemonClient | null => null);
    const route = createDaemonPipelineDefinitionRoute({ client: session });
    expect(session).not.toHaveBeenCalled();
    await expect(route.list({})).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.pipeline.targetUnavailable',
        message: 'No daemon session is open.',
      },
    });
  });

  it("refuses locally on a production daemon and never uses Electron main's store", async () => {
    reseed();
    const before = store.listStoredPipelines();
    const route = createDaemonPipelineDefinitionRoute({
      client: () => client ?? null,
    });
    await startDaemon(false);
    const refusal = { payload: { kind: 'capability_unavailable' } };
    await expect(route.list({})).rejects.toMatchObject(refusal);
    await expect(
      route.get({ definitionId: world.userPipelineId }),
    ).rejects.toMatchObject(refusal);
    await expect(
      route.delete(
        {
          definitionId: world.userPipelineId,
          expectedRevision: null,
          _meta: { idempotencyKey: 'production' },
        },
        { metadata: { idempotencyKey: 'production' } },
      ),
    ).rejects.toMatchObject(refusal);
    expect(store.listStoredPipelines()).toEqual(before);
    expect(receipts()).toEqual([SEEDED_RECEIPT]);
  });

  it("answers as Electron main's adapter for the bundled and user definitions", async () => {
    const route = createDaemonPipelineDefinitionRoute({
      client: () => client ?? null,
    });
    const cases: Case[] = [
      {
        name: 'list',
        run: async (host) => ({
          result:
            host === 'daemon'
              ? await route.list({ sources: ['bundled', 'user'] })
              : await electron().query(
                  'core.pipeline.definition.list',
                  { sources: ['bundled', 'user'] },
                  { caller: CALLER },
                ),
        }),
      },
      ...[GOLDEN_BUNDLED_PIPELINE_ID, 'user'].map(
        (which): Case => ({
          name: `get ${which}`,
          run: async (host) => {
            const definitionId =
              which === 'user' ? world.userPipelineId : which;
            return {
              result:
                host === 'daemon'
                  ? await route.get({ definitionId })
                  : await electron().query(
                      'core.pipeline.definition.get',
                      { definitionId },
                      { caller: CALLER },
                    ),
            };
          },
        }),
      ),
      ...[
        userPipeline('Valid'),
        parsePipelineText(GOLDEN_INVALID_PIPELINE_YAML),
      ].map(
        (pipeline, index): Case => ({
          name: `validate ${index === 0 ? 'valid' : 'invalid'}`,
          run: async (host) => {
            const params = {
              scope: {},
              targetId: null,
              format: 'yaml' as const,
              document: { pipeline },
            };
            return {
              result:
                host === 'daemon'
                  ? await route.validate(params)
                  : await electron().query(
                      'core.pipeline.definition.validate',
                      params,
                      { caller: CALLER },
                    ),
            };
          },
        }),
      ),
      {
        name: 'upsert new',
        writes: true,
        run: async (host) => {
          const params = {
            definitionId: null,
            expectedRevision: null,
            scope: {},
            source: 'user' as const,
            name: 'Created',
            description: 'Created by a host',
            icon: '',
            format: 'yaml' as const,
            document: { pipeline: userPipeline('Created') },
            _meta: { idempotencyKey: 'create' },
          };
          const result =
            host === 'daemon'
              ? await route.upsert(params, {
                  metadata: { idempotencyKey: 'create' },
                })
              : await electron().instruction(
                  'core.pipeline.definition.upsert',
                  params,
                  { caller: CALLER, metadata: { idempotencyKey: 'create' } },
                );
          return { result, minted: [result.definition.definitionId] };
        },
      },
      {
        name: 'upsert existing',
        writes: true,
        run: async (host) => {
          const params = {
            definitionId: world.userPipelineId,
            expectedRevision: null,
            scope: {},
            source: 'user' as const,
            name: 'Edited',
            description: '',
            icon: '',
            format: 'yaml' as const,
            document: { pipeline: userPipeline('Edited') },
            _meta: { idempotencyKey: 'edit' },
          };
          return {
            result:
              host === 'daemon'
                ? await route.upsert(params, {
                    metadata: { idempotencyKey: 'edit' },
                  })
                : await electron().instruction(
                    'core.pipeline.definition.upsert',
                    params,
                    { caller: CALLER, metadata: { idempotencyKey: 'edit' } },
                  ),
          };
        },
      },
      {
        name: 'delete',
        writes: true,
        run: async (host) => {
          const params = {
            definitionId: world.userPipelineId,
            expectedRevision: null,
            _meta: { idempotencyKey: 'delete' },
          };
          return {
            result:
              host === 'daemon'
                ? await route.delete(params, {
                    metadata: { idempotencyKey: 'delete' },
                  })
                : await electron().instruction(
                    'core.pipeline.definition.delete',
                    params,
                    { caller: CALLER, metadata: { idempotencyKey: 'delete' } },
                  ),
          };
        },
      },
      ...[GOLDEN_BUNDLED_PIPELINE_ID, 'user'].map(
        (which): Case => ({
          name: `duplicate ${which}`,
          writes: true,
          run: async (host) => {
            const definitionId =
              which === 'user' ? world.userPipelineId : which;
            const params = {
              sourceDefinitionId: definitionId,
              scope: {},
              name: 'Copied',
              _meta: { idempotencyKey: `copy-${which}` },
            };
            const result =
              host === 'daemon'
                ? await route.duplicate(params, {
                    metadata: { idempotencyKey: `copy-${which}` },
                  })
                : await electron().instruction(
                    'core.pipeline.definition.duplicate',
                    params,
                    {
                      caller: CALLER,
                      metadata: { idempotencyKey: `copy-${which}` },
                    },
                  );
            return { result, minted: [result.definition.definitionId] };
          },
        }),
      ),
    ];
    const outcomes: Record<string, unknown[]> = {};
    for (const host of ['electron', 'daemon'] as const) {
      for (const test of cases) {
        reseed();
        if (host === 'daemon') await startDaemon(true);
        const { result, minted } = await test.run(host);
        (outcomes[test.name] ??= []).push(normalize(result, minted));
        if (test.writes) {
          // Each host keeps the receipts it found and adds its own.
          const kept = receipts();
          expect(kept).toHaveLength(2);
          expect(kept).toContainEqual(SEEDED_RECEIPT);
        }
        await client?.close();
        client = undefined;
        await daemon?.stop('test');
        daemon = undefined;
      }
    }
    for (const test of cases) {
      expect(outcomes[test.name]).toHaveLength(2);
      const [fromElectron, fromDaemon] = outcomes[test.name] ?? [];
      expect(fromElectron).toBeTruthy();
      expect({ [test.name]: fromDaemon }).toEqual({
        [test.name]: fromElectron,
      });
    }
  });

  it('pins what the daemon does not serve yet', async () => {
    reseed();
    const scope = {
      workspaceId: GOLDEN_WORKSPACE_ID,
      worktreeId: GOLDEN_WORKTREE_ID,
    };
    const fromElectron = await electron().query(
      'core.pipeline.definition.list',
      { scope },
      { caller: CALLER },
    );
    const route = createDaemonPipelineDefinitionRoute({
      client: () => client ?? null,
    });
    await startDaemon(true);
    const fromDaemon = await route.list({});
    // Project, curated and shared sources stay with Electron main.
    expect(new Set(fromElectron.items.map((item) => item.source))).toEqual(
      new Set(['bundled', 'user', 'project', 'curated', 'shared']),
    );
    expect(new Set(fromDaemon.items.map((item) => item.source))).toEqual(
      new Set(['bundled', 'user']),
    );
    // Enablement stays with Electron main's preferences.
    await expect(
      route.setEnabled(
        {
          definitionId: world.userPipelineId,
          enabled: false,
          _meta: { idempotencyKey: 'disable' },
        },
        { metadata: { idempotencyKey: 'disable' } },
      ),
    ).rejects.toMatchObject({
      payload: { code: 'core.pipeline.sourceUnavailable' },
    });
    // Delete effects stay with Electron main: the daemon's delete leaves the
    // definition's local metadata, which Electron main's removes with it.
    const locator = {
      type: 'stored' as const,
      source: 'user' as const,
      value: world.userPipelineId,
    };
    const deleteParams = (key: string): PipelineDefinitionDeleteParams => ({
      definitionId: world.userPipelineId,
      expectedRevision: null,
      _meta: { idempotencyKey: key },
    });
    recordUserPipelineOwner(world.userPipelineId, 'gap-owner');
    await route.delete(deleteParams('gap-daemon'), {
      metadata: { idempotencyKey: 'gap-daemon' },
    });
    expect(readPipelineLocalMetadata(locator)).toMatchObject({
      owner: 'gap-owner',
    });
    reseed();
    await electron().instruction(
      'core.pipeline.definition.delete',
      deleteParams('gap-electron'),
      { caller: CALLER, metadata: { idempotencyKey: 'gap-electron' } },
    );
    expect(readPipelineLocalMetadata(locator)).toEqual({});
    // Electron's path helper names the receipts file the daemon's does.
    expect(getPipelineDefinitionReplaysFilePath()).toBe(
      pipelineDefinitionReplaysPath(world.dataDir),
    );
  });
});

import type * as MigrationLaunchNodeFs from 'node:fs';
import type * as MigrationLaunchNodeOs from 'node:os';
import type * as MigrationLaunchChannel from '../migration-channel';
import type * as MigrationLaunchHost from '../electron-daemon-host';
import type * as MigrationLaunchPlatform from '@canopy/core-platform';
import type * as MigrationLaunchTransport from '@canopy/core-transport/node/migration-channel';
import type * as MigrationLaunchRuntime from '@canopy/core-runtime';
import type * as MigrationLaunchRuntimeNode from '@canopy/core-runtime/node';
import type * as MigrationLaunchVault from '@canopy/core-runtime/node/vault';
import type * as MigrationLaunchProtocol from '@canopy/protocol/canopy-core';

/**
 * CAN-9055 5w-3b: Electron's migration launch hands the Remote Control device
 * key to the daemon's copy slot, compiled off. Through the real launch and a
 * real in-process control stream, once the daemon holds the key (imported or
 * exists) a re-spawn reads and sends nothing, a refused import keeps the key
 * for the next spawn, and every byte of the handed buffer is zeroed. The host
 * composes no launch and reads no key with the shipped role, even given
 * facts, nor with the role forced on and no facts. The peer identity and
 * daemon expectation are test stand-ins: production has no source for either
 * yet (Q5, Q6).
 */
// Here, not in its own file: the Jest golden budget is full, and CAN-9488 restored no migration-channel home.
posix('CAN-9055 Electron migration launch', () => {
  type Answer = 'exists' | 'imported' | 'refused';
  type ByteChannel = MigrationLaunchTransport.MigrationByteChannel;
  type DeviceKey = MigrationLaunchChannel.ElectronMigrationDeviceKey;
  type LauncherFrame = MigrationLaunchVault.MigrationLauncherFrame;
  type HostMigration =
    MigrationLaunchHost.ElectronDaemonHostInputs['migration'];
  const { mkdtempSync } =
    jest.requireActual<typeof MigrationLaunchNodeFs>('node:fs');
  const { tmpdir } =
    jest.requireActual<typeof MigrationLaunchNodeOs>('node:os');
  const platform = jest.requireActual<typeof MigrationLaunchPlatform>(
    '@canopy/core-platform',
  );
  const { ELECTRON_MIGRATION_ROLE, createElectronMigrationLaunch } =
    jest.requireActual<typeof MigrationLaunchChannel>('../migration-channel');
  const { migrationFirstFrame } = jest.requireActual<
    typeof MigrationLaunchTransport
  >('@canopy/core-transport/node/migration-channel');
  const { createRuntimeProfileGraph, defineRuntimeModule } = jest.requireActual<
    typeof MigrationLaunchRuntime
  >('@canopy/core-runtime');
  const { createCanopyObligationRegistry, serveCanopyControlStream } =
    jest.requireActual<typeof MigrationLaunchRuntimeNode>(
      '@canopy/core-runtime/node',
    );
  const {
    encodeMigrationFrame,
    migrationDaemonRequirement,
    migrationOfferFrame,
    parseMigrationLauncherFrame,
    REMOTE_CONTROL_DEVICE_KEY_SLOT,
  } = jest.requireActual<typeof MigrationLaunchVault>(
    '@canopy/core-runtime/node/vault',
  );
  const { CORE_MIGRATION_INSTRUCTION_DEFINITIONS } = jest.requireActual<
    typeof MigrationLaunchProtocol
  >('@canopy/protocol/canopy-core');

  const token = { pid: 42, pidversion: 7 };
  const expected: MigrationLaunchVault.MigrationDaemonExpectation = {
    teamId: 'ABCDE12345',
    identifier: 'com.example.daemon',
    binding: { kind: 'cdhash', cdhash: 'a'.repeat(40) },
  };
  const auth = { secret: 'a'.repeat(64), dataRootHash: 'b'.repeat(64) };
  const SESSION = 'a'.repeat(32);
  const RESULTS: Record<Answer, Parameters<typeof encodeMigrationFrame>[0]> = {
    exists: { type: 'result', sessionId: SESSION, outcome: 'exists' },
    imported: {
      type: 'result',
      sessionId: SESSION,
      outcome: 'imported',
      receipt: 'r'.repeat(43),
    },
    refused: {
      type: 'result',
      sessionId: SESSION,
      outcome: 'refused',
      reason: 'source-unavailable',
    },
  };

  /** An in-memory socket pair; like SOCK_STREAM, it keeps no write boundaries. */
  function bytePair(): [ByteChannel, ByteChannel] {
    const queues: Uint8Array[][] = [[], []];
    const readers: (() => void)[] = [
      (): void => undefined,
      (): void => undefined,
    ];
    let closed = false;
    const make = (at: number): ByteChannel => ({
      read: (signal): Promise<Uint8Array | null> => {
        signal?.throwIfAborted();
        return new Promise((resolve, reject) => {
          let settled = false;
          const abort = (): void => {
            settled = true;
            readers[at] = (): void => undefined;
            reject(new Error('cancelled', { cause: signal?.reason }));
          };
          signal?.addEventListener('abort', abort, { once: true });
          const deliver = (): void => {
            if (settled || (!queues[at].length && !closed)) return;
            settled = true;
            readers[at] = (): void => undefined;
            signal?.removeEventListener('abort', abort);
            resolve(
              queues[at].length ? Buffer.concat(queues[at].splice(0)) : null,
            );
          };
          readers[at] = deliver;
          setImmediate(deliver);
        });
      },
      write: (bytes, signal): Promise<void> => {
        signal?.throwIfAborted();
        if (closed) throw new Error('closed');
        queues[1 - at].push(Uint8Array.from(bytes));
        setImmediate(() => readers[1 - at]());
        return Promise.resolve();
      },
      close: (): void => {
        if (closed) return;
        closed = true;
        setImmediate(() => {
          readers[0]();
          readers[1]();
        });
      },
    });
    return [make(0), make(1)];
  }

  /**
   * Spawns once per answer on one launch, each spawn over a fresh channel to
   * a daemon that offers the device key slot and answers its import. Returns
   * the frames each spawn sent.
   */
  async function spawnEach(
    deviceKey: DeviceKey,
    answers: readonly Answer[],
  ): Promise<LauncherFrame[][]> {
    const sent: LauncherFrame[][] = [];
    let answer: Answer = 'exists';
    let frames: LauncherFrame[] = [];
    const capture = jest.spyOn(platform, 'peerCaptureFor').mockReturnValue({
      os: 'darwin',
      spawned: { ...token, unreaped: true },
      peer: {
        kind: 'captured',
        token,
        codeToken: token,
        signing: {
          teamId: expected.teamId,
          identifier: expected.identifier,
          buildId: null,
          codeFlags: 0x10000,
          cdhash: 'a'.repeat(40),
        },
        requirement: {
          text: migrationDaemonRequirement(expected),
          satisfied: true,
        },
        staticCheck: 'not-run',
      },
    });
    const runtime = createRuntimeProfileGraph({
      profile: 'core',
      identity: {
        authorityId: 'authority',
        runtimeId: 'runtime',
        hostId: 'host',
      },
      modules: [
        defineRuntimeModule({
          name: 'core.vaultMigration',
          plane: 'core',
          definitions: {
            queries: {},
            instructions: CORE_MIGRATION_INSTRUCTION_DEFINITIONS,
            streams: {},
          },
          handlers: {
            queries: {},
            instructions: {
              'core.vaultMigration.exchange': ({ frame }) => {
                const parsed = parseMigrationLauncherFrame(frame);
                if (!parsed.ok) throw new Error(parsed.reason);
                frames.push(parsed.frame);
                if (parsed.frame.type === 'import') parsed.frame.value.fill(0);
                return Promise.resolve({
                  frames:
                    parsed.frame.type === 'hello'
                      ? [
                          encodeMigrationFrame({ type: 'welcome' }),
                          encodeMigrationFrame(
                            migrationOfferFrame({
                              sessionId: SESSION,
                              slot: REMOTE_CONTROL_DEVICE_KEY_SLOT.id,
                              challenge: 'c'.repeat(43),
                              operation: 'import',
                              purpose: 'migrate',
                              expiresAt: new Date(
                                Date.now() + 60_000,
                              ).toISOString(),
                            }),
                          ),
                        ]
                      : [encodeMigrationFrame(RESULTS[answer])],
                });
              },
            },
            streams: {},
          },
        }),
      ],
      principalFor: () => 'migration-launcher',
      phaseDeadlineMs: 1000,
    });
    await runtime.start();
    let channel: ByteChannel | undefined;
    const child = {
      pid: token.pid,
      exited: new Promise<{ code: number | null; signal: string | null }>(
        () => undefined,
      ),
      commit: jest.fn(),
      terminate: jest.fn((): Promise<void> => Promise.resolve()),
    };
    const launch = createElectronMigrationLaunch({
      enabled: true,
      children: {
        spawn: jest.fn(),
        spawnWithChannel: () => {
          if (!channel) throw new Error('No channel.');
          return Promise.resolve({ child, channel });
        },
      },
      peerIdentity: {
        claimLauncherChannel: jest.fn(),
        captureLauncherEvidence: jest.fn(),
        captureDaemonEvidence: () => ({
          ok: true,
          evidence: { role: 'daemon', ...token },
        }),
      },
      expected,
      deviceKey,
    });
    if (!launch) throw new Error('No launch.');
    try {
      for (const next of answers) {
        answer = next;
        frames = [];
        const [daemon, launcher] = bytePair();
        channel = launcher;
        const framing = migrationFirstFrame(
          daemon,
          'daemon',
          () => true,
          AbortSignal.timeout(2000),
        );
        const serving = Promise.resolve(
          serveCanopyControlStream({
            stream: {
              signal: new AbortController().signal,
              read: async (options) => (await framing).read(options?.signal),
              write: (bytes) => daemon.write(bytes),
              close: (): Promise<void> => {
                daemon.close();
                return Promise.resolve();
              },
            },
            auth,
            dispatcher: runtime.dispatcher,
            operations: runtime.operations,
            caller: {
              principalId: 'migration-launcher',
              clientInstanceId: 'launcher',
              authorityId: 'authority',
              interfaceKind: 'daemon',
              grants: ['core.runtime.read', 'core.vaultMigration.import'],
            },
            obligations: createCanopyObligationRegistry(),
            buildVersion: '1',
          }),
        );
        const stop = new AbortController();
        const launched = await launch.spawn(
          {
            executable: '/test/daemon',
            args: ['--migration-channel'],
            environment: {},
          },
          auth,
          stop.signal,
        );
        launched.commit(stop.signal);
        stop.abort();
        daemon.close();
        await (await serving).close();
        sent.push(frames);
      }
      return sent;
    } finally {
      await runtime.shutdown('test');
      capture.mockRestore();
    }
  }
  const savedKey = (): jest.Mock<Promise<Uint8Array | null>> =>
    jest.fn(() => Promise.resolve<Uint8Array | null>(Buffer.from('saved-key')));
  const types = (frames: LauncherFrame[] = []): string[] =>
    frames.map((frame) => frame.type);

  it.each(['exists', 'imported'] as const)(
    'reads the key once, and after an %s answer a re-spawn sends nothing',
    async (first) => {
      const read = savedKey();
      const [one, two] = await spawnEach({ read }, [first, 'exists']);
      expect(types(one)).toEqual(['hello', 'import']);
      expect(types(two)).toEqual([]);
      expect(read).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps the key after a refused import, so a re-spawn sends it again', async () => {
    const read = savedKey();
    const [one, two] = await spawnEach({ read }, ['refused', 'exists']);
    expect(types(one)).toEqual(['hello', 'import']);
    expect(types(two)).toEqual(['hello', 'import']);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('zeroes every byte of the handed key buffer after the import', async () => {
    const handed = Buffer.from('saved-key');
    await spawnEach({ read: () => Promise.resolve(handed) }, ['imported']);
    expect([...handed].every((byte) => byte === 0)).toBe(true);
  });

  /** Composes the real host over a spied launch and key source; `forceOn` stands in for the switch. */
  async function composeHost(
    migration: HostMigration,
    forceOn = false,
  ): Promise<{ launch: jest.Mock; mint: jest.Mock }> {
    const launch = jest.fn(createElectronMigrationLaunch);
    const mint = jest.fn();
    jest.doMock('../migration-channel', () => ({
      ...jest.requireActual<object>('../migration-channel'),
      ...(forceOn && {
        ELECTRON_MIGRATION_ROLE: { enabled: true, reason: 'test' },
      }),
      createElectronMigrationLaunch: launch,
    }));
    jest.doMock('../../remote-control/remote-access-store', () => ({
      ...jest.requireActual<object>('../../remote-control/remote-access-store'),
      createMigrationDeviceKeySource: mint,
    }));
    const dataRoot = mkdtempSync(join(tmpdir(), 'can-9055-launch-'));
    try {
      await jest.isolateModulesAsync(async () => {
        const host = await import('../electron-daemon-host');
        await host.createElectronDaemonHost({
          dataRoot,
          executable: '/usr/bin/false',
          ...(migration && { migration }),
        });
      });
    } finally {
      jest.dontMock('../migration-channel');
      jest.dontMock('../../remote-control/remote-access-store');
      rmSync(dataRoot, { recursive: true, force: true });
    }
    return { launch, mint };
  }

  it('composes no launch and reads no key with the shipped role, even given facts', async () => {
    expect(ELECTRON_MIGRATION_ROLE.enabled).toBe(false);
    const { launch, mint } = await composeHost({
      peerIdentity: {
        claimLauncherChannel: jest.fn(),
        captureLauncherEvidence: jest.fn(),
        captureDaemonEvidence: jest.fn(),
      },
      expected,
    });
    expect(launch.mock.calls).toEqual([[{ enabled: false }]]);
    expect(mint).not.toHaveBeenCalled();
  });

  it('composes no launch and reads no key without facts, even with the role on', async () => {
    const { launch, mint } = await composeHost(undefined, true);
    expect(launch.mock.calls).toEqual([[{ enabled: false }]]);
    expect(mint).not.toHaveBeenCalled();
  });
});
