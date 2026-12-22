import type * as CoreStorage from '@canopy/core-runtime/storage';
import type * as LegacyPipelineDefinitionStorage from '@canopy/execution-engine/node/pipelines/__tests__/pipeline-definitions-legacy-storage';
import type * as InProcessCollectionStore from '../../collections/__tests__/in-process-collection-store';
import type * as CollectionStoreModule from '../../collections/collection-store';
import type * as CollectionStorePaths from '../../lib/paths';
import { EventEmitter } from 'node:events';
import { Duplex } from 'node:stream';
import { registerDaemonProcessPidsRouteSuite } from './daemon-process-pids-route-suite';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync as mkdtempSyncOp,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type * as AgentDefsRoute from '../daemon-agent-definitions-route';
import type * as AgentSharingHost from '../daemon-agent-sharing-host';
import type * as ShareablePluginResolution from '../../plugins/shareable-plugin-resolution';
import type { MarketplaceInfo } from '@canopy/execution-engine/types/plugins';
import type { AgentSharingDaemonClient } from '../daemon-agent-sharing-route';
import type * as AgentDefsStore from '@canopy/core-runtime/node/agent/definitions';
import type * as AgentDefsCoreClient from '@canopy/core-client';
import type * as AgentDefsProtocol from '@canopy/protocol/canopy-core';
import type * as AgentDefsNodeFs from 'node:fs/promises';
import type * as AgentDefsNodeOs from 'node:os';
import type * as AgentDefsNormalizer from '@canopy/execution-engine/lib/plugin-selections-normalization';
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
import type * as HookSourceChildProcess from 'node:child_process';
import type * as HookSourceHookResolver from '../../lib/hook-resolver';
import {
  createCanopyClient,
  CanopyClientError,
  type CanopyClientStreamHandle,
} from '@canopy/core-client';
import { connectCanopyClient } from '@canopy/core-client/node';
import { createAgentDefinitionsStore } from '@canopy/core-runtime/node/agent/definitions';
import {
  CanopyOperationError,
  createCanopyDispatcher,
  type CanopyDispatcher,
  type CanopyHandlerContext,
  type CanopyStreamSink,
} from '@canopy/core-runtime';
import type { CorePipelineDefinitionHost } from '@canopy/core-runtime/node/pipeline';
import {
  RemoteOperationService,
  type OperationLedgerTransport,
} from '@canopy/core-runtime/node/operations';
import type * as OperationsNodeModule from '@canopy/core-runtime/node/operations';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  createInMemoryFramedPair,
  createCanopyDesktopPeerProof,
  createCanopyOwnerProof,
} from '@canopy/core-transport';
import { pipelineDefinitionReplaysPath } from '@canopy/core-runtime/node/pipeline';
import { resetResolvedCanopyDataDirCache } from '@canopy/execution-engine/canopy-paths';
import {
  GOLDEN_BUNDLED_PIPELINE_ID,
  GOLDEN_INVALID_PIPELINE_YAML,
} from '@canopy/execution-engine/node/pipelines/__tests__/golden-fixtures';
import * as store from '@canopy/execution-engine/pipelines/store';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import {
  OPERATION_ERROR_CODES,
  OPERATION_GRANTS,
  OPERATION_QUERY_DEFINITIONS,
  OPERATION_STREAM_DEFINITIONS,
  PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
  PIPELINE_DEFINITION_QUERY_DEFINITIONS,
  PIPELINE_GRANTS,
  type CanopyCallerDescriptor,
  type CanopySchemaOutput,
  type CoreAgentDefinitionsEventsItem,
  type CoreOperationEventsEndSchema,
  type CoreOperationEventsItem,
  type CoreOperationEventsParams,
  type CoreOperationGetParams,
  type CoreOperationGetResult,
  type OperationRecord,
  type PipelineDefinitionDeleteParams,
} from '@canopy/protocol/canopy-core';
import type { Pipeline } from '@canopy/execution-engine/types/pipeline';
import type { DOMWindow } from 'jsdom';
import {
  startCanopyDaemon,
  type RunningCanopyDaemon,
} from '../../../../../core-daemon/src/daemon';
import {
  createDaemonOperationReadRoute,
  type DaemonOperationReadClient,
} from '../../lib/daemon-operation-read-route';
import type * as OperationCancelRouteModule from '../../lib/daemon-operation-cancel-route';
import type * as DaemonPipelineOwnerModule from '../../pipelines/daemon-pipeline-owner';
import type * as RelayAllowlistModule from '../renderer-relay/interface-allowlist.generated';
import { ELECTRON_DAEMON_OWNER_DEFINITIONS } from '../electron-daemon-owner';
import { markUnreachable } from '../electron-daemon-connection';
import type * as DaemonAccessModule from '../electron-daemon-access';
import type * as DaemonHealthModule from '../electron-daemon-health';
import {
  DEFINITIONS_DAEMON_OWNED,
  storeDefinitionSources,
} from '../../../../../core-daemon/src/__tests__/pipeline-definition-fixtures';
import {
  createPipelineGoldenWorld,
  GOLDEN_WORKSPACE_ID,
  GOLDEN_WORKTREE_ID,
  keepPipelineStartsInProcess,
  type GoldenWorld,
} from '../../__tests__/pipeline-golden/world';
import { getPipelineDefinitionReplaysFilePath } from '../../lib/paths';
import {
  readPipelineLocalMetadata,
  recordUserPipelineOwner,
} from '../../pipelines/pipeline-local-metadata-store';
import * as resourceLanes from '../../pipelines/resource-lanes';
import {
  createCorePipelineDefinitionAdapter,
  desktopPipelineDefinitionHost,
} from '../core-pipeline-definition-adapter';
import { createDaemonPipelineDefinitionRoute } from '../daemon-pipeline-definition-route';
import type {
  ElectronDaemonConnectionService,
  ElectronDaemonSession,
} from '../electron-daemon-connection';
import {
  ELECTRON_DAEMON_DEFINITIONS,
  type ElectronDaemonClient,
} from '../electron-daemon-host';

/*
 * CAN-5092 S1b, flipped by CAN-7524: the Electron route to the daemon's
 * workflow definitions. Under the compiled rows a production daemon serves
 * it, and Electron main's adapter reads and writes only through it, so
 * nothing in process writes a definition. Under the pre-flip rows, pinned,
 * a production daemon refuses locally, and a daemon switched on by the
 * trusted seam, over the same seeded store and replay receipts, answers as
 * Electron main's in-process adapter did for the bundled and user
 * definitions with resource contexts off. What the daemon does not serve
 * yet is pinned as a gap.
 */

jest.setTimeout(120_000);

const posix = process.platform === 'win32' ? describe.skip : describe;
// Main's pipeline-definition queries: the owner's metadata read is the
// daemon's alone, so main neither declares nor serves it (CAN-9910 O3a).
const {
  'core.pipeline.definition.metadata.read': daemonOnlyMetadataRead,
  ...MAIN_PIPELINE_DEFINITION_QUERIES
} = PIPELINE_DEFINITION_QUERY_DEFINITIONS;
void daemonOnlyMetadataRead;
const CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'definition-route',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: [PIPELINE_GRANTS.read, PIPELINE_GRANTS.write],
};

/**
 * CAN-10176: Jest's global proxy keeps every value defined on the test global
 * until this file ends (testEnvironmentOptions.globalsCleanup). A JSDOM window
 * set there as a value would keep its test's stubs, errors and module
 * registry alive for the rest of this long file. Getters over a local slot
 * register nothing, and the returned restore empties the slot and puts back
 * what was there before.
 */
function installDomGlobals(window: DOMWindow): () => void {
  const slot: { window?: DOMWindow } = { window };
  const previous = (['window', 'document'] as const).map(
    (name) =>
      [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    get: () => slot.window,
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    get: () => slot.window?.document,
  });
  return () => {
    slot.window = undefined;
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  };
}

/**
 * CAN-10176: Jest keeps a `jest.doMock` factory until this file ends. Built
 * here, the factory closes over the catalog alone; written inline in a test
 * it would share that test's scope and keep its isolated host's module
 * registry alive for the rest of the file.
 */
function shareablePluginCatalogMock(
  marketplace: MarketplaceInfo,
): () => typeof ShareablePluginResolution {
  return () => ({
    ...jest.requireActual<typeof ShareablePluginResolution>(
      '../../plugins/shareable-plugin-resolution',
    ),
    loadShareablePluginCatalog: (): ReturnType<
      typeof ShareablePluginResolution.loadShareablePluginCatalog
    > => Promise.resolve({ skills: [], marketplaces: [marketplace] }),
  });
}

/**
 * CAN-10176: Jest keeps every test function, and with it its describe's
 * scope, until this file ends. A describe that loads an isolated module
 * registry assigns this to the variables holding that registry's modules
 * once its tests are done, so the registry can be collected instead of piling
 * up across this long file. Nothing reads them after that.
 */
const RELEASED: never = undefined as never;

/**
 * CAN-10176: the composer plugin picker test's module mocks, built outside
 * the test for the reason given at shareablePluginCatalogMock.
 */
function composerMenuMock(): object {
  return jest.requireActual<object>(
    '@canopy/ui-app/code/composer/ComposerMenu',
  );
}
function composerPresentationMock(
  createElement: typeof ArchiveReact.createElement,
): () => object {
  return () => ({
    ComposerPlusMenuPresentation: ({
      isOpen,
      setIsOpen,
      rows,
    }: {
      isOpen: boolean;
      setIsOpen: (open: boolean) => void;
      rows: { label: string }[];
    }): React.ReactElement =>
      createElement(
        'button',
        { onClick: () => setIsOpen(!isOpen) },
        isOpen ? rows.map((row) => row.label) : null,
      ),
  });
}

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

beforeEach(keepPipelineStartsInProcess);

beforeAll(async () => {
  // Rebuilding the protocol schemas in each isolated host exhausts the heap.
  // Share both real entry points across isolates and jest.resetModules().
  // Treat their exports as read-only. Host modules and mocks stay isolated.
  const protocol = jest.requireActual<object>('@canopy/protocol/canopy-core');
  const protocolCore = jest.requireActual<object>(
    '@canopy/protocol/canopy-core/core',
  );
  jest.doMock('@canopy/protocol/canopy-core', () => protocol);
  jest.doMock('@canopy/protocol/canopy-core/core', () => protocolCore);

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
// CAN-9911 T02: the collection store is the core daemon's; without a daemon
// socket here, its exports run the daemon's own store in process.
jest.mock('../../collections/collection-store', () =>
  jest
    .requireActual<
      typeof InProcessCollectionStore
    >('../../collections/__tests__/in-process-collection-store')
    .inProcessCollectionStoreModule(() =>
      jest
        .requireActual<typeof CollectionStorePaths>('../../lib/paths')
        .getDataDir(),
    ),
);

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
  type CoreInitiatedWorkSourceListParams =
    HookSourceProtocol.CoreInitiatedWorkSourceListParams;
  type CoreInitiatedWorkSourceListResult =
    HookSourceProtocol.CoreInitiatedWorkSourceListResult;
  type HookSourceDispatcher = HookSourceHookSourceDispatch.HookSourceDispatcher;

  const {
    mkdirSync,
    mkdtempSync,
    readdirSync,
    realpathSync,
    renameSync,
    statSync,
    symlinkSync,
  } = jest.requireActual<typeof HookSourceNodeFs>('node:fs');
  const { tmpdir } = jest.requireActual<typeof HookSourceNodeOs>('node:os');
  const { CoreInitiatedWorkSourceListResultSchema } = jest.requireActual<
    typeof HookSourceProtocol
  >('@canopy/protocol/canopy-core');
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

  type Outcome<T = CoreInitiatedWorkSourceGetResult> =
    | { readonly ok: T }
    | { readonly error: { message: string; payload?: unknown } };

  async function outcome<T = CoreInitiatedWorkSourceGetResult>(
    read: () => Promise<T>,
  ): Promise<Outcome<T>> {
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

  function daemonListHandler(): (
    params: CoreInitiatedWorkSourceListParams,
  ) => Promise<CoreInitiatedWorkSourceListResult> {
    const list = createCoreInitiatedWorkSourceReadModule(
      createDaemonHookSourceHost({
        dataRoot: getCanopyDataDir(),
        canopyJson,
        normalizer: desktopWorkspaceConfigNormalizer,
      }),
    ).handlers.queries['core.initiatedWork.source.list'];
    if (!list) throw new Error('the daemon module serves no list');
    return async (params) =>
      CoreInitiatedWorkSourceListResultSchema.parse(
        await list(params, context),
      );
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

  // CAN-9910: an untyped daemon failure is redacted to the fixed `internal`
  // refusal before it leaves the module, so no host path crosses the wire;
  // main's own read keeps its message for the in-process fallback.
  const redactedInternal = {
    error: {
      message: 'The operation failed.',
      payload: {
        kind: 'internal',
        message: 'The operation failed.',
        retry: { kind: 'never' },
      },
    },
  };

  it("P8 an unknown repository refuses with main's message in process and redacted on the daemon", async () => {
    const { desktop, daemon } = await both({
      kind: 'workspace-repo',
      workspaceId: 'hooks-multi',
      repoId: 'gone',
    });
    expect(desktop).toEqual({
      error: { message: 'Repo gone not found in project hooks-multi' },
    });
    expect(daemon).toEqual(redactedInternal);
  });

  it("P9 an invalid repository canopy.json refuses with main's message in process and redacted on the daemon", async () => {
    writeFileSync(
      join(source, 'api', 'canopy.json'),
      '{"version": 1, "hooks": 7}',
    );
    const { desktop, daemon } = await both({
      kind: 'workspace-repo',
      workspaceId: 'hooks-multi',
      repoId: 'api',
    });
    expect('error' in desktop).toBe(true);
    expect(daemon).toEqual(redactedInternal);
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
    const list = daemonListHandler();
    await get({ kind: 'project', workspaceId: 'hooks-project' });
    await get({ kind: 'workspace-root', workspaceId: 'hooks-multi' });
    await get({
      kind: 'workspace-repo',
      workspaceId: 'hooks-multi',
      repoId: 'api',
    });
    await list({
      sourceKind: 'hook',
      target: { kind: 'project', workspaceId: 'hooks-project' },
    });
    await list({
      sourceKind: 'hook',
      target: { kind: 'workspace-root', workspaceId: 'hooks-multi' },
    });
    await list({
      sourceKind: 'hook',
      target: {
        kind: 'workspace-repo',
        workspaceId: 'hooks-multi',
        repoId: 'api',
      },
    });
    expect(snapshot(getCanopyDataDir())).toEqual(before);
  });

  it('P13 core.initiatedWork.source.list matches Electron main across project, workspace-root, workspace-repo, and invalid target', async () => {
    const desktopList = createCoreInitiatedWorkSourceHandlers(
      desktopHookSourceHost,
    ).queries['core.initiatedWork.source.list'];
    const daemonList = daemonListHandler();
    const targets: CoreHookSourceTarget[] = [
      { kind: 'project', workspaceId: 'hooks-project' },
      { kind: 'workspace-root', workspaceId: 'hooks-multi' },
      { kind: 'workspace-repo', workspaceId: 'hooks-multi', repoId: 'api' },
    ];
    for (const target of targets) {
      const desktop = await desktopList(
        { sourceKind: 'hook', target },
        context,
      );
      const daemon = await daemonList({ sourceKind: 'hook', target });
      expect(daemon).toEqual(desktop);
    }

    const desktopBad = await outcome(async () =>
      desktopList(
        {
          sourceKind: 'hook',
          target: { kind: 'project', workspaceId: '../escape' },
        },
        context,
      ),
    );
    const daemonBad = await outcome(() =>
      daemonList({
        sourceKind: 'hook',
        target: { kind: 'project', workspaceId: '../escape' },
      }),
    );
    expect(daemonBad).toEqual(desktopBad);
    expect(daemonBad).toMatchObject({
      error: {
        payload: {
          kind: 'invalid_argument',
          code: 'core.initiatedWork.source.invalidTarget',
        },
      },
    });
  });

  it('P14 core.initiatedWork.source.list refuses with bindingPending for an unbound organization workspace, writes nothing, and returns bound hooks after main binds', async () => {
    replaceFile(join(source, 'canopy.json'), {
      version: 1,
      hooks: {
        [TRIGGER]: [{ type: 'chat', prompt: 'Review PR' }],
      },
    });
    replaceFile(join(getWorkspaceDir('hooks-org-unbound'), 'workspace.json'), {
      version: 1,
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
    });
    const before = snapshot(getCanopyDataDir());
    const daemonList = daemonListHandler();
    await expect(
      daemonList({
        sourceKind: 'hook',
        target: { kind: 'project', workspaceId: 'hooks-org-unbound' },
        bindOrganizationHooks: true,
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        code: 'core.initiatedWork.source.bindingPending',
        retry: { kind: 'same_request' },
      },
    });
    expect(snapshot(getCanopyDataDir())).toEqual(before);

    // After main binds the organization source hook overlay into workspace.json,
    // re-reading on the daemon with bindOrganizationHooks: true succeeds and
    // returns the bound executionContext.
    replaceFile(join(getWorkspaceDir('hooks-org-unbound'), 'workspace.json'), {
      version: 1,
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
      hooks: {
        [TRIGGER]: [
          {
            type: 'chat',
            prompt: 'Review PR',
            executionContext: `org:${ORGANIZATION}`,
            localExecutionContextOverlay: true,
          },
        ],
      },
    });
    const desktopList = createCoreInitiatedWorkSourceHandlers(
      desktopHookSourceHost,
    ).queries['core.initiatedWork.source.list'];
    const target: CoreHookSourceTarget = {
      kind: 'project',
      workspaceId: 'hooks-org-unbound',
    };
    const fromDaemon = await daemonList({
      sourceKind: 'hook',
      target,
      bindOrganizationHooks: true,
    });
    const fromDesktop = await desktopList(
      { sourceKind: 'hook', target },
      context,
    );
    expect(fromDaemon).toEqual(fromDesktop);
    expect(fromDaemon).toEqual({
      sources: [
        {
          sourceKind: 'hook',
          triggerName: TRIGGER,
          origin: 'repo-canopy',
          actions: [
            {
              type: 'chat',
              prompt: 'Review PR',
              executionContext: `org:${ORGANIZATION}`,
            },
          ],
        },
      ],
    });
  });

  it.each<[string, 'root' | 'repo']>([
    [
      'a linked project-root canopy.json beside a malformed repository one',
      'root',
    ],
    [
      'a linked repository canopy.json beside a malformed project-root one',
      'repo',
    ],
  ])(
    'P15 main refuses %s as unsafeConfig in process, whichever read settles first (CAN-9910)',
    async (_label, linked) => {
      const worktree = getWorkspaceWorktreeDir('hooks-multi', 'wt-unsafe');
      const rootFile = join(worktree, 'canopy.json');
      const repoFile = join(worktree, 'repos', 'api', 'canopy.json');
      const outside = join(source, 'outside-canopy.json');
      replaceFile(outside, {
        version: 1,
        hooks: { [TRIGGER]: [command('echo outside')] },
      });
      const [linkPath, malformedPath] =
        linked === 'root' ? [rootFile, repoFile] : [repoFile, rootFile];
      mkdirSync(join(linkPath, '..'), { recursive: true });
      mkdirSync(join(malformedPath, '..'), { recursive: true });
      symlinkSync(outside, linkPath);
      writeFileSync(malformedPath, '{not valid json');
      const target: CoreHookSourceTarget = {
        kind: 'workspace-repo',
        workspaceId: 'hooks-multi',
        repoId: 'api',
        worktreeId: 'wt-unsafe',
      };
      const handlers = createCoreInitiatedWorkSourceHandlers(
        desktopHookSourceHost,
      ).queries;
      const unsafe = {
        payload: {
          kind: 'failed_precondition',
          code: 'core.initiatedWork.source.unsafeConfig',
          retry: { kind: 'never' },
        },
      };
      await expect(
        handlers['core.initiatedWork.source.list'](
          { sourceKind: 'hook', target },
          context,
        ),
      ).rejects.toMatchObject(unsafe);
      await expect(
        handlers['core.initiatedWork.source.get'](
          { sourceKind: 'hook', target, triggerName: TRIGGER },
          context,
        ),
      ).rejects.toMatchObject(unsafe);
    },
  );

  // A FIFO never settles a blocking read until a writer opens it: the legacy
  // reader must answer with the repository's failure without waiting on it.
  (process.platform === 'win32' ? it.skip : it)(
    'P16 the legacy hook path answers the first failed canopy.json read without waiting on its sibling (CAN-9910)',
    async () => {
      const { execFileSync } =
        jest.requireActual<typeof HookSourceChildProcess>('node:child_process');
      const { promises: fsPromises } =
        jest.requireActual<typeof HookSourceNodeFs>('node:fs');
      const { readWorkspaceRepoHookLayers } = jest.requireActual<
        typeof HookSourceHookResolver
      >('../../lib/hook-resolver');
      const worktree = getWorkspaceWorktreeDir('hooks-multi', 'wt-fifo');
      const rootFile = join(worktree, 'canopy.json');
      const repoPath = join(worktree, 'repos', 'api');
      mkdirSync(repoPath, { recursive: true });
      writeFileSync(join(repoPath, 'canopy.json'), '{not valid json');
      execFileSync('mkfifo', [rootFile]);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const outcome = await Promise.race([
          readWorkspaceRepoHookLayers('hooks-multi', 'api', {
            workspaceRootPath: worktree,
            repoPath,
          }).then(
            () => 'resolved',
            (error: unknown) =>
              error instanceof Error ? error.name : 'rejected',
          ),
          new Promise<string>((resolve) => {
            timer = setTimeout(() => resolve('waited on sibling'), 2_000);
          }),
        ]);
        expect(outcome).toBe('InvalidCanopyJsonError');
      } finally {
        clearTimeout(timer);
        // Release the blocked FIFO read so no thread stays parked on it.
        await fsPromises.writeFile(rootFile, '{}');
      }
    },
  );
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

/**
 * Electron main's host with a service of its own, built under the rows the
 * case selected: main builds its shared service once per process.
 */
function uncachedHost(): CorePipelineDefinitionHost {
  return {
    ...desktopPipelineDefinitionHost,
    load: async () =>
      (
        await import('../../pipelines/core-pipeline-definition-sources')
      ).createDesktopPipelineDefinitionService(),
  };
}

function electron(
  host: CorePipelineDefinitionHost = desktopPipelineDefinitionHost,
): CanopyDispatcher<
  typeof MAIN_PIPELINE_DEFINITION_QUERIES,
  typeof PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
  Record<never, never>
> {
  const adapter = createCorePipelineDefinitionAdapter(host);
  return createCanopyDispatcher({
    profile: 'core',
    definitions: {
      queries: MAIN_PIPELINE_DEFINITION_QUERIES,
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
  /**
   * A write, which only the daemon makes since CAN-7524: Electron main's
   * pre-flip adapter can no longer write, so the daemon's answer is held to
   * this instead.
   */
  readonly writes?: object;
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
  afterAll(() => {
    paths = RELEASED;
    archives = RELEASED;
    retention = RELEASED;
    adapter = RELEASED;
  });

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
    // Release the case's module registry so it is not kept to the file's end.
    paths = undefined as never;
    archives = undefined as never;
    retention = undefined as never;
    adapter = undefined as never;
    daemonModule = undefined as never;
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

  it('publishes the locked manifest after a temporary sharing refusal', async () => {
    await archive('busy', {});
    const fs =
      jest.requireActual<typeof ArchiveListPromises>('node:fs/promises');
    const rename = jest
      .spyOn(fs, 'rename')
      .mockRejectedValueOnce(
        Object.assign(new Error('sharing'), { code: 'EBUSY' }),
      );
    try {
      await archives.commitArchivedContainer(
        manifest('busy', { lockedAt: new Date().toISOString() }),
      );
      expect(rename).toHaveBeenCalledTimes(2);
      expect(
        (await archives.readArchivedContainerManifest(PROJECT, 'busy'))
          .lockedAt,
      ).toBeDefined();
    } finally {
      rename.mockRestore();
    }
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
  // CAN-7524 names the daemon the only writer of pipeline_definitions. This
  // suite pins Electron main's pre-flip in-process adapter as the baseline the
  // daemon answers as, so its rows stay pre-flip unless a case asks for the
  // compiled ones. The rows are read where they are used, so a case can switch.
  const coreStorage = jest.requireActual<typeof CoreStorage>(
    '@canopy/core-runtime/storage',
  );
  const compiledRows = coreStorage.STORAGE_OWNERSHIP;
  const preFlipRows = jest
    .requireActual<
      typeof LegacyPipelineDefinitionStorage
    >('@canopy/execution-engine/node/pipelines/__tests__/pipeline-definitions-legacy-storage')
    .legacyPipelineDefinitionRows(compiledRows);
  let rows: jest.SpyInstance;
  beforeEach(() => {
    rows = jest
      .spyOn(coreStorage, 'STORAGE_OWNERSHIP', 'get')
      .mockReturnValue(preFlipRows as unknown as typeof compiledRows);
  });
  afterEach(() => {
    rows.mockRestore();
  });

  /** Switches the suite's rows to the compiled ones, or back to the pre-flip ones. */
  function useCompiledRows(on: boolean): void {
    rows.mockReturnValue(on ? compiledRows : preFlipRows);
  }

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

  it("refuses locally on a production daemon under the pre-flip rows and never uses Electron main's store", async () => {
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

  it("serves on a production daemon under the compiled rows, and Electron main's adapter and store write nothing in process (CAN-7524)", async () => {
    reseed();
    useCompiledRows(true);
    const before = store.listStoredPipelines();
    // In process, the store refuses the write: the daemon is the writer.
    const written = store.writeStoredPipeline(
      {
        name: 'In process',
        description: '',
        icon: '',
        content: userPipeline('In process'),
      },
      { createId: 'in-process' },
    );
    expect(written).toMatchObject({ ok: false });
    expect(written.ok ? '' : written.message).toContain(
      'saved by the background service',
    );
    // Electron main's adapter reads over the daemon route, which refuses
    // while no session is open, and builds no store writer, so a write
    // that reaches it is refused rather than written in process.
    const main = electron(uncachedHost());
    await expect(
      main.query(
        'core.pipeline.definition.list',
        { sources: ['user'] },
        { caller: CALLER },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.pipeline.targetUnavailable',
        message: 'No daemon session is open.',
      },
    });
    await expect(
      main.instruction(
        'core.pipeline.definition.delete',
        {
          definitionId: world.userPipelineId,
          expectedRevision: null,
          _meta: { idempotencyKey: 'in-process' },
        },
        { caller: CALLER, metadata: { idempotencyKey: 'in-process' } },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.pipeline.sourceUnavailable',
      },
    });
    expect(store.listStoredPipelines()).toEqual(before);
    expect(receipts()).toEqual([SEEDED_RECEIPT]);
    // A production daemon serves the route over the same data root.
    const route = createDaemonPipelineDefinitionRoute({
      client: () => client ?? null,
    });
    await startDaemon(false);
    const listed = await route.list({ sources: ['user'] });
    expect(listed.items.map((item) => item.definitionId)).toContain(
      world.userPipelineId,
    );
    await expect(
      route.get({ definitionId: world.userPipelineId }),
    ).resolves.toMatchObject({
      definition: { definitionId: world.userPipelineId, source: 'user' },
    });
  });

  it("shares a stored workflow and clears its link by remote id through the daemon, where Electron main's store refuses (CAN-7524)", async () => {
    reseed();
    useCompiledRows(true);
    const remote = {
      remoteId: 'share-remote',
      contentHash: 'share-hash',
      shareScope: 'private' as const,
      sharedAt: '2026-12-03T10:00:00.000Z',
    };
    const linked = (): unknown =>
      store
        .listStoredPipelines()
        .data?.find((info) => info.id === world.userPipelineId)?.remote;
    // In process, main's share-link write is refused: the daemon is the
    // only writer, so sharing goes through the route.
    const direct = ((): { success: boolean; error?: string } => {
      try {
        return store.writeStoredPipelineRemoteMetadata(
          world.userPipelineId,
          remote,
        );
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    })();
    expect(direct.success).toBe(false);
    expect(direct.error ?? '').toContain('saved by the background service');
    expect(linked()).toBeUndefined();
    const route = createDaemonPipelineDefinitionRoute({
      client: () => client ?? null,
    });
    await startDaemon(false);
    // Read at run time, so a route without the method fails this case
    // rather than the build.
    const call =
      (name: 'remoteSet' | 'remoteClear') =>
      (...args: unknown[]): Promise<unknown> => {
        const method: unknown = Reflect.get(route, name);
        if (typeof method !== 'function')
          return Promise.reject(new Error(`The daemon route has no ${name}.`));
        return Promise.resolve(Reflect.apply(method, route, args));
      };
    await expect(
      call('remoteSet')(
        {
          scope: {},
          source: 'user',
          definitionId: world.userPipelineId,
          remote,
          _meta: { idempotencyKey: 'share-set' },
        },
        { metadata: { idempotencyKey: 'share-set' } },
      ),
    ).resolves.toMatchObject({
      definition: { definitionId: world.userPipelineId },
    });
    expect(linked()).toEqual(remote);
    // Deleting the share clears every stored link to it.
    await expect(
      call('remoteClear')(
        {
          scope: {},
          source: 'user',
          remoteId: remote.remoteId,
          _meta: { idempotencyKey: 'share-clear' },
        },
        { metadata: { idempotencyKey: 'share-clear' } },
      ),
    ).resolves.toEqual({ cleared: 1 });
    expect(linked()).toBeUndefined();
  });

  it("reads as Electron main's pre-flip adapter did for the bundled and user definitions, and writes as the only writer", async () => {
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
        writes: {
          definition: {
            definitionId: '<minted>',
            source: 'user',
            name: 'Created',
            description: 'Created by a host',
          },
        },
        run: async () => {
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
          const result = await route.upsert(params, {
            metadata: { idempotencyKey: 'create' },
          });
          return { result, minted: [result.definition.definitionId] };
        },
      },
      {
        name: 'upsert existing',
        writes: {
          definition: {
            definitionId: world.userPipelineId,
            source: 'user',
            name: 'Edited',
          },
        },
        run: async () => {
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
            result: await route.upsert(params, {
              metadata: { idempotencyKey: 'edit' },
            }),
          };
        },
      },
      {
        name: 'delete',
        writes: { definitionId: world.userPipelineId, deleted: true },
        run: async () => {
          const params = {
            definitionId: world.userPipelineId,
            expectedRevision: null,
            _meta: { idempotencyKey: 'delete' },
          };
          return {
            result: await route.delete(params, {
              metadata: { idempotencyKey: 'delete' },
            }),
          };
        },
      },
      ...[GOLDEN_BUNDLED_PIPELINE_ID, 'user'].map(
        (which): Case => ({
          name: `duplicate ${which}`,
          writes: {
            definition: {
              definitionId: '<minted>',
              source: 'user',
              name: 'Copied',
            },
          },
          run: async () => {
            const definitionId =
              which === 'user' ? world.userPipelineId : which;
            const params = {
              sourceDefinitionId: definitionId,
              scope: {},
              name: 'Copied',
              _meta: { idempotencyKey: `copy-${which}` },
            };
            const result = await route.duplicate(params, {
              metadata: { idempotencyKey: `copy-${which}` },
            });
            return { result, minted: [result.definition.definitionId] };
          },
        }),
      ),
    ];
    const outcomes: Record<string, unknown[]> = {};
    for (const host of ['electron', 'daemon'] as const) {
      for (const test of cases) {
        if (test.writes && host === 'electron') continue;
        reseed();
        if (host === 'daemon') await startDaemon(true);
        const { result, minted } = await test.run(host);
        (outcomes[test.name] ??= []).push(normalize(result, minted));
        if (test.writes) {
          // The daemon keeps the receipts it found and adds its own.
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
      if (test.writes) {
        expect(outcomes[test.name]).toHaveLength(1);
        expect({ [test.name]: outcomes[test.name]?.[0] }).toMatchObject({
          [test.name]: test.writes,
        });
        continue;
      }
      expect(outcomes[test.name]).toHaveLength(2);
      const [fromElectron, fromDaemon] = outcomes[test.name] ?? [];
      expect(fromElectron).toBeTruthy();
      expect({ [test.name]: fromDaemon }).toEqual({
        [test.name]: fromElectron,
      });
    }
  });

  it('pins what the daemon does not serve yet, against the pre-flip adapter', async () => {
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
    // Project sources stay with Electron main. Shared and (CAN-9910)
    // curated ones go through the daemon's own Cloud account once CAN-6997
    // selects custody, so Electron main no longer reads them from the Cloud.
    expect(new Set(fromElectron.items.map((item) => item.source))).toEqual(
      new Set(['bundled', 'user', 'project']),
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
    // Delete effects stay with Electron main, as the owner: with no owner
    // subscribed, the daemon's delete leaves the definition's local
    // metadata. Main's pre-flip in-process delete, which removed it, can no
    // longer write (CAN-7524); the owner's delete effect does it now.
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
    // Electron's path helper names the receipts file the daemon's does.
    expect(getPipelineDefinitionReplaysFilePath()).toBe(
      pipelineDefinitionReplaysPath(world.dataDir),
    );
  });
});

import type * as C7524IROutcomeModule from '@canopy/core-client/outcome';
import type * as C7524IRStoreModule from '@canopy/execution-engine/pipelines/store';
import type * as C7524IRDispatchModule from '../pipeline-definition-dispatch';
import type * as C7524WPStoreModule from '@canopy/execution-engine/pipelines/store';
import type * as C7524WPDispatchModule from '../pipeline-definition-dispatch';
import type * as C7524WPAdapterModule from '../core-pipeline-definition-adapter';
import type * as C7524WPRoutedImportModule from '../../pipelines/installed-definition-writes';
import type * as C7524WPSourcesModule from '../../pipelines/core-pipeline-definition-sources';
import type * as C7524CoreClient from '@canopy/core-client';
import type * as C7524ProtocolCanopyCore from '@canopy/protocol/canopy-core';
import type * as C7524PipelineDefinitionDispatch from '../pipeline-definition-dispatch';
import type * as C7524PipelinesRoutedRemoteImport from '../../pipelines/installed-definition-writes';
import type * as C7524CoreRuntime from '@canopy/core-runtime';
import type * as C7524DaemonPipelineDefinitionRoute from '../daemon-pipeline-definition-route';
import type * as C7524ExecutionEnginePipelinesStore from '@canopy/execution-engine/pipelines/store';
import type * as C7524ExecutionEnginePipelinesParsePipeline from '@canopy/execution-engine/pipelines/parse-pipeline';
import type * as C7524ExecutionEngineTypesPipeline from '@canopy/execution-engine/types/pipeline';
import type * as C7524NodeFs from 'node:fs';
import type * as C7524NodePath from 'node:path';
import type * as C7524Typescript from 'typescript';
import type * as C7524CoreRuntimeStorage from '@canopy/core-runtime/storage';
import type * as C7524NodeCrypto from 'node:crypto';
import type * as C7524NodeOs from 'node:os';
import type * as C7524CoreRuntimeStorageStorageOwnershipGenerated from '@canopy/core-runtime/storage/storage-ownership.generated';
import type * as C7524ExecutionEngineCanopyPaths from '@canopy/execution-engine/canopy-paths';
import type * as C7524ExecutionEngineNodePipelinesTestsPipelineDefinitionsSeed from '@canopy/execution-engine/node/pipelines/__tests__/pipeline-definitions-seed';
import type * as C7524ExecutionEnginePipelinesConfigPaths from '@canopy/execution-engine/pipelines/config-paths';
import type * as C7524CorePipelineDefinitionAdapter from '../core-pipeline-definition-adapter';
import type * as C7524LibPaths from '../../lib/paths';
import type * as MetadataClient from '../../pipelines/pipeline-local-metadata-client';

describe('owner-only workflow metadata reads (CAN-9910 O3a-R)', () => {
  it('uses the owner response for first use and list snapshots, and refuses unreadable owners', async () => {
    const operation = 'core.pipeline.definition.metadata.read';
    expect(
      ELECTRON_DAEMON_OWNER_DEFINITIONS.queries[operation].requiredGrants,
    ).toContain(PIPELINE_GRANTS.ownerImport);
    expect(
      Object.keys(createCorePipelineDefinitionAdapter().queries),
    ).not.toContain(operation);
    const route = await import('../daemon-pipeline-definition-route');
    const { getUserPipelineOwner } =
      await import('../../pipelines/pipeline-owner-policy');
    const {
      readUserPipelineMetadata,
      readUserPipelineMetadataEntries,
      userPipelineLocalMetadataIds,
    } = await import('../../pipelines/pipeline-local-metadata-store');
    const actual = jest.requireActual<typeof MetadataClient>(
      '../../pipelines/pipeline-local-metadata-client',
    );
    const client = jest.requireMock<typeof MetadataClient>(
      '../../pipelines/pipeline-local-metadata-client',
    );
    const query = jest.fn().mockResolvedValue({
      readable: true,
      entries: {
        saved: { owner: 'personal', nativeGrant: { broken: true } },
        other: { owner: 'invalid', agentHidden: true },
      },
    });
    const { CORE_PIPELINE_DEFINITION_SCHEMA_REVISIONS } =
      await import('@canopy/protocol/canopy-core');
    const schemaRevisions = new Map(
      Object.entries(CORE_PIPELINE_DEFINITION_SCHEMA_REVISIONS),
    );
    const owner = jest
      .spyOn(route, 'desktopDefinitionOwnerClient')
      .mockResolvedValue({
        query,
        instruction: jest.fn(),
        manifest: {
          has: () => true,
          operations: new Set([operation]),
          streams: new Set<string>(),
          events: new Set<string>(),
          schemaRevisions,
        },
      });
    const read = jest
      .spyOn(client, 'queryUserPipelineMetadata')
      .mockImplementation(actual.queryUserPipelineMetadata);
    const update = jest
      .spyOn(client, 'updateUserPipelineMetadata')
      .mockResolvedValue({ outcome: 'write_failed' });
    try {
      await expect(getUserPipelineOwner('saved')).resolves.toBe('personal');
      expect(query).toHaveBeenLastCalledWith(operation, {
        definitionIds: ['saved'],
        projection: 'ownership',
      });
      const entries = await readUserPipelineMetadataEntries(
        ['saved', 'other'],
        'ownership',
      );
      expect(query).toHaveBeenLastCalledWith(operation, {
        definitionIds: ['saved', 'other'],
        projection: 'ownership',
      });
      expect(entries?.get('saved')).toEqual({ owner: 'personal' });
      expect(entries?.get('other')).toEqual({ agentHidden: true });
      await expect(userPipelineLocalMetadataIds()).resolves.toEqual([
        'saved',
        'other',
      ]);
      expect(query).toHaveBeenLastCalledWith(operation, { projection: 'ids' });
      await expect(readUserPipelineMetadata('missing')).resolves.toEqual({});
      // A revision-1 owner accepts only the original request shape.
      schemaRevisions.delete(operation);
      await expect(getUserPipelineOwner('saved')).resolves.toBe('personal');
      expect(query).toHaveBeenLastCalledWith(operation, {
        definitionIds: ['saved'],
      });
      await expect(userPipelineLocalMetadataIds()).resolves.toEqual([
        'saved',
        'other',
      ]);
      expect(query).toHaveBeenLastCalledWith(operation, {});
      query.mockResolvedValue({ readable: false, entries: {} });
      await expect(getUserPipelineOwner('saved')).rejects.toThrow();
      await expect(userPipelineLocalMetadataIds()).resolves.toBeNull();
      query.mockRejectedValue(new Error('Disconnected'));
      await expect(getUserPipelineOwner('saved')).rejects.toThrow();
      owner.mockRejectedValue(new Error('Owner unavailable'));
      await expect(getUserPipelineOwner('saved')).rejects.toThrow();
      expect(update).not.toHaveBeenCalled();
    } finally {
      update.mockRestore();
      read.mockRestore();
      owner.mockRestore();
    }
  });
});

describe('the daemon pipeline definition route goldens (CAN-7524)', () => {
  describe("main's definition writes over the daemon route, from the dispatch golden (CAN-7507, CAN-7524)", () => {
    interface KeyedParams {
      readonly _meta?: { readonly idempotencyKey?: string };
    }
    interface KeyedOptions {
      readonly metadata?: { readonly idempotencyKey?: string };
    }
    type InstructionArgs = [
      name: string,
      params: KeyedParams,
      options: KeyedOptions,
    ];
    let mockRuntime: {
      instruction: jest.Mock<Promise<unknown>, InstructionArgs>;
    };
    const mockStoredInfo = {
      id: 'copy-1',
      name: 'Copy',
      filename: 'copy-1.yaml',
      description: '',
      icon: '',
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
      source: 'user',
      readonly: false,
    };
    const { CanopyClientError } = jest.requireActual<typeof C7524CoreClient>(
      '@canopy/core-client',
    );
    type CanopyCallerDescriptor =
      C7524ProtocolCanopyCore.CanopyCallerDescriptor;
    type PipelineDefinition = C7524ProtocolCanopyCore.PipelineDefinition;
    type PipelineDefinitionImportResult =
      C7524ProtocolCanopyCore.PipelineDefinitionImportResult;
    type PipelineDefinitionWriteOperation =
      C7524PipelineDefinitionDispatch.PipelineDefinitionWriteOperation;
    type PipelineDefinitionWriteRoute =
      C7524PipelineDefinitionDispatch.PipelineDefinitionWriteRoute;
    type Dispatch = typeof C7524PipelineDefinitionDispatch;
    // The route provider is set once per process, so each case loads a fresh
    // dispatch module instead of resetting it.
    let importRemotePipeline: Dispatch['importRemotePipeline'];
    let setPipelineDefinitionRouteProvider: Dispatch['setPipelineDefinitionRouteProvider'];
    let sendDispatcherDefinitionWrite: Dispatch['sendDispatcherDefinitionWrite'];
    let writeInstalledDefinition: Dispatch['writeInstalledDefinition'];
    let noteRoutedRemoteImportRead: typeof C7524PipelinesRoutedRemoteImport.noteRoutedRemoteImportRead;
    const CONTENT: Pipeline = {
      name: 'Release',
      on: 'dispatch',
      jobs: { main: { steps: [{ id: 'note', run: 'echo release' }] } },
    } as unknown as Pipeline;

    function definition(id: string): PipelineDefinition {
      return {
        definitionId: id,
        name: 'Release',
        description: '',
        icon: '',
        revision: 2,
        triggerTypes: ['dispatch'],
        executionScopes: ['global'],
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-02T00:00:00.000Z',
      } as unknown as PipelineDefinition;
    }

    interface FakeRoute extends PipelineDefinitionWriteRoute {
      upsert: jest.MockedFunction<PipelineDefinitionWriteRoute['upsert']>;
      delete: jest.MockedFunction<PipelineDefinitionWriteRoute['delete']>;
      duplicate: jest.MockedFunction<PipelineDefinitionWriteRoute['duplicate']>;
      setEnabled: jest.MockedFunction<
        PipelineDefinitionWriteRoute['setEnabled']
      >;
      import: jest.MockedFunction<PipelineDefinitionWriteRoute['import']>;
    }

    function fakeRoute(
      served: readonly PipelineDefinitionWriteOperation[],
    ): FakeRoute {
      return {
        serves: (operation) => served.includes(operation),
        clientInstanceId: 'owner-client',
        upsert: jest.fn(),
        delete: jest.fn(),
        duplicate: jest.fn(),
        setEnabled: jest.fn(),
        import: jest.fn(),
        preparedImports: () => Promise.resolve(),
      };
    }

    /**
     * Main's own core for a routed import (CAN-7524): it reads the remote, then
     * writes the install's definition, which goes to the route as the import
     * with what main read in `prepared`.
     */
    function coreImportsOverTheRoute(): void {
      mockRuntime.instruction.mockImplementation(async (name) => {
        if (name !== 'core.pipeline.definition.import')
          throw new Error(`Main's core was asked for ${name}.`);
        noteRoutedRemoteImportRead({ remoteVersion: 'sha256:release' });
        const saved = await writeInstalledDefinition({
          name: 'Release',
          description: '',
          icon: '',
          content: CONTENT,
          rawContent: IMPORTED_DOCUMENT,
        });
        if (!saved.success || !saved.data) throw new Error(saved.error);
        return imported(saved.data.id);
      });
    }

    const IMPORTED_DOCUMENT = [
      'pipeline:',
      '  name: Release',
      '  on: dispatch',
      '  jobs:',
      '    main:',
      '      steps:',
      '        - id: note',
      '          run: echo release',
      '',
    ].join('\n');

    function imported(id: string): PipelineDefinitionImportResult {
      return {
        definition: {
          ...definition(id),
          document: IMPORTED_DOCUMENT,
        },
        remoteDefinitionId: 'curated:release',
        remoteVersion: 'sha256:release',
      };
    }

    const CURATED_IMPORT = {
      remoteDefinitionId: 'curated:release',
      expectedRemoteVersion: null,
      nameOverride: null,
    };

    function keyOf(params: KeyedParams): string {
      const key = params._meta?.idempotencyKey;
      if (key === undefined) throw new Error('The write carries no key.');
      return key;
    }

    /** The modules these cases stand in for, loaded only in each case's own registry. */
    const STAND_INS = [
      '../desktop-runtime-access',
      '../../pipelines/pipeline-service',
      '../../pipelines/pipeline-definition-presentation',
      '../../pipelines/pipeline-enablement-commit',
      '../../pipelines/pipeline-local-metadata-store',
    ] as const;

    beforeEach(async () => {
      mockRuntime = {
        instruction: jest.fn<Promise<unknown>, InstructionArgs>(),
      };
      jest.doMock('../desktop-runtime-access', () => ({
        getDesktopCanopyRuntime: (): unknown => mockRuntime,
      }));
      jest.doMock('../../pipelines/pipeline-service', () => ({
        getStoredPipelineBySource: (): unknown => ({
          success: true,
          data: { info: mockStoredInfo },
        }),
      }));
      jest.doMock('../../pipelines/pipeline-definition-presentation', () => ({
        withPipelinePresentation: <T>(run: (presentation: unknown) => T): T =>
          run({}),
      }));
      jest.doMock('../../pipelines/pipeline-enablement-commit', () => ({
        withPipelineEnablementCommit: async (
          run: () => Promise<void>,
        ): Promise<undefined> => {
          await run();
          return undefined;
        },
        adoptRoutedPipelineEnablement: (): void => undefined,
      }));
      const mockSetAgentAuthor = jest.fn<string, unknown[]>(() => 'written');
      const mockRecordUnconfirmed = jest.fn<void, [string]>();
      jest.doMock('../../pipelines/pipeline-local-metadata-store', () => ({
        readPipelineLocalMetadata: (): unknown => ({}),
        setUserPipelineAgentAuthorIfCurrent: (...args: unknown[]): string =>
          mockSetAgentAuthor(...args),
        recordUserPipelineMarkerUnconfirmed: (id: string): void =>
          mockRecordUnconfirmed(id),
      }));

      // The route provider is set once per process, so each case loads a fresh
      // dispatch module in its own registry.
      await jest.isolateModulesAsync(async () => {
        ({
          importRemotePipeline,
          setPipelineDefinitionRouteProvider,
          sendDispatcherDefinitionWrite,
          writeInstalledDefinition,
        } = await import('../pipeline-definition-dispatch'));
        ({ noteRoutedRemoteImportRead } =
          await import('../../pipelines/installed-definition-writes'));
      });
    });

    afterEach(() => {
      jest.useRealTimers();
      for (const path of STAND_INS) jest.dontMock(path);
      // Each case's registry loads all of main (~400 MB). A binding left set
      // keeps it alive until the file ends, and the Jest worker runs out of heap.
      importRemotePipeline = undefined as never;
      setPipelineDefinitionRouteProvider = undefined as never;
      sendDispatcherDefinitionWrite = undefined as never;
      writeInstalledDefinition = undefined as never;
      noteRoutedRemoteImportRead = undefined as never;
    });

    describe('pipeline definition writes over the daemon route (CAN-7507)', () => {
      it("sends a served import's definition write to the route with its key, prepared, never in process", async () => {
        const route = fakeRoute(['import']);
        route.import.mockResolvedValue(imported('i'));
        setPipelineDefinitionRouteProvider(() => route);
        coreImportsOverTheRoute();
        await expect(
          importRemotePipeline(CURATED_IMPORT),
        ).resolves.toMatchObject({
          id: 'i',
          revision: 2,
          source: 'user',
        });
        // Main's core only read the remote; its one write went to the route.
        expect(mockRuntime.instruction).toHaveBeenCalledTimes(1);
        expect(route.import).toHaveBeenCalledTimes(1);
        const [params, options] = route.import.mock.calls[0];
        expect(params).toMatchObject({
          remoteDefinitionId: 'curated:release',
          targetScope: {},
          expectedRemoteVersion: null,
          nameOverride: null,
          prepared: {
            remoteVersion: 'sha256:release',
            document: { text: IMPORTED_DOCUMENT },
          },
        });
        expect(options?.metadata?.idempotencyKey).toBe(keyOf(params));
      });
    });

    describe("main's dispatcher's own definition writes (CAN-7524)", () => {
      const INTERFACE: CanopyCallerDescriptor = {
        principalId: 'local-desktop-user',
        clientInstanceId: 'renderer-relay',
        authorityId: 'authority',
        interfaceKind: 'desktop',
        grants: [],
      };
      const AGENT: CanopyCallerDescriptor = {
        ...INTERFACE,
        interfaceKind: 'mcp',
      };
      const params = {
        definitionId: 'b',
        expectedRevision: 1,
        scope: {},
        source: 'user',
        name: 'Release',
        format: 'yaml',
        document: IMPORTED_DOCUMENT,
        _meta: { idempotencyKey: 'relay-key' },
      } as const;

      it('refuses unlisted deletes in the dispatcher before using the shared route', async () => {
        const route = fakeRoute(['delete']);
        setPipelineDefinitionRouteProvider(() => route);
        await expect(
          sendDispatcherDefinitionWrite(
            'delete',
            INTERFACE,
            'relay-key',
            jest.fn(),
            (served, options) =>
              served.delete(
                {
                  definitionId: 'hidden',
                  expectedRevision: null,
                  unlisted: { contentSha256: 'c'.repeat(64) },
                  _meta: { idempotencyKey: 'relay-key' },
                },
                options,
              ),
          ),
        ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
        expect(route.delete).not.toHaveBeenCalled();
      });

      it("sends an interface's write on the route under the caller's key, never in process", async () => {
        const route = fakeRoute(['upsert']);
        route.upsert.mockResolvedValue({ definition: definition('b') });
        setPipelineDefinitionRouteProvider(() => route);
        const inProcess = jest.fn(() =>
          Promise.reject(new Error('This host cannot save workflows.')),
        );
        await expect(
          sendDispatcherDefinitionWrite(
            'upsert',
            INTERFACE,
            'relay-key',
            inProcess,
            (served, options) => served.upsert(params as never, options),
          ),
        ).resolves.toEqual({ definition: definition('b') });
        expect(inProcess).not.toHaveBeenCalled();
        expect(route.upsert).toHaveBeenCalledTimes(1);
        expect(route.upsert.mock.calls[0][1]?.metadata?.idempotencyKey).toBe(
          'relay-key',
        );
      });

      it("keeps an agent's write, and one with no key, in process, where it is refused", async () => {
        const route = fakeRoute(['upsert']);
        setPipelineDefinitionRouteProvider(() => route);
        const refusal = new Error('This host cannot save workflows.');
        const inProcess = jest.fn(() => Promise.reject(refusal));
        const routed = jest.fn();
        await expect(
          sendDispatcherDefinitionWrite(
            'upsert',
            AGENT,
            'agent-key',
            inProcess,
            routed,
          ),
        ).rejects.toBe(refusal);
        await expect(
          sendDispatcherDefinitionWrite(
            'upsert',
            INTERFACE,
            undefined,
            inProcess,
            routed,
          ),
        ).rejects.toBe(refusal);
        expect(inProcess).toHaveBeenCalledTimes(2);
        expect(routed).not.toHaveBeenCalled();
        expect(route.upsert).not.toHaveBeenCalled();
      });

      it("answers an interface with the daemon's typed refusal, as an operation error", async () => {
        const route = fakeRoute(['upsert']);
        route.upsert.mockRejectedValue(
          new CanopyClientError({
            kind: 'permission_denied',
            code: 'core.pipeline.contextMismatch',
            message: 'Workflow unavailable (context-mismatch)',
            retry: { kind: 'never' },
          }),
        );
        setPipelineDefinitionRouteProvider(() => route);
        const refused = sendDispatcherDefinitionWrite(
          'upsert',
          INTERFACE,
          'relay-key',
          () => Promise.reject(new Error('in process')),
          (served, options) => served.upsert(params as never, options),
        );
        // By name: the test and the dispatcher may load separate copies of it.
        await expect(refused).rejects.toMatchObject({
          name: 'CanopyOperationError',
          payload: {
            kind: 'permission_denied',
            code: 'core.pipeline.contextMismatch',
          },
        });
      });

      it('writes in process where no route is selected, as on Windows', async () => {
        setPipelineDefinitionRouteProvider(() => null);
        const inProcess = jest.fn(() =>
          Promise.resolve({ definition: definition('b') }),
        );
        const routed = jest.fn();
        await expect(
          sendDispatcherDefinitionWrite(
            'upsert',
            INTERFACE,
            'relay-key',
            inProcess,
            routed,
          ),
        ).resolves.toEqual({ definition: definition('b') });
        expect(routed).not.toHaveBeenCalled();
      });
    });
  });

  describe('the daemon a definition call waits for, from its golden (CAN-7524)', () => {
    const { CanopyOperationError } = jest.requireActual<
      typeof C7524CoreRuntime
    >('@canopy/core-runtime');
    type CanopyOperationError = C7524CoreRuntime.CanopyOperationError;
    const {
      CORE_PIPELINE_DEFINITION_OWNER_KEYED_REVISION,
      CORE_PIPELINE_DEFINITION_SCHEMA_REVISIONS,
    } = jest.requireActual<typeof C7524ProtocolCanopyCore>(
      '@canopy/protocol/canopy-core',
    );
    type DaemonDefinitionConnection =
      C7524DaemonPipelineDefinitionRoute.DaemonDefinitionConnection;
    const {
      createGatedDaemonPipelineDefinitionRoute,
      DAEMON_DEFINITION_CAPABLE_WAIT_MS,
    } = jest.requireActual<typeof C7524DaemonPipelineDefinitionRoute>(
      '../daemon-pipeline-definition-route',
    );

    /*
     * CAN-7524: main's definition calls wait for a connected daemon that serves
     * them, reprobing once a second until 35 s after the first probe, then
     * answer that the background service is still updating. Nothing runs before
     * a daemon serves the operation, and an abort ends the wait.
     */

    const LIST = 'core.pipeline.definition.list';
    const UPSERT = 'core.pipeline.definition.upsert';
    const DELETE = 'core.pipeline.definition.delete';
    const DUPLICATE = 'core.pipeline.definition.duplicate';

    interface Probe {
      readonly at: number;
      readonly reprobe: boolean;
    }

    /** A route whose daemon serves the definitions from probe `servesFrom` on. */
    function gatedRoute(servesFrom: number): {
      route: ReturnType<typeof createGatedDaemonPipelineDefinitionRoute>;
      probes: Probe[];
      records: string[];
      query: jest.Mock;
      instruction: jest.Mock;
    } {
      const start = Date.now();
      const probes: Probe[] = [];
      const records: string[] = [];
      const query = jest.fn(() => Promise.resolve({ definitions: [] }));
      const instruction = jest.fn(() => Promise.resolve({ committed: true }));
      const route = createGatedDaemonPipelineDefinitionRoute({
        clientInstanceId: 'capable-wait-golden',
        importClientInstanceId: 'capable-wait-golden',
        connect: (reprobe) => {
          probes.push({ at: Date.now() - start, reprobe });
          const serving = probes.length > servesFrom;
          return Promise.resolve({
            query: query as unknown as DaemonDefinitionConnection['query'],
            instruction:
              instruction as unknown as DaemonDefinitionConnection['instruction'],
            serves: (operation: string): boolean =>
              serving && (operation === LIST || operation === UPSERT),
            revision: (operation: string): number =>
              CORE_PIPELINE_DEFINITION_SCHEMA_REVISIONS[operation] ?? 1,
          });
        },
        import: () => Promise.reject(new Error('No import in this golden.')),
        record: (reason) => {
          records.push(reason);
        },
      });
      return { route, probes, records, query, instruction };
    }

    /** A call's outcome, read without leaving a rejection unhandled. */
    function settle(call: Promise<unknown>): () => unknown {
      let outcome: unknown = 'pending';
      void call.then(
        () => {
          outcome = 'resolved';
        },
        (error: unknown) => {
          outcome = error;
        },
      );
      return () => outcome;
    }

    beforeEach(() => {
      jest.useFakeTimers();
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it('reprobes once a second and runs the call on the daemon that replaces an older one', async () => {
      const { route, probes, records, query } = gatedRoute(3);
      const outcome = settle(route.list({}));
      await jest.advanceTimersByTimeAsync(3_000);
      expect(outcome()).toBe('resolved');
      expect(probes).toEqual([
        { at: 0, reprobe: false },
        { at: 1_000, reprobe: true },
        { at: 2_000, reprobe: true },
        { at: 3_000, reprobe: true },
      ]);
      expect(records).toEqual(['not_capable', 'served']);
      expect(query).toHaveBeenCalledTimes(1);
      expect(query).toHaveBeenCalledWith(LIST, {}, undefined);
    });

    it('sends a write only once a daemon serves it', async () => {
      const { route, probes, instruction } = gatedRoute(2);
      const params = {} as Parameters<typeof route.upsert>[0];
      const outcome = settle(route.upsert(params));
      await jest.advanceTimersByTimeAsync(1_999);
      expect(outcome()).toBe('pending');
      expect(instruction).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(outcome()).toBe('resolved');
      expect(probes).toHaveLength(3);
      expect(instruction).toHaveBeenCalledTimes(1);
      expect(instruction).toHaveBeenCalledWith(UPSERT, params, undefined);
    });

    it('sends an unlisted delete only to a daemon that accepts one, and a plain delete to any daemon that serves deletes (CAN-7524)', async () => {
      let probes = 0;
      const instruction = jest.fn(() => Promise.resolve({ committed: true }));
      const route = createGatedDaemonPipelineDefinitionRoute({
        clientInstanceId: 'capable-wait-golden',
        importClientInstanceId: 'capable-wait-golden',
        connect: () => {
          probes += 1;
          // The daemon that replaces the first one accepts unlisted deletes.
          const accepts = probes > 2;
          return Promise.resolve({
            query: jest.fn(),
            instruction:
              instruction as unknown as DaemonDefinitionConnection['instruction'],
            serves: (operation: string): boolean => operation === DELETE,
            revision: (operation: string): number =>
              operation === DELETE && accepts ? 2 : 1,
          });
        },
        import: () => Promise.reject(new Error('No import in this golden.')),
      });
      const plain = {
        definitionId: 'definition-1',
        expectedRevision: null,
        _meta: { idempotencyKey: 'plain' },
      };
      await expect(route.delete(plain)).resolves.toEqual({ committed: true });
      expect(probes).toBe(1);
      const unlisted = {
        ...plain,
        unlisted: { contentSha256: 'c'.repeat(64) },
        _meta: { idempotencyKey: 'unlisted' },
      };
      const outcome = settle(route.delete(unlisted));
      await jest.advanceTimersByTimeAsync(999);
      expect(outcome()).toBe('pending');
      expect(instruction).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(outcome()).toBe('resolved');
      expect(probes).toBe(3);
      expect(instruction).toHaveBeenLastCalledWith(DELETE, unlisted, undefined);
    });

    it("claims a create's and a copy's owner before the commit, and sends them only to a daemon that raises it (CAN-7524)", async () => {
      let probes = 0;
      let raisesFrom = 3;
      const instruction = jest.fn(() => Promise.resolve({ committed: true }));
      const route = createGatedDaemonPipelineDefinitionRoute({
        clientInstanceId: 'capable-wait-golden',
        importClientInstanceId: 'capable-wait-golden',
        connect: () => {
          probes += 1;
          // An older daemon serves the writes but raises no owner effect before
          // their commit; the one that replaces it does.
          const raises = probes >= raisesFrom;
          return Promise.resolve({
            query: jest.fn(),
            instruction:
              instruction as unknown as DaemonDefinitionConnection['instruction'],
            serves: (operation: string): boolean =>
              operation === UPSERT || operation === DUPLICATE,
            revision: (operation: string): number =>
              raises && (operation === UPSERT || operation === DUPLICATE)
                ? CORE_PIPELINE_DEFINITION_OWNER_KEYED_REVISION
                : 1,
          });
        },
        import: () => Promise.reject(new Error('No import in this golden.')),
      });
      // Main sends a marked write only where the route claims its owner.
      expect(route.claimsOwnerBeforeCommit?.('upsert')).toBe(true);
      expect(route.claimsOwnerBeforeCommit?.('duplicate')).toBe(true);
      expect(route.claimsOwnerBeforeCommit?.('delete')).toBe(false);
      expect(route.claimsOwnerBeforeCommit?.('setEnabled')).toBe(false);
      expect(route.claimsOwnerBeforeCommit?.('import')).toBe(false);

      const save = {} as Parameters<typeof route.upsert>[0];
      const saved = settle(route.upsert(save));
      await jest.advanceTimersByTimeAsync(1_999);
      expect(saved()).toBe('pending');
      expect(instruction).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(saved()).toBe('resolved');
      expect(instruction).toHaveBeenLastCalledWith(UPSERT, save, undefined);

      // An older daemon that never raises it is waited out; the copy is refused
      // typed and nothing is sent.
      probes = 0;
      raisesFrom = Number.POSITIVE_INFINITY;
      instruction.mockClear();
      const copy = {} as Parameters<typeof route.duplicate>[0];
      const copied = settle(route.duplicate(copy));
      await jest.advanceTimersByTimeAsync(DAEMON_DEFINITION_CAPABLE_WAIT_MS);
      const error = copied();
      expect(error).toBeInstanceOf(CanopyOperationError);
      expect((error as CanopyOperationError).payload).toMatchObject({
        kind: 'unavailable',
        code: 'core.pipeline.targetUnavailable',
        retry: { kind: 'same_idempotency_key' },
      });
      expect(instruction).not.toHaveBeenCalled();
    });

    it('answers still updating, with a same-key retry, 35 s after the first probe and runs nothing', async () => {
      expect(DAEMON_DEFINITION_CAPABLE_WAIT_MS).toBe(35_000);
      const { route, probes, records, query, instruction } = gatedRoute(
        Number.POSITIVE_INFINITY,
      );
      const outcome = settle(route.list({}));
      await jest.advanceTimersByTimeAsync(34_999);
      expect(outcome()).toBe('pending');
      await jest.advanceTimersByTimeAsync(1);
      const error = outcome();
      expect(error).toBeInstanceOf(CanopyOperationError);
      expect((error as CanopyOperationError).payload).toMatchObject({
        kind: 'unavailable',
        code: 'core.pipeline.targetUnavailable',
        message:
          'The background service is still updating, so nothing was changed. Try again in a moment.',
        retry: { kind: 'same_idempotency_key' },
      });
      expect(probes).toHaveLength(36);
      expect(probes.map(({ at }) => at)).toEqual(
        Array.from({ length: 36 }, (_, index) => index * 1_000),
      );
      expect(records).toEqual(['not_capable', 'not_capable_expired']);
      expect(query).not.toHaveBeenCalled();
      expect(instruction).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    });

    it('stops waiting on abort with the caller reason, clears its timer and probes no more', async () => {
      const { route, probes, query } = gatedRoute(Number.POSITIVE_INFINITY);
      const controller = new AbortController();
      const outcome = settle(route.list({}, { signal: controller.signal }));
      await jest.advanceTimersByTimeAsync(2_500);
      expect(probes).toHaveLength(3);
      const reason = new Error('The caller gave up.');
      controller.abort(reason);
      await jest.advanceTimersByTimeAsync(0);
      expect(outcome()).toBe(reason);
      expect(jest.getTimerCount()).toBe(0);
      await jest.advanceTimersByTimeAsync(60_000);
      expect(probes).toHaveLength(3);
      expect(query).not.toHaveBeenCalled();
    });
  });

  describe('install recovery definition writes, from their golden (CAN-7524)', () => {
    const { CanopyClientError } = jest.requireActual<typeof C7524CoreClient>(
      '@canopy/core-client',
    );
    type StoredPipelineWriteResult<T> =
      C7524ExecutionEnginePipelinesStore.StoredPipelineWriteResult<T>;
    type PipelineDefinition = C7524ProtocolCanopyCore.PipelineDefinition;
    type PipelineDefinitionWriteOperation =
      C7524PipelineDefinitionDispatch.PipelineDefinitionWriteOperation;
    type PipelineDefinitionWriteRoute =
      C7524PipelineDefinitionDispatch.PipelineDefinitionWriteRoute;

    /** The modules this block stands in for, registered for its cases only. */
    beforeEach(() => {
      jest.doMock('../desktop-runtime-access', () => ({
        getDesktopCanopyRuntime: (): unknown => mockRuntime,
      }));
      jest.doMock('../../pipelines/pipeline-service', () => ({
        getStoredPipelineBySource: (): unknown => ({ success: false }),
      }));
      jest.doMock('../../pipelines/pipeline-definition-presentation', () => ({
        withPipelinePresentation: <T>(run: (presentation: unknown) => T): T =>
          run({}),
      }));
      jest.doMock('../../pipelines/pipeline-enablement-commit', () => ({
        withPipelineEnablementCommit: async (
          run: () => Promise<void>,
        ): Promise<undefined> => {
          await run();
          return undefined;
        },
      }));
      jest.doMock('../../pipelines/pipeline-local-metadata-store', () => ({
        readPipelineLocalMetadata: (): unknown => ({}),
      }));
      jest.doMock('@canopy/execution-engine/pipelines/store', () => ({
        ...jest.requireActual<typeof C7524IRStoreModule>(
          '@canopy/execution-engine/pipelines/store',
        ),
        writeStoredPipeline: (...args: unknown[]): unknown =>
          mockWriteStoredPipeline(...args),
        removeStoredPipeline: (...args: unknown[]): unknown =>
          mockRemoveStoredPipeline(...args),
      }));
    });
    afterEach(() => {
      jest.dontMock('../desktop-runtime-access');
      jest.dontMock('../../pipelines/pipeline-service');
      jest.dontMock('../../pipelines/pipeline-definition-presentation');
      jest.dontMock('../../pipelines/pipeline-enablement-commit');
      jest.dontMock('../../pipelines/pipeline-local-metadata-store');
      jest.dontMock('@canopy/execution-engine/pipelines/store');
      // Release the case's registry (all of main) so cases don't pile up.
      restoreInstalledPipelineDefinition = undefined as never;
      removeInstalledPipelineDefinition = undefined as never;
      setPipelineDefinitionRouteProvider = undefined as never;
      CanopyOutcomeUnknownError = undefined as never;
    });

    interface KeyedParams {
      readonly _meta?: { readonly idempotencyKey?: string };
    }
    let mockRuntime: { instruction: jest.Mock };
    const mockWriteStoredPipeline = jest.fn();
    const mockRemoveStoredPipeline = jest.fn();

    /*
     * CAN-7524: install recovery's definition writes. Without a route they are
     * the store's own calls, unchanged; on a route that serves them they go to
     * the definitions' writer keyed, and its typed refusal reads back as the
     * store's, so the journal's precondition checks hold either way.
     */

    type Dispatch = typeof C7524IRDispatchModule;
    type RevisionWrite = StoredPipelineWriteResult<{
      readonly revision: number;
    }>;
    // The route provider is set once per process, so each case loads a fresh
    // dispatch module instead of resetting it.
    let restoreInstalledPipelineDefinition: Dispatch['restoreInstalledPipelineDefinition'];
    let removeInstalledPipelineDefinition: Dispatch['removeInstalledPipelineDefinition'];
    let setPipelineDefinitionRouteProvider: Dispatch['setPipelineDefinitionRouteProvider'];
    // From the same fresh module registry as the dispatch, so `instanceof` holds.
    let CanopyOutcomeUnknownError: typeof C7524IROutcomeModule.CanopyOutcomeUnknownError;

    const RAW = [
      'name: Release',
      'on: dispatch',
      'jobs:',
      '  main:',
      '    steps:',
      '      - id: note',
      '        run: echo release',
      '',
    ].join('\n');
    const RESTORE = {
      name: 'Release',
      description: 'Before the install',
      icon: 'rocket',
      rawContent: RAW,
    };
    const restore = (): ReturnType<
      Dispatch['restoreInstalledPipelineDefinition']
    > => restoreInstalledPipelineDefinition('installed', RESTORE, 3);
    const remove = (): ReturnType<
      Dispatch['removeInstalledPipelineDefinition']
    > => removeInstalledPipelineDefinition('installed', 3);

    interface FakeRoute extends PipelineDefinitionWriteRoute {
      upsert: jest.MockedFunction<PipelineDefinitionWriteRoute['upsert']>;
      delete: jest.MockedFunction<PipelineDefinitionWriteRoute['delete']>;
    }

    function fakeRoute(
      served: readonly PipelineDefinitionWriteOperation[],
    ): FakeRoute {
      return {
        serves: (operation) => served.includes(operation),
        clientInstanceId: 'owner-client',
        upsert: jest.fn(),
        delete: jest.fn(),
        duplicate: jest.fn(),
        setEnabled: jest.fn(),
        import: jest.fn(),
      };
    }

    function restored(revision: number): { definition: PipelineDefinition } {
      return {
        definition: {
          definitionId: 'installed',
          revision,
        } as unknown as PipelineDefinition,
      };
    }

    const refusal = (
      code: `core.${string}.${string}`,
      message: string,
    ): CanopyClientError =>
      new CanopyClientError({
        kind:
          code === 'core.pipeline.revisionConflict' ? 'conflict' : 'not_found',
        code,
        message,
        retry: { kind: 'never' },
      });

    const sessionDown = (): CanopyClientError =>
      new CanopyClientError({
        kind: 'failed_precondition',
        code: 'core.pipeline.targetUnavailable',
        message: 'No daemon session is open.',
        retry: { kind: 'never' },
      });

    const lostNeverResent = (): CanopyClientError =>
      new CanopyClientError({
        kind: 'unavailable',
        message: 'The daemon connection closed before the reply.',
        retry: { kind: 'never' },
      });

    const lostReply = (): CanopyClientError =>
      new CanopyClientError({
        kind: 'unavailable',
        message: 'The daemon connection closed before the reply.',
        retry: { kind: 'same_idempotency_key' },
      });

    function keyOf(params: KeyedParams): string {
      const key = params._meta?.idempotencyKey;
      if (key === undefined) throw new Error('The write carries no key.');
      return key;
    }

    async function loadDispatch(): Promise<void> {
      ({
        removeInstalledPipelineDefinition,
        restoreInstalledPipelineDefinition,
        setPipelineDefinitionRouteProvider,
      } = await import('../pipeline-definition-dispatch'));
      ({ CanopyOutcomeUnknownError } =
        await import('@canopy/core-client/outcome'));
    }

    beforeEach(async () => {
      mockRuntime = { instruction: jest.fn() };
      mockWriteStoredPipeline.mockReset();
      mockRemoveStoredPipeline.mockReset();
      await jest.isolateModulesAsync(loadDispatch);
    });

    describe('install recovery definition writes (CAN-7524)', () => {
      // CAN-7524: this process's store no longer writes the definitions, so the
      // store's own answer with no route is its refusal (the daemon is the
      // writer), returned as it is; nothing goes to the runtime.
      it("makes the store call itself while no route provider is set, and returns the store's refusal unchanged", async () => {
        const refused: RevisionWrite = {
          ok: false,
          reason: 'io',
          message: 'Workflow definitions are saved by the background service.',
        };
        mockWriteStoredPipeline.mockReturnValue(refused);
        mockRemoveStoredPipeline.mockReturnValue(refused);
        await expect(restore()).resolves.toBe(refused);
        await expect(remove()).resolves.toBe(refused);
        expect(mockWriteStoredPipeline).toHaveBeenCalledWith(
          expect.objectContaining({
            id: 'installed',
            name: 'Release',
            description: 'Before the install',
            icon: 'rocket',
            rawContent: RAW,
          }),
          { expectedRevision: 3, requireExisting: true },
        );
        expect(mockRemoveStoredPipeline).toHaveBeenCalledWith('installed', {
          expectedRevision: 3,
        });
        expect(mockRuntime.instruction).not.toHaveBeenCalled();
      });

      it('lets an in-process failure through as it is', async () => {
        const failure = new Error('disk gone');
        mockWriteStoredPipeline.mockImplementation(() => {
          throw failure;
        });
        mockRemoveStoredPipeline.mockImplementation(() => {
          throw failure;
        });
        await expect(restore()).rejects.toBe(failure);
        await expect(remove()).rejects.toBe(failure);
      });

      it('stays in process when the provider answers no route or the route does not serve the write', async () => {
        const route = fakeRoute(['duplicate', 'setEnabled', 'import']);
        let current: FakeRoute | null = null;
        setPipelineDefinitionRouteProvider(() => current);
        const stored: RevisionWrite = { ok: true, value: { revision: 4 } };
        mockWriteStoredPipeline.mockReturnValue(stored);
        mockRemoveStoredPipeline.mockReturnValue(stored);
        for (const next of [null, route]) {
          current = next;
          await restore();
          await remove();
        }
        expect(mockWriteStoredPipeline).toHaveBeenCalledTimes(2);
        expect(mockRemoveStoredPipeline).toHaveBeenCalledTimes(2);
        expect(route.upsert).not.toHaveBeenCalled();
        expect(route.delete).not.toHaveBeenCalled();
      });

      it('sends a served restore as a keyed core.pipeline.definition.upsert of the existing definition, never in process', async () => {
        const route = fakeRoute(['upsert']);
        route.upsert.mockResolvedValue(restored(4));
        setPipelineDefinitionRouteProvider(() => route);
        await expect(restore()).resolves.toEqual({
          ok: true,
          value: { revision: 4 },
        });
        expect(mockWriteStoredPipeline).not.toHaveBeenCalled();
        expect(route.upsert).toHaveBeenCalledTimes(1);
        const [params, options] = route.upsert.mock.calls[0];
        expect(params).toEqual({
          definitionId: 'installed',
          expectedRevision: 3,
          scope: {},
          source: 'user',
          name: 'Release',
          description: 'Before the install',
          icon: 'rocket',
          format: 'yaml',
          document: RAW,
          _meta: { idempotencyKey: keyOf(params) },
        });
        expect(options?.metadata?.idempotencyKey).toBe(keyOf(params));
      });

      it('sends a served removal as a keyed core.pipeline.definition.delete at the revision recovery read', async () => {
        const route = fakeRoute(['delete']);
        route.delete.mockResolvedValue({
          definitionId: 'installed',
          deleted: true,
          revision: 3,
        } as unknown as Awaited<
          ReturnType<PipelineDefinitionWriteRoute['delete']>
        >);
        setPipelineDefinitionRouteProvider(() => route);
        await expect(remove()).resolves.toEqual({
          ok: true,
          value: { revision: 3 },
        });
        expect(mockRemoveStoredPipeline).not.toHaveBeenCalled();
        const [params, options] = route.delete.mock.calls[0];
        expect(params).toEqual({
          definitionId: 'installed',
          expectedRevision: 3,
          _meta: { idempotencyKey: keyOf(params) },
        });
        expect(options?.metadata?.idempotencyKey).toBe(keyOf(params));
      });

      it("reads a routed refusal back as the store's, so a later edit is kept and a missing copy refuses", async () => {
        const route = fakeRoute(['upsert', 'delete']);
        setPipelineDefinitionRouteProvider(() => route);
        route.upsert.mockRejectedValueOnce(
          refusal('core.pipeline.revisionConflict', 'Workflow changed.'),
        );
        await expect(restore()).resolves.toEqual({
          ok: false,
          reason: 'revision_conflict',
          message: 'Workflow changed.',
        });
        route.upsert.mockRejectedValueOnce(
          refusal('core.pipeline.definitionNotFound', 'Workflow not found.'),
        );
        await expect(restore()).resolves.toEqual({
          ok: false,
          reason: 'not_found',
          message: 'Workflow not found.',
        });
        route.delete.mockRejectedValueOnce(
          refusal('core.pipeline.definitionNotFound', 'Workflow not found.'),
        );
        await expect(remove()).resolves.toEqual({
          ok: false,
          reason: 'not_found',
          message: 'Workflow not found.',
        });
        route.delete.mockRejectedValueOnce(sessionDown());
        await expect(remove()).resolves.toEqual({
          ok: false,
          reason: 'io',
          message: 'No daemon session is open.',
        });
        expect(mockWriteStoredPipeline).not.toHaveBeenCalled();
        expect(mockRemoveStoredPipeline).not.toHaveBeenCalled();
      });

      it('resends a lost reply with the same key and throws an unknown outcome, so the record stays for the next start', async () => {
        const route = fakeRoute(['upsert', 'delete']);
        setPipelineDefinitionRouteProvider(() => route);
        route.upsert
          .mockRejectedValueOnce(lostReply())
          .mockResolvedValueOnce(restored(4));
        await expect(restore()).resolves.toEqual({
          ok: true,
          value: { revision: 4 },
        });
        const [first, second] = route.upsert.mock.calls.map(([params]) =>
          keyOf(params),
        );
        expect(second).toBe(first);
        route.delete.mockRejectedValue(lostNeverResent());
        await expect(remove()).rejects.toBeInstanceOf(
          CanopyOutcomeUnknownError,
        );
      });

      it('resumes after a restart with the answer lost: the retry sends the same key, so the daemon answers with what the first write committed', async () => {
        const undoKey = 'install-undo:intent-1:restore:installed:3';
        const before = fakeRoute(['upsert']);
        before.upsert.mockRejectedValue(lostNeverResent());
        setPipelineDefinitionRouteProvider(() => before);
        await expect(
          restoreInstalledPipelineDefinition('installed', RESTORE, 3, undoKey),
        ).rejects.toBeInstanceOf(CanopyOutcomeUnknownError);
        // The next start loads everything afresh and derives the same key.
        await jest.isolateModulesAsync(loadDispatch);
        const after = fakeRoute(['upsert']);
        after.upsert.mockResolvedValue(restored(4));
        setPipelineDefinitionRouteProvider(() => after);
        await expect(
          restoreInstalledPipelineDefinition('installed', RESTORE, 3, undoKey),
        ).resolves.toEqual({ ok: true, value: { revision: 4 } });
        expect(keyOf(before.upsert.mock.calls[0][0])).toBe(undoKey);
        expect(keyOf(after.upsert.mock.calls[0][0])).toBe(undoKey);
        expect(mockWriteStoredPipeline).not.toHaveBeenCalled();
      });
    });
  });

  describe('routed definition writes, from their parity golden (CAN-7524 with CAN-8244)', () => {
    const { parsePipelineText } = jest.requireActual<
      typeof C7524ExecutionEnginePipelinesParsePipeline
    >('@canopy/execution-engine/pipelines/parse-pipeline');
    type Pipeline = C7524ExecutionEngineTypesPipeline.Pipeline;
    type PipelineDefinition = C7524ProtocolCanopyCore.PipelineDefinition;
    type PipelineDefinitionImportParams =
      C7524ProtocolCanopyCore.PipelineDefinitionImportParams;
    type PipelineDefinitionImportResult =
      C7524ProtocolCanopyCore.PipelineDefinitionImportResult;
    type PipelineDefinitionWriteOperation =
      C7524PipelineDefinitionDispatch.PipelineDefinitionWriteOperation;
    type PipelineDefinitionWriteRoute =
      C7524PipelineDefinitionDispatch.PipelineDefinitionWriteRoute;

    /** The modules this block stands in for, registered for its cases only. */
    beforeEach(() => {
      jest.doMock('../desktop-runtime-access', () => ({
        getDesktopCanopyRuntime: (): unknown => mockRuntime,
      }));
      jest.doMock('../../pipelines/pipeline-service', () => ({
        getStoredPipelineBySource: (): unknown => ({ success: false }),
      }));
      jest.doMock('../../pipelines/pipeline-definition-presentation', () => ({
        withPipelinePresentation: <T>(run: (presentation: unknown) => T): T =>
          run({}),
      }));
      jest.doMock('../../pipelines/pipeline-enablement-commit', () => ({
        withPipelineEnablementCommit: async (
          run: () => Promise<void>,
        ): Promise<undefined> => {
          await run();
          return undefined;
        },
        adoptRoutedPipelineEnablement: (): void => undefined,
      }));
      jest.doMock('../../pipelines/pipeline-local-metadata-store', () => ({
        readPipelineLocalMetadata: (): unknown => ({}),
        setUserPipelineAgentAuthorIfCurrent: (): string => 'written',
        recordUserPipelineMarkerUnconfirmed: (): void => undefined,
      }));
      jest.doMock('@canopy/execution-engine/pipelines/store', () => ({
        ...jest.requireActual<typeof C7524WPStoreModule>(
          '@canopy/execution-engine/pipelines/store',
        ),
        saveStoredPipeline: (...args: unknown[]): unknown =>
          mockSaveStoredPipeline(...args),
      }));
      jest.doMock('../../pipelines/pipeline-install-intents', () => ({
        ...jest.requireActual<object>(
          '../../pipelines/pipeline-install-intents',
        ),
        whenPipelineInstallsRecovered: (): Promise<void> => Promise.resolve(),
        settleLiveCommittedImportIntent: (intentId: string): Promise<void> =>
          mockSettleCommittedImport(intentId),
      }));
      jest.doMock('../../pipelines/pipeline-upsert-intents', () => ({
        ...jest.requireActual<object>(
          '../../pipelines/pipeline-upsert-intents',
        ),
        getPipelineUpsertIntentStore: (): unknown => mockUpsertIntents,
      }));
      jest.doMock('../../pipelines/core-pipeline-definition-sources', () => {
        const actual = jest.requireActual<typeof C7524WPSourcesModule>(
          '../../pipelines/core-pipeline-definition-sources',
        );
        return {
          ...actual,
          withPipelineImportBoundaryContext: <T>(
            context: C7524WPSourcesModule.PipelineImportBoundaryContext,
            run: () => Promise<T>,
          ): Promise<T> => {
            mockImportBoundaries.push(context);
            return actual.withPipelineImportBoundaryContext(context, run);
          },
        };
      });
      jest.doMock('../../lib/main-process-logging', () => ({
        ...jest.requireActual<object>('../../lib/main-process-logging'),
        logMainProcessWarn: (...args: unknown[]): void => {
          mockWarn(...args);
        },
      }));
    });
    afterEach(() => {
      jest.dontMock('../desktop-runtime-access');
      jest.dontMock('../../pipelines/pipeline-service');
      jest.dontMock('../../pipelines/pipeline-definition-presentation');
      jest.dontMock('../../pipelines/pipeline-enablement-commit');
      jest.dontMock('../../pipelines/pipeline-local-metadata-store');
      jest.dontMock('@canopy/execution-engine/pipelines/store');
      jest.dontMock('../../pipelines/pipeline-install-intents');
      jest.dontMock('../../pipelines/pipeline-upsert-intents');
      jest.dontMock('../../pipelines/core-pipeline-definition-sources');
      jest.dontMock('../../lib/main-process-logging');
      // Release the case's registry (all of main) so cases don't pile up.
      importRemotePipeline = undefined as never;
      saveUserPipeline = undefined as never;
      writeInstalledDefinition = undefined as never;
      setPipelineDefinitionRouteProvider = undefined as never;
      noteRoutedRemoteImportRead = undefined as never;
    });

    let mockRuntime: {
      instruction: jest.Mock;
      pipelineDefinitionReplays: { isReceiptStored: jest.Mock };
    };
    const mockSaveStoredPipeline = jest.fn();
    const mockSettleCommittedImport = jest.fn<Promise<void>, [string]>(() =>
      Promise.resolve(),
    );
    const mockUpsertIntents = {
      writeIntent: jest.fn(() => Promise.resolve()),
      removeIntent: jest.fn(() => Promise.resolve()),
    };
    // The import's boundary as main's import runs under it, so a case can play
    // the in-process install that defers its version-7 receipt.
    const mockImportBoundaries: { committedIntentId?: string }[] = [];
    const mockWarn = jest.fn();

    /*
     * CAN-7524 with CAN-8244: where the daemon owns the definitions, main's
     * write boundaries stay out of the daemon's writes. A routed save writes no
     * sealed upsert intent and asks main's receipts nothing; a routed import
     * waits for the daemon's receipt before retiring its version-7 intent.
     * The daemon holds receipts on macOS, Linux and Windows.
     */

    type Dispatch = typeof C7524WPDispatchModule;
    let importRemotePipeline: Dispatch['importRemotePipeline'];
    let saveUserPipeline: Dispatch['saveUserPipeline'];
    let writeInstalledDefinition: Dispatch['writeInstalledDefinition'];
    let setPipelineDefinitionRouteProvider: Dispatch['setPipelineDefinitionRouteProvider'];
    let noteRoutedRemoteImportRead: (typeof C7524WPRoutedImportModule)['noteRoutedRemoteImportRead'];

    const RAW = [
      'name: Release',
      'on: dispatch',
      'jobs:',
      '  main:',
      '    steps:',
      '      - id: note',
      '        run: echo release',
      '',
    ].join('\n');
    const PIPELINE: Pipeline = parsePipelineText(RAW);
    const VERSION = 'definition_only:v1';
    const SHARE = 'public-share:share-1';
    const INPUT = {
      name: 'Release',
      description: 'Ships it',
      icon: 'rocket',
      content: PIPELINE,
      rawContent: RAW,
    };
    const share = {
      remoteDefinitionId: SHARE,
      expectedRemoteVersion: VERSION,
      nameOverride: null,
    };

    function definition(definitionId: string): PipelineDefinition {
      return {
        definitionId,
        name: 'Release',
        description: 'Ships it',
        icon: 'rocket',
        revision: 1,
        createdAt: null,
        updatedAt: null,
        triggerTypes: ['dispatch'],
        executionScopes: [],
        document: RAW,
      } as unknown as PipelineDefinition;
    }

    function imported(definitionId: string): PipelineDefinitionImportResult {
      return {
        definition: definition(definitionId),
        remoteDefinitionId: SHARE,
        remoteVersion: VERSION,
      };
    }

    interface FakeRoute extends PipelineDefinitionWriteRoute {
      import: jest.MockedFunction<PipelineDefinitionWriteRoute['import']>;
      upsert: jest.MockedFunction<PipelineDefinitionWriteRoute['upsert']>;
    }

    function fakeRoute(
      served: readonly PipelineDefinitionWriteOperation[],
    ): FakeRoute {
      return {
        serves: (operation) => served.includes(operation),
        clientInstanceId: 'owner-client',
        upsert: jest.fn(),
        delete: jest.fn(),
        duplicate: jest.fn(),
        setEnabled: jest.fn(),
        import: jest.fn(),
        preparedImports: () => Promise.resolve(),
      };
    }

    /**
     * Main's core import as the share install runs it: read, write the
     * install's definition, and defer the version-7 receipt to the settle.
     */
    function mainCoreImportsDeferringItsReceipt(): void {
      mockRuntime.instruction.mockImplementation(
        async (
          _operation: string,
          params: PipelineDefinitionImportParams,
        ): Promise<PipelineDefinitionImportResult> => {
          noteRoutedRemoteImportRead({
            remoteVersion: VERSION,
            installTarget: null,
          });
          const saved = await writeInstalledDefinition(INPUT, {
            id: 'chosen-1',
          });
          if (!saved.success || !saved.data) throw new Error('not saved');
          const boundary = mockImportBoundaries.at(-1);
          if (boundary) boundary.committedIntentId = 'intent-7';
          return {
            ...imported(saved.data.id),
            remoteDefinitionId: params.remoteDefinitionId,
          };
        },
      );
    }

    beforeEach(async () => {
      mockRuntime = {
        instruction: jest.fn(),
        pipelineDefinitionReplays: { isReceiptStored: jest.fn(() => false) },
      };
      mockSaveStoredPipeline.mockReset();
      mockSettleCommittedImport.mockReset().mockResolvedValue(undefined);
      mockUpsertIntents.writeIntent.mockClear();
      mockUpsertIntents.removeIntent.mockClear();
      mockWarn.mockReset();
      mockImportBoundaries.length = 0;
      await jest.isolateModulesAsync(async () => {
        ({
          importRemotePipeline,
          saveUserPipeline,
          writeInstalledDefinition,
          setPipelineDefinitionRouteProvider,
        } = await import('../pipeline-definition-dispatch'));
        ({ noteRoutedRemoteImportRead } =
          await import('../../pipelines/installed-definition-writes'));
      });
    });

    describe('a routed save under the sealed upsert boundary (CAN-7524 with CAN-8244)', () => {
      it('writes no upsert intent and asks main’s receipts nothing for a keyed save on the route', async () => {
        const route = fakeRoute(['upsert']);
        route.upsert.mockResolvedValue({ definition: definition('b') });
        setPipelineDefinitionRouteProvider(() => route);

        const saved = await saveUserPipeline({
          id: 'b',
          expectedRevision: 1,
          name: 'Release',
          description: '',
          icon: '',
          content: PIPELINE,
          idempotencyKey: 'draft-save-key',
          draftKey: 'draft-1',
        });

        expect(saved).toMatchObject({ success: true, data: { id: 'b' } });
        expect(route.upsert).toHaveBeenCalledTimes(1);
        expect(route.upsert.mock.calls[0]?.[1]?.metadata?.idempotencyKey).toBe(
          'draft-save-key',
        );
        expect(mockRuntime.instruction).not.toHaveBeenCalled();
        expect(
          mockRuntime.pipelineDefinitionReplays.isReceiptStored,
        ).not.toHaveBeenCalled();
        expect(mockUpsertIntents.writeIntent).not.toHaveBeenCalled();
        expect(mockUpsertIntents.removeIntent).not.toHaveBeenCalled();
      });
    });

    describe('a routed import’s version-7 intent (CAN-7524 with CAN-8244)', () => {
      it('retains the import intent when the daemon committed without a durable receipt', async () => {
        const route = fakeRoute(['import']);
        setPipelineDefinitionRouteProvider(() => route);
        route.import.mockResolvedValue({
          ...imported('chosen-1'),
          receiptStored: false,
        });
        mainCoreImportsDeferringItsReceipt();
        await importRemotePipeline({
          ...share,
          idempotencyKey: 'unknown-durability',
        });
        expect(mockSettleCommittedImport).not.toHaveBeenCalled();
        expect(mockWarn).toHaveBeenCalledWith(
          expect.stringContaining('retaining version-7 intent'),
          { intentId: 'intent-7' },
        );
      });

      it('settles on the daemon’s durable acknowledgement, never asking main’s receipts', async () => {
        const route = fakeRoute(['import']);
        setPipelineDefinitionRouteProvider(() => route);
        route.import.mockResolvedValue({
          ...imported('chosen-1'),
          receiptStored: true,
        });
        mainCoreImportsDeferringItsReceipt();

        await expect(
          importRemotePipeline({ ...share, idempotencyKey: 'routed-v7-key' }),
        ).resolves.toMatchObject({ id: 'chosen-1' });

        expect(mockImportBoundaries).toHaveLength(1);
        expect(route.import).toHaveBeenCalledTimes(1);
        expect(mockSettleCommittedImport).toHaveBeenCalledTimes(1);
        expect(mockSettleCommittedImport).toHaveBeenCalledWith('intent-7');
        expect(
          mockRuntime.pipelineDefinitionReplays.isReceiptStored,
        ).not.toHaveBeenCalled();
        expect(mockWarn).not.toHaveBeenCalled();
      });

      it('keeps the intent in process until main’s own receipts hold it, as before', async () => {
        mockSaveStoredPipeline.mockReturnValue({
          success: true,
          data: { id: 'chosen-1', revision: 1 },
        });
        mainCoreImportsDeferringItsReceipt();

        await importRemotePipeline({
          ...share,
          idempotencyKey: 'local-v7-key',
        });
        expect(
          mockRuntime.pipelineDefinitionReplays.isReceiptStored,
        ).toHaveBeenCalledWith(
          'core.pipeline.definition.import',
          expect.any(String),
        );
        expect(mockSettleCommittedImport).not.toHaveBeenCalled();
        expect(mockWarn).toHaveBeenCalledWith(
          expect.stringContaining('retaining version-7 intent for recovery'),
          { intentId: 'intent-7' },
        );

        mockRuntime.pipelineDefinitionReplays.isReceiptStored.mockReturnValue(
          true,
        );
        await importRemotePipeline({
          ...share,
          idempotencyKey: 'local-v7-key-2',
        });
        expect(mockSettleCommittedImport).toHaveBeenCalledTimes(1);
        expect(mockSettleCommittedImport).toHaveBeenCalledWith('intent-7');
      });
    });

    describe('where main keeps its write receipts (CAN-7524 with CAN-8244)', () => {
      async function hostOn(
        os: 'darwin' | 'linux' | 'win32',
      ): Promise<typeof C7524WPAdapterModule.desktopPipelineDefinitionHost> {
        jest.doMock('@canopy/core-platform/host-platform', () => ({
          ...jest.requireActual<object>('@canopy/core-platform/host-platform'),
          hostOperatingSystem: (): string => os,
        }));
        try {
          const loaded: {
            host?: typeof C7524WPAdapterModule.desktopPipelineDefinitionHost;
          } = {};
          await jest.isolateModulesAsync(async () => {
            loaded.host = (
              await import('../core-pipeline-definition-adapter')
            ).desktopPipelineDefinitionHost;
          });
          if (!loaded.host) throw new Error('The adapter did not load.');
          return loaded.host;
        } finally {
          jest.dontMock('@canopy/core-platform/host-platform');
        }
      }

      it.each(['darwin', 'linux', 'win32'] as const)(
        'keeps no replay store on %s, where the daemon keeps the receipts',
        async (os) => {
          const host = await hostOn(os);
          // Main keeps no receipts store of its own on any platform
          // (CAN-9910): its in-process replay store is gone.
          expect(host).not.toHaveProperty('replays');
          expect(host.beforeAdmitWrite).toEqual(expect.any(Function));
        },
      );
    });
  });

  describe('platform-scoped storage callers, from their golden (CAN-7524)', () => {
    const { existsSync, readdirSync, readFileSync } =
      jest.requireActual<typeof C7524NodeFs>('node:fs');
    const nodePath = jest.requireActual<typeof C7524NodePath>('node:path');
    const ts = jest.requireActual<typeof C7524Typescript>('typescript');
    type TsNode = C7524Typescript.Node;
    const { STORAGE_OWNERSHIP } = jest.requireActual<
      typeof C7524CoreRuntimeStorage
    >('@canopy/core-runtime/storage');
    // CAN-7524 (3 Dec): a row with legacyPlatforms is decided only with the
    // platform its caller's host passes. A production call that can reach such a
    // row without one is refused at runtime as platform_required; this golden
    // makes it fail here first. Every non-test source is parsed and every call to
    // the storage authority is checked: it passes a platform, or names a row
    // without legacyPlatforms, or is a reviewed site below whose namespace is
    // never a platform-scoped row. A new caller of either kind fails until it
    // passes the platform or is reviewed into the list.

    const ROOT = nodePath.join(__dirname, '..', '..', '..', '..', '..', '..');

    /** Each authority function and the index of its platform argument. */
    const PLATFORM_ARGUMENT: ReadonlyMap<string, number> = new Map([
      ['evaluateStorageWrite', 3],
      ['assertStorageWriteAllowed', 3],
      ['evaluateAdmittedWriter', 4],
      ['assertAdmittedWriter', 4],
      ['isDaemonPipelineDefinitionOwner', 0],
    ]);

    const SCOPED: ReadonlySet<string> = new Set(
      STORAGE_OWNERSHIP.filter(
        (row) =>
          'legacyPlatforms' in row &&
          (row.legacyPlatforms as readonly string[]).length > 0,
      ).map((row) => row.id),
    );

    /**
     * Calls whose namespace is a variable and that pass no platform, each
     * reviewed to name only rows without legacyPlatforms. `file | argument`.
     */
    const REVIEWED_UNSCOPED: ReadonlySet<string> = new Set([
      // CHAT_WRITE_NAMESPACES: the chat rows, none platform-scoped.
      'apps/core-daemon/src/chat-host-lifecycle.ts | namespace',
      // These hosts check only chat_storage_v2 and chat_storage_manifests.
      // Neither row has legacyPlatforms.
      'apps/core-daemon/src/chat-host-live-turns.ts | namespace',
      'apps/core-daemon/src/chat-host-messaging.ts | namespace',
      'apps/core-daemon/src/chat-host-queue.ts | namespace',
      'apps/core-daemon/src/chat-host-reconcile.ts | namespace',
      'apps/core-daemon/src/chat-host-sessions.ts | namespace',
      'apps/core-daemon/src/chat-turn-launch.ts | namespace',
      // CHAT_WRITE_NAMESPACES and LOCATION_NAMESPACES name only rows without legacyPlatforms.
      'apps/core-daemon/src/chat-host-scope.ts | namespace',
      'apps/core-daemon/src/chat-host-turn-cancel.ts | namespace',
      // CODE_STORE names only workspace_notes and workspace_prompts.
      // Neither row has legacyPlatforms.
      'apps/desktop-app/src/main/canopy-runtime/core-workspace-note-items-host.ts | CODE_STORE[kind]',
      'apps/desktop-app/src/main/lib/code-review-namespace-reconciliation.ts | namespace',
      'apps/desktop-app/src/main/lib/code-review-storage-admission.ts | namespace',
      'apps/desktop-app/src/main/plugins/plugin-catalog-store.ts | namespace',
      'packages/core-runtime/src/node/agent/hosting.ts | namespace',
      // CAN-4735: the file annotations owner flip names only file_annotations,
      // a row with no legacyPlatforms.
      'packages/core-runtime/src/node/annotations/owner-flip-activation.ts | NAMESPACE_ID',
      // PluginCacheDocument is limited to the unscoped plugins_cache and plugin_cache_index rows.
      'packages/core-runtime/src/node/catalog/plugin-cache-store.ts | document',
      // CAN-9905: the Labs store names only its three labs_experiment_* rows,
      // none with legacyPlatforms.
      'packages/core-runtime/src/node/labs/store.ts | namespace',
      'packages/core-runtime/src/node/preferences/daemon-document.ts | CLAIM.namespace',
      'packages/core-runtime/src/node/preferences/daemon-writer-row.ts | DAEMON_PREFERENCES_CLAIM.namespace',
      'packages/core-runtime/src/node/preferences/owner-flip-activation.ts | PREFERENCES_NAMESPACE_ID',
      'packages/core-runtime/src/node/terminal/record/repository.ts | CLAIM.namespace',
      'packages/core-runtime/src/node/w5/cold-authority.ts | namespace',
      'packages/core-runtime/src/node/w5/commit-log-file-store.ts | target.namespace',
      'packages/core-runtime/src/node/w5/record-port/authority.ts | namespace',
      'packages/core-runtime/src/node/w5/storage-binding.ts | namespace',
      'packages/core-runtime/src/node/w5/workspace-metadata/daemon-binding.ts | namespace',
      'packages/core-runtime/src/node/w5/workspace-metadata/daemon-binding.ts | target.namespace',
      'packages/desktop-shared/src/node/w5-routed-writes/selector.ts | namespace',
    ]);

    function sourceFiles(directory: string): string[] {
      return readdirSync(directory, { withFileTypes: true }).flatMap(
        (entry) => {
          const path = nodePath.join(directory, entry.name);
          if (entry.isDirectory())
            return entry.name === '__tests__' || entry.name === 'node_modules'
              ? []
              : sourceFiles(path);
          return /\.tsx?$/.test(entry.name) &&
            !/\.(test|d)\.tsx?$/.test(entry.name)
            ? [path]
            : [];
        },
      );
    }

    function productionSources(): string[] {
      return ['apps', 'packages'].flatMap((top) =>
        readdirSync(nodePath.join(ROOT, top), { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => nodePath.join(ROOT, top, entry.name, 'src'))
          .filter((src) => existsSync(src))
          .flatMap(sourceFiles),
      );
    }

    interface Finding {
      readonly site: string;
      readonly reason: string;
    }

    function findings(): {
      checked: number;
      found: Finding[];
      reviewed: Set<string>;
    } {
      const found: Finding[] = [];
      const reviewed = new Set<string>();
      let checked = 0;
      for (const path of productionSources()) {
        const file = nodePath
          .relative(ROOT, path)
          .split(nodePath.sep)
          .join('/');
        if (file === 'packages/core-runtime/src/storage/writer-authority.ts')
          continue;
        const text = readFileSync(path, 'utf8');
        if (![...PLATFORM_ARGUMENT.keys()].some((name) => text.includes(name)))
          continue;
        const source = ts.createSourceFile(
          path,
          text,
          ts.ScriptTarget.Latest,
          true,
        );
        const visit = (node: TsNode): void => {
          if (
            ts.isCallExpression(node) &&
            ts.isIdentifier(node.expression) &&
            PLATFORM_ARGUMENT.has(node.expression.text)
          ) {
            checked += 1;
            const index = PLATFORM_ARGUMENT.get(node.expression.text) ?? 0;
            const line =
              source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
            const site = `${file}:${line}`;
            const namespace = node.arguments[0];
            if (node.arguments.length > index) {
              ts.forEachChild(node, visit);
              return;
            }
            if (node.expression.text === 'isDaemonPipelineDefinitionOwner')
              found.push({ site, reason: 'passes no platform' });
            else if (namespace && ts.isStringLiteral(namespace)) {
              if (SCOPED.has(namespace.text))
                found.push({
                  site,
                  reason: `decides ${namespace.text}, which has legacyPlatforms, without a platform`,
                });
            } else {
              const key = `${file} | ${namespace?.getText(source) ?? ''}`;
              if (REVIEWED_UNSCOPED.has(key)) reviewed.add(key);
              else
                found.push({
                  site,
                  reason: `names a variable namespace (${key}) without a platform and is not reviewed`,
                });
            }
          }
          ts.forEachChild(node, visit);
        };
        visit(source);
      }
      return { checked, found, reviewed };
    }

    describe('platform-scoped rows are decided only with a platform (CAN-7524)', () => {
      const result = findings();

      it('finds pipeline_definitions and its replays fully daemon-owned (no legacyPlatforms, CAN-9910)', () => {
        expect([...SCOPED]).not.toContain('pipeline_definitions');
        expect([...SCOPED]).not.toContain('pipeline_definition_replays');
      });

      it('has every production authority call pass the platform, name an unscoped row, or be reviewed', () => {
        expect(result.checked).toBeGreaterThan(20);
        expect(result.found).toEqual([]);
      });

      it('keeps no stale reviewed site', () => {
        expect(
          [...REVIEWED_UNSCOPED].filter((key) => !result.reviewed.has(key)),
        ).toEqual([]);
      });
    });
  });

  describe('older app and CLI writes, from the owner-records qualification (CAN-7690, CAN-7524)', () => {
    const { createHash } =
      jest.requireActual<typeof C7524NodeCrypto>('node:crypto');
    const {
      existsSync,
      mkdirSync,
      mkdtempSync,
      readFileSync,
      readdirSync,
      rmSync,
      statSync,
      writeFileSync,
    } = jest.requireActual<typeof C7524NodeFs>('node:fs');
    const { tmpdir } = jest.requireActual<typeof C7524NodeOs>('node:os');
    const nodePath = jest.requireActual<typeof C7524NodePath>('node:path');
    const { STORAGE_OWNERSHIP } = jest.requireActual<
      typeof C7524CoreRuntimeStorageStorageOwnershipGenerated
    >('@canopy/core-runtime/storage/storage-ownership.generated');
    const { resetResolvedCanopyDataDirCache } = jest.requireActual<
      typeof C7524ExecutionEngineCanopyPaths
    >('@canopy/execution-engine/canopy-paths');
    const { seedAsDefinitionsWriter } = jest.requireActual<
      typeof C7524ExecutionEngineNodePipelinesTestsPipelineDefinitionsSeed
    >(
      '@canopy/execution-engine/node/pipelines/__tests__/pipeline-definitions-seed',
    );
    const pipelinePaths = jest.requireActual<
      typeof C7524ExecutionEnginePipelinesConfigPaths
    >('@canopy/execution-engine/pipelines/config-paths');
    const { parsePipelineText } = jest.requireActual<
      typeof C7524ExecutionEnginePipelinesParsePipeline
    >('@canopy/execution-engine/pipelines/parse-pipeline');
    const {
      deleteStoredPipeline,
      saveStoredPipeline,
      withStoredPipelineWriter,
    } = jest.requireActual<typeof C7524ExecutionEnginePipelinesStore>(
      '@canopy/execution-engine/pipelines/store',
    );
    const { desktopPipelineDefinitionHost } = jest.requireActual<
      typeof C7524CorePipelineDefinitionAdapter
    >('../core-pipeline-definition-adapter');

    const desktopPaths =
      jest.requireActual<typeof C7524LibPaths>('../../lib/paths');
    beforeEach(() => {
      jest
        .spyOn(desktopPaths, 'getPipelineDefinitionReplaysFilePath')
        .mockImplementation(
          (): string => `${mockRoot}/pipeline-definition-replays.json`,
        );
    });
    afterEach(() => {
      jest
        .mocked(desktopPaths.getPipelineDefinitionReplaysFilePath)
        .mockRestore();
    });

    let mockRoot = '';

    /*
     * CAN-7690, flipped by CAN-7524: Electron main and the CLI used to write the
     * definitions store through the execution-engine environment, and Electron
     * main the definition receipts through its own store, each refusing once
     * the row's owner record named the daemon. The daemon is now the only
     * writer of both, so neither host writes either one, with or without a
     * record, and the definitions they need are seeded through the daemon's
     * store. Main keeps its setEnabled receipts in memory.
     */

    const TEXT =
      'name: Alpha\non: dispatch\njobs:\n  run:\n    steps:\n      - run: echo alpha\n';

    function record(namespaceId: string, toOwner: 'daemon' | 'legacy'): void {
      const path = nodePath.join(
        mockRoot,
        'storage-records',
        namespaceId,
        'owner-flip.json',
      );
      mkdirSync(nodePath.join(path, '..'), { recursive: true });
      writeFileSync(
        path,
        JSON.stringify({
          namespaceId,
          fromOwner: toOwner === 'daemon' ? 'legacy' : 'daemon',
          toOwner,
          workPackage: 'W6',
          backupRecord: `storage-records/${namespaceId}/namespace-backup.json#sha256:${'a'.repeat(64)}`,
          flippedAt: '2026-11-24T10:00:00.000Z',
        }),
      );
    }

    /** Every file under the root but the owner records, by path and digest. */
    function tree(): Record<string, string> {
      const files: Record<string, string> = {};
      const walk = (folder: string): void => {
        for (const name of readdirSync(folder)) {
          const path = nodePath.join(folder, name);
          if (nodePath.relative(mockRoot, path) === 'storage-records') continue;
          if (statSync(path).isDirectory()) walk(path);
          else
            files[nodePath.relative(mockRoot, path)] = createHash('sha256')
              .update(readFileSync(path))
              .digest('hex');
        }
      };
      walk(mockRoot);
      return files;
    }

    const input = (name: string): Parameters<typeof saveStoredPipeline>[0] => ({
      name,
      description: '',
      icon: '',
      content: parsePipelineText(TEXT),
      rawContent: TEXT,
    });

    function save(name: string): ReturnType<typeof saveStoredPipeline> {
      return saveStoredPipeline(input(name));
    }

    /** A definition on disk, written by the daemon's store. */
    function seeded(name: string): string {
      const created = seedAsDefinitionsWriter((store) =>
        store.saveStoredPipeline(input(name)),
      );
      if (!created.success || !created.data) throw new Error(created.error);
      return created.data.id;
    }

    const RECORDS = ['absent', 'legacy', 'daemon'] as const;

    function withRecord(
      which: (typeof RECORDS)[number],
      namespaceId: string,
    ): void {
      rmSync(nodePath.join(mockRoot, 'storage-records'), {
        recursive: true,
        force: true,
      });
      if (which !== 'absent') record(namespaceId, which);
    }

    // Read when each case starts, not when the file is collected: the file's
    // beforeAll sets the golden world's data root after collection, and later
    // describes read that root's workspaces/index.json.
    let previousDataDir: string | undefined;

    beforeEach(() => {
      previousDataDir = process.env.CANOPY_DATA_DIR;
      mockRoot = mkdtempSync(nodePath.join(tmpdir(), 'owner-records-hosts-'));
      process.env.CANOPY_DATA_DIR = mockRoot;
      resetResolvedCanopyDataDirCache();
      jest
        .spyOn(pipelinePaths, 'getUserPipelinesDir')
        .mockReturnValue(nodePath.join(mockRoot, 'pipelines'));
      jest
        .spyOn(pipelinePaths, 'getUserPipelineIndexPath')
        .mockReturnValue(nodePath.join(mockRoot, 'pipelines', 'index.json'));
    });

    afterEach(() => {
      jest.restoreAllMocks();
      if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previousDataDir;
      resetResolvedCanopyDataDirCache();
      rmSync(mockRoot, { recursive: true, force: true });
    });

    describe('older app and CLI writes refused once the daemon owns a pipeline store (CAN-7690, CAN-7524)', () => {
      it.each(RECORDS)(
        'refuses every write to the definitions store with the owner record %s, writing nothing',
        (which) => {
          const id = seeded('Alpha');
          withRecord(which, 'pipeline_definitions');
          const before = tree();
          expect(save('Beta').success).toBe(false);
          expect(deleteStoredPipeline(id).success).toBe(false);
          expect(tree()).toEqual(before);
        },
      );

      it('keeps Electron main’s receipts in memory: its host carries no receipt store, so it never writes the receipts file', () => {
        // Dropped by design (CAN-7524), not weakened: main persisted its
        // receipts beside the daemon's, two writers on one file.
        expect(desktopPipelineDefinitionHost).not.toHaveProperty('replays');
        expect(
          existsSync(
            nodePath.join(mockRoot, 'pipeline-definition-replays.json'),
          ),
        ).toBe(false);
      });

      it.each(RECORDS)(
        'refuses the desktop CLI by name with the owner record %s, writing nothing',
        (which) => {
          const asCli = <T>(run: () => T): T =>
            withStoredPipelineWriter(
              {
                writer: 'desktop_cli',
                ownership: STORAGE_OWNERSHIP,
                platform: 'darwin',
              },
              run,
            );
          const id = seeded('Alpha');
          withRecord(which, 'pipeline_definitions');
          const before = tree();
          expect(asCli(() => save('Beta')).success).toBe(false);
          expect(asCli(() => deleteStoredPipeline(id)).success).toBe(false);
          expect(tree()).toEqual(before);
        },
      );
    });
  });
});

import type * as MigrationLaunchNodeFs from 'node:fs';
import type * as MigrationLaunchNodeFsPromises from 'node:fs/promises';
import type * as MigrationLaunchNodeOs from 'node:os';
import type * as MigrationLaunchNodeStream from 'node:stream';
import type * as MigrationLaunchChannel from '../migration-channel';
import type * as MigrationLaunchHost from '../electron-daemon-host';
import type * as MigrationLaunchDiagnostics from '../daemon-start-diagnostics';
import type * as MigrationLaunchPlatform from '@canopy/core-platform';
import type * as MigrationLaunchTransport from '@canopy/core-transport/node/migration-channel';
import type * as MigrationLaunchRecords from '@canopy/core-transport/node/migration-records';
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
  const { openMigrationChannel } = jest.requireActual<
    typeof MigrationLaunchRecords
  >('@canopy/core-transport/node/migration-records');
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

  /** The daemon's captured code identity, signed as expected but for `cdhash`. */
  const daemonCapture = (cdhash: string): unknown => ({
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
        cdhash,
      },
      requirement: {
        text: migrationDaemonRequirement(expected),
        satisfied: true,
      },
      staticCheck: 'not-run',
    },
  });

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
   * the frames each spawn sent. The daemon holds its prelude for preludeDelayMs,
   * as it does while its vault read runs. `v2` is a Windows launch over CAN-5865
   * Unit B's records, whose launcher bytes land in `wire`.
   */
  async function spawnEach(
    deviceKey: DeviceKey,
    answers: readonly Answer[],
    preludeDelayMs = 0,
    version: 'v1' | 'v2' = 'v1',
    wire: Buffer[] = [],
  ): Promise<LauncherFrame[][]> {
    const sent: LauncherFrame[][] = [];
    let answer: Answer = 'exists';
    let frames: LauncherFrame[] = [];
    const capture = jest
      .spyOn(platform, 'peerCaptureFor')
      .mockReturnValue(daemonCapture('a'.repeat(40)));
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
      ...(version === 'v2' && { os: 'win32' as const }),
      peerIdentity: {
        claimLauncherChannel: jest.fn(),
        captureLauncherEvidence: jest.fn(),
        captureDaemonEvidence: () => ({
          ok: true,
          evidence: { role: 'daemon', ...token },
        }),
        readStaticCdhash: jest.fn(),
        readSealedDaemonCdhash: jest.fn(),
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
        channel = {
          ...launcher,
          write: (bytes, signal): Promise<void> => {
            wire.push(Buffer.from(bytes));
            return launcher.write(bytes, signal);
          },
        };
        const framing = new Promise((resolve) =>
          setTimeout(resolve, preludeDelayMs),
        ).then(() =>
          version === 'v2'
            ? openMigrationChannel(
                daemon,
                'daemon',
                () => true,
                AbortSignal.timeout(2000),
                { version, auth },
              )
            : migrationFirstFrame(
                daemon,
                'daemon',
                () => true,
                AbortSignal.timeout(2000),
              ),
        );
        const serving = Promise.resolve(
          serveCanopyControlStream({
            stream: {
              signal: new AbortController().signal,
              read: async (options) => (await framing).read(options?.signal),
              // The daemon's prelude goes first, as in the daemon's own framing.
              write: async (bytes) => {
                const framed = await framing;
                // v2 seals every byte after its prelude.
                return version === 'v2'
                  ? framed.write(bytes)
                  : daemon.write(bytes);
              },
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

  // CAN-9055 B3: the prelude shares the launch deadline; no shorter clock
  // fails a daemon whose startup and vault read run long.
  it('migrates when the daemon prelude arrives after 2 s, inside the launch deadline', async () => {
    const read = savedKey();
    const [frames] = await spawnEach({ read }, ['imported'], 2_500);
    expect(types(frames)).toEqual(['hello', 'import']);
    expect(read).toHaveBeenCalledTimes(1);
  }, 15_000);

  it('keeps the key after a refused import, so a re-spawn sends it again', async () => {
    const read = savedKey();
    const [one, two] = await spawnEach({ read }, ['refused', 'exists']);
    expect(types(one)).toEqual(['hello', 'import']);
    expect(types(two)).toEqual(['hello', 'import']);
    expect(read).toHaveBeenCalledTimes(2);
  });

  // CAN-9055 B1: the expected cdhash is what admits the daemon (migration-admission code:binding).
  // B3: an uncaptured peer is unproven too, and so is a daemon that refuses
  // the launcher after the preludes. None gets a key, and (reversed Dec 16 with
  // Val's sign-off, after internal 642 killed every such daemon) each keeps its
  // owned launch with no migration, as a declined copy does. Each reports its
  // step and closed reason.
  it.each([
    [
      'whose captured cdhash is not the expected one',
      'b'.repeat(40),
      { ok: true, evidence: { role: 'daemon', ...token } } as const,
      true,
      { stage: 'authenticate', reason: 'code:binding' },
    ],
    [
      'whose peer evidence cannot be captured',
      'a'.repeat(40),
      { ok: false, reason: 'not_running' } as const,
      true,
      { stage: 'peer', reason: 'not_running' },
    ],
    [
      'that refuses the launcher after the preludes',
      'a'.repeat(40),
      { ok: true, evidence: { role: 'daemon', ...token } } as const,
      false,
      { stage: 'handshake', reason: 'error' },
    ],
  ])(
    'keeps the launch without migration from a daemon %s, reads no key and reports why',
    async (_label, cdhash, evidence, daemonAdmits, outcome) => {
      const report = jest.fn();
      const capture = jest
        .spyOn(platform, 'peerCaptureFor')
        .mockReturnValue(daemonCapture(cdhash));
      const read = savedKey();
      const [daemon, launcher] = bytePair();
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
          spawnWithChannel: () => Promise.resolve({ child, channel: launcher }),
        },
        peerIdentity: {
          claimLauncherChannel: jest.fn(),
          captureLauncherEvidence: jest.fn(),
          captureDaemonEvidence: () => evidence,
          readStaticCdhash: jest.fn(),
          readSealedDaemonCdhash: jest.fn(),
        },
        expected,
        deviceKey: { read },
        report,
      });
      if (!launch) throw new Error('No launch.');
      const prelude = migrationFirstFrame(
        daemon,
        'daemon',
        () => daemonAdmits,
        AbortSignal.timeout(2000),
      ).catch(() => undefined);
      try {
        const spawned = await launch.spawn(
          {
            executable: '/test/daemon',
            args: ['--migration-channel'],
            environment: {},
          },
          auth,
          new AbortController().signal,
        );
        expect(spawned.pid).toBe(token.pid);
        expect(read).not.toHaveBeenCalled();
        expect(child.terminate).not.toHaveBeenCalled();
        const ms: unknown = expect.any(Number);
        expect(report.mock.calls).toEqual([[{ ...outcome, ms }]]);
        const commitSignal = new AbortController().signal;
        spawned.commit(commitSignal);
        expect(child.commit).toHaveBeenCalledWith(commitSignal);
      } finally {
        daemon.close();
        await prelude;
        capture.mockRestore();
      }
    },
  );

  // CAN-9055 B3-pre: a daemon whose slot cannot open closes the channel before
  // any prelude; the launch goes on owned, with no migration and no key read.
  it('keeps a declined launch, reading no key, when the daemon ends the channel before its prelude', async () => {
    const read = savedKey();
    const report = jest.fn();
    const [daemon, launcher] = bytePair();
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
        spawnWithChannel: () => Promise.resolve({ child, channel: launcher }),
      },
      peerIdentity: {
        claimLauncherChannel: jest.fn(),
        captureLauncherEvidence: jest.fn(),
        captureDaemonEvidence: jest.fn(),
        readStaticCdhash: jest.fn(),
        readSealedDaemonCdhash: jest.fn(),
      },
      expected,
      deviceKey: { read },
      report,
    });
    if (!launch) throw new Error('No launch.');
    daemon.close();
    const spawned = await launch.spawn(
      {
        executable: '/test/daemon',
        args: ['--migration-channel'],
        environment: {},
      },
      auth,
      new AbortController().signal,
    );
    expect(spawned.pid).toBe(token.pid);
    expect(read).not.toHaveBeenCalled();
    expect(child.terminate).not.toHaveBeenCalled();
    const ms: unknown = expect.any(Number);
    expect(report.mock.calls).toEqual([[{ stage: 'declined', ms }]]);
    const commitSignal = new AbortController().signal;
    spawned.commit(commitSignal);
    expect(child.commit).toHaveBeenCalledWith(commitSignal);
  });

  // CAN-5865 Unit B (disabled until L10): a Windows launch sends the v2
  // prelude and then only sealed records, so the key never crosses in the clear.
  it('migrates a Windows launch over v2 records, never sending the key in the clear', async () => {
    const read = savedKey();
    const wire: Buffer[] = [];
    const [frames] = await spawnEach({ read }, ['imported'], 0, 'v2', wire);
    expect(types(frames)).toEqual(['hello', 'import']);
    expect(wire[0]).toEqual(Buffer.from('canopy-migration-channel-v2\n'));
    const sent = Buffer.concat(wire);
    // The import frame carries the key base64url-encoded.
    expect(sent.indexOf(Buffer.from('saved-key').toString('base64url'))).toBe(
      -1,
    );
    expect(sent.indexOf('core.vaultMigration.exchange')).toBe(-1);
  });

  it('keeps Darwin on v1: the v1 prelude, and its frames in the clear', async () => {
    const wire: Buffer[] = [];
    await spawnEach({ read: savedKey() }, ['imported'], 0, 'v1', wire);
    expect(wire[0]).toEqual(Buffer.from('canopy-migration-channel-v1\n'));
    const sent = Buffer.concat(wire);
    expect(sent.indexOf('core.vaultMigration.exchange')).not.toBe(-1);
    expect(
      sent.indexOf(Buffer.from('saved-key').toString('base64url')),
    ).not.toBe(-1);
  });

  // A launch and daemon that pick different versions never migrate, and the
  // launch goes on owned, as any refused prelude does.
  it.each([
    ['win32', 'v1'],
    ['darwin', 'v2'],
  ] as const)(
    'keeps a %s launch without migration against a %s daemon, reading no key',
    async (os, daemonVersion) => {
      const report = jest.fn();
      const read = savedKey();
      const [daemon, launcher] = bytePair();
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
          spawnWithChannel: () => Promise.resolve({ child, channel: launcher }),
        },
        peerIdentity: {
          claimLauncherChannel: jest.fn(),
          captureLauncherEvidence: jest.fn(),
          captureDaemonEvidence: jest.fn(),
          readStaticCdhash: jest.fn(),
          readSealedDaemonCdhash: jest.fn(),
        },
        expected,
        deviceKey: { read },
        report,
        os,
      });
      if (!launch) throw new Error('No launch.');
      const prelude = openMigrationChannel(
        daemon,
        'daemon',
        () => true,
        AbortSignal.timeout(2000),
        { version: daemonVersion, auth },
      ).catch(() => undefined);
      try {
        const spawned = await launch.spawn(
          {
            executable: '/test/daemon',
            args: ['--migration-channel'],
            environment: {},
          },
          auth,
          new AbortController().signal,
        );
        expect(spawned.pid).toBe(token.pid);
        expect(read).not.toHaveBeenCalled();
        expect(child.terminate).not.toHaveBeenCalled();
        const ms: unknown = expect.any(Number);
        expect(report.mock.calls).toEqual([
          [{ stage: 'prelude', reason: 'error', ms }],
        ]);
      } finally {
        daemon.close();
        await prelude;
      }
    },
  );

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
    const mint = jest.fn(() => ({ read: jest.fn() }));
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
          migration,
        });
      });
    } finally {
      jest.dontMock('../migration-channel');
      jest.dontMock('../../remote-control/remote-access-store');
      rmSync(dataRoot, { recursive: true, force: true });
    }
    return { launch, mint };
  }

  const hostFacts = (): HostMigration => ({
    peerIdentity: {
      claimLauncherChannel: jest.fn(),
      captureLauncherEvidence: jest.fn(),
      captureDaemonEvidence: jest.fn(),
      readStaticCdhash: jest.fn(),
      readSealedDaemonCdhash: jest.fn(),
    },
    expected,
  });

  // CAN-9055 B3: the shipped role is off while build 642's boot failures are
  // diagnosed, so even given facts no launch is composed and no key is read.
  it('composes no launch and reads no key with the shipped role, even given facts', async () => {
    expect(ELECTRON_MIGRATION_ROLE.enabled).toBe(false);
    const { launch, mint } = await composeHost(hostFacts());
    expect(launch.mock.calls).toEqual([[{ enabled: false }]]);
    expect(mint).not.toHaveBeenCalled();
  });

  it('composes the launch and mints its key source with the role on, given facts', async () => {
    const { launch, mint } = await composeHost(hostFacts(), true);
    expect(launch.mock.calls).toEqual([
      [expect.objectContaining({ enabled: true, expected })],
    ]);
    expect(mint).toHaveBeenCalledTimes(1);
  });

  it('composes no launch and reads no key without facts, even with the role on', async () => {
    const { launch, mint } = await composeHost(undefined, true);
    expect(launch.mock.calls).toEqual([[{ enabled: false }]]);
    expect(mint).not.toHaveBeenCalled();
  });

  // CAN-9055 B3: getHost reads the migration facts off main's thread; a
  // failed read launches the daemon without migration and reports nothing.
  it.each([
    ['launches without migration when the facts read rejects', false],
    ['launches with the facts it reads', true],
  ])('getHost %s', async (_label, read) => {
    const facts = { peerIdentity: {}, expected };
    const host = { name: 'trusted host' };
    const migration = jest.fn(
      (): Promise<typeof facts> =>
        read
          ? Promise.resolve(facts)
          : Promise.reject(new Error('Sealed read failed.')),
    );
    const create = jest.fn<
      Promise<typeof host>,
      [{ readonly migration?: unknown }]
    >(() => Promise.resolve(host));
    const report = jest.fn();
    jest.doMock('../migration-channel', () => ({
      ...jest.requireActual<object>('../migration-channel'),
      packagedDaemonMigration: migration,
    }));
    jest.doMock('../electron-daemon-host', () => ({
      ...jest.requireActual<object>('../electron-daemon-host'),
      createElectronDaemonHost: create,
    }));
    jest.doMock('../daemon-setup-failure-report', () => ({
      ...jest.requireActual<object>('../daemon-setup-failure-report'),
      reportDaemonSetupFailure: report,
    }));
    try {
      await jest.isolateModulesAsync(async () => {
        const access = await import('../electron-daemon-access');
        const pending = access.getElectronDaemonHost();
        const settled = await Promise.race([
          pending.then((resolved): unknown => resolved),
          new Promise((resolve) => setTimeout(resolve, 1000, 'pending')),
        ]);
        expect(settled).toBe(host);
        expect(access.getElectronDaemonHost()).toBe(pending);
        expect(migration).toHaveBeenCalledTimes(1);
        expect(create).toHaveBeenCalledTimes(1);
        expect(create.mock.calls[0]?.[0].migration).toBe(
          read ? facts : undefined,
        );
        expect(access.peekElectronDaemonHost()).toBe(host);
        expect(report).not.toHaveBeenCalled();
      });
    } finally {
      jest.dontMock('../migration-channel');
      jest.dontMock('../electron-daemon-host');
      jest.dontMock('../daemon-setup-failure-report');
    }
  });

  // CAN-9055 B3 over B3-pre: the real host's spawn of an internal migration
  // launch hands the daemon its owner and records the spawn, so it is owned.
  type MigrationSpawn = NonNullable<
    ReturnType<typeof createElectronMigrationLaunch>
  >['spawn'];
  it('owns its migration launch: the handoff carries the owner and the spawn is recorded', async () => {
    const child = {
      pid: 4321,
      exited: new Promise<never>(() => undefined),
      commit: jest.fn(),
      terminate: jest.fn(() => Promise.resolve()),
    };
    const spawn = jest.fn<
      ReturnType<MigrationSpawn>,
      Parameters<MigrationSpawn>
    >(() => Promise.resolve(child));
    jest.doMock('../migration-channel', () => ({
      ...jest.requireActual<object>('../migration-channel'),
      // The shipped role is off (CAN-9055 B3); this case is the launch's own.
      ELECTRON_MIGRATION_ROLE: { enabled: true, reason: 'test' },
      createElectronMigrationLaunch: (options: {
        readonly enabled: boolean;
      }): { spawn: typeof spawn } | undefined =>
        options.enabled ? { spawn } : undefined,
    }));
    jest.doMock('../../remote-control/remote-access-store', () => ({
      ...jest.requireActual<object>('../../remote-control/remote-access-store'),
      createMigrationDeviceKeySource: jest.fn(() => ({ read: jest.fn() })),
    }));
    const dataRoot = mkdtempSync(join(tmpdir(), 'can-9055-owned-'));
    try {
      await jest.isolateModulesAsync(async () => {
        const { createElectronDaemonHost } =
          await import('../electron-daemon-host');
        const host = await createElectronDaemonHost({
          dataRoot,
          executable: '/usr/bin/false',
          migration: {
            peerIdentity: {
              claimLauncherChannel: jest.fn(),
              captureLauncherEvidence: jest.fn(),
              captureDaemonEvidence: jest.fn(),
              readStaticCdhash: jest.fn(),
              readSealedDaemonCdhash: jest.fn(),
            },
            expected,
          },
        });
        expect(host.owner.hasSpawned()).toBe(false);
        await host.launch.ports.supervisor.spawnDaemon({
          executable: '/usr/bin/false',
          args: [],
          signal: new AbortController().signal,
        });
        expect(spawn).toHaveBeenCalledTimes(1);
        const [request] = spawn.mock.calls[0];
        expect(request.environment.CANOPY_DAEMON_CLAIM_HANDOFF).toBe(
          'stdin-migration-v1',
        );
        const handoff: unknown = JSON.parse(request.stdin ?? '');
        const anySecret: unknown = expect.stringMatching(/^[0-9a-f]{64}$/);
        expect(handoff).toMatchObject({ owner: { secret: anySecret } });
        expect(host.owner.hasSpawned()).toBe(true);
      });
    } finally {
      jest.dontMock('../migration-channel');
      jest.dontMock('../../remote-control/remote-access-store');
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  // CAN-9055 B3: the migration launch's channel spawn is diagnosed as the
  // ordinary spawn is (CAN-10181), so a daemon that exits before its prelude
  // leaves its attempt, exit and stderr tail in the start diagnostics.
  it('records a migration launch that exits before its prelude in the start diagnostics', async () => {
    const fs = jest.requireActual<typeof MigrationLaunchNodeFs>('node:fs');
    const { Readable } =
      jest.requireActual<typeof MigrationLaunchNodeStream>('node:stream');
    const [daemonEnd, launcherEnd] = bytePair();
    const spawnWithChannel = jest.fn(() =>
      Promise.resolve({
        child: {
          pid: 4242,
          exited: Promise.resolve({ code: 1, signal: null }),
          stderr: Readable.from([Buffer.from('daemon boom\n')]),
          commit: jest.fn(),
          terminate: jest.fn((): Promise<void> => Promise.resolve()),
        },
        channel: launcherEnd,
      }),
    );
    const services = { spawn: jest.fn(), spawnWithChannel };
    let captured:
      | Parameters<typeof createElectronMigrationLaunch>[0]
      | undefined;
    jest.doMock('@canopy/core-platform', () => ({
      ...jest.requireActual<object>('@canopy/core-platform'),
      createOwnedChildServices: (): typeof services => services,
    }));
    jest.doMock('../migration-channel', () => ({
      ...jest.requireActual<object>('../migration-channel'),
      // The shipped role is off (CAN-9055 B3); this case is the launch's own.
      ELECTRON_MIGRATION_ROLE: { enabled: true, reason: 'test' },
      createElectronMigrationLaunch: (
        options: Parameters<typeof createElectronMigrationLaunch>[0],
      ): undefined => {
        captured = options;
        return undefined;
      },
    }));
    jest.doMock('../../remote-control/remote-access-store', () => ({
      ...jest.requireActual<object>('../../remote-control/remote-access-store'),
      createMigrationDeviceKeySource: jest.fn(() => ({ read: jest.fn() })),
    }));
    const dataRoot = mkdtempSync(join(tmpdir(), 'can-9055-diagnosed-'));
    const logs = join(dataRoot, 'logs');
    try {
      await jest.isolateModulesAsync(async () => {
        const { createElectronDaemonHost } =
          await import('../electron-daemon-host');
        await createElectronDaemonHost({
          dataRoot,
          executable: '/usr/bin/false',
          diagnosticsDirectory: logs,
          migration: {
            peerIdentity: {
              claimLauncherChannel: jest.fn(),
              captureLauncherEvidence: jest.fn(),
              captureDaemonEvidence: jest.fn(),
              readStaticCdhash: jest.fn(),
              readSealedDaemonCdhash: jest.fn(),
            },
            expected,
          },
        });
      });
      // The host's launch options, through the real launch: a declined prelude.
      const launch = captured && createElectronMigrationLaunch(captured);
      if (!launch) throw new Error('No migration launch.');
      daemonEnd.close();
      const spawned = await launch.spawn(
        {
          executable: '/test/daemon',
          args: ['--migration-channel'],
          environment: {},
        },
        auth,
        new AbortController().signal,
      );
      expect(spawned.pid).toBe(4242);
      expect(spawnWithChannel).toHaveBeenCalledWith(
        expect.objectContaining({ captureStderr: true }),
      );
      const log = join(logs, 'background-service.log');
      let lines: unknown[] = [];
      for (let tries = 0; tries < 200 && lines.length === 0; tries++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        // The writer creates the file before it appends its line.
        const text = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
        if (text.endsWith('\n'))
          lines = text
            .trim()
            .split('\n')
            .map((line): unknown => JSON.parse(line));
      }
      const tail: unknown = expect.stringContaining('daemon boom');
      expect(lines).toEqual([
        expect.objectContaining({
          kind: 'attempt',
          daemonPid: 4242,
          stderrTail: tail,
        }),
      ]);
    } finally {
      jest.dontMock('@canopy/core-platform');
      jest.dontMock('../migration-channel');
      jest.dontMock('../../remote-control/remote-access-store');
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  // CAN-9055 (internal 642): a kept launch's daemon names its side of a
  // decline only on stderr, just after it closes the channel. The start
  // diagnostics keep that tail past commit and record it with the launch's
  // closed stage, instead of dropping it with the committed child's buffer.
  it('records a kept launch whose daemon declines the migration, with its stderr reason, in the start diagnostics', async () => {
    const fs = jest.requireActual<typeof MigrationLaunchNodeFs>('node:fs');
    const { Readable } =
      jest.requireActual<typeof MigrationLaunchNodeStream>('node:stream');
    const [daemonEnd, launcherEnd] = bytePair();
    const stderr = new Readable({ read: (): void => undefined });
    const commit = jest.fn();
    const spawnWithChannel = jest.fn(() =>
      Promise.resolve({
        child: {
          pid: 4343,
          // Still running: the fallback keeps it.
          exited: new Promise<{ code: number | null; signal: string | null }>(
            () => undefined,
          ),
          stderr,
          commit,
          terminate: jest.fn((): Promise<void> => Promise.resolve()),
        },
        channel: launcherEnd,
      }),
    );
    const services = { spawn: jest.fn(), spawnWithChannel };
    let captured:
      | Parameters<typeof createElectronMigrationLaunch>[0]
      | undefined;
    jest.doMock('@canopy/core-platform', () => ({
      ...jest.requireActual<object>('@canopy/core-platform'),
      createOwnedChildServices: (): typeof services => services,
    }));
    jest.doMock('../migration-channel', () => ({
      ...jest.requireActual<object>('../migration-channel'),
      // The shipped role is off (CAN-9055 B3); this case is the launch's own.
      ELECTRON_MIGRATION_ROLE: { enabled: true, reason: 'test' },
      createElectronMigrationLaunch: (
        options: Parameters<typeof createElectronMigrationLaunch>[0],
      ): undefined => {
        captured = options;
        return undefined;
      },
    }));
    jest.doMock('../../remote-control/remote-access-store', () => ({
      ...jest.requireActual<object>('../../remote-control/remote-access-store'),
      createMigrationDeviceKeySource: jest.fn(() => ({ read: jest.fn() })),
    }));
    const dataRoot = mkdtempSync(join(tmpdir(), 'can-9055-kept-'));
    const logs = join(dataRoot, 'logs');
    try {
      await jest.isolateModulesAsync(async () => {
        const { createElectronDaemonHost } =
          await import('../electron-daemon-host');
        await createElectronDaemonHost({
          dataRoot,
          executable: '/usr/bin/false',
          diagnosticsDirectory: logs,
          migration: {
            peerIdentity: {
              claimLauncherChannel: jest.fn(),
              captureLauncherEvidence: jest.fn(),
              captureDaemonEvidence: jest.fn(),
              readStaticCdhash: jest.fn(),
              readSealedDaemonCdhash: jest.fn(),
            },
            expected,
          },
        });
      });
      const launch = captured && createElectronMigrationLaunch(captured);
      if (!launch) throw new Error('No migration launch.');
      // The daemon closes its end, then logs why.
      daemonEnd.close();
      setTimeout(() => {
        stderr.push(
          Buffer.from(
            '{"level":"warn","message":"Migration channel declined.","details":{"reason":"slot-unavailable"}}\n',
          ),
        );
      }, 50);
      const spawned = await launch.spawn(
        {
          executable: '/test/daemon',
          args: ['--migration-channel'],
          environment: {},
        },
        auth,
        new AbortController().signal,
      );
      expect(spawned.pid).toBe(4343);
      spawned.commit(new AbortController().signal);
      expect(commit).toHaveBeenCalledTimes(1);
      const log = join(logs, 'background-service.log');
      let lines: unknown[] = [];
      for (let tries = 0; tries < 400 && lines.length === 0; tries++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        const text = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
        if (text.endsWith('\n'))
          lines = text
            .trim()
            .split('\n')
            .map((line): unknown => JSON.parse(line));
      }
      const tail: unknown = expect.stringContaining(
        '"reason":"slot-unavailable"',
      );
      expect(lines).toEqual([
        expect.objectContaining({
          kind: 'attempt',
          daemonPid: 4343,
          migrationStage: 'declined',
          stderrEnd: 'migration_declined',
          stderrTail: tail,
        }),
      ]);
      // Recorded once, and its stderr read stops there.
      expect(stderr.destroyed).toBe(true);
    } finally {
      stderr.destroy();
      jest.dontMock('@canopy/core-platform');
      jest.dontMock('../migration-channel');
      jest.dontMock('../../remote-control/remote-access-store');
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  /** CAN-9055 B1: the real builder over a stand-in sealed read, as a packaged darwin main. */
  async function packagedMigration(
    read: (...args: unknown[]) => unknown,
    {
      role,
      flavor = 'internal',
      packaged = true,
      teamId = 'ABCDE12345',
      resourcesIn = 'Canopy.app/Contents/Resources',
      worker,
      binDir,
      binDirFor,
      sealReadTimeoutMs,
      probe,
    }: {
      /** The role on by default; the shipped role is off (CAN-9055 B3). */
      role?: { enabled: boolean };
      /** The role-off probe (CAN-10397). */
      probe?: boolean;
      /** The compiled product flavor (CAN-9055 B3). */
      flavor?: string;
      packaged?: boolean;
      /** `null` calls the builder with no team, as main does. */
      teamId?: string | null;
      /** Where process.resourcesPath sits under the temporary root. */
      resourcesIn?: string;
      /** Runs the shipped off-thread read over a stand-in worker that this drives. */
      worker?: (worker: EventEmitter) => void;
      /** What getBundledBinDir() answers; the app's own bin/ by default. */
      binDir?: string;
      /** Or the answer computed from the resources path. */
      binDirFor?: (resources: string) => string;
      sealReadTimeoutMs?: number;
    } = {},
  ): Promise<{
    migration: HostMigration;
    root: string;
    resources: string;
    services: jest.Mock;
    readStatic: jest.Mock;
    /** What packagedDaemonMigration reported, in order (CAN-9055). */
    outcomes: unknown[];
    natives: string[];
    workers: unknown[][];
    terminated: number;
  }> {
    const readStatic = jest.fn(read);
    const services = jest.fn(() => ({ readSealedDaemonCdhash: jest.fn() }));
    const natives: string[] = [];
    const workers: unknown[][] = [];
    let terminated = 0;
    jest.doMock('@canopy/core-platform', () => ({
      ...jest.requireActual<object>('@canopy/core-platform'),
      createPeerIdentityServices: services,
    }));
    if (worker) {
      const drive = worker;
      jest.doMock('node:worker_threads', () => ({
        Worker: class extends EventEmitter {
          constructor(...args: unknown[]) {
            super();
            workers.push(args);
            setImmediate(() => drive(this));
          }
          terminate(): Promise<number> {
            terminated += 1;
            return Promise.resolve(1);
          }
        },
      }));
    }
    const root = mkdtempSync(join(tmpdir(), 'can-9055-resources-'));
    const resources = join(root, resourcesIn);
    mkdirSync(join(resources, 'bin'), { recursive: true });
    const answer = binDir ?? binDirFor?.(resources) ?? join(resources, 'bin');
    jest.doMock('@canopy/desktop-shared/pipelines/config-paths', () => ({
      ...jest.requireActual<object>(
        '@canopy/desktop-shared/pipelines/config-paths',
      ),
      getBundledBinDir: (): string => answer,
    }));
    const platformDescriptor = Object.getOwnPropertyDescriptor(
      process,
      'platform',
    );
    const resourcesDescriptor = Object.getOwnPropertyDescriptor(
      process,
      'resourcesPath',
    );
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    Object.defineProperty(process, 'resourcesPath', {
      value: resources,
      configurable: true,
    });
    let migration: HostMigration;
    const outcomes: unknown[] = [];
    try {
      await jest.isolateModulesAsync(async () => {
        const electron = await import('electron');
        Reflect.set(electron.app, 'isPackaged', packaged);
        const channel = await import('../migration-channel');
        migration = await channel.packagedDaemonMigration({
          report: (outcome) => outcomes.push(outcome),
          role: role ?? { enabled: true },
          ...(probe !== undefined && { probe }),
          ...(teamId !== null && { teamId }),
          flavor,
          ...(sealReadTimeoutMs !== undefined && { sealReadTimeoutMs }),
          ...(!worker && {
            readSealed: (nativePath, bundle, requirement): Promise<unknown> => {
              natives.push(nativePath);
              return Promise.resolve(readStatic(bundle, requirement));
            },
          }),
        });
      });
    } finally {
      if (platformDescriptor)
        Object.defineProperty(process, 'platform', platformDescriptor);
      if (resourcesDescriptor)
        Object.defineProperty(process, 'resourcesPath', resourcesDescriptor);
      else Reflect.deleteProperty(process, 'resourcesPath');
      jest.dontMock('@canopy/core-platform');
      jest.dontMock('node:worker_threads');
      jest.dontMock('@canopy/desktop-shared/pipelines/config-paths');
      rmSync(root, { recursive: true, force: true });
    }
    return {
      migration,
      root,
      resources,
      services,
      readStatic,
      natives,
      workers,
      terminated,
      outcomes,
    };
  }

  it('expects the packaged daemon by the cdhash its app bundle seals, read from that bundle only (CAN-9055 B1, CAN-9921)', async () => {
    const cdhash = 'c'.repeat(40);
    const {
      migration,
      root,
      resources,
      services,
      readStatic,
      natives,
      outcomes,
    } = await packagedMigration(() => ({ ok: true, cdhash }));
    expect(outcomes).toEqual([{ outcome: 'ready' }]);
    expect(natives).toEqual([
      join(resources, 'bin', 'core-peer-identity.node'),
    ]);
    expect(services.mock.calls).toEqual([
      [
        {
          os: 'darwin',
          nativePath: join(resources, 'bin', 'core-peer-identity.node'),
        },
      ],
    ]);
    expect(readStatic.mock.calls).toEqual([
      [join(root, 'Canopy.app'), { team: 'ABCDE12345', identifier: 'canopyd' }],
    ]);
    expect(migration?.expected).toEqual({
      teamId: 'ABCDE12345',
      identifier: 'canopyd',
      binding: { kind: 'cdhash', cdhash },
    });
  });

  it('has no packaged daemon expectation unless the resources are an app bundle Contents/Resources (CAN-9921)', async () => {
    const ok = (): unknown => ({ ok: true, cdhash: 'c'.repeat(40) });
    for (const resourcesIn of [
      'Resources',
      'Canopy/Contents/Resources',
      'Canopy.app/Contents/Other',
      'Canopy.app/Resources',
    ]) {
      const { migration, services, readStatic } = await packagedMigration(ok, {
        resourcesIn,
      });
      expect(migration).toBeUndefined();
      expect(services).not.toHaveBeenCalled();
      expect(readStatic).not.toHaveBeenCalled();
    }
  });

  // Each answer reports why, by closed code (CAN-9055, internal 642).
  it('has no packaged daemon expectation on a refused or failed sealed read, unpackaged, or with the shipped role (CAN-9055 B1, CAN-9921)', async () => {
    for (const [read, outcome] of [
      // A swapped daemon or a broken app seal.
      [
        (): unknown => ({ ok: false, reason: 'seal' }),
        { outcome: 'seal-refused', reason: 'seal' },
      ],
      [
        (): unknown => ({ ok: false, reason: 'requirement' }),
        { outcome: 'seal-refused', reason: 'requirement' },
      ],
      [
        (): unknown => ({ ok: false, reason: 'unavailable' }),
        { outcome: 'seal-refused', reason: 'unavailable' },
      ],
      [
        (): unknown => {
          throw new Error('addon missing');
        },
        { outcome: 'seal-no-answer' },
      ],
    ] as const) {
      const answered = await packagedMigration(read);
      expect(answered.migration).toBeUndefined();
      expect(answered.outcomes).toEqual([outcome]);
    }
    const ok = (): unknown => ({ ok: true, cdhash: 'c'.repeat(40) });
    for (const [options, outcome] of [
      [{ packaged: false }, 'unpackaged'],
      [{ role: { enabled: false } }, 'role-off'],
      [{ role: ELECTRON_MIGRATION_ROLE }, 'role-off'],
    ] as const) {
      const { migration, readStatic, outcomes } = await packagedMigration(
        ok,
        options,
      );
      expect(migration).toBeUndefined();
      expect(outcomes).toEqual([{ outcome }]);
      // Inert: the strict check hashes the whole daemon, so none runs.
      expect(readStatic).not.toHaveBeenCalled();
    }
  });

  it('has no packaged daemon expectation without a compiled signing team (CAN-9055 B1)', async () => {
    const ok = (): unknown => ({ ok: true, cdhash: 'c'.repeat(40) });
    // No team define, as in a development build, or an empty one.
    for (const teamId of [null, '']) {
      const { migration, services, readStatic, outcomes } =
        await packagedMigration(ok, { teamId });
      expect(migration).toBeUndefined();
      expect(outcomes).toEqual([{ outcome: 'no-team' }]);
      expect(services).not.toHaveBeenCalled();
      expect(readStatic).not.toHaveBeenCalled();
    }
  });

  // CAN-9055 B3: rc and stable have no release order until B4.
  it.each(['rc', 'stable', 'dev', ''])(
    'reads nothing and has no packaged daemon expectation in a %p build',
    async (flavor) => {
      const ok = (): unknown => ({ ok: true, cdhash: 'c'.repeat(40) });
      const { migration, services, readStatic, outcomes } =
        await packagedMigration(ok, { flavor });
      expect(migration).toBeUndefined();
      expect(outcomes).toEqual([{ outcome: 'flavor' }]);
      expect(services).not.toHaveBeenCalled();
      expect(readStatic).not.toHaveBeenCalled();
    },
  );

  // CAN-9055 B3: the strict check hashes the whole app, so main's thread
  // posts it to the bundled worker beside index.js and only awaits it.
  it('reads the seal on the bundled worker thread, and takes only its satisfied answer', async () => {
    const cdhash = 'c'.repeat(40);
    const { migration, root, resources, workers } = await packagedMigration(
      () => undefined,
      { worker: (worker) => worker.emit('message', { ok: true, cdhash }) },
    );
    expect(workers).toEqual([
      [
        join(__dirname, '..', 'daemon-seal-worker.js'),
        {
          workerData: {
            nativePath: join(resources, 'bin', 'core-peer-identity.node'),
            bundle: join(root, 'Canopy.app'),
            team: 'ABCDE12345',
            identifier: 'canopyd',
          },
        },
      ],
    ]);
    expect(migration?.expected.binding).toEqual({ kind: 'cdhash', cdhash });
    for (const answer of [
      (worker: EventEmitter): boolean =>
        worker.emit('message', { ok: false, reason: 'seal' }),
      (worker: EventEmitter): boolean =>
        worker.emit('message', { ok: true, cdhash: 42 }),
      (worker: EventEmitter): boolean =>
        worker.emit('error', new Error('addon missing')),
      (worker: EventEmitter): boolean => worker.emit('exit', 1),
    ])
      expect(
        (await packagedMigration(() => undefined, { worker: answer }))
          .migration,
      ).toBeUndefined();
  });

  // CAN-9055 B3 (R2): a stalled native read never holds the daemon's launch.
  it('gives up on a seal read that never answers, and stops its worker', async () => {
    const { migration, terminated } = await packagedMigration(() => undefined, {
      worker: () => undefined,
      sealReadTimeoutMs: 20,
    });
    expect(migration).toBeUndefined();
    expect(terminated).toBe(1);
    // An answer after the deadline is ignored.
    const late = await packagedMigration(() => undefined, {
      worker: (worker) => {
        setTimeout(
          () => worker.emit('message', { ok: true, cdhash: 'c'.repeat(40) }),
          100,
        );
      },
      sealReadTimeoutMs: 20,
    });
    expect(late.migration).toBeUndefined();
    expect(late.terminated).toBe(1);
  });

  // CAN-9055 B3 (R2): the seal covers only the bundled daemon; an override
  // that launches another one launches it the ordinary way.
  it('reads nothing and has no packaged daemon expectation when the launch uses another bin directory', async () => {
    const ok = (): unknown => ({ ok: true, cdhash: 'c'.repeat(40) });
    const other = mkdtempSync(join(tmpdir(), 'pipeline-override-bin-'));
    try {
      for (const binDir of [other, join(other, 'absent')]) {
        const { migration, services, readStatic } = await packagedMigration(
          ok,
          { binDir },
        );
        expect(migration).toBeUndefined();
        expect(services).not.toHaveBeenCalled();
        expect(readStatic).not.toHaveBeenCalled();
      }
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('has the packaged daemon expectation when the launch reaches the app bin directory by another path', async () => {
    const ok = (): unknown => ({ ok: true, cdhash: 'c'.repeat(40) });
    const links = mkdtempSync(join(tmpdir(), 'can-9055-bin-link-'));
    try {
      const forms = [
        // On macOS the temporary directory sits behind /var -> /private/var.
        (resources: string): string => realpathSync(join(resources, 'bin')),
        (resources: string): string => {
          const link = join(links, randomBytes(4).toString('hex'));
          symlinkSync(join(resources, 'bin'), link);
          return link;
        },
      ];
      for (const form of forms) {
        const { migration } = await packagedMigration(ok, { binDirFor: form });
        expect(migration?.expected.binding).toEqual({
          kind: 'cdhash',
          cdhash: 'c'.repeat(40),
        });
      }
    } finally {
      rmSync(links, { recursive: true, force: true });
    }
  });

  // CAN-10397: a role-off build probes once per app version why a migration
  // launch would be declined. The probe runs every step, the sealed read
  // included, and returns no facts: no peer identity, so no channel and no key.
  it('probes every step with the shipped role and returns no facts, so no launch migrates (CAN-10397)', async () => {
    const cdhash = 'c'.repeat(40);
    const ready = await packagedMigration(() => ({ ok: true, cdhash }), {
      role: ELECTRON_MIGRATION_ROLE,
      probe: true,
    });
    expect(ready.migration).toBeUndefined();
    expect(ready.outcomes).toEqual([{ outcome: 'ready' }]);
    expect(ready.readStatic).toHaveBeenCalledTimes(1);
    expect(ready.services).not.toHaveBeenCalled();
    // A refusal carries the failing Security call's OSStatus, when one failed.
    for (const [read, outcome] of [
      [
        { ok: false, reason: 'requirement', status: -67050 },
        { outcome: 'seal-refused', reason: 'requirement', status: -67050 },
      ],
      [
        { ok: false, reason: 'seal', status: -67061 },
        { outcome: 'seal-refused', reason: 'seal', status: -67061 },
      ],
      [
        { ok: false, reason: 'seal' },
        { outcome: 'seal-refused', reason: 'seal' },
      ],
      [
        { ok: false, reason: 'unavailable', status: 0 },
        { outcome: 'seal-refused', reason: 'unavailable' },
      ],
      [
        { ok: false, reason: 'requirement', status: 1.5 },
        { outcome: 'seal-refused', reason: 'requirement' },
      ],
      [
        { ok: false, reason: 'requirement', status: '-67050' },
        { outcome: 'seal-refused', reason: 'requirement' },
      ],
    ] as const) {
      const refused = await packagedMigration(() => read, {
        role: ELECTRON_MIGRATION_ROLE,
        probe: true,
      });
      expect(refused.migration).toBeUndefined();
      expect(refused.outcomes).toEqual([outcome]);
      expect(refused.services).not.toHaveBeenCalled();
    }
    // Each earlier stage answers as the launch's would, with no read.
    const ok = (): unknown => ({ ok: true, cdhash });
    for (const [options, outcome] of [
      [{ flavor: 'stable' }, 'flavor'],
      [{ packaged: false }, 'unpackaged'],
      [{ teamId: '' }, 'no-team'],
      [{ resourcesIn: 'Canopy/Contents/Resources' }, 'bundle-layout'],
    ] as const) {
      const early = await packagedMigration(ok, {
        role: ELECTRON_MIGRATION_ROLE,
        probe: true,
        ...options,
      });
      expect(early.migration).toBeUndefined();
      expect(early.outcomes).toEqual([{ outcome }]);
      expect(early.readStatic).not.toHaveBeenCalled();
    }
    // The launch itself is unchanged with the shipped role: it reads nothing.
    const launch = await packagedMigration(ok, {
      role: ELECTRON_MIGRATION_ROLE,
    });
    expect(launch.migration).toBeUndefined();
    expect(launch.outcomes).toEqual([{ outcome: 'role-off' }]);
    expect(launch.readStatic).not.toHaveBeenCalled();
    expect(launch.services).not.toHaveBeenCalled();
  });

  it('probes once per app version, only in a migration flavor with the role off, and never throws (CAN-10397)', async () => {
    const { probeRoleOffMigration } = jest.requireActual<
      typeof MigrationLaunchChannel
    >('../migration-channel');
    type Facts = typeof MigrationLaunchChannel.packagedDaemonMigration;
    type Outcome = MigrationLaunchChannel.PackagedDaemonMigrationOutcome;
    const run = async ({
      outcome = { outcome: 'ready' },
      probed = false,
      flavor = 'internal',
      role = ELECTRON_MIGRATION_ROLE,
      facts,
      probedThrows = false,
      written = true,
    }: {
      outcome?: Outcome;
      probed?: boolean;
      flavor?: string;
      role?: { enabled: boolean };
      facts?: Facts;
      probedThrows?: boolean;
      /** Whether the report sink confirms the write. */
      written?: boolean;
    } = {}): Promise<{
      reports: unknown[];
      recorded: string[];
      asked: string[];
      facts: jest.Mock<ReturnType<Facts>, Parameters<Facts>>;
    }> => {
      const reports: unknown[] = [];
      const recorded: string[] = [];
      const asked: string[] = [];
      const double = jest.fn<ReturnType<Facts>, Parameters<Facts>>(
        facts ??
          ((options): ReturnType<Facts> => {
            options?.report?.(outcome);
            return Promise.resolve(undefined);
          }),
      );
      await expect(
        probeRoleOffMigration({
          appVersion: '9.9.9',
          probed: (version) => {
            asked.push(version);
            return probedThrows
              ? Promise.reject(new Error('marker'))
              : Promise.resolve(probed);
          },
          recordProbed: (version) => {
            recorded.push(version);
            return Promise.resolve();
          },
          report: (found) => {
            reports.push(found);
            return Promise.resolve(written);
          },
          role,
          flavor,
          facts: double,
        }),
      ).resolves.toBeUndefined();
      return { reports, recorded, asked, facts: double };
    };
    const first = await run({
      outcome: {
        outcome: 'seal-refused',
        reason: 'requirement',
        status: -67050,
      },
    });
    expect(first.facts).toHaveBeenCalledTimes(1);
    const [probeCall] = first.facts.mock.calls[0] ?? [];
    expect(probeCall?.probe).toBe(true);
    expect(probeCall?.flavor).toBe('internal');
    expect(typeof probeCall?.report).toBe('function');
    expect(first.reports).toEqual([
      {
        outcome: 'seal-refused',
        reason: 'requirement',
        status: -67050,
        flavor: 'internal',
        appVersion: '9.9.9',
      },
    ]);
    expect(first.recorded).toEqual(['9.9.9']);
    // Already probed for this version: nothing runs, nothing is logged.
    const again = await run({ probed: true });
    expect(again.asked).toEqual(['9.9.9']);
    expect(again.facts).not.toHaveBeenCalled();
    expect(again.reports).toEqual([]);
    // No probe outside a migration flavor, or with the role on (the launch reports).
    for (const options of [
      { flavor: 'stable' },
      { flavor: '' },
      { role: { enabled: true } },
    ]) {
      const skipped = await run(options);
      expect(skipped.asked).toEqual([]);
      expect(skipped.facts).not.toHaveBeenCalled();
      expect(skipped.reports).toEqual([]);
    }
    // A sealed read that got no answer is logged and tried again next launch.
    const silent = await run({ outcome: { outcome: 'seal-no-answer' } });
    expect(silent.reports).toEqual([
      { outcome: 'seal-no-answer', flavor: 'internal', appVersion: '9.9.9' },
    ]);
    expect(silent.recorded).toEqual([]);
    // A report that wasn't written isn't recorded, so a later launch probes again.
    const unwritten = await run({ written: false });
    expect(unwritten.reports).toEqual([
      { outcome: 'ready', flavor: 'internal', appVersion: '9.9.9' },
    ]);
    expect(unwritten.recorded).toEqual([]);
    // A failure is logged as a closed code and swallowed.
    for (const failing of [
      run({ facts: () => Promise.reject(new Error('worker')) }),
      run({ probedThrows: true }),
    ]) {
      const failed = await failing;
      expect(failed.reports).toEqual([{ failed: 'probe' }]);
      expect(failed.recorded).toEqual([]);
    }
  });

  it('keeps the probe marker beside the start diagnostics, reading any unsafe or corrupt one as not run (CAN-10397)', async () => {
    const fs = jest.requireActual<typeof MigrationLaunchNodeFs>('node:fs');
    const { createDaemonStartDiagnostics } = jest.requireActual<
      typeof MigrationLaunchDiagnostics
    >('../daemon-start-diagnostics');
    const root = mkdtempSync(join(tmpdir(), 'can-10397-marker-'));
    const directory = join(root, 'logs');
    const marker = join(directory, 'migration-probe.json');
    const warnings: unknown[] = [];
    const diagnostics = createDaemonStartDiagnostics({
      os: 'darwin',
      directory,
      appVersion: '9.9.9',
      home: root,
      warn: (facts) => warnings.push(facts),
    });
    try {
      // No marker yet, not even the directory.
      await expect(diagnostics.migrationProbed('9.9.9')).resolves.toBe(false);
      await diagnostics.recordMigrationProbe('9.9.9');
      expect(fs.statSync(marker).mode & 0o777).toBe(0o600);
      expect(fs.readdirSync(directory)).toEqual(['migration-probe.json']);
      await expect(diagnostics.migrationProbed('9.9.9')).resolves.toBe(true);
      // A new version probes again.
      await expect(diagnostics.migrationProbed('9.9.10')).resolves.toBe(false);
      await diagnostics.recordMigrationProbe('9.9.10');
      await expect(diagnostics.migrationProbed('9.9.10')).resolves.toBe(true);
      await expect(diagnostics.migrationProbed('9.9.9')).resolves.toBe(false);
      const valid = fs.readFileSync(marker, 'utf8');
      // A FIFO opens at once, without blocking, and is no marker (R1).
      fs.rmSync(marker, { force: true });
      jest
        .requireActual<typeof EffectiveChildProcess>('node:child_process')
        .execFileSync('mkfifo', [marker]);
      try {
        const answer = await Promise.race([
          diagnostics.migrationProbed('9.9.10'),
          new Promise<'blocked'>((resolve) => {
            setTimeout(() => resolve('blocked'), 2000).unref();
          }),
        ]);
        expect(answer).toBe(false);
      } finally {
        // Releases a reader that a blocking open left waiting, if any.
        try {
          fs.closeSync(
            fs.openSync(
              marker,
              fs.constants.O_WRONLY | fs.constants.O_NONBLOCK,
            ),
          );
        } catch {
          // No reader is waiting.
        }
      }
      const unsafe: Array<() => void> = [
        () => fs.writeFileSync(marker, '{"appVersion":'),
        () => fs.writeFileSync(marker, '{"appVersion":42}'),
        () => fs.writeFileSync(marker, 'null'),
        () =>
          fs.writeFileSync(
            marker,
            JSON.stringify({ appVersion: '9.9.10', pad: 'x'.repeat(2048) }),
          ),
        () => {
          // A link to a valid marker is not followed.
          const elsewhere = join(root, 'elsewhere.json');
          fs.writeFileSync(elsewhere, valid, { mode: 0o600 });
          fs.symlinkSync(elsewhere, marker);
        },
        () => {
          // A second link to the marker's file.
          fs.writeFileSync(marker, valid, { mode: 0o600 });
          fs.linkSync(marker, join(root, 'hardlink.json'));
        },
        () => fs.mkdirSync(marker),
      ];
      for (const make of unsafe) {
        fs.rmSync(marker, { recursive: true, force: true });
        make();
        await expect(diagnostics.migrationProbed('9.9.10')).resolves.toBe(
          false,
        );
      }
      expect(warnings).toEqual([]);
      // A marker that can't be written warns and never throws.
      await expect(
        diagnostics.recordMigrationProbe('9.9.11'),
      ).resolves.toBeUndefined();
      expect(warnings).toEqual([
        { file: 'migration-probe.json', kind: 'write_failed' },
      ]);
      expect(
        fs.readdirSync(directory).filter((name) => name.endsWith('.tmp')),
      ).toEqual([]);
      // What the probe found goes to background-service.log, and the host
      // records the marker only once that line was written (R1).
      const found = {
        outcome: 'ready',
        flavor: 'internal',
        appVersion: '9.9.9',
      };
      await expect(diagnostics.migrationProbe(found)).resolves.toBe(true);
      const log = join(directory, 'background-service.log');
      const [line] = fs.readFileSync(log, 'utf8').trim().split('\n');
      const written: unknown = JSON.parse(line ?? '');
      expect(written).toMatchObject({
        kind: 'migration_probe',
        ...found,
      });
      fs.rmSync(log);
      fs.mkdirSync(log);
      await expect(diagnostics.migrationProbe(found)).resolves.toBe(false);
      expect(warnings.slice(1)).toEqual([
        { file: 'background-service.log', kind: 'migration_probe' },
        { file: 'background-service.log', kind: 'write_failed' },
      ]);
    } finally {
      diagnostics.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // R2: a deferred error at close() means the line may not be there, and a
  // failed marker write leaves no temporary file behind.
  it('reports no probe line whose close failed, and leaves no temporary marker after a failed write (CAN-10397)', async () => {
    const fs = jest.requireActual<typeof MigrationLaunchNodeFs>('node:fs');
    const root = mkdtempSync(join(tmpdir(), 'can-10397-faults-'));
    const directory = join(root, 'logs');
    const warnings: unknown[] = [];
    jest.doMock('node:fs/promises', () => {
      const real =
        jest.requireActual<typeof MigrationLaunchNodeFsPromises>(
          'node:fs/promises',
        );
      return {
        ...real,
        open: async (
          ...args: Parameters<typeof real.open>
        ): ReturnType<typeof real.open> => {
          const handle = await real.open(...args);
          const name = String(args[0]);
          const fail = (method: 'close' | 'sync'): void => {
            const original = handle[method].bind(handle);
            Reflect.set(handle, method, async (): Promise<void> => {
              await original();
              throw new Error(`injected ${method} failure`);
            });
          };
          if (name.endsWith('background-service.log')) fail('close');
          if (name.endsWith('.tmp')) fail('sync');
          return handle;
        },
      };
    });
    try {
      await jest.isolateModulesAsync(async () => {
        const { createDaemonStartDiagnostics } =
          await import('../daemon-start-diagnostics');
        const diagnostics = createDaemonStartDiagnostics({
          os: 'darwin',
          directory,
          appVersion: '9.9.9',
          home: root,
          warn: (facts) => warnings.push(facts),
        });
        try {
          await expect(
            diagnostics.migrationProbe({ outcome: 'ready' }),
          ).resolves.toBe(false);
          await expect(
            diagnostics.recordMigrationProbe('9.9.9'),
          ).resolves.toBeUndefined();
          await expect(diagnostics.migrationProbed('9.9.9')).resolves.toBe(
            false,
          );
          expect(fs.readdirSync(directory).sort()).toEqual([
            'background-service.log',
          ]);
          expect(warnings).toContainEqual({
            file: 'background-service.log',
            kind: 'write_failed',
          });
          expect(warnings).toContainEqual({
            file: 'migration-probe.json',
            kind: 'write_failed',
          });
        } finally {
          diagnostics.dispose();
        }
      });
    } finally {
      jest.dontMock('node:fs/promises');
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // R3: a failed partial append leaves a fragment; the retried record must
  // still be a line of its own before the marker is recorded.
  it('keeps a retried probe line whole after a partial append failed (CAN-10397)', async () => {
    const fs = jest.requireActual<typeof MigrationLaunchNodeFs>('node:fs');
    const root = mkdtempSync(join(tmpdir(), 'can-10397-partial-'));
    const directory = join(root, 'logs');
    let appends = 0;
    jest.doMock('node:fs/promises', () => {
      const real =
        jest.requireActual<typeof MigrationLaunchNodeFsPromises>(
          'node:fs/promises',
        );
      return {
        ...real,
        open: async (
          ...args: Parameters<typeof real.open>
        ): ReturnType<typeof real.open> => {
          const handle = await real.open(...args);
          if (!String(args[0]).endsWith('background-service.log'))
            return handle;
          const original = handle.writeFile.bind(handle);
          Reflect.set(
            handle,
            'writeFile',
            async (data: string): Promise<void> => {
              appends += 1;
              if (appends > 1) return original(data);
              // The first append lands in part, then the disk fills up.
              await original(data.slice(0, 12));
              throw new Error('ENOSPC: no space left on device');
            },
          );
          return handle;
        },
      };
    });
    try {
      await jest.isolateModulesAsync(async () => {
        const { createDaemonStartDiagnostics } =
          await import('../daemon-start-diagnostics');
        const diagnostics = createDaemonStartDiagnostics({
          os: 'darwin',
          directory,
          appVersion: '9.9.9',
          home: root,
          warn: (): void => {},
        });
        try {
          const found = { outcome: 'ready', flavor: 'internal' };
          await expect(diagnostics.migrationProbe(found)).resolves.toBe(false);
          await expect(diagnostics.migrationProbe(found)).resolves.toBe(true);
          const lines = fs
            .readFileSync(join(directory, 'background-service.log'), 'utf8')
            .split('\n');
          expect(lines).toHaveLength(3);
          expect(lines[2]).toBe('');
          const retried: unknown = JSON.parse(lines[1] ?? '');
          expect(retried).toMatchObject({ kind: 'migration_probe', ...found });
        } finally {
          diagnostics.dispose();
        }
      });
    } finally {
      jest.dontMock('node:fs/promises');
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // CAN-9055 B3: Remote Control writes the public record the daemon's copy
  // reads only where that copy runs, so no other host gains a file. Since
  // CAN-5865 L10c, Windows writes it only in internal x64 builds, so each row
  // pins the architecture: the gate reads the binary's own process.arch.
  it.each<[string, string, NodeJS.Architecture, boolean]>([
    ['darwin', 'internal', 'arm64', true],
    ['darwin', 'internal', 'x64', true],
    ['darwin', 'rc', 'arm64', false],
    ['darwin', 'stable', 'arm64', false],
    ['darwin', 'dev', 'arm64', false],
    ['win32', 'internal', 'x64', true],
    ['win32', 'internal', 'arm64', false],
    ['win32', 'rc', 'x64', false],
    ['linux', 'internal', 'x64', false],
  ])(
    'writes the device ID record on %s in a %s %s build: %p',
    async (os, build, arch, enabled) => {
      const realArch = Object.getOwnPropertyDescriptor(process, 'arch');
      jest.doMock('@canopy/core-platform/host-platform', () => ({
        ...jest.requireActual<object>('@canopy/core-platform/host-platform'),
        hostOperatingSystem: (): string => os,
      }));
      jest.doMock('@canopy/core-runtime/node/build-identity', () => ({
        compiledBuildIdentity: (
          brandId: string,
        ): { brandId: string; build: string } => ({ brandId, build }),
      }));
      try {
        Object.defineProperty(process, 'arch', { value: arch });
        await jest.isolateModulesAsync(async () => {
          const store =
            await import('../../remote-control/remote-access-store');
          expect(store.REMOTE_CONTROL_DEVICE_ID_RECORD.enabled).toBe(enabled);
        });
      } finally {
        if (realArch) Object.defineProperty(process, 'arch', realArch);
        jest.dontMock('@canopy/core-platform/host-platform');
        jest.dontMock('@canopy/core-runtime/node/build-identity');
      }
    },
  );
});

import type * as SpawnProofCoreClientNode from '@canopy/core-client/node';

// CAN-10604: the real host asks a daemon it spawned for its server proof
// exactly where the route's sealed workflow-keys entry joins, so macOS and
// Linux follow the workflow data keys' switch, not the device key's.
posix('the daemon host asks for the spawn server proof (CAN-10604)', () => {
  const { mkdtempSync } =
    jest.requireActual<typeof MigrationLaunchNodeFs>('node:fs');
  const { tmpdir } =
    jest.requireActual<typeof MigrationLaunchNodeOs>('node:os');
  it.each([
    // [this leg's switch, the device key's switch, asks]
    [true, false, true],
    [true, true, true],
    [false, true, false],
    [false, false, false],
  ])(
    'off Windows, workflow sender %s and Windows sender %s: asks %s',
    async (workflowSender, windowsSender, asks) => {
      const connect = jest.fn(
        (options: {
          readonly serverIdentity?: unknown;
        }): Promise<{ close(): Promise<void>; options: unknown }> =>
          Promise.resolve({ close: () => Promise.resolve(), options }),
      );
      const credentials: ReturnType<
        typeof SpawnProofCoreClientNode.createDaemonOwnerCredential
      >[] = [];
      jest.doMock('@canopy/core-client/node', () => {
        const actual = jest.requireActual<typeof SpawnProofCoreClientNode>(
          '@canopy/core-client/node',
        );
        return {
          ...actual,
          connectCanopyClient: connect,
          createDaemonOwnerCredential: (): ReturnType<
            typeof actual.createDaemonOwnerCredential
          > => {
            const credential = actual.createDaemonOwnerCredential();
            credentials.push(credential);
            return credential;
          },
          // No daemon runs here: the runtime checks around a connect pass.
          createCanopyDaemonHostLaunch: (
            ...args: Parameters<typeof actual.createCanopyDaemonHostLaunch>
          ): ReturnType<typeof actual.createCanopyDaemonHostLaunch> =>
            new Proxy(actual.createCanopyDaemonHostLaunch(...args), {
              get: (target, property): unknown =>
                property === 'verifyRuntime'
                  ? (): Promise<void> => Promise.resolve()
                  : Reflect.get(target, property),
            }),
        };
      });
      jest.doMock('../../lib/workflow-vault-key-seed-sender', () => ({
        WORKFLOW_VAULT_KEY_SEED_SENDER: workflowSender,
      }));
      jest.doMock(
        '../../remote-control/windows-device-key-seed-sender',
        () => ({
          WINDOWS_DEVICE_KEY_SEED_SENDER: windowsSender,
        }),
      );
      const dataRoot = mkdtempSync(join(tmpdir(), 'can-10604-proof-'));
      try {
        await jest.isolateModulesAsync(async () => {
          const host = await import('../electron-daemon-host');
          const composed = await host.createElectronDaemonHost({
            dataRoot,
            executable: '/usr/bin/false',
            migration: undefined,
          });
          const options: Parameters<typeof composed.connect>[0] = {
            endpoint: {
              kind: 'socket',
              path: join(dataRoot, 'core.sock'),
              auth: { secret: 'token', dataRootHash: 'a'.repeat(64) },
            },
            definitions: host.ELECTRON_DAEMON_DEFINITIONS,
            clientName: 'desktop',
            clientVersion: '0.0.0',
          };
          // Before any spawn there is no spawn secret, so nothing to ask with.
          await composed.connect(options);
          // A spawn-origin credential, as the supervisor's spawn records it.
          const [credential] = credentials;
          if (!credential) throw new Error('No owner credential.');
          credential.rotate();
          credential.recordSpawn({ pid: 4321 });
          await composed.connect(options);
          // A takeover's credential is never a spawn's.
          credential.candidate();
          credential.adoptCandidate({ pid: 4322 });
          await composed.connect(options);
          expect(
            connect.mock.calls.map(
              ([sent]) => sent.serverIdentity !== undefined,
            ),
          ).toEqual([false, asks, false]);
        });
      } finally {
        jest.dontMock('@canopy/core-client/node');
        jest.dontMock('../../lib/workflow-vault-key-seed-sender');
        jest.dontMock('../../remote-control/windows-device-key-seed-sender');
        rmSync(dataRoot, { recursive: true, force: true });
      }
    },
  );
});

posix('daemon agent definitions route and store contract (CAN-3166)', () => {
  it('routes agent-model-store and createDaemonAgentDefinitionsRoute over a live core-daemon with identical behavior', async () => {
    const { mkdtempSync: makeTempDir } = await import('node:fs');
    const { realpath } = await import('node:fs/promises');
    const { tmpdir: osTmpdir } = await import('node:os');
    const agentDataRoot = await realpath(
      makeTempDir(join(osTmpdir(), 'can-3166-agent-defs-')),
    );
    chmodSync(agentDataRoot, 0o700);
    const agentOwnerSecret = randomBytes(32);
    const agentDataRootHash = createHash('sha256')
      .update(agentDataRoot)
      .digest('hex');
    const agentDaemon = await startCanopyDaemon({
      dataRoot: agentDataRoot,
      runtimeMode: 'dev',
      buildVersion: 'test',
      brandId: 'canopy',
      secureDataRoot: join(agentDataRoot, 'secure'),
      coworkManagedDirName: '.canopy',
      environment: process.env,
      ownerSecret: agentOwnerSecret,
    });
    const agentClient = await connectCanopyClient({
      endpoint: {
        kind: 'socket',
        path: agentDaemon.descriptor.endpoint.path,
        auth: {
          secret: await readFile(agentDaemon.descriptor.tokenRef, 'utf8'),
          dataRootHash: agentDataRootHash,
        },
      },
      clientName: 'desktop-agent-defs-test',
      clientVersion: '0',
      definitions: ELECTRON_DAEMON_DEFINITIONS,
      desktopPeerProof: (connectionId: string): string =>
        createCanopyDesktopPeerProof(
          agentOwnerSecret,
          connectionId,
          agentDataRootHash,
        ),
    });
    const routeModule = await import('../daemon-agent-definitions-route');
    const storeModule = await import('../../agents/agent-model-store');
    const route = routeModule.createDaemonAgentDefinitionsRoute({
      connect: () => Promise.resolve(agentClient),
    });
    routeModule.setDaemonAgentDefinitionsRouteForTests(route);
    let unsubscribe = (): void => undefined;
    try {
      await agentClient.instruction('core.client.lease.acquire', {
        clientInstanceId: 'desktop-agent-defs-test',
        interfaceKind: 'desktop',
        label: 'agent-defs desktop route golden',
        interactive: false,
        foreground: false,
        renewalIntervalMs: 1_000,
        _meta: { idempotencyKey: 'desktop-agent-defs-test-lease' },
      });
      const observedEvents: Array<{ reason: string; agentId: string | null }> =
        [];
      unsubscribe = route.subscribeEvents((event) => {
        observedEvents.push({ reason: event.reason, agentId: event.agentId });
      });
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(await storeModule.listAgentModels()).toEqual([]);

      const created = await storeModule.saveAgentModel({
        name: 'Desktop Route Agent',
        baseModel: 'default',
        instructions: 'Follow repository rules.',
        pluginSelections: {
          collectionIds: ['c-1'],
          skillRefs: [],
          pluginRefs: [],
        },
      });
      expect(created.id).toBe('agent_model_desktop_route_agent');
      expect(await storeModule.getAgentModel(created.id)).toEqual(created);
      expect(await storeModule.listAgentModels()).toEqual([created]);

      await expect(
        storeModule.saveAgentModel({
          name: 'desktop route agent',
          baseModel: 'default',
          instructions: '',
          pluginSelections: {
            collectionIds: [],
            skillRefs: [],
            pluginRefs: [],
          },
        }),
      ).rejects.toThrow('An Agent named "desktop route agent" already exists.');

      const publicDoc = {
        version: 1 as const,
        id: 'agent_model_shared_public',
        name: 'Shared Public Agent',
        baseModel: 'default',
        instructions: 'Public instructions.',
        plugins: [],
      };
      const emptySelections = {
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [],
      };
      expect(
        await storeModule.findInstalledPublicAgent(
          publicDoc,
          emptySelections,
          'ext-pub-1',
          'hash-pub-1',
        ),
      ).toBeNull();
      const imported = await storeModule.importPublicAgent(
        publicDoc,
        emptySelections,
        'ext-pub-1',
        'hash-pub-1',
      );
      expect(imported.id).toBe('agent_model_shared_public');
      expect(
        await storeModule.findInstalledPublicAgent(
          publicDoc,
          emptySelections,
          'ext-pub-1',
          'hash-pub-1',
        ),
      ).toEqual(imported);

      // Verify all 10 desktop IPC channels map cleanly to their core.agentDefinitions.* operations:
      // agents:list -> core.agentDefinitions.list
      // agents:get -> core.agentDefinitions.get
      // agents:save -> core.agentDefinitions.save
      // agents:delete -> core.agentDefinitions.delete
      // agents:changed -> core.agentDefinitions.events
      // agents:detect-public -> core.agentDefinitions.detectPublic
      // agents:import-public -> core.agentDefinitions.importPublic
      // agents:import-readiness -> core.agentDefinitions.importReadiness
      // agents:public-import-readiness -> core.agentDefinitions.publicImportReadiness
      // agents:uninstall-public -> core.agentDefinitions.uninstallPublic
      const sharedDetail = {
        id: 'shared-agent-desktop-1',
        name: publicDoc.name,
        modelId: publicDoc.id,
        baseModel: publicDoc.baseModel,
        instructionsPreview: publicDoc.instructions,
        contentHash: 'hash-pub-1',
        shareScope: 'organization' as const,
        owner: { type: 'organization' as const, id: 'org-1', name: 'Org' },
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T00:00:00.000Z',
        createdBy: { id: 'user-1', name: 'Alex', email: null },
        canUpdate: false,
        canDelete: false,
        agent: publicDoc,
      };
      expect(
        await route.importReadiness({
          agentId: sharedDetail.id,
          sharedAgent: sharedDetail,
          matchedRefs: [],
          unmatchedRefs: [],
        }),
      ).toEqual({
        agent: sharedDetail,
        matchedRefs: [],
        unmatchedRefs: [],
        requirements: [],
      });

      expect(
        await route.publicImportReadiness({
          agent: publicDoc,
          externalId: 'ext-pub-1',
          contentHash: 'hash-pub-1',
        }),
      ).toEqual({ status: 'ready', requirements: [] });

      expect(
        await storeModule.uninstallPublicAgent(
          imported.id,
          'ext-pub-1',
          'hash-pub-1',
        ),
      ).toBe(true);
      expect(await storeModule.deleteAgentModel(created.id)).toBe(true);
      expect(await storeModule.listAgentModels()).toEqual([]);

      const deadline = Date.now() + 3_000;
      while (observedEvents.length < 4 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(observedEvents).toEqual([
        { reason: 'saved', agentId: created.id },
        { reason: 'imported_public', agentId: imported.id },
        { reason: 'uninstalled_public', agentId: imported.id },
        { reason: 'deleted', agentId: created.id },
      ]);
    } finally {
      unsubscribe();
      routeModule.setDaemonAgentDefinitionsRouteForTests(undefined);
      await agentClient.close();
      await agentDaemon.stop('desktop agent-defs golden done');
      rmSync(agentDataRoot, { recursive: true, force: true });
    }
  });

  it('opens without Agent models when the daemon cannot list them, then recovers in the background (CAN-9909)', async () => {
    const routeModule = await import('../daemon-agent-definitions-route');
    const { refreshAgentModelsAtStartup } =
      await import('../../lib/agent-models');
    let listCalls = 0;
    const flakyRoute = {
      list: jest.fn(() => {
        listCalls += 1;
        return listCalls === 1
          ? Promise.reject(new Error('core-daemon unavailable'))
          : Promise.resolve({ agents: [] });
      }),
      subscribeEvents: jest.fn(() => (): void => undefined),
      close: jest.fn(),
    } as unknown as Parameters<
      typeof routeModule.setDaemonAgentDefinitionsRouteForTests
    >[0];
    const loggingModule = await import('../../lib/main-process-logging');
    const errorSpy = jest
      .spyOn(loggingModule, 'logMainProcessError')
      .mockImplementation((): void => undefined);
    routeModule.setDaemonAgentDefinitionsRouteForTests(flakyRoute);
    try {
      let markRecovered: () => void = (): void => undefined;
      const recovered = new Promise<void>((resolveRecovered) => {
        markRecovered = resolveRecovered;
      });
      // Startup resolves (the main window can open) even though the first
      // read failed; a background retry then succeeds.
      await expect(
        refreshAgentModelsAtStartup(() => markRecovered(), [1]),
      ).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalledWith(
        'Agent models are unavailable at startup; retrying in the background:',
        expect.any(Error),
      );
      await recovered;
      expect(listCalls).toBe(2);
    } finally {
      routeModule.setDaemonAgentDefinitionsRouteForTests(undefined);
      errorSpy.mockRestore();
    }
  });
});

describe('operation get and events on the daemon route (CAN-3166)', () => {
  /*
   * CAN-3166: on macOS and Linux, where the daemon holds the operation ledger,
   * Electron main's desktop dispatcher routes `core.operation.get` and
   * `core.operation.events` to the daemon on main's own read-only peer session.
   * Windows, a latched daemon, a session found unreachable before the send
   * (noted once on `operation_reads`), and a daemon that does not advertise the
   * operation fall back to the adapter's handler. Once sent, the daemon's
   * answer or failure stands without falling back.
   */
  const { DAEMON_OPERATION_LEDGER_PLATFORMS } = jest.requireActual<
    typeof OperationsNodeModule
  >('@canopy/core-runtime/node/operations');

  const READ_CALLER: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:1',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: [OPERATION_GRANTS.read],
  };

  const HANDLER_CONTEXT = (
    signal = new AbortController().signal,
  ): CanopyHandlerContext => ({
    requestId: 'req-op-read',
    caller: READ_CALLER,
    metadata: {},
    signal,
  });

  type OpEventsEnd = CanopySchemaOutput<typeof CoreOperationEventsEndSchema>;

  const SAMPLE_RECORD: OperationRecord = {
    operationId: 'op-golden-1',
    kind: 'core.agent.helper.run',
    status: 'completed',
    revision: 2,
    parentOperationId: null,
    rootOperationId: 'op-golden-1',
    authorityId: 'local-desktop',
    executionTargetId: null,
    runtimeDelegationId: null,
    scope: { workspaceId: 'proj-1', worktreeId: 'wt-1' },
    origin: { kind: 'client', sourceId: 'local-desktop-user' },
    owner: { kind: 'principal', id: 'local-desktop-user' },
    receipt: {
      idempotencyKey: null,
      acceptedAt: '2026-12-10T00:00:00.000Z',
      outcome: 'recorded',
    },
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:01.000Z',
    completedAt: '2026-12-10T00:00:01.000Z',
    progress: null,
    outcome: { ok: true },
    error: null,
    cancellation: null,
    restart: null,
  };

  function makeMockClient(
    overrides: {
      query?: jest.Mock;
      openStream?: jest.Mock;
      offered?: ReadonlySet<string>;
      controller?: AbortController;
    } = {},
  ): {
    client: DaemonOperationReadClient;
    query: jest.Mock;
    openStream: jest.Mock;
    controller: AbortController;
  } {
    const query =
      overrides.query ??
      jest.fn(() => Promise.resolve({ operation: SAMPLE_RECORD }));
    const openStream =
      overrides.openStream ??
      jest.fn(
        (): Promise<
          CanopyClientStreamHandle<CoreOperationEventsItem, OpEventsEnd>
        > =>
          Promise.resolve({
            requestId: 'sub-1',
            openResult: { subscriptionId: 'sub-1', acceptedCursor: null },
            frames: {
              [Symbol.asyncIterator]: () => ({
                next: () => Promise.resolve({ done: true, value: undefined }),
              }),
            },
            onFrame: () => (): void => undefined,
            close: jest.fn(),
          }),
      );
    const offered =
      overrides.offered ??
      new Set([
        'operations:core.operation.get',
        'streams:core.operation.events',
      ]);
    const controller = overrides.controller ?? new AbortController();
    return {
      client: {
        query,
        openStream,
        manifest: {
          has: (section, name) => offered.has(`${section}:${name}`),
        },
        signal: controller.signal,
      },
      query,
      openStream,
      controller,
    };
  }

  function makeSink(): {
    sink: CanopyStreamSink<CoreOperationEventsItem>;
    items: {
      cursor: { daemonEpoch: string; sequence: number };
      item: CoreOperationEventsItem;
    }[];
    ends: {
      cursor?: { daemonEpoch: string; sequence: number };
      outcome: string;
      error?: unknown;
    }[];
  } {
    const items: {
      cursor: { daemonEpoch: string; sequence: number };
      item: CoreOperationEventsItem;
    }[] = [];
    const ends: {
      cursor?: { daemonEpoch: string; sequence: number };
      outcome: string;
      error?: unknown;
    }[] = [];
    const sink: CanopyStreamSink<CoreOperationEventsItem> = {
      emit: () => null,
      emitAt: (cursor, item) => {
        items.push({ cursor, item });
        return cursor;
      },
      end: (outcome, error) => {
        ends.push({ outcome, error });
      },
      endAt: (cursor, outcome, error) => {
        ends.push({ cursor, outcome, error });
      },
    };
    return { sink, items, ends };
  }

  it.each(['darwin', 'linux', 'win32'] as const)(
    'routes core.operation.get and core.operation.events to the daemon on %s, and never where the platform map is off',
    async (platform) => {
      const mock = makeMockClient();
      const session = jest.fn(() => Promise.resolve(mock.client));
      const inProcessGet = jest.fn(() =>
        Promise.resolve<CoreOperationGetResult>({
          operation: { ...SAMPLE_RECORD, operationId: 'in-process' },
        }),
      );
      const inProcessEvents = jest.fn(() => Promise.resolve(undefined));
      const route = createDaemonOperationReadRoute({
        platform,
        platforms: DAEMON_OPERATION_LEDGER_PLATFORMS,
        reachable: () => true,
        session,
        unreachableReason: () => null,
      });

      const params: CoreOperationGetParams = { operationId: 'op-golden-1' };
      const getContext = HANDLER_CONTEXT();
      const got = await route.get(params, getContext, inProcessGet);
      expect(got).toEqual({ operation: SAMPLE_RECORD });
      expect(mock.query).toHaveBeenCalledWith('core.operation.get', params, {
        signal: getContext.signal,
      });
      expect(inProcessGet).not.toHaveBeenCalled();

      const { sink } = makeSink();
      const eventParams: CoreOperationEventsParams = {
        operationIds: ['op-golden-1'],
      };
      const eventsContext = HANDLER_CONTEXT();
      const unsubscribe = await route.events(
        eventParams,
        eventsContext,
        sink,
        inProcessEvents,
      );
      expect(mock.openStream).toHaveBeenCalledTimes(1);
      const [streamName, streamParams, streamOpts] = mock.openStream.mock
        .calls[0] as [string, unknown, { signal?: unknown; onFrame?: unknown }];
      expect(streamName).toBe('core.operation.events');
      expect(streamParams).toEqual(eventParams);
      expect(streamOpts.signal).toBe(eventsContext.signal);
      expect(typeof streamOpts.onFrame).toBe('function');
      expect(inProcessEvents).not.toHaveBeenCalled();
      unsubscribe?.();

      // CAN-9905: every platform holds the ledger on the daemon. A platform
      // the map turns off stays in process with zero daemon contact.
      expect(DAEMON_OPERATION_LEDGER_PLATFORMS[platform]).toBe(true);
      const offSession = jest.fn(() => Promise.resolve(mock.client));
      const offRoute = createDaemonOperationReadRoute({
        platform,
        platforms: { ...DAEMON_OPERATION_LEDGER_PLATFORMS, [platform]: false },
        reachable: () => true,
        session: offSession,
        unreachableReason: () => null,
      });
      const offGot = await offRoute.get(
        params,
        HANDLER_CONTEXT(),
        inProcessGet,
      );
      expect(offGot.operation.operationId).toBe('in-process');
      await offRoute.events(
        eventParams,
        HANDLER_CONTEXT(),
        sink,
        inProcessEvents,
      );
      expect(offSession).not.toHaveBeenCalled();
      expect(inProcessGet).toHaveBeenCalledTimes(1);
      expect(inProcessEvents).toHaveBeenCalledTimes(1);
    },
  );

  it('fails closed before send when latched or unreachable (noting once), and falls back when not advertised', async () => {
    const onFallback = jest.fn();
    const fallbackResult: CoreOperationGetResult = {
      operation: { ...SAMPLE_RECORD, operationId: 'fallback-op' },
    };
    const inProcessGet = jest.fn(() => Promise.resolve(fallbackResult));
    const inProcessEvents = jest.fn(() => Promise.resolve(undefined));
    const { sink } = makeSink();

    // CAN-9913 PR 7.11d: an outage throws unavailable and reads nothing in process.
    const UNAVAILABLE = {
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    };

    // 1. Latched unreachable -> no session contact.
    const latchedSession = jest.fn();
    const latchedRoute = createDaemonOperationReadRoute({
      platform: 'darwin',
      platforms: DAEMON_OPERATION_LEDGER_PLATFORMS,
      reachable: () => false,
      session: latchedSession,
      unreachableReason: () => null,
      onFallback,
    });
    await expect(
      latchedRoute.get(
        { operationId: 'op-1' },
        HANDLER_CONTEXT(),
        inProcessGet,
      ),
    ).rejects.toMatchObject(UNAVAILABLE);
    await expect(
      latchedRoute.events({}, HANDLER_CONTEXT(), sink, inProcessEvents),
    ).rejects.toMatchObject(UNAVAILABLE);
    expect(latchedSession).not.toHaveBeenCalled();
    expect(onFallback).not.toHaveBeenCalled();
    expect(inProcessGet).not.toHaveBeenCalled();
    expect(inProcessEvents).not.toHaveBeenCalled();

    // 2. Unreachable session -> notes fallback once per call, fails closed.
    const unreachableErr = new Error('connect ECONNREFUSED');
    markUnreachable(unreachableErr, 'connection_lost');
    const unreachableRoute = createDaemonOperationReadRoute({
      platform: 'linux',
      platforms: DAEMON_OPERATION_LEDGER_PLATFORMS,
      reachable: () => true,
      session: () => Promise.reject(unreachableErr),
      unreachableReason: (err) =>
        err === unreachableErr ? 'connection_lost' : null,
      onFallback,
    });
    await expect(
      unreachableRoute.get(
        { operationId: 'op-1' },
        HANDLER_CONTEXT(),
        inProcessGet,
      ),
    ).rejects.toMatchObject(UNAVAILABLE);
    await expect(
      unreachableRoute.events({}, HANDLER_CONTEXT(), sink, inProcessEvents),
    ).rejects.toMatchObject(UNAVAILABLE);
    expect(onFallback.mock.calls).toEqual([
      ['connection_lost'],
      ['connection_lost'],
    ]);
    expect(inProcessGet).not.toHaveBeenCalled();
    expect(inProcessEvents).not.toHaveBeenCalled();

    // 3. Manifest does not advertise the operation -> reads in process, no send.
    const unadvertised = makeMockClient({ offered: new Set() });
    const unadvertisedRoute = createDaemonOperationReadRoute({
      platform: 'darwin',
      platforms: DAEMON_OPERATION_LEDGER_PLATFORMS,
      reachable: () => true,
      session: () => Promise.resolve(unadvertised.client),
      unreachableReason: () => null,
      onFallback,
    });
    expect(
      await unadvertisedRoute.get(
        { operationId: 'op-1' },
        HANDLER_CONTEXT(),
        inProcessGet,
      ),
    ).toEqual(fallbackResult);
    await unadvertisedRoute.events(
      {},
      HANDLER_CONTEXT(),
      sink,
      inProcessEvents,
    );
    expect(unadvertised.query).not.toHaveBeenCalled();
    expect(unadvertised.openStream).not.toHaveBeenCalled();
  });

  it('never falls back after send: converts typed CanopyClientError refusals into CanopyOperationError', async () => {
    const notFound = new CanopyClientError({
      kind: 'not_found',
      code: OPERATION_ERROR_CODES.NOT_FOUND,
      message: 'Operation missing does not exist.',
      details: { reason: 'NOT_FOUND' },
      retry: { kind: 'never' },
    });
    const unavailable = new CanopyClientError({
      kind: 'unavailable',
      message: 'Operation records are unavailable.',
      retry: { kind: 'same_request' },
    });
    const mock = makeMockClient({
      query: jest.fn(() => Promise.reject(notFound)),
      openStream: jest.fn(() => Promise.reject(unavailable)),
    });
    const inProcessGet = jest.fn();
    const inProcessEvents = jest.fn();
    const route = createDaemonOperationReadRoute({
      platform: 'darwin',
      platforms: DAEMON_OPERATION_LEDGER_PLATFORMS,
      reachable: () => true,
      session: () => Promise.resolve(mock.client),
      unreachableReason: () => null,
    });

    let getErr: unknown;
    try {
      await route.get(
        { operationId: 'missing' },
        HANDLER_CONTEXT(),
        inProcessGet,
      );
    } catch (error) {
      getErr = error;
    }
    expect(getErr).toBeInstanceOf(CanopyOperationError);
    expect(getErr).toMatchObject({
      payload: {
        kind: 'not_found',
        code: OPERATION_ERROR_CODES.NOT_FOUND,
      },
    });
    expect(inProcessGet).not.toHaveBeenCalled();

    const { sink } = makeSink();
    let eventsErr: unknown;
    try {
      await route.events({}, HANDLER_CONTEXT(), sink, inProcessEvents);
    } catch (error) {
      eventsErr = error;
    }
    expect(eventsErr).toBeInstanceOf(CanopyOperationError);
    expect(eventsErr).toMatchObject({
      payload: { kind: 'unavailable' },
    });
    expect(inProcessEvents).not.toHaveBeenCalled();
  });

  it('fails closed on a lapsed-lease not_found (no error code)', async () => {
    const leaseRefusal = new CanopyClientError({
      kind: 'not_found',
      message:
        'This operation requires a live client lease on this connection.',
      retry: { kind: 'never' },
    });
    const inProcessResult: CoreOperationGetResult = {
      operation: { ...SAMPLE_RECORD, operationId: 'in-process' },
    };
    const inProcessGet = jest.fn(() => Promise.resolve(inProcessResult));
    const route = createDaemonOperationReadRoute({
      platform: 'darwin',
      platforms: DAEMON_OPERATION_LEDGER_PLATFORMS,
      reachable: () => true,
      session: () =>
        Promise.resolve(
          makeMockClient({
            query: jest.fn(() => Promise.reject(leaseRefusal)),
          }).client,
        ),
      unreachableReason: () => null,
    });
    await expect(
      route.get({ operationId: 'op-1' }, HANDLER_CONTEXT(), inProcessGet),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });
    expect(inProcessGet).not.toHaveBeenCalled();
  });

  it('calls onFallback("connection_lost") when the client signal aborts during get', async () => {
    const controller = new AbortController();
    const { client } = makeMockClient({
      controller,
      query: jest.fn(() => {
        controller.abort();
        return Promise.reject(
          new CanopyClientError({
            kind: 'unavailable',
            message: 'Connection closed.',
            retry: { kind: 'never' },
          }),
        );
      }),
    });
    const onFallback = jest.fn();
    const route = createDaemonOperationReadRoute({
      platform: 'darwin',
      platforms: DAEMON_OPERATION_LEDGER_PLATFORMS,
      reachable: () => true,
      session: () => Promise.resolve(client),
      unreachableReason: () => null,
      onFallback,
    });
    await expect(
      route.get({ operationId: 'op-1' }, HANDLER_CONTEXT(), jest.fn()),
    ).rejects.toBeInstanceOf(CanopyOperationError);
    expect(onFallback).toHaveBeenCalledWith('connection_lost');
  });

  it('calls onFallback("connection_lost") and ends the stream when the client signal aborts mid-stream', async () => {
    const { client, controller } = makeMockClient();
    const onFallback = jest.fn();
    const { sink, ends } = makeSink();
    const route = createDaemonOperationReadRoute({
      platform: 'darwin',
      platforms: DAEMON_OPERATION_LEDGER_PLATFORMS,
      reachable: () => true,
      session: () => Promise.resolve(client),
      unreachableReason: () => null,
      onFallback,
    });
    await route.events({}, HANDLER_CONTEXT(), sink, jest.fn());
    controller.abort();
    expect(onFallback).toHaveBeenCalledWith('connection_lost');
    expect(ends).toHaveLength(1);
    expect(ends[0].outcome).toBe('error');
  });

  it('closes the upstream handle when sink.emitAt returns null', async () => {
    const closeHandle = jest.fn();
    let capturedOnFrame: ((frame: unknown) => void) | undefined;
    const route = createDaemonOperationReadRoute({
      platform: 'darwin',
      platforms: DAEMON_OPERATION_LEDGER_PLATFORMS,
      reachable: () => true,
      session: () =>
        Promise.resolve(
          makeMockClient({
            openStream: jest.fn(
              (
                _name: string,
                _params: CoreOperationEventsParams,
                opts?: { onFrame?: (frame: unknown) => void },
              ): Promise<
                CanopyClientStreamHandle<CoreOperationEventsItem, OpEventsEnd>
              > => {
                capturedOnFrame = opts?.onFrame;
                return Promise.resolve({
                  requestId: 'h-emit-null',
                  openResult: {
                    subscriptionId: 'h-emit-null',
                    acceptedCursor: null,
                  },
                  frames: {
                    [Symbol.asyncIterator]: () => ({
                      next: () =>
                        Promise.resolve({ done: true, value: undefined }),
                    }),
                  },
                  onFrame: () => (): void => undefined,
                  close: closeHandle,
                } as unknown as CanopyClientStreamHandle<
                  CoreOperationEventsItem,
                  OpEventsEnd
                >);
              },
            ),
          }).client,
        ),
      unreachableReason: () => null,
    });
    const nullSink: CanopyStreamSink<CoreOperationEventsItem> = {
      emit: () => null,
      emitAt: () => null,
      end: jest.fn(),
      endAt: jest.fn(),
    };
    await route.events({}, HANDLER_CONTEXT(), nullSink, jest.fn());
    capturedOnFrame?.({
      kind: 'item',
      cursor: { daemonEpoch: 'e1', sequence: 1 },
      item: SAMPLE_RECORD,
    });
    expect(closeHandle).toHaveBeenCalledTimes(1);
  });

  it('calls handle.close after openStream resolves when closeEarly: an end frame arrived first', async () => {
    const closeHandle = jest.fn();
    let resolveHandle!: (
      h: CanopyClientStreamHandle<CoreOperationEventsItem, OpEventsEnd>,
    ) => void;
    const handlePromise = new Promise<
      CanopyClientStreamHandle<CoreOperationEventsItem, OpEventsEnd>
    >((resolve) => {
      resolveHandle = resolve;
    });
    const { sink, ends } = makeSink();
    const route = createDaemonOperationReadRoute({
      platform: 'darwin',
      platforms: DAEMON_OPERATION_LEDGER_PLATFORMS,
      reachable: () => true,
      session: () =>
        Promise.resolve(
          makeMockClient({
            openStream: jest.fn(
              (
                _name: string,
                _params: CoreOperationEventsParams,
                opts?: { onFrame?: (frame: unknown) => void },
              ): Promise<
                CanopyClientStreamHandle<CoreOperationEventsItem, OpEventsEnd>
              > => {
                opts?.onFrame?.({
                  kind: 'end',
                  cursor: { daemonEpoch: 'e1', sequence: 0 },
                  outcome: 'done',
                  error: undefined,
                });
                return handlePromise;
              },
            ),
          }).client,
        ),
      unreachableReason: () => null,
    });
    const eventsPromise = route.events({}, HANDLER_CONTEXT(), sink, jest.fn());
    resolveHandle({
      requestId: 'h-early',
      openResult: { subscriptionId: 'h-early', acceptedCursor: null },
      frames: {
        [Symbol.asyncIterator]: () => ({
          next: (): Promise<IteratorResult<unknown, undefined>> =>
            Promise.resolve({ done: true, value: undefined }),
        }),
      },
      onFrame: () => (): void => undefined,
      close: closeHandle,
    } as unknown as CanopyClientStreamHandle<
      CoreOperationEventsItem,
      OpEventsEnd
    >);
    await eventsPromise;
    expect(closeHandle).toHaveBeenCalledTimes(1);
    expect(ends).toHaveLength(1);
    expect(ends[0].outcome).toBe('done');
  });

  it('requests only core.operation.read on the production peer session and names only get and events', async () => {
    const routeSource = readFileSync(
      join(__dirname, '..', '..', 'lib', 'daemon-operation-read-route.ts'),
      'utf8',
    );
    const namedOps = [
      ...new Set(routeSource.match(/core\.operation\.[A-Za-z]+/g) ?? []),
    ].sort();
    expect(namedOps).toEqual(['core.operation.events', 'core.operation.get']);

    const mock = makeMockClient();
    const getConnection = jest.fn(() =>
      Promise.resolve({ client: mock.client }),
    );
    const setConsumerEnabled = jest.fn();
    const noteFallback = jest.fn();

    await jest.isolateModulesAsync(async () => {
      jest.doMock('../electron-daemon-access', () => ({
        ...jest.requireActual<typeof DaemonAccessModule>(
          '../electron-daemon-access',
        ),
        getElectronDaemonFilesContext: (): Promise<{ authorityId: string }> =>
          Promise.resolve({ authorityId: 'daemon-auth-1' }),
        getElectronDaemonConnections: (): { get: typeof getConnection } => ({
          get: getConnection,
        }),
      }));
      jest.doMock('../electron-daemon-health', () => ({
        ...jest.requireActual<typeof DaemonHealthModule>(
          '../electron-daemon-health',
        ),
        getElectronDaemonHealth: (): {
          isLatched: () => boolean;
          setConsumerEnabled: typeof setConsumerEnabled;
          noteFallback: typeof noteFallback;
        } => ({
          isLatched: (): boolean => false,
          setConsumerEnabled,
          noteFallback,
        }),
      }));
      try {
        const mod = await import('../../lib/daemon-operation-read-route');
        const wrapped = mod.daemonOperationReads(
          {
            get: jest.fn(),
            events: jest.fn(),
          },
          { platform: 'darwin', platforms: DAEMON_OPERATION_LEDGER_PLATFORMS },
        );
        // Constructing makes no daemon contact.
        expect(getConnection).not.toHaveBeenCalled();

        const res = await wrapped.get(
          { operationId: 'op-golden-1' },
          HANDLER_CONTEXT(),
        );
        expect(res).toEqual({ operation: SAMPLE_RECORD });
        expect(setConsumerEnabled).toHaveBeenCalledWith(
          'operation_reads',
          true,
        );
        expect(getConnection).toHaveBeenCalledWith(
          {
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-main:operation-reads',
            authorityId: 'daemon-auth-1',
            interfaceKind: 'desktop',
            grants: [OPERATION_GRANTS.read],
          },
          expect.any(AbortSignal),
        );
      } finally {
        jest.dontMock('../electron-daemon-access');
        jest.dontMock('../electron-daemon-health');
      }
    });
  });

  posix(
    'round-trips core.operation.get and core.operation.events end-to-end against a real daemon over a Unix socket',
    () => {
      const DAEMON_OWNED_LEDGER: readonly StorageOwnershipRow[] =
        STORAGE_OWNERSHIP.map(
          (row): StorageOwnershipRow =>
            row.id === 'operation_ledger'
              ? { ...row, transitionOwner: 'daemon', currentWriters: [] }
              : row,
        );

      it('serves get, notFound, event replay, live events, snapshotRequired, unsubscribe and disconnect through the desktop dispatcher', async () => {
        // Keep the socket path under /tmp to stay within the Unix sun_path limit.
        const socketRoot = realpathSync(mkdtempSyncOp('/tmp/can3166-op-'));
        chmodSync(socketRoot, 0o700);
        const rootHash = createHash('sha256').update(socketRoot).digest('hex');
        const ownerSecret = randomBytes(32);
        let opDaemon: RunningCanopyDaemon | undefined;
        let ownerClient:
          | Awaited<
              ReturnType<
                typeof connectCanopyClient<
                  typeof ELECTRON_DAEMON_OWNER_DEFINITIONS.queries,
                  typeof ELECTRON_DAEMON_OWNER_DEFINITIONS.instructions,
                  typeof ELECTRON_DAEMON_OWNER_DEFINITIONS.streams
                >
              >
            >
          | undefined;
        let peerClient: ElectronDaemonClient | undefined;
        let remoteService: RemoteOperationService | undefined;

        try {
          opDaemon = await startCanopyDaemon({
            dataRoot: socketRoot,
            runtimeMode: 'dev',
            buildVersion: 'test',
            brandId: 'canopy',
            secureDataRoot: join(socketRoot, 'daemon-secure'),
            coworkManagedDirName: '.canopy',
            environment: process.env,
            ownerSecret,
            pipelines: {
              shell: { executable: process.execPath, args: ['-e', ''] },
            },
            operationLedger: { ownership: DAEMON_OWNED_LEDGER },
          });
          const token = await readFile(opDaemon.descriptor.tokenRef, 'utf8');

          ownerClient = await connectCanopyClient({
            endpoint: {
              kind: 'socket',
              path: opDaemon.descriptor.endpoint.path,
              auth: { secret: token, dataRootHash: rootHash },
            },
            clientName: 'can3166-owner',
            clientVersion: '0',
            definitions: ELECTRON_DAEMON_OWNER_DEFINITIONS,
            ownerProof: (connectionId: string): string =>
              createCanopyOwnerProof(ownerSecret, connectionId, rootHash),
          });
          await ownerClient.instruction('core.client.lease.acquire', {
            clientInstanceId: 'can3166-owner',
            interfaceKind: 'desktop',
            label: 'Operation owner',
            interactive: false,
            foreground: false,
            renewalIntervalMs: 30_000,
            _meta: { idempotencyKey: 'can3166-owner-lease' },
          });

          peerClient = await connectCanopyClient({
            endpoint: {
              kind: 'socket',
              path: opDaemon.descriptor.endpoint.path,
              auth: { secret: token, dataRootHash: rootHash },
            },
            clientName: 'electron-main:operation-reads',
            clientVersion: '0',
            definitions: ELECTRON_DAEMON_DEFINITIONS,
          });
          await peerClient.instruction('core.client.lease.acquire', {
            clientInstanceId: 'electron-main:operation-reads',
            interfaceKind: 'desktop',
            label: 'Operation reads',
            interactive: false,
            foreground: false,
            renewalIntervalMs: 30_000,
            _meta: { idempotencyKey: 'can3166-peer-lease' },
          });
          expect(
            peerClient.manifest.has('operations', 'core.operation.get'),
          ).toBe(true);
          expect(
            peerClient.manifest.has('streams', 'core.operation.events'),
          ).toBe(true);

          expect(
            ownerClient.manifest.has(
              'operations',
              'core.operationLedger.admit',
            ),
          ).toBe(true);
          const connectedOwner = ownerClient;
          const connectedPeer = peerClient;
          remoteService = new RemoteOperationService({
            transport: (): Promise<OperationLedgerTransport> =>
              Promise.resolve(connectedOwner),
            ownerRun: 'can3166-owner-run',
          });
          remoteService.registerDomain({
            domain: 'helper-test',
            kinds: ['core.agent.helper.run'],
            restartClass: 'lost',
            cancel: () => Promise.resolve('cancelled' as const),
          });

          // Admit an operation through the owner ledger connection.
          const admitted = await remoteService.admit({
            kind: 'core.agent.helper.run',
            status: 'queued',
            authorityId: 'local-desktop',
            scope: { workspaceId: 'proj-alpha', worktreeId: 'wt-alpha' },
            origin: { kind: 'client', sourceId: 'local-desktop-user' },
            owner: { kind: 'principal', id: 'local-desktop-user' },
          });
          expect(admitted.status).toBe('accepted');
          if (admitted.status !== 'accepted')
            throw new Error('expected accepted');
          const { operationId } = admitted.operation;

          // Build a real desktop dispatcher whose core.operation.get and
          // core.operation.events are routed through createDaemonOperationReadRoute.
          const fallbackGet = jest.fn();
          const fallbackEvents = jest.fn();
          const route = createDaemonOperationReadRoute({
            platform: 'linux',
            platforms: DAEMON_OPERATION_LEDGER_PLATFORMS,
            reachable: () => true,
            session: () => Promise.resolve(connectedPeer),
            unreachableReason: () => null,
          });
          const dispatcher = createCanopyDispatcher({
            profile: 'core',
            definitions: {
              queries: OPERATION_QUERY_DEFINITIONS,
              instructions: {},
              streams: OPERATION_STREAM_DEFINITIONS,
            },
            handlers: {
              queries: {
                'core.operation.get': (params, context) =>
                  route.get(params, context, fallbackGet),
                'core.operation.list': () => {
                  throw new Error('list not used in this test');
                },
              },
              instructions: {},
              streams: {
                'core.operation.events': (params, context, sink) =>
                  route.events(params, context, sink, fallbackEvents),
              },
            },
          });

          // 1. core.operation.get returns the exact record from the daemon.
          const got = await dispatcher.query(
            'core.operation.get',
            { operationId },
            { caller: READ_CALLER },
          );
          expect(got.operation.operationId).toBe(operationId);
          expect(got.operation.status).toBe('queued');
          expect(fallbackGet).not.toHaveBeenCalled();

          // 2. core.operation.get for a missing id returns typed notFound with no fallback.
          await expect(
            dispatcher.query(
              'core.operation.get',
              { operationId: 'does-not-exist' },
              { caller: READ_CALLER },
            ),
          ).rejects.toMatchObject({
            payload: {
              kind: 'not_found',
              code: OPERATION_ERROR_CODES.NOT_FOUND,
            },
          });
          expect(fallbackGet).not.toHaveBeenCalled();

          // 3. core.operation.events with a wrong-epoch cursor ends with snapshotRequired.
          const badStream = await dispatcher.openStream(
            'core.operation.events',
            {
              cursor: { daemonEpoch: 'wrong-ledger-epoch', sequence: 1 },
            },
            { caller: READ_CALLER },
          );
          const badFrames: unknown[] = [];
          for await (const frame of badStream.frames) {
            badFrames.push(frame);
          }
          expect(badFrames).toHaveLength(1);
          expect(badFrames[0]).toMatchObject({
            kind: 'end',
            outcome: 'error',
            error: {
              kind: 'failed_precondition',
              code: OPERATION_ERROR_CODES.SNAPSHOT_REQUIRED,
              retry: {
                kind: 'after_refresh',
                resource: 'core.operation.list',
              },
            },
          });

          // 4. core.operation.events delivers live lifecycle events at durable cursors.
          const liveStream = await dispatcher.openStream(
            'core.operation.events',
            { operationIds: [operationId] },
            { caller: READ_CALLER },
          );
          const received: {
            kind: string;
            cursor: { daemonEpoch: string; sequence: number };
            item?: CoreOperationEventsItem;
          }[] = [];
          let resolveTwo!: () => void;
          const gotTwo = new Promise<void>((resolve) => {
            resolveTwo = resolve;
          });
          const off = liveStream.onFrame((frame) => {
            received.push(frame);
            if (received.length >= 2) resolveTwo();
          });

          await remoteService.transition(operationId, 'running');
          await remoteService.finish(operationId, {
            status: 'completed',
            outcome: { done: true },
          });
          await gotTwo;
          off();
          liveStream.close();

          expect(received[0]).toMatchObject({
            kind: 'item',
            item: {
              event: 'started',
              previousStatus: 'queued',
              operation: { operationId, status: 'running' },
            },
          });
          expect(received[1]).toMatchObject({
            kind: 'item',
            item: {
              event: 'completed',
              previousStatus: 'running',
              operation: { operationId, status: 'completed' },
            },
          });
          const firstFrame = received[0];
          const secondFrame = received[1];
          const firstCursor = firstFrame.cursor;
          expect(secondFrame.cursor.daemonEpoch).toBe(firstCursor.daemonEpoch);
          expect(secondFrame.cursor.sequence).toBeGreaterThan(
            firstCursor.sequence,
          );

          // 5. Reopening from firstCursor replays the 'completed' event cleanly.
          const replayStream = await dispatcher.openStream(
            'core.operation.events',
            { operationIds: [operationId], cursor: firstCursor },
            { caller: READ_CALLER },
          );
          const replayed = await new Promise<unknown>((resolve) => {
            const stop = replayStream.onFrame((frame) => {
              stop();
              resolve(frame);
            });
          });
          replayStream.close();
          expect(replayed).toMatchObject({
            kind: 'item',
            cursor: secondFrame.cursor,
            item: {
              event: 'completed',
              operation: { operationId, status: 'completed' },
            },
          });

          // 6. A dropped peer connection ends an active routed stream with unavailable.
          const dropStream = await dispatcher.openStream(
            'core.operation.events',
            { operationIds: [operationId] },
            { caller: READ_CALLER },
          );
          const dropEnd = new Promise<unknown>((resolve) => {
            const stop = dropStream.onFrame((frame) => {
              if (frame.kind === 'end') {
                stop();
                resolve(frame);
              }
            });
          });
          peerClient.connection.close();
          await expect(dropEnd).resolves.toMatchObject({
            kind: 'end',
            outcome: 'error',
            error: { kind: 'unavailable' },
          });
          expect(fallbackEvents).not.toHaveBeenCalled();
        } finally {
          remoteService?.close();
          await peerClient?.close().catch(() => undefined);
          await ownerClient?.close().catch(() => undefined);
          await opDaemon?.stop('test-done').catch(() => undefined);
          rmSync(socketRoot, { recursive: true, force: true });
        }
      });
    },
  );

  describe('agent sharing daemon route contract (CAN-9909)', () => {
    it('routes all 11 agent-sharing operations through core-daemon over core.agentSharing.hostRequests with identical IPC contract results', async () => {
      const { createDaemonAgentSharingRoute, DAEMON_AGENT_SHARING_PLATFORMS } =
        await import('../daemon-agent-sharing-route');
      const { startCanopyDaemon } =
        await import('../../../../../core-daemon/src/daemon');
      const { connectCanopyClient } = await import('@canopy/core-client/node');
      const { createCanopyDesktopPeerProof } =
        await import('@canopy/core-transport');
      const { ELECTRON_DAEMON_DEFINITIONS } =
        await import('../electron-daemon-host');
      const { createHash, randomBytes } = await import('node:crypto');
      const { mkdtempSync, realpathSync, rmSync, writeFileSync } =
        await import('node:fs');
      const { readFile } = await import('node:fs/promises');
      const { tmpdir } = await import('node:os');
      const nodePath = await import('node:path');

      // CAN-5771 D19 now mints the owner credential on every OS, so
      // Windows main receives the same peer-only sharing grants.
      expect(DAEMON_AGENT_SHARING_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });

      const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');
      // Verify the 11 flipped Electron IPC channels and 7 companion daemon
      // operations (organizationCopy.* + package finalize/rollback + host bridge).
      expect({
        [IPC_CHANNELS.agentsSharedList]: 'core.agentSharing.list',
        [IPC_CHANNELS.agentsSharedGet]: 'core.agentSharing.get',
        [IPC_CHANNELS.agentsSharedCreate]: 'core.agentSharing.create',
        [IPC_CHANNELS.agentsSharedUpdate]: 'core.agentSharing.update',
        [IPC_CHANNELS.agentsSharedDelete]: 'core.agentSharing.delete',
        [IPC_CHANNELS.agentsPublicSharePublish]:
          'core.agentSharing.publicShare.publish',
        [IPC_CHANNELS.agentsPublicShareRevoke]:
          'core.agentSharing.publicShare.revoke',
        [IPC_CHANNELS.agentsImportShared]: 'core.agentSharing.import',
        [IPC_CHANNELS.agentsPackageAnalyze]:
          'core.agentSharing.package.analyze',
        [IPC_CHANNELS.agentsPackageCancelAnalysis]:
          'core.agentSharing.package.cancelAnalysis',
        [IPC_CHANNELS.agentsPackageCommit]: 'core.agentSharing.package.commit',
      }).toEqual({
        'agents:shared:list': 'core.agentSharing.list',
        'agents:shared:get': 'core.agentSharing.get',
        'agents:shared:create': 'core.agentSharing.create',
        'agents:shared:update': 'core.agentSharing.update',
        'agents:shared:delete': 'core.agentSharing.delete',
        'agents:public-share:publish': 'core.agentSharing.publicShare.publish',
        'agents:public-share:revoke': 'core.agentSharing.publicShare.revoke',
        'agents:import-shared': 'core.agentSharing.import',
        'agents:package-analyze': 'core.agentSharing.package.analyze',
        'agents:package-cancel-analysis':
          'core.agentSharing.package.cancelAnalysis',
        'agents:package-commit': 'core.agentSharing.package.commit',
      });
      expect([
        'core.agentSharing.organizationCopy.import',
        'core.agentSharing.organizationCopy.update',
        'core.agentSharing.organizationCopy.remove',
        'core.agentSharing.package.finalizeImport',
        'core.agentSharing.package.rollbackImport',
        'core.agentSharing.hostRequests',
        'core.agentSharing.hostRequest.respond',
      ]).toHaveLength(7);

      const dataRoot = realpathSync(
        mkdtempSync(nodePath.join(tmpdir(), 'can9909-')),
      );
      const rootHash = createHash('sha256').update(dataRoot).digest('hex');
      const localAgent = {
        id: 'agent_model_helper',
        name: 'Helper Agent',
        baseModel: 'sonnet',
        instructions: 'Help users cleanly.',
        pluginSelections: {
          collectionIds: [],
          skillRefs: [],
          pluginRefs: [{ marketplaceId: 'mkt-helper', pluginName: 'helper' }],
        },
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T00:00:00.000Z',
      };
      writeFileSync(
        nodePath.join(dataRoot, 'agent-models.json'),
        JSON.stringify({ version: 1, agents: [localAgent] }, null, 2),
      );
      const ownerSecret = randomBytes(32);
      const daemon = await startCanopyDaemon({
        dataRoot,
        runtimeMode: 'dev',
        buildVersion: 'test',
        brandId: 'canopy',
        ownerSecret,
        secureDataRoot: nodePath.join(dataRoot, 'daemon-secure'),
        coworkManagedDirName: '.canopy',
        environment: process.env,
      });
      const token = await readFile(daemon.descriptor.tokenRef, 'utf8');
      let client:
        | Awaited<
            ReturnType<
              typeof connectCanopyClient<
                (typeof ELECTRON_DAEMON_DEFINITIONS)['queries'],
                (typeof ELECTRON_DAEMON_DEFINITIONS)['instructions'],
                (typeof ELECTRON_DAEMON_DEFINITIONS)['streams']
              >
            >
          >
        | undefined;

      const sharedDoc = {
        version: 1 as const,
        id: 'agent_model_helper',
        name: 'Helper Agent',
        baseModel: 'sonnet',
        instructions: 'Help users cleanly.',
        plugins: [],
      };
      const sharedSummary = {
        id: 'shared-helper-1',
        name: 'Helper Agent',
        modelId: 'agent_model_helper',
        baseModel: 'sonnet',
        instructionsPreview: 'Help users cleanly.',
        contentHash: 'hash-helper-1',
        shareScope: 'private' as const,
        owner: { type: 'user' as const, id: 'acct-1', name: 'Nick' },
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T00:00:00.000Z',
        createdBy: { id: 'acct-1', name: 'Nick', email: 'nick@example.test' },
        canUpdate: true,
        canDelete: true,
      };
      const sharedDetail = {
        ...sharedSummary,
        agent: sharedDoc,
      };
      const publicShare = {
        externalId: 'pub-helper-1',
        pinnedContentHash: 'hash-helper-1',
        upToDate: true,
        sharePath: '/s/a/pub-helper-1',
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T00:00:00.000Z',
      };

      // CAN-10086: the Agent's plugin is mapped by the real desktop host over a
      // catalog that lists it, and its reply goes through the daemon's check.
      const providerStatus = {
        state: 'valid' as const,
        accepted: true,
        pluginCount: 1,
        lastCheckedAt: '2026-12-10T00:00:00.000Z',
      };
      const helperMarketplace: MarketplaceInfo = {
        id: 'mkt-helper',
        name: 'Helper plugins',
        sourceType: 'github',
        sourceUrl: 'https://github.com/acme/helper-plugins',
        installLocation: nodePath.join(dataRoot, 'mkt-helper'),
        pluginCount: 1,
        plugins: [
          {
            name: 'helper',
            sourcePath: 'plugins/helper',
            marketplaceId: 'mkt-helper',
            providerSupport: { claude: 'native', codex: 'none' },
            facets: {},
          },
        ],
        providerStatus: {
          claude: { provider: 'claude', ...providerStatus },
          codex: { provider: 'codex', ...providerStatus },
        },
        validProviders: ['claude'],
      };
      const realHost: {
        execute?: typeof AgentSharingHost.executeAgentSharingHostRequest;
      } = {};
      await jest.isolateModulesAsync(async () => {
        jest.doMock(
          '../../plugins/shareable-plugin-resolution',
          shareablePluginCatalogMock(helperMarketplace),
        );
        realHost.execute = (
          await import('../daemon-agent-sharing-host')
        ).executeAgentSharingHostRequest;
      });
      jest.dontMock('../../plugins/shareable-plugin-resolution');
      const executeRealHost = realHost.execute;
      if (executeRealHost === undefined) throw new Error('No desktop host');
      const analyzedDocuments: unknown[] = [];

      const route = createDaemonAgentSharingRoute({
        connect: async () => {
          if (!client || client.signal.aborted) {
            client = await connectCanopyClient({
              endpoint: {
                kind: 'socket',
                path: daemon.descriptor.endpoint.path,
                auth: { secret: token, dataRootHash: rootHash },
              },
              desktopPeerProof: (connectionId: string): string =>
                createCanopyDesktopPeerProof(
                  ownerSecret,
                  connectionId,
                  rootHash,
                ),
              clientName: 'desktop',
              clientVersion: '1.0.0',
              definitions: ELECTRON_DAEMON_DEFINITIONS,
            });
            await client.instruction('core.client.lease.acquire', {
              clientInstanceId: 'electron-main:agent-sharing',
              interfaceKind: 'desktop',
              label: 'Agent sharing route test',
              interactive: false,
              foreground: false,
              renewalIntervalMs: 30_000,
              _meta: { idempotencyKey: 'can9909-agent-sharing-lease' },
            });
          }
          return client;
        },
        handleHostRequest: (payload) => {
          switch (payload.action) {
            case 'cloud.assertCapability':
            case 'context.assertBaseModel':
            case 'context.recordInstall':
            case 'subscriptions.recordSharedInstall':
            case 'package.cancel':
              return Promise.resolve({ ok: true as const });
            case 'context.getState':
              return Promise.resolve({
                ok: true as const,
                valueJson: JSON.stringify({
                  enabled: false,
                  accountId: 'acct-1',
                }),
              });
            case 'plugins.resolveRefs':
              return Promise.resolve({
                ok: true as const,
                valueJson: JSON.stringify({
                  selections: {
                    collectionIds: [],
                    skillRefs: [],
                    pluginRefs: [],
                  },
                  matchedRefs: [],
                  unmatchedRefs: [],
                }),
              });
            case 'plugins.mapPortable':
              return executeRealHost(payload, { getWindow: () => null });
            case 'package.analyze':
              analyzedDocuments.push(JSON.parse(payload.rawContent));
              return Promise.resolve({
                ok: true as const,
                valueJson: JSON.stringify({
                  analysisId: 'analysis-route-1',
                  state: 'ready',
                  pipelineContentHash: 'hash-route-1',
                  blockers: [],
                  expiresAt: new Date(Date.now() + 60_000).toISOString(),
                }),
              });
            case 'package.commit':
              return Promise.resolve({
                ok: true as const,
                valueJson: JSON.stringify({
                  capabilityPackage: {
                    version: 1,
                    digest: 'pp:v1:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
                  },
                  committedPackageUploadId: 'upload-route-1',
                }),
              });
            case 'cloud.http': {
              if (
                payload.method === 'GET' &&
                payload.path.includes('/agents?')
              ) {
                return Promise.resolve({
                  ok: true as const,
                  valueJson: JSON.stringify({ agents: [sharedSummary] }),
                });
              }
              if (payload.method === 'GET')
                return Promise.resolve({
                  ok: true as const,
                  valueJson: JSON.stringify(sharedDetail),
                });
              if (
                payload.method === 'POST' &&
                payload.path.endsWith('/public-share')
              )
                return Promise.resolve({
                  ok: true as const,
                  valueJson: JSON.stringify({ publicShare }),
                });
              if (payload.method === 'POST' || payload.method === 'PUT')
                return Promise.resolve({
                  ok: true as const,
                  valueJson: JSON.stringify(sharedDetail),
                });
              if (payload.method === 'DELETE')
                return Promise.resolve({ ok: true as const });
              return Promise.resolve({
                ok: false as const,
                error: {
                  kind: 'plain' as const,
                  message: 'unexpected cloud http',
                },
              });
            }
            default:
              return Promise.resolve({
                ok: false as const,
                error: {
                  kind: 'plain' as const,
                  message: 'unexpected host action',
                },
              });
          }
        },
      });

      try {
        expect((await route.list({ limit: 10 })).agents).toHaveLength(1);
        expect((await route.get({ agentId: 'shared-helper-1' })).agent.id).toBe(
          'shared-helper-1',
        );
        expect(await route.create({ agent: sharedDoc })).toEqual({
          ok: true,
          value: sharedDetail,
        });
        expect(
          await route.update({ agentId: 'shared-helper-1', agent: sharedDoc }),
        ).toEqual({ ok: true, value: sharedDetail });
        expect(
          (await route.publishPublicShare({ agentId: 'shared-helper-1' }))
            .publicShare.externalId,
        ).toBe('pub-helper-1');
        expect(
          await route.revokePublicShare({ agentId: 'shared-helper-1' }),
        ).toEqual({ revoked: true });
        expect(await route.delete({ agentId: 'shared-helper-1' })).toEqual({
          clearedCount: 1,
        });
        const imported = await route.importShared({
          agentId: 'shared-helper-1',
        });
        expect(imported.finalId).toBe('agent_model_helper_2');
        const analyzed = await route.analyzePackage({
          agentModelId: 'agent_model_helper',
        });
        expect(analyzed.summary.analysisId).toBe('analysis-route-1');
        expect(analyzedDocuments[0]).toMatchObject({
          plugins: [
            {
              type: 'claude_plugin',
              marketplace: { type: 'github', repo: 'acme/helper-plugins' },
              plugin_name: 'helper',
            },
          ],
        });
        expect(
          await route.commitPackage({ analysisId: 'analysis-route-1' }),
        ).toEqual({
          ok: true,
          value: {
            capabilityPackage: {
              version: 1,
              digest: 'pp:v1:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            },
            committedPackageUploadId: 'upload-route-1',
          },
        });
        await route.analyzePackage({ agentModelId: 'agent_model_helper' });
        expect(
          await route.cancelPackageAnalysis({ analysisId: 'analysis-route-1' }),
        ).toEqual({ cancelled: true });
        // Organization copy lifecycle routes through the same daemon store.
        const orgImported = await route.importOrganizationAgent({
          detail: {
            ...sharedDetail,
            id: 'org-route-agent-1',
            contentHash: 'org-route-hash-1',
            agent: {
              ...sharedDoc,
              id: 'agent_model_org_route',
              name: 'Org Route Agent',
            },
          },
        });
        expect(orgImported.finalId).toBe('agent_model_org_route');
        expect(
          (
            await route.removeOrganizationCopy({
              agentId: 'agent_model_org_route',
            })
          ).removed,
        ).toBe(false);
      } finally {
        route.close();
        await client?.close().catch(() => undefined);
        await daemon.stop('test-done').catch(() => undefined);
        rmSync(dataRoot, { recursive: true, force: true });
      }
    }, 60_000);

    it('preserves in-process Agent sharing compatibility over the same core-runtime module, host bridge and agent-models.json store (CAN-5771 D19)', async () => {
      const {
        createDaemonAgentSharingRoute,
        isDefinitelyPreWriteAgentSharingError,
        selectDaemonAgentSharing,
      } = await import('../daemon-agent-sharing-route');
      const { createCoreAgentSharingModule } =
        await import('@canopy/core-runtime/node/agent/sharing/module');
      const { createInProcessCanopyClient } =
        await import('@canopy/core-runtime/runtime/in-process-client');
      const {
        CORE_AGENT_SHARING_GRANTS,
        CORE_AGENT_SHARING_INSTRUCTION_DEFINITIONS,
        CORE_AGENT_SHARING_QUERY_DEFINITIONS,
        CORE_AGENT_SHARING_STREAM_DEFINITIONS,
      } = await import('@canopy/protocol/canopy-core');
      const { CanopyClientError } = await import('@canopy/core-client');
      const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
      const { tmpdir } = await import('node:os');
      const nodePath = await import('node:path');

      const createInProcessAgentSharingClient = (
        options: Parameters<typeof createCoreAgentSharingModule>[0],
      ): AgentSharingDaemonClient => {
        const { handlers } = createCoreAgentSharingModule(options);
        const dispatcher = createCanopyDispatcher({
          profile: 'core',
          definitions: {
            queries: CORE_AGENT_SHARING_QUERY_DEFINITIONS,
            instructions: CORE_AGENT_SHARING_INSTRUCTION_DEFINITIONS,
            streams: CORE_AGENT_SHARING_STREAM_DEFINITIONS,
          },
          handlers,
        });
        const client = createInProcessCanopyClient(dispatcher, {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-main:agent-sharing',
          authorityId: 'electron-main:in-process',
          interfaceKind: 'desktop',
          grants: [
            CORE_AGENT_SHARING_GRANTS.read,
            CORE_AGENT_SHARING_GRANTS.write,
            CORE_AGENT_SHARING_GRANTS.host,
          ],
        });
        const rethrow = (error: unknown): never => {
          throw error instanceof CanopyOperationError
            ? new CanopyClientError(error.payload)
            : error;
        };
        return {
          signal: new AbortController().signal,
          query: (name, params, callOptions) =>
            client
              .query(name, params, {
                ...(callOptions?.metadata
                  ? { metadata: callOptions.metadata }
                  : {}),
                ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
              })
              .catch(rethrow),
          instruction: (name, params, callOptions) =>
            client
              .instruction(name, params, {
                ...(callOptions?.metadata
                  ? { metadata: callOptions.metadata }
                  : {}),
                ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
              })
              .catch(rethrow),
          openStream: (name, params, callOptions) =>
            client
              .openStream(
                name,
                params,
                callOptions?.signal ? { signal: callOptions.signal } : {},
              )
              .catch(rethrow),
        };
      };

      expect(selectDaemonAgentSharing('darwin')).toBe(true);
      expect(selectDaemonAgentSharing('linux')).toBe(true);
      expect(selectDaemonAgentSharing('win32')).toBe(true);
      expect(selectDaemonAgentSharing(null)).toBe(false);

      const dataRoot = mkdtempSync(nodePath.join(tmpdir(), 'can9909-win-'));
      // A legacy Agent whose derived ID is longer than the 512-character
      // allocation bound stays on disk, hidden by develop's wire-schema filter.
      const longId = `agent_model_${'a'.repeat(600)}`;
      const legacyAgent = {
        id: longId,
        name: 'Legacy Agent',
        baseModel: 'sonnet',
        instructions: 'Legacy.',
        pluginSelections: {
          collectionIds: [],
          skillRefs: [],
          pluginRefs: [],
        },
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T00:00:00.000Z',
      };
      writeFileSync(
        nodePath.join(dataRoot, 'agent-models.json'),
        JSON.stringify({
          version: 1,
          agents: [legacyAgent],
        }),
      );
      const agentStore = createAgentDefinitionsStore({ dataRoot });
      const sharedSummary = {
        id: 'shared-win-1',
        name: 'Windows Helper',
        modelId: 'agent_model_windows_helper',
        baseModel: 'sonnet',
        instructionsPreview: 'Help on Windows.',
        contentHash: 'hash-win-1',
        shareScope: 'private' as const,
        owner: { type: 'user' as const, id: 'acct-1', name: 'Nick' },
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T00:00:00.000Z',
        createdBy: { id: 'acct-1', name: 'Nick', email: 'nick@example.test' },
        canUpdate: true,
        canDelete: true,
      };
      const sharedDetail = {
        ...sharedSummary,
        agent: {
          version: 1 as const,
          id: 'agent_model_windows_helper',
          name: 'Windows Helper',
          baseModel: 'sonnet',
          instructions: 'Help on Windows.',
          plugins: [],
        },
      };
      const actions: string[] = [];
      const route = createDaemonAgentSharingRoute({
        connect: () =>
          Promise.resolve(
            createInProcessAgentSharingClient({ store: agentStore }),
          ),
        handleHostRequest: (payload) => {
          actions.push(payload.action);
          switch (payload.action) {
            case 'context.getState':
              return Promise.resolve({
                ok: true as const,
                valueJson: JSON.stringify({ enabled: false }),
              });
            case 'plugins.resolveRefs':
              return Promise.resolve({
                ok: true as const,
                valueJson: JSON.stringify({
                  selections: {
                    collectionIds: [],
                    skillRefs: [],
                    pluginRefs: [],
                  },
                  matchedRefs: [],
                  unmatchedRefs: [],
                }),
              });
            case 'plugins.mapPortable':
              return Promise.resolve({
                ok: true as const,
                valueJson: JSON.stringify({ refs: [], unresolved: [] }),
              });
            case 'cloud.http':
              return Promise.resolve({
                ok: true as const,
                valueJson: JSON.stringify(
                  payload.path.includes('/agents?')
                    ? { agents: [sharedSummary] }
                    : sharedDetail,
                ),
              });
            default:
              return Promise.resolve({ ok: true as const });
          }
        },
      });
      try {
        // Every call crosses the in-process hostRequests bridge, as on the daemon.
        expect((await route.list({ limit: 10 })).agents).toEqual([
          sharedSummary,
        ]);
        expect((await route.get({ agentId: 'shared-win-1' })).agent.id).toBe(
          'shared-win-1',
        );
        const imported = await route.importShared({ agentId: 'shared-win-1' });
        expect(imported.finalId).toBe('agent_model_windows_helper');
        expect(actions).toEqual(
          expect.arrayContaining(['cloud.assertCapability', 'cloud.http']),
        );
        // The import went through the shared store (same withAgentModelsLock).
        const stored = await agentStore.list();
        // Develop's canonical store hides rows outside the wire schema. Sharing
        // must preserve that unreadable legacy row verbatim rather than drop it.
        expect(stored.map((agent) => agent.id)).toEqual([
          'agent_model_windows_helper',
        ]);
        expect(await agentStore.get(longId)).toBeNull();
        const persisted: unknown = JSON.parse(
          await readFile(nodePath.join(dataRoot, 'agent-models.json'), 'utf8'),
        );
        expect(persisted).toHaveProperty('version', 1);
        if (
          typeof persisted !== 'object' ||
          persisted === null ||
          !('agents' in persisted)
        ) {
          throw new Error('Missing persisted Agent rows');
        }
        expect(persisted.agents).toContainEqual(legacyAgent);
        // Errors keep the daemon client's shape, so IPC handlers treat both alike.
        const refused = await route
          .get({ agentId: '../escape' })
          .then(() => undefined)
          .catch((error: unknown) => error);
        expect(refused).toBeInstanceOf(CanopyClientError);
        expect(isDefinitelyPreWriteAgentSharingError(refused)).toBe(true);
      } finally {
        route.close();
        rmSync(dataRoot, { recursive: true, force: true });
      }
    }, 60_000);

    it('rejects percent-encoded path traversal, propagates withdrawal AbortSignal, and confirms no Electron agent-models.json writer exists (CAN-9909)', async () => {
      const { assertRelativeCloudPath, executeAgentSharingHostRequest } =
        await import('../daemon-agent-sharing-host');
      const { createDaemonAgentSharingRoute } =
        await import('../daemon-agent-sharing-route');
      const { readFile } = await import('node:fs/promises');
      const nodePath = await import('node:path');

      // 1. Single-writer static guard: Electron's agent-model-store.ts never
      // reads or writes agent-models.json directly.
      const electronStoreSource = await readFile(
        nodePath.resolve(__dirname, '../../agents/agent-model-store.ts'),
        'utf8',
      );
      expect(electronStoreSource).not.toMatch(
        /writeFile|readFile|rename|node:fs/,
      );

      // 2. Finding 3: percent-encoded traversal and non-Agent paths are rejected.
      const maliciousPaths = [
        '/api/v1/desktop-app/agents/%2e%2e/pipelines',
        '/api/v1/desktop-app/agents/%2E%2E/pipelines',
        '/api/v1/desktop-app/agents/%2e%2e%2fpipelines',
        '/api/v1/desktop-app/agents/..%2fpipelines',
        '/api/v1/desktop-app/agents/foo/bar',
        '/api/v1/agents/%2e%2e/package',
        '/api/v1/agents/a%2fb/package',
        '//evil.example/api/v1/desktop-app/agents',
        '/api/v1/desktop-app/agents/foo#frag',
      ];
      for (const badPath of maliciousPaths) {
        expect(() => assertRelativeCloudPath(badPath)).toThrow(
          'Invalid Cloud request path.',
        );
        const res = await executeAgentSharingHostRequest(
          {
            action: 'cloud.http',
            method: 'GET',
            path: badPath,
            expect: 'json',
          },
          { getWindow: () => null },
        );
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.error.message).toBe('Invalid Cloud request path.');
        }
      }
      expect(
        assertRelativeCloudPath('/api/v1/desktop-app/agents?limit=10'),
      ).toBe('/api/v1/desktop-app/agents?limit=10');
      expect(
        assertRelativeCloudPath(
          '/api/v1/desktop-app/agents/shared-1/public-share',
        ),
      ).toBe('/api/v1/desktop-app/agents/shared-1/public-share');
      expect(
        assertRelativeCloudPath(
          '/api/v1/agents/shared-1/package?expectedPackageDigest=pp%3Av1%3Aabc',
        ),
      ).toBe(
        '/api/v1/agents/shared-1/package?expectedPackageDigest=pp%3Av1%3Aabc',
      );

      // 3. Finding 6: withdrawal AbortSignal is forwarded into handleHostRequest,
      // aborted immediately on withdrawal, and suppresses late hostRequest.respond.
      type FrameListener = (
        frame:
          | {
              readonly kind: 'item';
              readonly item:
                | {
                    readonly requestId: string;
                    readonly payload: {
                      readonly action: 'cloud.assertCapability';
                      readonly capability: 'agents-crud-v1';
                    };
                  }
                | {
                    readonly requestId: string;
                    readonly withdrawn: true;
                    readonly reason: 'cancelled' | 'timeout' | 'disconnected';
                  };
            }
          | { readonly kind: 'end' },
      ) => void;
      const listeners = new Set<FrameListener>();
      const respondCalls: unknown[] = [];
      const clientAbort = new AbortController();
      let observedSignal: AbortSignal | undefined;
      let markInHost!: () => void;
      const enteredHost = new Promise<void>((resolve) => {
        markInHost = resolve;
      });
      let markAborted!: () => void;
      const hostSignalAborted = new Promise<void>((resolve) => {
        markAborted = resolve;
      });

      const fakeClient: Parameters<
        typeof createDaemonAgentSharingRoute
      >[0]['connect'] extends () => Promise<infer C>
        ? C
        : never = {
        signal: clientAbort.signal,
        query: jest.fn(),
        instruction: jest.fn((method: string, params: unknown) => {
          respondCalls.push({ method, params });
          return Promise.resolve({
            requestId: 'req-withdraw-1',
            outcome: 'applied' as const,
          });
        }) as unknown as (Parameters<
          typeof createDaemonAgentSharingRoute
        >[0]['connect'] extends () => Promise<infer C>
          ? C
          : never)['instruction'],
        openStream: jest.fn(() =>
          Promise.resolve({
            subscriptionId: 'sub-withdraw-1',
            acceptedCursor: null,
            onFrame: (listener: FrameListener) => {
              listeners.add(listener);
              return () => {
                listeners.delete(listener);
              };
            },
            close: () => {
              listeners.clear();
            },
          }),
        ) as unknown as (Parameters<
          typeof createDaemonAgentSharingRoute
        >[0]['connect'] extends () => Promise<infer C>
          ? C
          : never)['openStream'],
      };

      const route = createDaemonAgentSharingRoute({
        connect: () => Promise.resolve(fakeClient),
        handleHostRequest: (_payload, _getWindow, signal) => {
          observedSignal = signal;
          markInHost();
          return new Promise((resolve) => {
            signal.addEventListener(
              'abort',
              () => {
                markAborted();
                resolve({
                  ok: false,
                  error: { kind: 'plain', message: 'aborted' },
                });
              },
              { once: true },
            );
          });
        },
      });
      try {
        await route.ensureHostBridge();
        for (const listener of listeners) {
          listener({
            kind: 'item',
            item: {
              requestId: 'req-withdraw-1',
              payload: {
                action: 'cloud.assertCapability',
                capability: 'agents-crud-v1',
              },
            },
          });
        }
        await enteredHost;
        expect(observedSignal?.aborted).toBe(false);
        for (const listener of listeners) {
          listener({
            kind: 'item',
            item: {
              requestId: 'req-withdraw-1',
              withdrawn: true,
              reason: 'cancelled',
            },
          });
        }
        await hostSignalAborted;
        expect(observedSignal?.aborted).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(respondCalls).toEqual([]);
      } finally {
        route.close();
      }

      // CAN-10044 (G2): the host says it reads plugin pins only to a daemon
      // that advertises revision 2 of its host request stream.
      type SharingClient = Parameters<
        typeof createDaemonAgentSharingRoute
      >[0]['connect'] extends () => Promise<infer C>
        ? C
        : never;
      for (const [revisions, expected] of [
        [
          new Map([['core.agentSharing.hostRequests', 2]]),
          { cursor: null, pinnedPluginRefs: true },
        ],
        [new Map([['core.agentSharing.hostRequests', 1]]), { cursor: null }],
        [new Map<string, number>(), { cursor: null }],
        [undefined, { cursor: null }],
      ] as const) {
        const openPins = jest.fn(() =>
          Promise.resolve({
            subscriptionId: 'sub-pins',
            acceptedCursor: null,
            onFrame: () => (): void => undefined,
            close: (): void => undefined,
          }),
        );
        const optInRoute = createDaemonAgentSharingRoute({
          connect: () =>
            Promise.resolve({
              ...fakeClient,
              openStream: openPins,
              manifest:
                revisions === undefined
                  ? undefined
                  : { has: (): boolean => true, schemaRevisions: revisions },
            } as unknown as SharingClient),
        });
        try {
          await optInRoute.ensureHostBridge();
          expect(openPins).toHaveBeenCalledTimes(1);
          expect(openPins.mock.calls[0]).toEqual([
            'core.agentSharing.hostRequests',
            expected,
          ]);
        } finally {
          optInRoute.close();
        }
      }

      // CAN-10577: a host step's typed outage crosses as the `operation`
      // error kind only to a daemon that advertises revision 3. An older
      // daemon's strict respond schema would reject it and leave the request
      // waiting out the host timeout, so it gets `plain`.
      const { CoreAgentSharingHostRequestRespondParamsSchema } =
        await import('@canopy/protocol/canopy-core');
      for (const [revision, expectedKind] of [
        [3, 'operation'],
        [2, 'plain'],
        [undefined, 'plain'],
      ] as const) {
        const outageListeners = new Set<FrameListener>();
        const outageResponds: unknown[] = [];
        let markResponded!: () => void;
        const responded = new Promise<void>((resolve) => {
          markResponded = resolve;
        });
        const outageRoute = createDaemonAgentSharingRoute({
          connect: () =>
            Promise.resolve({
              ...fakeClient,
              signal: new AbortController().signal,
              instruction: jest.fn((_method: string, params: unknown) => {
                outageResponds.push(params);
                markResponded();
                return Promise.resolve({
                  requestId: 'req-outage-1',
                  outcome: 'applied' as const,
                });
              }),
              openStream: jest.fn(() =>
                Promise.resolve({
                  subscriptionId: 'sub-outage',
                  acceptedCursor: null,
                  onFrame: (listener: FrameListener) => {
                    outageListeners.add(listener);
                    return (): void => {
                      outageListeners.delete(listener);
                    };
                  },
                  close: (): void => outageListeners.clear(),
                }),
              ),
              manifest:
                revision === undefined
                  ? undefined
                  : {
                      has: (): boolean => true,
                      schemaRevisions: new Map([
                        ['core.agentSharing.hostRequests', revision],
                      ]),
                    },
            } as unknown as SharingClient),
          handleHostRequest: () =>
            Promise.reject(
              new CanopyOperationError({
                kind: 'unavailable',
                message: 'Background service unavailable.',
                retry: { kind: 'same_request' },
              }),
            ),
        });
        try {
          await outageRoute.ensureHostBridge();
          for (const listener of outageListeners) {
            listener({
              kind: 'item',
              item: {
                requestId: 'req-outage-1',
                payload: {
                  action: 'cloud.assertCapability',
                  capability: 'agents-crud-v1',
                },
              },
            });
          }
          await responded;
          expect(outageResponds).toHaveLength(1);
          const params = CoreAgentSharingHostRequestRespondParamsSchema.parse(
            outageResponds[0],
          );
          expect(params.response).toEqual({
            ok: false,
            error:
              expectedKind === 'operation'
                ? {
                    kind: 'operation',
                    message: 'Background service unavailable.',
                    operationKind: 'unavailable',
                    retry: 'same_request',
                  }
                : { kind: 'plain', message: 'Background service unavailable.' },
          });
        } finally {
          outageRoute.close();
        }
      }

      // 4. Lost daemon replies and post-publish refresh failures never downgrade
      // `agents:shared:create` or `agents:shared:update` to `not-committed`.
      const { ipcMain } = await import('electron');
      const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');
      const { registerAgentModelHandlers } =
        await import('../../ipc/agent-models');
      const { setDaemonAgentSharingRouteForTests } =
        await import('../daemon-agent-sharing-route');
      const { setDaemonAgentDefinitionsRouteForTests } =
        await import('../daemon-agent-definitions-route');
      const handlers = new Map<
        string,
        (event: unknown, ...args: unknown[]) => Promise<unknown>
      >();
      const handleSpy = jest
        .spyOn(ipcMain, 'handle')
        .mockImplementation((channel, listener) => {
          handlers.set(
            channel,
            listener as (
              event: unknown,
              ...args: unknown[]
            ) => Promise<unknown>,
          );
        });
      const createMock = jest.fn();
      const updateMock = jest.fn();
      const listDefsMock = jest.fn(() => Promise.resolve({ agents: [] }));
      const stubSharingRoute = {
        create: createMock,
        update: updateMock,
        ensureHostBridge: jest.fn(() => Promise.resolve()),
        close: jest.fn(),
      } as unknown as Parameters<typeof setDaemonAgentSharingRouteForTests>[0];
      const stubDefsRoute = {
        list: listDefsMock,
        subscribeEvents: jest.fn(() => (): void => undefined),
        close: jest.fn(),
      } as unknown as Parameters<
        typeof setDaemonAgentDefinitionsRouteForTests
      >[0];
      try {
        setDaemonAgentSharingRouteForTests(stubSharingRoute);
        setDaemonAgentDefinitionsRouteForTests(stubDefsRoute);
        registerAgentModelHandlers(() => null);
        const createHandler = handlers.get(IPC_CHANNELS.agentsSharedCreate);
        const updateHandler = handlers.get(IPC_CHANNELS.agentsSharedUpdate);
        expect(createHandler).toBeDefined();
        expect(updateHandler).toBeDefined();
        const sampleDoc = {
          version: 1 as const,
          id: 'agent_model_ipc_test',
          name: 'IPC Test',
          baseModel: 'sonnet',
          instructions: 'Test.',
          plugins: [],
        };
        const sampleDetail = {
          id: 'shared-ipc-1',
          name: 'IPC Test',
          description: null,
          shareScope: 'private' as const,
          owner: { type: 'user' as const, id: 'acct-1', name: null },
          createdBy: { id: 'acct-1', name: 'Tester' },
          contentHash: 'hash-ipc-1',
          createdAt: '2026-12-10T00:00:00.000Z',
          updatedAt: '2026-12-10T00:00:00.000Z',
          agent: sampleDoc,
        };

        // Lost daemon reply -> uncertain outcome (`commitState: 'unknown'`).
        createMock.mockRejectedValueOnce(
          new CanopyClientError({
            kind: 'unavailable',
            message: 'Connection closed.',
            retry: { kind: 'same_request' },
          }),
        );
        const lostCreate = (await createHandler?.(
          {},
          { agent: sampleDoc, shareScope: 'private' },
        )) as {
          ok: boolean;
          failure?: { kind: string; stage: string; commitState: string };
        };
        expect(lostCreate.ok).toBe(false);
        expect(lostCreate.failure?.stage).toBe('publish');
        expect(lostCreate.failure?.commitState).toBe('unknown');

        updateMock.mockRejectedValueOnce(new Error('socket reset'));
        const lostUpdate = (await updateHandler?.(
          {},
          { agentId: 'shared-ipc-1', agent: sampleDoc },
        )) as {
          ok: boolean;
          failure?: { kind: string; stage: string; commitState: string };
        };
        expect(lostUpdate.ok).toBe(false);
        expect(lostUpdate.failure?.stage).toBe('publish');
        expect(lostUpdate.failure?.commitState).toBe('unknown');

        // Pre-write protocol refusal -> `commitState: 'not-committed'`.
        createMock.mockRejectedValueOnce(
          new CanopyClientError({
            kind: 'invalid_argument',
            message: 'Invalid request.',
            retry: { kind: 'never' },
          }),
        );
        const preWriteCreate = (await createHandler?.(
          {},
          { agent: sampleDoc, shareScope: 'private' },
        )) as {
          ok: boolean;
          failure?: { stage: string; commitState: string };
        };
        expect(preWriteCreate.ok).toBe(false);
        expect(preWriteCreate.failure?.commitState).toBe('not-committed');

        // Publish succeeded, then local refresh threw -> `stage: 'finish'`,
        // `commitState: 'committed'`.
        createMock.mockResolvedValueOnce({ ok: true, value: sampleDetail });
        listDefsMock.mockRejectedValueOnce(new Error('refresh failed'));
        const refreshFailedCreate = (await createHandler?.(
          {},
          { agent: sampleDoc, shareScope: 'private' },
        )) as {
          ok: boolean;
          failure?: { stage: string; commitState: string };
        };
        expect(refreshFailedCreate.ok).toBe(false);
        expect(refreshFailedCreate.failure?.stage).toBe('finish');
        expect(refreshFailedCreate.failure?.commitState).toBe('committed');

        updateMock.mockResolvedValueOnce({ ok: true, value: sampleDetail });
        listDefsMock.mockRejectedValueOnce(new Error('refresh failed'));
        const refreshFailedUpdate = (await updateHandler?.(
          {},
          { agentId: 'shared-ipc-1', agent: sampleDoc },
        )) as {
          ok: boolean;
          failure?: { stage: string; commitState: string };
        };
        expect(refreshFailedUpdate.ok).toBe(false);
        expect(refreshFailedUpdate.failure?.stage).toBe('finish');
        expect(refreshFailedUpdate.failure?.commitState).toBe('committed');
      } finally {
        handleSpy.mockRestore();
        setDaemonAgentSharingRouteForTests(undefined);
        setDaemonAgentDefinitionsRouteForTests(undefined);
      }

      // 5. `rollbackPackagedImport` reacquires a fresh connected daemon client
      // when the original connection disconnected after `package.finalizeImport`.
      const firstAbort = new AbortController();
      const secondAbort = new AbortController();
      const reacquiredRollbackCalls: unknown[] = [];
      let connectCount = 0;
      let reconnectStreamListener: FrameListener | undefined;
      const disconnectedClient: Parameters<
        typeof createDaemonAgentSharingRoute
      >[0]['connect'] extends () => Promise<infer C>
        ? C
        : never = {
        signal: firstAbort.signal,
        query: jest.fn(),
        instruction: jest.fn((method: string) => {
          if (method === 'core.agentSharing.package.finalizeImport') {
            // Simulate daemon committing finalizeImport and then dropping the
            // connection before/during receipt persistence.
            firstAbort.abort();
            return Promise.reject(
              new CanopyClientError({
                kind: 'unavailable',
                message: 'Connection closed after finalization.',
                retry: { kind: 'same_request' },
              }),
            );
          }
          return Promise.reject(
            new CanopyClientError({
              kind: 'unavailable',
              message: 'Disconnected client cannot roll back.',
              retry: { kind: 'same_request' },
            }),
          );
        }),
        openStream: jest.fn(() =>
          Promise.resolve({
            subscriptionId: 'sub-reconnect-1',
            acceptedCursor: null,
            onFrame: (listener: FrameListener) => {
              reconnectStreamListener = listener;
              return () => {
                reconnectStreamListener = undefined;
              };
            },
            close: () => {
              reconnectStreamListener = undefined;
            },
          }),
        ) as unknown as (Parameters<
          typeof createDaemonAgentSharingRoute
        >[0]['connect'] extends () => Promise<infer C>
          ? C
          : never)['openStream'],
      };
      const reacquiredClient: typeof disconnectedClient = {
        signal: secondAbort.signal,
        query: jest.fn(),
        instruction: jest.fn((method: string, params: unknown) => {
          reacquiredRollbackCalls.push({ method, params });
          return Promise.resolve({ rolledBack: true });
        }) as unknown as (typeof disconnectedClient)['instruction'],
        openStream: disconnectedClient.openStream,
      };
      const reconnectRoute = createDaemonAgentSharingRoute({
        connect: () => {
          connectCount += 1;
          return Promise.resolve(
            connectCount === 1 ? disconnectedClient : reacquiredClient,
          );
        },
      });
      const agentModelStoreMod = await import('../../agents/agent-model-store');
      const assertStoredAgentContextSpy = jest
        .spyOn(agentModelStoreMod, 'assertStoredAgentContext')
        .mockResolvedValue(undefined);
      const installMod = await import('../../skills/skill-package-install');
      const installSpy = jest
        .spyOn(installMod, 'installSubjectCapabilityPackage')
        .mockImplementation(async (input) => {
          try {
            await input.finalizeInstall?.({
              installedSkills: [
                {
                  localName: 'bundled-skill',
                  skillDir: '/tmp/unused',
                  contentSha256: 'abc',
                  wasNew: true,
                },
              ],
            } as unknown as Parameters<
              NonNullable<typeof input.finalizeInstall>
            >[0]);
          } catch (error) {
            await input.rollbackFinalization?.();
            throw error;
          }
          throw new Error('expected finalizeInstall to fail on disconnect');
        });
      try {
        await reconnectRoute.ensureHostBridge();
        const pkgHostListener = reconnectStreamListener as unknown as
          | ((frame: {
              readonly kind: 'item';
              readonly item: {
                readonly requestId: string;
                readonly payload: {
                  readonly action: 'package.install';
                  readonly importToken: string;
                  readonly ownerLocalId: string;
                  readonly originExternalId: string;
                  readonly packageRef: {
                    readonly version: number;
                    readonly digest: string;
                  };
                  readonly downloadJson: string;
                };
              };
            }) => void)
          | undefined;
        pkgHostListener?.({
          kind: 'item',
          item: {
            requestId: 'req-pkg-disconnect-1',
            payload: {
              action: 'package.install',
              importToken: 'tok-reconnect-rollback-1',
              ownerLocalId: 'agent_model_reconnect',
              originExternalId: 'shared-reconnect-1',
              packageRef: { version: 1, digest: 'pp:v1:reconnect' },
              downloadJson: JSON.stringify({
                digest: 'pp:v1:reconnect',
                manifest: {
                  version: 1,
                  pipelineContentHash: 'h1',
                  resources: [],
                  bindings: [],
                  environmentRequirements: [],
                  totalFiles: 0,
                  totalBytes: 0,
                },
              }),
            },
          },
        });
        const deadline = Date.now() + 2_000;
        while (reacquiredRollbackCalls.length === 0 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(connectCount).toBeGreaterThanOrEqual(2);
        expect(reacquiredRollbackCalls).toEqual([
          {
            method: 'core.agentSharing.package.rollbackImport',
            params: { importToken: 'tok-reconnect-rollback-1' },
          },
        ]);
      } finally {
        assertStoredAgentContextSpy.mockRestore();
        installSpy.mockRestore();
        reconnectRoute.close();
      }
    }, 30_000);
  });
});

describe('operation cancel on the daemon route, with main answering one owner request (CAN-9907)', () => {
  /*
   * CAN-9907 (Option A ruling): core-daemon owns cancel admission. Electron
   * main's desktop dispatcher, which the renderer, Remote Control and App
   * Advisor reach, sends `core.operation.cancel` to the daemon on main's own
   * peer session on macOS, Linux and Windows, recording the requester first
   * over the owner session for a kind main cancelled itself. It fails closed:
   * a latched, unreachable or unadvertising daemon, or a lapsed lease, is a
   * typed refusal, and the adapter's handler never runs. Main answers the
   * daemon's `owner.operation.cancel` with its domain's rules alone, and the
   * renderer relay offers no way to raise or answer one.
   */
  const { DAEMON_OPERATION_LEDGER_PLATFORMS, OperationCancelRefusedError } =
    jest.requireActual<typeof OperationsNodeModule>(
      '@canopy/core-runtime/node/operations',
    );
  const {
    createDaemonOperationCancelRoute,
    createOperationCancelOwnerHandler,
    daemonOperationCancel,
  } = jest.requireActual<typeof OperationCancelRouteModule>(
    '../../lib/daemon-operation-cancel-route',
  );
  const { INTERFACE_RELAY_ALLOWLIST } = jest.requireActual<
    typeof RelayAllowlistModule
  >('../renderer-relay/interface-allowlist.generated');
  type WorkerPipelineHostRequest = Parameters<
    ReturnType<typeof createOperationCancelOwnerHandler>
  >[0];
  type OperationServicePort = Parameters<typeof daemonOperationCancel>[0];

  const RC_CALLER: CanopyCallerDescriptor = {
    principalId: 'remote-device:phone-9907',
    clientInstanceId: 'remote-control:phone-9907',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: [OPERATION_GRANTS.read, OPERATION_GRANTS.cancel],
  };
  const context = (): CanopyHandlerContext => ({
    requestId: 'req-op-cancel',
    caller: RC_CALLER,
    metadata: {},
    signal: new AbortController().signal,
  });
  const CANCELLED = {
    operation: { operationId: 'op-9907', status: 'cancelled' },
    outcome: 'cancelled',
  } as unknown as Awaited<
    ReturnType<
      OperationCancelRouteModule.DaemonOperationCancelClient['instruction']
    >
  >;

  function harness(
    overrides: {
      offered?: boolean;
      recorded?: boolean;
      instruction?: jest.Mock;
      session?: jest.Mock;
      reachable?: boolean;
      platform?: 'darwin' | 'linux' | 'win32';
      localFirst?: jest.Mock;
      fresh?: boolean;
      owner?: boolean;
      ensureOwner?: jest.Mock;
      /** Called inside the daemon call: the owner handler got the request. */
      deliveredInCall?: boolean;
      /** The daemon connection dropped during the call. */
      clientAborted?: boolean;
    } = {},
  ): {
    route: ReturnType<typeof createDaemonOperationCancelRoute>;
    instruction: jest.Mock;
    session: jest.Mock;
    recordCancelRequest: jest.Mock;
    withdrawCancelRequest: jest.Mock;
    ensureOwner: jest.Mock;
    onFallback: jest.Mock;
    inProcess: jest.Mock;
  } {
    // The owner handler's deliveries, as the route watches them.
    const watchers = new Map<string, { delivered: boolean }>();
    const deliveries = {
      note: (operationId: string): void => {
        const watcher = watchers.get(operationId);
        if (watcher) watcher.delivered = true;
      },
      watch: (operationId: string): { delivered(): boolean; stop(): void } => {
        const watcher = { delivered: false };
        watchers.set(operationId, watcher);
        return {
          delivered: (): boolean => watcher.delivered,
          stop: (): void => {
            watchers.delete(operationId);
          },
        };
      },
    };
    const base: (...args: unknown[]) => Promise<typeof CANCELLED> =
      overrides.instruction ??
      ((): Promise<typeof CANCELLED> => Promise.resolve(CANCELLED));
    const instruction = jest.fn(
      (...args: unknown[]): Promise<typeof CANCELLED> => {
        if (overrides.deliveredInCall) deliveries.note('op-9907');
        return base(...args);
      },
    );
    const clientController = new AbortController();
    if (overrides.clientAborted) clientController.abort();
    const client: OperationCancelRouteModule.DaemonOperationCancelClient = {
      instruction,
      manifest: {
        has: (section, name) =>
          (overrides.offered ?? true) &&
          section === 'operations' &&
          name === 'core.operation.cancel',
      },
      signal: clientController.signal,
    };
    const session = overrides.session ?? jest.fn(() => Promise.resolve(client));
    const recordCancelRequest = jest.fn(() =>
      Promise.resolve(
        overrides.recorded === false
          ? null
          : {
              operation: CANCELLED.operation,
              outcome: 'recorded' as const,
              fresh: overrides.fresh ?? true,
              owner: overrides.owner ?? true,
            },
      ),
    );
    const withdrawCancelRequest = jest.fn(() => Promise.resolve());
    const ensureOwner =
      overrides.ensureOwner ?? jest.fn(() => Promise.resolve());
    const onFallback = jest.fn();
    const inProcess = jest.fn(() => Promise.resolve(CANCELLED));
    const route = createDaemonOperationCancelRoute({
      platform: overrides.platform ?? 'darwin',
      platforms: DAEMON_OPERATION_LEDGER_PLATFORMS,
      reachable: () => overrides.reachable ?? true,
      session,
      unreachableReason: (error) =>
        error instanceof Error && error.message === 'down'
          ? 'start_failed'
          : null,
      onFallback,
      service: { recordCancelRequest, withdrawCancelRequest },
      deliveries,
      ensureOwner,
      ...(overrides.localFirst && { localFirst: overrides.localFirst }),
    });
    return {
      route,
      instruction,
      session,
      recordCancelRequest,
      withdrawCancelRequest,
      ensureOwner,
      onFallback,
      inProcess,
    };
  }

  it.each(['darwin', 'linux', 'win32'] as const)(
    "sends the desktop cancel to the daemon on %s, recording the caller as requester first, and never through main's handler",
    async (platform) => {
      expect(DAEMON_OPERATION_LEDGER_PLATFORMS[platform]).toBe(true);
      const h = harness({ platform });
      await expect(
        h.route.cancel(
          { operationId: 'op-9907', reason: 'Stop.', expectedRevision: 3 },
          context(),
          h.inProcess,
        ),
      ).resolves.toBe(CANCELLED);
      expect(h.recordCancelRequest).toHaveBeenCalledWith('op-9907', {
        reason: 'Stop.',
        requestedBy: 'remote-device:phone-9907',
        expectedRevision: 3,
      });
      expect(h.ensureOwner).toHaveBeenCalledTimes(1);
      // The recorded intent checked the revision; it is not sent again.
      expect(h.instruction).toHaveBeenCalledTimes(1);
      const [name, sent] = h.instruction.mock.calls[0] as [string, unknown];
      expect(name).toBe('core.operation.cancel');
      expect(sent).toEqual({ operationId: 'op-9907', reason: 'Stop.' });
      expect(h.inProcess).not.toHaveBeenCalled();
    },
  );

  it('sends the cancel as asked when nothing was recorded here, and the daemon decides', async () => {
    const h = harness({ recorded: false });
    const params = {
      operationId: 'op-9907',
      reason: 'Stop.',
      expectedRevision: 3,
    };
    await h.route.cancel(params, context(), h.inProcess);
    expect(h.instruction).toHaveBeenCalledWith(
      'core.operation.cancel',
      params,
      expect.anything(),
    );
    expect(h.inProcess).not.toHaveBeenCalled();
  });

  it('fails closed, recording and cancelling nothing in process, when the daemon is latched, unreachable, does not serve cancel, or the lease lapsed', async () => {
    const params = { operationId: 'op-9907', reason: 'Stop.' };
    const latched = harness({ reachable: false });
    await expect(
      latched.route.cancel(params, context(), latched.inProcess),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(latched.session).not.toHaveBeenCalled();

    const down = harness({
      session: jest.fn(() => Promise.reject(new Error('down'))),
    });
    await expect(
      down.route.cancel(params, context(), down.inProcess),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(down.onFallback).toHaveBeenCalledWith('start_failed');

    const unadvertised = harness({ offered: false });
    await expect(
      unadvertised.route.cancel(params, context(), unadvertised.inProcess),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });

    const lapsed = harness({
      instruction: jest.fn(() =>
        Promise.reject(
          new CanopyOperationError({
            kind: 'not_found',
            message:
              'This operation requires a live client lease on this connection.',
            retry: { kind: 'never' },
          }),
        ),
      ),
    });
    await expect(
      lapsed.route.cancel(params, context(), lapsed.inProcess),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });

    // The owner subscription could not be opened: refused before recording.
    const ownerless = harness({
      ensureOwner: jest.fn(() => Promise.reject(new Error('no owner'))),
    });
    await expect(
      ownerless.route.cancel(params, context(), ownerless.inProcess),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(ownerless.instruction).not.toHaveBeenCalled();

    // Nothing stays recorded: never recorded, or this call's intent withdrawn.
    for (const h of [latched, down, unadvertised, ownerless])
      expect(h.recordCancelRequest).not.toHaveBeenCalled();
    expect(lapsed.recordCancelRequest).toHaveBeenCalledTimes(1);
    expect(lapsed.withdrawCancelRequest).toHaveBeenCalledWith('op-9907');
    for (const h of [latched, down, unadvertised, lapsed, ownerless])
      expect(h.inProcess).not.toHaveBeenCalled();
  });

  it("withdraws this call's intent when the daemon refuses main's kind before asking main, and keeps it once main was asked", async () => {
    const params = { operationId: 'op-9907', reason: 'Stop.' };
    const refuse = (kind: 'unavailable' | 'failed_precondition'): jest.Mock =>
      jest.fn(() =>
        Promise.reject(
          new CanopyOperationError({
            kind,
            ...(kind === 'failed_precondition'
              ? { code: 'core.operation.invalidState' }
              : {}),
            message: 'Refused.',
            retry: { kind: 'never' },
          }),
        ),
      );
    // Recorded, then the owner was not ready (or the daemon has no owner
    // port, as under --split-worker): the daemon never asked main.
    for (const kind of ['unavailable', 'failed_precondition'] as const) {
      const notReady = harness({ instruction: refuse(kind) });
      await expect(
        notReady.route.cancel(params, context(), notReady.inProcess),
      ).rejects.toMatchObject({ payload: { kind } });
      expect(notReady.withdrawCancelRequest).toHaveBeenCalledWith('op-9907');
    }
    // Asked, and no answer in time or a non-answer: the intent stays.
    const asked = harness({
      instruction: refuse('unavailable'),
      deliveredInCall: true,
    });
    await expect(
      asked.route.cancel(params, context(), asked.inProcess),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(asked.withdrawCancelRequest).not.toHaveBeenCalled();
    // An aborted call or a dropped connection is no refusal: the daemon may
    // have acted, so the intent stays.
    const dropped = harness({
      instruction: refuse('unavailable'),
      clientAborted: true,
    });
    await expect(
      dropped.route.cancel(params, context(), dropped.inProcess),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    const abortedCall = new AbortController();
    abortedCall.abort();
    const aborted = harness({ instruction: refuse('unavailable') });
    await expect(
      aborted.route.cancel(
        params,
        { ...context(), signal: abortedCall.signal },
        aborted.inProcess,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    // An untyped failure is not a refusal before asking either.
    const untyped = harness({
      instruction: jest.fn(() => Promise.reject(new Error('socket reset'))),
    });
    await expect(
      untyped.route.cancel(params, context(), untyped.inProcess),
    ).rejects.toThrow('socket reset');
    // A lapsed lease after main's handler already got the request is no
    // refusal before asking: the intent stays.
    const lapsedAfterAsk = harness({
      deliveredInCall: true,
      instruction: jest.fn(() =>
        Promise.reject(
          new CanopyOperationError({
            kind: 'not_found',
            message:
              'This operation requires a live client lease on this connection.',
            retry: { kind: 'never' },
          }),
        ),
      ),
    });
    await expect(
      lapsedAfterAsk.route.cancel(params, context(), lapsedAfterAsk.inProcess),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    for (const h of [dropped, aborted, untyped, lapsedAfterAsk])
      expect(h.withdrawCancelRequest).not.toHaveBeenCalled();
    // An intent recorded before this call, or a daemon-run kind's, is not
    // this call's to withdraw.
    for (const h of [
      harness({ instruction: refuse('unavailable'), fresh: false }),
      harness({ instruction: refuse('unavailable'), owner: false }),
    ]) {
      await expect(
        h.route.cancel(params, context(), h.inProcess),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      expect(h.withdrawCancelRequest).not.toHaveBeenCalled();
    }
  });

  it("cancels a summary run main's local fallback schedule owns where it runs (CAN-9910 residual)", async () => {
    const localFirst = jest.fn(() => Promise.resolve(CANCELLED));
    const h = harness({ localFirst, reachable: false });
    await expect(
      h.route.cancel(
        { operationId: 'op-9907', reason: 'Stop.' },
        context(),
        h.inProcess,
      ),
    ).resolves.toBe(CANCELLED);
    expect(h.session).not.toHaveBeenCalled();
    expect(h.recordCancelRequest).not.toHaveBeenCalled();
  });

  it("answers the daemon's owner request with main's domain alone, and anything else as a failure", async () => {
    const answerOwnerCancel = jest.fn((request: { operationId: string }) =>
      request.operationId === 'refused'
        ? Promise.resolve({ outcome: 'refused' as const, message: 'No.' })
        : request.operationId === 'broken'
          ? Promise.reject(new Error('domain broke'))
          : Promise.resolve({ outcome: 'cancelled' as const }),
    );
    const handler = createOperationCancelOwnerHandler({ answerOwnerCancel });
    const envelope = (
      request: WorkerPipelineHostRequest['request'],
    ): WorkerPipelineHostRequest => ({
      requestId: crypto.randomUUID(),
      executionId: 'core:operation-ledger',
      jobId: '_operation',
      stepId: '_operation_cancel',
      childExecutionId: null,
      attempt: 0,
      iteration: 0,
      owner: null,
      deadlineAt: new Date(Date.now() + 15_000).toISOString(),
      request,
    });
    const cancel = (
      operationId: string,
    ): WorkerPipelineHostRequest['request'] => ({
      action: 'owner.operation.cancel',
      operationId,
      kind: 'core.helper.run',
      reason: 'Stop.',
      requestedBy: 'remote-device:phone-9907',
    });
    const live = new AbortController().signal;
    await expect(handler(envelope(cancel('op-9907')), live)).resolves.toEqual({
      result: {
        status: 'owner',
        value: { kind: 'operation.cancel', outcome: 'cancelled' },
      },
    });
    expect(answerOwnerCancel).toHaveBeenCalledWith({
      operationId: 'op-9907',
      kind: 'core.helper.run',
      reason: 'Stop.',
      requestedBy: 'remote-device:phone-9907',
    });
    await expect(handler(envelope(cancel('refused')), live)).resolves.toEqual({
      result: {
        status: 'owner',
        value: { kind: 'operation.cancel', outcome: 'refused', message: 'No.' },
      },
    });
    for (const [request, signal] of [
      [cancel('broken'), live],
      [cancel('op-9907'), AbortSignal.abort()],
      [
        {
          action: 'owner.summary.hasActiveTurns',
          workspaceId: 'w',
          worktreeId: 't',
        } as WorkerPipelineHostRequest['request'],
        live,
      ],
    ] as const)
      await expect(handler(envelope(request), signal)).resolves.toMatchObject({
        result: { status: 'failure' },
      });
    // A request past its deadline was already refused by the daemon: the
    // domain is not asked.
    answerOwnerCancel.mockClear();
    const late = envelope(cancel('op-9907'));
    await expect(
      handler(
        { ...late, deadlineAt: new Date(Date.now() - 1_000).toISOString() },
        live,
      ),
    ).resolves.toMatchObject({ result: { status: 'failure' } });
    expect(answerOwnerCancel).not.toHaveBeenCalled();
    // The domain's rules decide; a refused cancel is never a thrown one.
    expect(OperationCancelRefusedError).toBeDefined();
  });

  it('routes only where the daemon holds the ledger through the owner session', () => {
    const inProcess = { cancel: jest.fn() } as unknown as OperationServicePort;
    expect(daemonOperationCancel(inProcess, jest.fn())).toBeNull();
  });

  it("leaves a newer runtime's owner handler in place when an older runtime's route closes", () => {
    const { RemoteOperationService: Remote } = jest.requireActual<
      typeof OperationsNodeModule
    >('@canopy/core-runtime/node/operations');
    const { setDaemonPipelineOwnerScopeHandler } = jest.requireActual<
      typeof DaemonPipelineOwnerModule
    >('../../pipelines/daemon-pipeline-owner');
    const transport = (): Promise<never> =>
      Promise.reject(new Error('No owner connection in this test.'));
    const older = new Remote({ transport });
    const newer = new Remote({ transport });
    const stranger = (): Promise<never> => Promise.reject(new Error('unused'));
    try {
      const first = daemonOperationCancel(older, jest.fn());
      const second = daemonOperationCancel(newer, jest.fn());
      if (!first || !second) throw new Error('Expected both routes.');
      first.close();
      // The newer handler is still set, so another one is refused.
      expect(() =>
        setDaemonPipelineOwnerScopeHandler('core:operation-ledger', stranger),
      ).toThrow();
      second.close();
      expect(() =>
        setDaemonPipelineOwnerScopeHandler('core:operation-ledger', stranger),
      ).not.toThrow();
    } finally {
      setDaemonPipelineOwnerScopeHandler('core:operation-ledger', null);
      older.close();
      newer.close();
    }
  });

  it('gives the renderer relay no way to raise, receive or answer an owner request, or to write the ledger', () => {
    const offered = new Set<string>();
    for (const mode of Object.values(INTERFACE_RELAY_ALLOWLIST))
      for (const names of Object.values(mode))
        for (const name of names) offered.add(name);
    expect(offered.has('core.operation.cancel')).toBe(true);
    expect(offered.has('worker.pipeline.hostRequests')).toBe(false);
    expect(offered.has('worker.pipeline.hostRequest.respond')).toBe(false);
    expect(
      [...offered].filter((name) => name.startsWith('core.operationLedger.')),
    ).toEqual([]);
  });
});

posix(
  'S8 plugin and marketplace reads daemon vs in-process equivalence (CAN-9911)',
  () => {
    it('matches Electron main in-process results across all eight plugin read operations and strips absolute sourcePath on the wire', async () => {
      const { mkdir, writeFile } = await import('node:fs/promises');
      const { tmpdir } = await import('node:os');
      const { installedItemKey } =
        await import('@canopy/protocol/installed-items');
      const { parsePluginManifestPreviewResult } =
        await import('@canopy/protocol/plugins');
      const { computePluginShareableRef } =
        await import('@canopy/execution-engine/plugin-refs');
      const {
        decodeHydratedPluginsCache,
        pluginCatalogReadValidator,
        projectComponentReadTarget,
      } = await import('../../plugins/plugin-catalog-store');
      const {
        loadMarketplaces,
        loadMarketplacesCacheOnly,
        projectDaemonLoadedMarketplaces,
        readComponentContent,
      } = await import('../../plugins/plugin-service');
      const { previewPluginManifest } =
        await import('../../plugins/plugin-manifest-preview');
      const { loadShareablePluginCatalog, resolveShareablePluginRefs } =
        await import('../../plugins/shareable-plugin-resolution');
      const { buildPluginCatalog } =
        await import('../../services/plugin-catalog-service');
      const {
        projectDaemonPluginCatalog,
        projectDaemonRecommendedPluginsResult,
      } = await import('../../services/catalog-account-mcp-rows');
      const { inspectRecommendedPlugins } =
        await import('../../lib/recommended-plugins');
      const { loadWorkspaceWorktreeCheckoutRoot } =
        await import('../../lib/workspace-persistence');

      const checkedAt = '2026-12-10T08:00:00.000Z';
      const s8SavedMcpId = 'aaaaaaaa-0000-4000-8000-000000000001';
      const s8OrphanMcpId = 'bbbbbbbb-0000-4000-8000-000000000002';
      const prevDataDir = process.env.CANOPY_DATA_DIR;
      const prevBundledDir = process.env.CANOPY_BUNDLED_RESOURCES_DIR;
      const s8Root = realpathSync(mkdtempSyncOp(join(tmpdir(), 'c9911-s8-')));
      chmodSync(s8Root, 0o700);
      const rootHash = createHash('sha256').update(s8Root).digest('hex');

      const marketplaceDir = join(s8Root, 'marketplaces', 'acme-tools');
      const pluginDir = join(marketplaceDir, 'plugins', 'review-helper');
      const codexDualRoot = join(marketplaceDir, 'codex-native', 'dual');
      const codexOnlyRoot = join(marketplaceDir, 'codex-native', 'only');
      const bundledResourcesDir = join(s8Root, 'bundled-resources');
      const workspaceId = 'ws-s8-eq';
      const worktreeId = '11111111-1111-4111-8111-111111111111';
      const worktreeDisplayName = 'feature-checkout';
      const worktreeCheckoutDir = join(
        s8Root,
        'workspaces',
        workspaceId,
        'worktrees.noindex',
        worktreeDisplayName,
      );

      let s8Daemon: RunningCanopyDaemon | undefined;
      let peerClient: ElectronDaemonClient | undefined;

      try {
        await mkdir(join(pluginDir, 'commands'), { recursive: true });
        await writeFile(
          join(pluginDir, 'README.md'),
          '---\ntitle: Review Helper\n---\nHelps review pull requests.\n',
        );
        await writeFile(
          join(pluginDir, 'commands', 'check.md'),
          [
            '---',
            'name: check',
            'description: >',
            '  Run folded checks',
            '  across the repository',
            'meta:',
            '  owner: catalog',
            '---',
            'Check body.',
            '',
          ].join('\n'),
        );

        await writeFile(
          join(s8Root, 'preferences.json'),
          JSON.stringify({
            version: 1,
            preferences: {
              codexCompatDisabledPlugins: ['acme-tools/review-helper'],
              parkedCodexPlugins: [
                {
                  key: installedItemKey({
                    kind: 'plugin',
                    marketplaceId: 'acme-tools',
                    pluginName: 'Review-Helper',
                  }),
                  pluginId: 'review-helper@acme-tools',
                  pluginName: 'review-helper',
                  marketplacePath: null,
                  remoteMarketplaceName: 'acme-tools',
                  state: 'parked',
                },
              ],
            },
          }),
        );

        await writeFile(
          join(s8Root, 'plugins-cache.json'),
          JSON.stringify({
            version: 2,
            lastRefreshed: checkedAt,
            marketplaces: [
              {
                id: 'acme-tools',
                name: 'Acme Tools',
                sourceType: 'github',
                sourceUrl: 'https://github.com/acme/tools',
                installLocation: marketplaceDir,
                pluginCount: 3,
                validProviders: ['claude', 'codex'],
                providerStatus: {
                  claude: {
                    provider: 'claude',
                    state: 'valid',
                    accepted: true,
                    pluginCount: 2,
                    lastCheckedAt: checkedAt,
                    installLocation: marketplaceDir,
                  },
                  codex: {
                    provider: 'codex',
                    state: 'valid',
                    accepted: true,
                    pluginCount: 2,
                    lastCheckedAt: checkedAt,
                  },
                },
                plugins: [
                  {
                    name: 'review-helper',
                    marketplaceId: 'acme-tools',
                    description: 'Local checkout review helper',
                    sourcePath: 'plugins/review-helper',
                    globalInstallStatus: {
                      checkedAt: checkedAt,
                      claude: {
                        available: true,
                        installed: true,
                        enabled: true,
                        installPath: join(s8Root, 'installed', 'claude-plugin'),
                      },
                      codex: {
                        available: true,
                        installed: true,
                        installPath: join(s8Root, 'installed', 'codex-plugin'),
                      },
                    },
                    providerSupport: { claude: 'native', codex: 'compat' },
                    provenance: {
                      sourceUrl:
                        'https://alice:top-secret-token@github.com/acme/tools.git',
                      installedAt: checkedAt,
                    },
                    facets: {
                      claude: {
                        name: 'review-helper',
                        provider: 'claude',
                        mode: 'native',
                        sourcePath: 'plugins/review-helper',
                        installLocation: marketplaceDir,
                        provenance: {
                          sourceUrl:
                            'https://bob:facet-secret@github.com/acme/tools.git',
                          installedAt: checkedAt,
                        },
                      },
                    },
                  },
                  {
                    name: 'dual-plugin',
                    marketplaceId: 'acme-tools',
                    description: 'Dual Claude and Codex plugin',
                    sourcePath: 'plugins/dual-plugin',
                    providerSupport: { claude: 'native', codex: 'native' },
                    facets: {
                      claude: {
                        name: 'dual-plugin',
                        provider: 'claude',
                        mode: 'native',
                        sourcePath: 'plugins/dual-plugin',
                        installLocation: marketplaceDir,
                      },
                      codex: {
                        name: 'dual-plugin',
                        provider: 'codex',
                        mode: 'native',
                        sourcePath: codexDualRoot,
                        installLocation: codexDualRoot,
                      },
                    },
                  },
                  {
                    name: 'codex-only',
                    marketplaceId: 'acme-tools',
                    description: 'Native Codex plugin with absolute root',
                    sourcePath: codexOnlyRoot,
                    providerSupport: { claude: 'none', codex: 'native' },
                    facets: {
                      codex: {
                        name: 'codex-only',
                        provider: 'codex',
                        mode: 'native',
                        sourcePath: codexOnlyRoot,
                        installLocation: codexOnlyRoot,
                      },
                    },
                  },
                ],
              },
            ],
          }),
        );

        const githubSkillDir = join(
          s8Root,
          'skills',
          'github:acme:skills',
          'lint-fix',
        );
        await mkdir(githubSkillDir, { recursive: true });
        await writeFile(
          join(githubSkillDir, 'SKILL.md'),
          '---\nname: lint-fix\ndescription: Fix lint issues\n---\nBody\n',
        );
        await writeFile(
          join(s8Root, 'skills', 'skills-lock.json'),
          JSON.stringify({
            version: 2,
            skills: {
              'github:acme:skills/lint-fix': {
                source: 'acme/skills',
                sourceType: 'github',
                sourceUrl: 'https://github.com/acme/skills',
                skillPath: 'skills/lint-fix',
                skillFolderHash: 'abc123',
                installedAt: checkedAt,
                updatedAt: checkedAt,
              },
            },
          }),
        );

        const customSkillDir = join(
          s8Root,
          'skills',
          'custom:app',
          'my-custom',
        );
        await mkdir(customSkillDir, { recursive: true });
        await writeFile(
          join(customSkillDir, 'SKILL.md'),
          '---\nname: my-custom\ndescription: Custom helper\n---\nBody\n',
        );

        const bundledSkillDir = join(
          bundledResourcesDir,
          'skills',
          'built-in-helper',
        );
        await mkdir(bundledSkillDir, { recursive: true });
        await writeFile(
          join(bundledSkillDir, 'SKILL.md'),
          '---\nname: built-in-helper\ndescription: Built-in helper\n---\nBody\n',
        );

        await mkdir(join(s8Root, 'collections'), { recursive: true });
        await writeFile(
          join(s8Root, 'collections', 'index.json'),
          JSON.stringify({
            version: 2,
            collections: [
              {
                id: 'col-1',
                name: 'Core Kit',
                description: 'Starter tools',
                skillCount: 1,
                pluginCount: 1,
                mcpServerCount: 0,
              },
            ],
          }),
        );

        await mkdir(join(s8Root, 'mcp-servers'), { recursive: true });
        await writeFile(
          join(s8Root, 'mcp-servers', 'index.json'),
          JSON.stringify({
            version: 1,
            servers: [
              // updatedAt keeps the index classifiable: main now reads it
              // through the daemon's index.list (CAN-10371).
              {
                id: 'mcp-1',
                name: 'Docs',
                description: 'Docs server',
                type: 'http',
                configs: [{ id: 'cfg-1', name: 'Default', enabled: true }],
                updatedAt: checkedAt,
              },
              {
                id: 'mcp-disabled',
                name: 'Disabled Connector',
                description: 'Listed on device without enabled configs',
                type: 'http',
                configs: [{ id: 'cfg-off', name: 'Off', enabled: false }],
                updatedAt: checkedAt,
              },
              // A saved server, and an enabled row whose server file is gone
              // (an index rewrite that failed after a removal).
              {
                id: s8SavedMcpId,
                name: 'Saved Connector',
                description: 'Saved on this device',
                type: 'command',
                configs: [{ id: 'cfg-saved', name: 'Default', enabled: true }],
                updatedAt: checkedAt,
              },
              {
                id: s8OrphanMcpId,
                name: 'Orphaned Connector',
                description: 'Its server file was removed',
                type: 'command',
                configs: [{ id: 'cfg-orphan', name: 'Default', enabled: true }],
                updatedAt: checkedAt,
              },
            ],
          }),
        );
        await writeFile(
          join(s8Root, 'mcp-servers', `server-${s8SavedMcpId}.json`),
          JSON.stringify({
            version: 1,
            server: {
              definition: {
                id: s8SavedMcpId,
                name: 'Saved Connector',
                description: 'Saved on this device',
                type: 'command',
                command: 'node',
                args: [],
                createdAt: checkedAt,
                updatedAt: checkedAt,
              },
              configs: [
                {
                  id: 'cfg-saved',
                  name: 'Default',
                  description: '',
                  enabled: true,
                  envVars: {},
                  extraArgs: [],
                  extraHeaders: {},
                  createdAt: checkedAt,
                  updatedAt: checkedAt,
                },
              ],
            },
          }),
        );

        await mkdir(worktreeCheckoutDir, { recursive: true });
        await writeFile(
          join(s8Root, 'workspaces', workspaceId, 'workspace.json'),
          JSON.stringify({
            version: 1,
            id: workspaceId,
            type: 'single-repo',
            worktreeCheckoutRoot: 'worktrees.noindex',
            defaultPluginSelections: {
              collectionIds: [],
              skillRefs: [],
              pluginRefs: [],
            },
            recommendedPluginOptOutKeys: [],
          }),
        );
        await writeFile(
          join(s8Root, 'workspaces', workspaceId, 'worktrees.json'),
          JSON.stringify({
            version: 2,
            worktrees: [
              {
                uuid: worktreeId,
                displayName: worktreeDisplayName,
                branchName: 'feat/s8',
                createdAt: checkedAt,
              },
            ],
          }),
        );
        await writeFile(
          join(worktreeCheckoutDir, 'canopy.json'),
          JSON.stringify({
            version: 1,
            plugins: [
              {
                type: 'plugin',
                marketplace: { type: 'github', repo: 'acme/tools' },
                plugin_name: 'review-helper',
              },
              {
                type: 'skill',
                source: { type: 'github', repo: 'acme/missing-repo' },
                skill_name: 'not-installed',
              },
            ],
          }),
        );

        process.env.CANOPY_DATA_DIR = s8Root;
        process.env.CANOPY_BUNDLED_RESOURCES_DIR = bundledResourcesDir;
        resetResolvedCanopyDataDirCache();

        s8Daemon = await startCanopyDaemon({
          dataRoot: s8Root,
          runtimeMode: 'dev',
          buildVersion: 'test',
          brandId: 'canopy',
          secureDataRoot: join(s8Root, 'daemon-secure'),
          coworkManagedDirName: '.canopy',
          environment: {
            ...process.env,
            CANOPY_DATA_DIR: s8Root,
            CANOPY_BUNDLED_RESOURCES_DIR: bundledResourcesDir,
          },
          ownerSecret: randomBytes(32),
          pipelines: {
            shell: { executable: process.execPath, args: ['-e', ''] },
          },
        });
        const token = await readFile(s8Daemon.descriptor.tokenRef, 'utf8');
        peerClient = await connectCanopyClient({
          endpoint: {
            kind: 'socket',
            path: s8Daemon.descriptor.endpoint.path,
            auth: { secret: token, dataRootHash: rootHash },
          },
          clientName: 'electron-main:catalog-plugin-reads',
          clientVersion: '0',
          definitions: ELECTRON_DAEMON_DEFINITIONS,
        });
        await peerClient.instruction('core.client.lease.acquire', {
          clientInstanceId: 'electron-main:catalog-plugin-reads',
          interfaceKind: 'desktop',
          label: 'Catalog plugin reads equivalence',
          interactive: false,
          foreground: false,
          renewalIntervalMs: 30_000,
          _meta: { idempotencyKey: 'c9911-s8-eq-lease' },
        });

        // 1. core.catalog.plugin.marketplaces.loadCacheOnly vs loadMarketplacesCacheOnly
        const daemonCacheOnlyRaw = await peerClient.query(
          'core.catalog.plugin.marketplaces.loadCacheOnly',
          {},
        );
        // Portable wire payload carries no absolute sourcePath at plugin or facet level.
        const serializedWire = JSON.stringify(daemonCacheOnlyRaw.cache);
        expect(serializedWire).not.toContain(s8Root);
        for (const mkt of daemonCacheOnlyRaw.cache.marketplaces) {
          for (const plugin of mkt.plugins) {
            expect(isAbsolute(plugin.sourcePath)).toBe(false);
          }
        }
        const hydratedCacheOnly = await decodeHydratedPluginsCache(
          s8Root,
          daemonCacheOnlyRaw.cache,
        );
        expect(hydratedCacheOnly).not.toBeNull();
        const inProcessCacheOnly = await loadMarketplacesCacheOnly();
        expect({ success: true, data: hydratedCacheOnly }).toEqual(
          inProcessCacheOnly,
        );

        // 2. core.catalog.plugin.marketplaces.load vs loadMarketplaces
        const isDaemonLoadCurrent = pluginCatalogReadValidator();
        const daemonLoadRaw = await peerClient.query(
          'core.catalog.plugin.marketplaces.load',
          {},
        );
        expect(daemonLoadRaw.needsRefresh).toBe(false);
        expect(JSON.stringify(daemonLoadRaw.cache)).not.toContain(s8Root);
        const hydratedLoad = await decodeHydratedPluginsCache(
          s8Root,
          daemonLoadRaw.cache,
        );
        expect(hydratedLoad).not.toBeNull();
        if (hydratedLoad === null) throw new Error('expected hydrated cache');
        const daemonLoaded = await projectDaemonLoadedMarketplaces(
          hydratedLoad,
          isDaemonLoadCurrent,
        );
        const inProcessLoaded = await loadMarketplaces();
        expect(daemonLoaded).toEqual(inProcessLoaded);

        // 3. core.catalog.plugin.component.read vs readComponentContent
        const componentTarget = await projectComponentReadTarget(
          s8Root,
          marketplaceDir,
          'plugins/review-helper',
        );
        expect(componentTarget).not.toBeNull();
        if (componentTarget === null)
          throw new Error('expected portable component target');
        const daemonComponent = await peerClient.query(
          'core.catalog.plugin.component.read',
          {
            target: componentTarget,
            componentFile: 'commands/check.md',
            mode: 'catalog-checkout',
          },
        );
        const inProcessComponent = await readComponentContent(
          marketplaceDir,
          'plugins/review-helper',
          'commands/check.md',
          'catalog-checkout',
        );
        expect({
          success: true,
          data: {
            frontmatter: daemonComponent.frontmatter,
            body: daemonComponent.body,
            ...(daemonComponent.truncated ? { truncated: true as const } : {}),
          },
        }).toEqual(inProcessComponent);

        // 4. core.catalog.plugin.manifest.preview vs previewPluginManifest
        const daemonPreviewRaw = await peerClient.query(
          'core.catalog.plugin.manifest.preview',
          { marketplaceId: 'acme-tools', pluginName: 'review-helper' },
        );
        const daemonPreview =
          parsePluginManifestPreviewResult(daemonPreviewRaw);
        const inProcessPreview = await previewPluginManifest(
          'acme-tools',
          'review-helper',
        );
        expect(daemonPreview).toEqual(inProcessPreview);
        // CAN-10045: a plugin hosted in its marketplace can't be read at a
        // commit, so both hosts refuse it rather than preview HEAD.
        const revision = 'd'.repeat(40);
        const daemonAtCommit = parsePluginManifestPreviewResult(
          await peerClient.query('core.catalog.plugin.manifest.preview', {
            marketplaceId: 'acme-tools',
            pluginName: 'review-helper',
            revision,
          }),
        );
        expect(daemonAtCommit).toEqual({
          ok: false,
          reason: 'unsupported_source',
        });
        expect(
          await previewPluginManifest('acme-tools', 'review-helper', {
            revision,
          }),
        ).toEqual(daemonAtCommit);
        // A revision that isn't a full commit never reaches a read.
        await expect(
          peerClient.query('core.catalog.plugin.manifest.preview', {
            marketplaceId: 'acme-tools',
            pluginName: 'review-helper',
            revision: 'HEAD',
          }),
        ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });

        // 5. core.catalog.plugin.portableRefs.resolve vs resolveShareablePluginRefs
        const portableRefs = [
          {
            type: 'plugin' as const,
            marketplace: { type: 'github' as const, repo: 'acme/tools' },
            plugin_name: 'review-helper',
          },
          {
            type: 'skill' as const,
            source: { type: 'github' as const, repo: 'acme/skills' },
            skill_name: 'lint-fix',
          },
          {
            type: 'skill' as const,
            source: { type: 'builtin' as const, id: 'app' },
            skill_name: 'built-in-helper',
          },
          {
            type: 'skill' as const,
            source: { type: 'github' as const, repo: 'acme/unknown' },
            skill_name: 'absent',
          },
        ];
        const daemonResolvedRefs = await peerClient.query(
          'core.catalog.plugin.portableRefs.resolve',
          { refs: portableRefs },
        );
        const inProcessCatalog = await loadShareablePluginCatalog();
        const inProcessMatches = resolveShareablePluginRefs(
          portableRefs,
          inProcessCatalog,
        );
        const inProcessSelections = {
          collectionIds: [] as string[],
          skillRefs: [] as { sourceId: string; skillName: string }[],
          pluginRefs: [] as { marketplaceId: string; pluginName: string }[],
          mcpServerRefs: [] as { serverId: string; configId: string }[],
        };
        const inProcessUnresolved = [];
        for (const match of inProcessMatches) {
          if (match.matchState === 'unmatched') {
            inProcessUnresolved.push({
              ref: match.ref,
              displayName: match.displayName,
              displaySource: match.displaySource,
            });
          } else if (match.selection.kind === 'skill') {
            inProcessSelections.skillRefs.push({
              sourceId: match.selection.sourceId,
              skillName: match.selection.skillName,
            });
          } else {
            inProcessSelections.pluginRefs.push({
              marketplaceId: match.selection.marketplaceId,
              pluginName: match.selection.pluginName,
            });
          }
        }
        expect(daemonResolvedRefs).toEqual({
          selections: inProcessSelections,
          unresolved: inProcessUnresolved,
        });

        // 6. core.catalog.plugin.portableEnableRef.resolve vs computePluginShareableRef
        const mktInProcess = inProcessCatalog.marketplaces.find(
          (entry) => entry.id === 'acme-tools',
        );
        for (const pluginName of ['review-helper', 'dual-plugin'] as const) {
          const daemonEnable = await peerClient.query(
            'core.catalog.plugin.portableEnableRef.resolve',
            {
              enableRef: {
                kind: 'plugin',
                marketplaceId: 'acme-tools',
                pluginName,
              },
            },
          );
          const pluginInProcess = mktInProcess?.plugins.find(
            (entry) => entry.name === pluginName,
          );
          const expectedRef =
            mktInProcess && pluginInProcess
              ? (computePluginShareableRef(pluginInProcess, mktInProcess) ??
                null)
              : null;
          expect(daemonEnable.ref).toEqual(expectedRef);
        }

        // 7. core.catalog.plugin.catalog.list vs buildPluginCatalog
        const daemonCatalogRaw = await peerClient.query(
          'core.catalog.plugin.catalog.list',
          { projectId: workspaceId },
        );
        const daemonCatalog =
          await projectDaemonPluginCatalog(daemonCatalogRaw);
        // CAN-10371: main's catalog reads the device MCP index through the
        // daemon's index.list; answer it from this daemon.
        const mcpRoute = await import('../../lib/daemon-mcp-server-route');
        const deviceIndex = jest
          .spyOn(mcpRoute, 'readMcpServerIndexStrict')
          .mockImplementation(async () => {
            if (!peerClient) throw new Error('No daemon peer.');
            const listed = await peerClient.query(
              'core.catalog.mcpServer.index.list',
              {},
            );
            return {
              version: 1,
              servers: listed.servers.map(
                ({ id, name, description, type, configs, updatedAt }) => ({
                  id,
                  name,
                  description,
                  type,
                  configs,
                  updatedAt,
                }),
              ),
            };
          });
        const inProcessPluginCatalog = await buildPluginCatalog().finally(() =>
          deviceIndex.mockRestore(),
        );
        expect(daemonCatalog).toEqual(inProcessPluginCatalog);
        // Both routes keep the saved server and leave out the row whose
        // server file is gone, as index.list does (CAN-10371).
        for (const catalog of [daemonCatalog, inProcessPluginCatalog]) {
          const mcpServerIds = (catalog?.mcpServers ?? []).map(
            (row) => row.serverId,
          );
          expect(mcpServerIds).toContain(s8SavedMcpId);
          expect(mcpServerIds).not.toContain(s8OrphanMcpId);
        }
        // The daemon's catalog classifies the index as index.list does: a
        // bad-scope row is listed without its scope (salvaged field by
        // field), and an unusable index refuses instead of listing no
        // servers (CAN-10371).
        const s8IndexPath = join(s8Root, 'mcp-servers', 'index.json');
        const s8IndexText = await readFile(s8IndexPath, 'utf8');
        const s8Index: unknown = JSON.parse(s8IndexText);
        if (
          typeof s8Index !== 'object' ||
          s8Index === null ||
          !('servers' in s8Index) ||
          !Array.isArray(s8Index.servers)
        ) {
          throw new Error('S8 seeded an index without servers.');
        }
        const s8Servers: unknown[] = s8Index.servers;
        await writeFile(
          s8IndexPath,
          JSON.stringify({
            version: 1,
            servers: [
              ...s8Servers,
              {
                id: 'mcp-bad-scope',
                name: 'Bad Scope',
                description: '',
                type: 'http',
                configs: [{ id: 'cfg-bad', name: 'Default', enabled: true }],
                scope: 'bogus',
                updatedAt: checkedAt,
              },
            ],
          }),
        );
        const badScopeCatalog = await peerClient.query(
          'core.catalog.plugin.catalog.list',
          { projectId: workspaceId },
        );
        const badScopeIds = badScopeCatalog.mcpServers.map(
          (row) => row.serverId,
        );
        expect(badScopeIds).toContain(s8SavedMcpId);
        expect(badScopeIds).toContain('mcp-bad-scope');
        await writeFile(s8IndexPath, '{ not json');
        await expect(
          peerClient.query('core.catalog.plugin.catalog.list', {
            projectId: workspaceId,
          }),
        ).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            code: 'core.catalog.pluginCatalogUnavailable',
          },
        });
        await writeFile(s8IndexPath, s8IndexText);

        // 8. core.catalog.plugin.recommended.inspect vs inspectRecommendedPlugins
        const recommendedParams = { workspaceId, worktreeId };
        const daemonRecommendedRaw = await peerClient.query(
          'core.catalog.plugin.recommended.inspect',
          recommendedParams,
        );
        // As the route does: load the recorded checkout root before projecting.
        await loadWorkspaceWorktreeCheckoutRoot(workspaceId);
        const daemonRecommended = await projectDaemonRecommendedPluginsResult(
          recommendedParams,
          daemonRecommendedRaw,
        );
        const inProcessRecommended =
          await inspectRecommendedPlugins(recommendedParams);
        expect(daemonRecommended).toEqual(inProcessRecommended);

        // 9. One oversized record never fails the marketplace reads (CAN-9974).
        // Shaped like Claude's official marketplace: Codex reports one sentence
        // per plugin it can't load. `big-bundle` has so many skills that its
        // details and its facets pass the cap with no single long text.
        const codexError = Array.from(
          { length: 340 },
          (_, index) =>
            `plugin-${index}: Codex plugin "plugin-${index}" uses git source; the app-server protocol does not expose a materialized install path for this source type yet.`,
        ).join('; ');
        expect(codexError.length).toBeGreaterThan(50_000);
        const bigDetails = {
          skills: Array.from({ length: 200 }, (_, index) => ({
            name: `skill-${index}`,
            description: 'Reviews one part of the repository. '.repeat(3),
            path: `skills/skill-${index}/SKILL.md`,
          })),
          agents: [],
          commands: [],
          hooks: [],
          mcpServers: [],
          lspServers: [],
          hasReadme: true,
        };
        const nativeFacet = (
          name: string,
          provider: 'claude' | 'codex',
          details?: typeof bigDetails,
        ): Record<string, unknown> => ({
          name,
          provider,
          mode: 'native',
          sourcePath: `plugins/${name}`,
          installLocation: marketplaceDir,
          ...(details ? { details } : {}),
        });
        const oversizedCacheFile = JSON.stringify({
          version: 2,
          lastRefreshed: checkedAt,
          marketplaces: [
            {
              id: 'official',
              name: 'official',
              sourceType: 'github',
              sourceUrl: 'https://github.com/acme/official',
              installLocation: marketplaceDir,
              pluginCount: 2,
              validProviders: ['claude'],
              providerStatus: {
                claude: {
                  provider: 'claude',
                  state: 'valid',
                  accepted: true,
                  pluginCount: 2,
                  lastCheckedAt: checkedAt,
                  installLocation: marketplaceDir,
                },
                codex: {
                  provider: 'codex',
                  state: 'invalid',
                  accepted: false,
                  pluginCount: 0,
                  lastCheckedAt: checkedAt,
                  error: codexError,
                },
              },
              plugins: [
                {
                  name: 'big-bundle',
                  marketplaceId: 'official',
                  sourcePath: 'plugins/big-bundle',
                  providerSupport: { claude: 'native', codex: 'native' },
                  details: bigDetails,
                  facets: {
                    claude: nativeFacet('big-bundle', 'claude', bigDetails),
                    codex: nativeFacet('big-bundle', 'codex', bigDetails),
                  },
                },
                {
                  name: 'small-helper',
                  marketplaceId: 'official',
                  sourcePath: 'plugins/small-helper',
                  providerSupport: { claude: 'native', codex: 'none' },
                  facets: { claude: nativeFacet('small-helper', 'claude') },
                },
              ],
            },
          ],
        });
        const oversizedCachePath = join(s8Root, 'plugins-cache.json');
        await writeFile(oversizedCachePath, oversizedCacheFile);
        for (const operation of [
          'core.catalog.plugin.marketplaces.load',
          'core.catalog.plugin.marketplaces.loadCacheOnly',
        ] as const) {
          const wire = await peerClient.query(operation, {});
          const daemonView = await decodeHydratedPluginsCache(
            s8Root,
            wire.cache,
          );
          const inProcessView = await loadMarketplacesCacheOnly();
          const daemonCodex = daemonView?.marketplaces[0]?.providerStatus.codex;
          const inProcessCodex =
            inProcessView.data?.marketplaces[0]?.providerStatus.codex;
          if (!daemonCodex || !inProcessCodex) {
            throw new Error('expected the official marketplace in both reads');
          }
          // Shortened and marked by the daemon; whole in process.
          const shown = daemonCodex.error ?? '';
          expect(shown).toMatch(/… \(shortened\)$/);
          expect(codexError.startsWith(shown.slice(0, 1_000))).toBe(true);
          expect(inProcessCodex.error).toBe(codexError);
          // Everything else matches, every skill of the big plugin included.
          inProcessCodex.error = shown;
          expect(daemonView).toEqual(inProcessView.data);
        }
        expect(await readFile(oversizedCachePath, 'utf8')).toBe(
          oversizedCacheFile,
        );
      } finally {
        await peerClient?.close().catch(() => undefined);
        await s8Daemon?.stop('test-done').catch(() => undefined);
        if (prevDataDir === undefined) {
          delete process.env.CANOPY_DATA_DIR;
        } else {
          process.env.CANOPY_DATA_DIR = prevDataDir;
        }
        if (prevBundledDir === undefined) {
          delete process.env.CANOPY_BUNDLED_RESOURCES_DIR;
        } else {
          process.env.CANOPY_BUNDLED_RESOURCES_DIR = prevBundledDir;
        }
        resetResolvedCanopyDataDirCache();
        rmSync(s8Root, { recursive: true, force: true });
      }
    });

    it('routes new, removed, and empty bundled plugin catalogs through the in-process reconciliation', async () => {
      const { mkdir, writeFile } = await import('node:fs/promises');
      const { tmpdir } = await import('node:os');
      const {
        resetBuiltInMarketplaceScanCacheForTests,
        readActiveManagedPluginEntries,
      } = await import('../../plugins/plugin-service');
      const { buildPluginCatalog } =
        await import('../../services/plugin-catalog-service');
      const { inspectRecommendedPlugins } =
        await import('../../lib/recommended-plugins');

      const checkedAt = '2026-12-10T09:00:00.000Z';
      const prevDataDir = process.env.CANOPY_DATA_DIR;
      const prevBundledDir = process.env.CANOPY_BUNDLED_RESOURCES_DIR;
      const root = realpathSync(mkdtempSyncOp(join(tmpdir(), 'c9911-gap-')));
      chmodSync(root, 0o700);

      const bundledResourcesDir = join(root, 'bundled');
      const bundledPluginsDir = join(bundledResourcesDir, 'plugins');
      const workspaceId = 'ws-gap';
      const worktreeId = '22222222-2222-4222-8222-222222222222';
      const worktreeDisplayName = 'main-checkout';
      const worktreeCheckoutDir = join(
        root,
        'workspaces',
        workspaceId,
        'worktrees.noindex',
        worktreeDisplayName,
      );

      let gapDaemon: RunningCanopyDaemon | undefined;
      let gapClient: ElectronDaemonClient | undefined;
      let routedConnections:
        | ElectronDaemonConnectionService<ElectronDaemonClient>
        | undefined;
      const routeSpies: jest.SpyInstance[] = [];
      const rootHash = createHash('sha256').update(root).digest('hex');

      try {
        // plugins-cache.json does NOT include the new bundled plugin.
        await writeFile(
          join(root, 'plugins-cache.json'),
          JSON.stringify({
            version: 2,
            lastRefreshed: checkedAt,
            marketplaces: [],
          }),
        );

        // Bundled plugin manifest with 'fresh-builtin' — absent from cache.
        await mkdir(join(bundledPluginsDir, '.claude-plugin'), {
          recursive: true,
        });
        await mkdir(join(bundledPluginsDir, 'plugins', 'fresh-builtin'), {
          recursive: true,
        });
        await writeFile(
          join(bundledPluginsDir, '.claude-plugin', 'marketplace.json'),
          JSON.stringify({
            plugins: [
              { name: 'fresh-builtin', source: 'plugins/fresh-builtin' },
            ],
          }),
        );

        await mkdir(join(root, 'workspaces', workspaceId), { recursive: true });
        await writeFile(
          join(root, 'workspaces', workspaceId, 'workspace.json'),
          JSON.stringify({
            version: 1,
            id: workspaceId,
            type: 'single-repo',
            worktreeCheckoutRoot: 'worktrees.noindex',
            defaultPluginSelections: {
              collectionIds: [],
              skillRefs: [],
              pluginRefs: [],
            },
            recommendedPluginOptOutKeys: [],
          }),
        );
        await writeFile(
          join(root, 'workspaces', workspaceId, 'worktrees.json'),
          JSON.stringify({
            version: 2,
            worktrees: [
              {
                uuid: worktreeId,
                displayName: worktreeDisplayName,
                branchName: 'main',
                createdAt: checkedAt,
              },
            ],
          }),
        );
        await mkdir(worktreeCheckoutDir, { recursive: true });
        // canopy.json recommends the new bundled plugin via a builtin ref.
        await writeFile(
          join(worktreeCheckoutDir, 'canopy.json'),
          JSON.stringify({
            version: 1,
            plugins: [
              {
                type: 'plugin',
                marketplace: { type: 'builtin', id: 'app' },
                plugin_name: 'fresh-builtin',
              },
            ],
          }),
        );

        process.env.CANOPY_DATA_DIR = root;
        process.env.CANOPY_BUNDLED_RESOURCES_DIR = bundledResourcesDir;
        resetResolvedCanopyDataDirCache();
        resetBuiltInMarketplaceScanCacheForTests();

        gapDaemon = await startCanopyDaemon({
          dataRoot: root,
          runtimeMode: 'dev',
          buildVersion: 'test',
          brandId: 'canopy',
          secureDataRoot: join(root, 'daemon-secure'),
          coworkManagedDirName: '.canopy',
          environment: {
            ...process.env,
            CANOPY_DATA_DIR: root,
            CANOPY_BUNDLED_RESOURCES_DIR: bundledResourcesDir,
          },
          ownerSecret: randomBytes(32),
          pipelines: {
            shell: { executable: process.execPath, args: ['-e', ''] },
          },
        });
        const gapToken = await readFile(gapDaemon.descriptor.tokenRef, 'utf8');
        const gapPeer = await connectCanopyClient({
          endpoint: {
            kind: 'socket',
            path: gapDaemon.descriptor.endpoint.path,
            auth: { secret: gapToken, dataRootHash: rootHash },
          },
          clientName: 'electron-main:catalog-plugin-reads',
          clientVersion: '0',
          definitions: ELECTRON_DAEMON_DEFINITIONS,
        });
        gapClient = gapPeer;
        const gapLease = await gapClient.instruction(
          'core.client.lease.acquire',
          {
            clientInstanceId: 'catalog-gap-raw-reads',
            interfaceKind: 'desktop',
            label: 'Catalog gap test',
            interactive: false,
            foreground: false,
            renewalIntervalMs: 30_000,
            _meta: { idempotencyKey: 'c9911-gap-lease' },
          },
        );

        const access = await import('../electron-daemon-access');
        const { getElectronDaemonHealth } =
          await import('../electron-daemon-health');
        const route = await import('../../lib/daemon-plugin-read-route');
        routedConnections = {
          get: (): Promise<ElectronDaemonSession<ElectronDaemonClient>> =>
            Promise.resolve({
              client: gapPeer,
              signal: gapPeer.signal,
              lease: {
                state: 'active',
                lease: gapLease,
                register: (): (() => void) => (): void => undefined,
              },
              close: (): Promise<void> => Promise.resolve(),
            }),
          acquire: (): Promise<never> =>
            Promise.reject(new Error('Not used by this route.')),
          dispose: (): Promise<void> => Promise.resolve(),
        };
        const routedQueries = jest.spyOn(gapPeer, 'query');
        routeSpies.push(
          jest
            .spyOn(access, 'getElectronDaemonConnections')
            .mockReturnValue(routedConnections),
          jest
            .spyOn(access, 'getElectronDaemonFilesContext')
            .mockResolvedValue({
              authorityId: 'local-authority',
              canonicalDataRoot: root,
            }),
          jest
            .spyOn(getElectronDaemonHealth(), 'isLatched')
            .mockReturnValue(false),
        );
        expect(route.selectDaemonPluginReads()).toBe(true);
        const catalogFallback = jest.fn(() => buildPluginCatalog());
        const recommendedFallback = jest.fn(() =>
          inspectRecommendedPlugins({ workspaceId, worktreeId }),
        );

        // Daemon catalog does NOT include fresh-builtin (cache is stale).
        const daemonCatalogRaw = await gapClient.query(
          'core.catalog.plugin.catalog.list',
          { projectId: workspaceId },
        );
        expect(
          daemonCatalogRaw.plugins.some(
            (p) => p.pluginName === 'fresh-builtin',
          ),
        ).toBe(false);

        // Managed scan DOES include fresh-builtin (discovers from filesystem).
        const managedKeys = await readActiveManagedPluginEntries();
        expect(managedKeys.has('builtin/app/fresh-builtin')).toBe(true);

        // In-process catalog DOES include fresh-builtin (via loadMarketplaces).
        const inProcessCatalog = await buildPluginCatalog();
        expect(
          inProcessCatalog.plugins.some(
            (p) => p.pluginName === 'fresh-builtin',
          ),
        ).toBe(true);

        // Daemon recommended.inspect shows fresh-builtin as unavailable.
        const daemonRecRaw = await gapClient.query(
          'core.catalog.plugin.recommended.inspect',
          { workspaceId, worktreeId },
        );
        const daemonUnavailableItem = daemonRecRaw.items.find(
          (item) =>
            item.ref.type !== 'skill' &&
            item.ref.type !== 'codex_plugin' &&
            item.ref.plugin_name === 'fresh-builtin',
        );
        expect(daemonUnavailableItem?.installState).toBe('unavailable');

        // In-process recommended.inspect shows fresh-builtin as installed.
        const inProcessRec = await inspectRecommendedPlugins({
          workspaceId,
          worktreeId,
        });
        const inProcessItem = inProcessRec.items.find(
          (item) =>
            item.ref.type !== 'skill' &&
            item.ref.type !== 'codex_plugin' &&
            item.ref.plugin_name === 'fresh-builtin',
        );
        expect(inProcessItem?.installState).toBe('installed');

        const beforeFirstRoute = routedQueries.mock.calls.length;
        const routedCatalog = await route.listPluginCatalogInDaemon(
          workspaceId,
          catalogFallback,
        );
        // The routed list, then the in-process fallback's device MCP index
        // read, which goes to the daemon too (CAN-10371).
        expect(
          routedQueries.mock.calls
            .slice(beforeFirstRoute)
            .map(([operation]) => operation),
        ).toEqual([
          'core.catalog.plugin.catalog.list',
          'core.catalog.mcpServer.index.list',
        ]);
        // Revision 2 carries the index state that main's catalog refuses an
        // unusable index on; without it the reply has none.
        expect(routedQueries.mock.calls[beforeFirstRoute + 1]?.[1]).toEqual({
          revision: 2,
        });
        expect(
          routedCatalog.plugins.some(
            (plugin) => plugin.pluginName === 'fresh-builtin',
          ),
        ).toBe(true);
        const routedRecommendations =
          await route.inspectRecommendedPluginsInDaemon(
            { workspaceId, worktreeId },
            recommendedFallback,
          );
        expect(routedRecommendations.items).toEqual(inProcessRec.items);
        expect(catalogFallback).toHaveBeenCalledTimes(1);
        expect(recommendedFallback).toHaveBeenCalledTimes(1);

        // The inverse upgrade gap: persisted built-in rows outlive their bundle.
        const service = await import('../../plugins/plugin-service');
        const catalogStore = await import('../../plugins/plugin-catalog-store');
        const loaded = await service.loadMarketplaces();
        const builtIn = loaded.data?.marketplaces.find(
          (marketplace) => marketplace.id === 'builtin/app',
        );
        const fresh = builtIn?.plugins.find(
          (plugin) => plugin.name === 'fresh-builtin',
        );
        if (!loaded.success || !builtIn || !fresh)
          throw new Error('Missing bundled plugin fixture.');
        await writeFile(
          join(root, 'plugins-cache.json'),
          JSON.stringify({
            version: 2,
            lastRefreshed: checkedAt,
            marketplaces: [
              {
                ...builtIn,
                pluginCount: 2,
                plugins: [fresh, { ...fresh, name: 'obsolete-builtin' }],
              },
            ],
          }),
        );
        await writeFile(
          join(worktreeCheckoutDir, 'canopy.json'),
          JSON.stringify({
            version: 1,
            plugins: [
              {
                type: 'plugin',
                marketplace: { type: 'builtin', id: 'app' },
                plugin_name: 'fresh-builtin',
              },
              {
                type: 'plugin',
                marketplace: { type: 'builtin', id: 'app' },
                plugin_name: 'obsolete-builtin',
              },
            ],
          }),
        );
        catalogStore.notePluginCatalogEffects();
        resetBuiltInMarketplaceScanCacheForTests();
        const staleCatalog = await gapPeer.query(
          'core.catalog.plugin.catalog.list',
          { projectId: workspaceId },
        );
        expect(
          staleCatalog.plugins.some(
            (plugin) => plugin.pluginName === 'obsolete-builtin',
          ),
        ).toBe(true);
        const reconciledCatalog = await route.listPluginCatalogInDaemon(
          workspaceId,
          catalogFallback,
        );
        expect(
          reconciledCatalog.plugins.map((plugin) => plugin.pluginName),
        ).toContain('fresh-builtin');
        expect(
          reconciledCatalog.plugins.map((plugin) => plugin.pluginName),
        ).not.toContain('obsolete-builtin');
        const reconciledRecommendations =
          await route.inspectRecommendedPluginsInDaemon(
            { workspaceId, worktreeId },
            recommendedFallback,
          );
        expect(
          reconciledRecommendations.items.find(
            (item) =>
              item.ref.type === 'plugin' &&
              item.ref.plugin_name === 'obsolete-builtin',
          )?.installState,
        ).toBe('unavailable');
        expect(catalogFallback).toHaveBeenCalledTimes(2);
        expect(recommendedFallback).toHaveBeenCalledTimes(2);

        // Successful persisted portable matches must not resurrect removed bundles.
        const removedRef = {
          type: 'claude_plugin' as const,
          marketplace: { type: 'builtin' as const, id: 'app' as const },
          plugin_name: 'obsolete-builtin',
        };
        const stalePortable = await gapPeer.query(
          'core.catalog.plugin.portableRefs.resolve',
          { refs: [removedRef] },
        );
        expect(stalePortable.selections.pluginRefs).toHaveLength(1);
        const portableFallback = jest.fn(() =>
          Promise.resolve({
            success: false,
            error: 'Managed plugin is no longer available.',
          }),
        );
        await expect(
          route.resolvePortablePluginRefsInDaemon(
            { refs: [removedRef] },
            portableFallback,
          ),
        ).resolves.toMatchObject({ success: false });
        await expect(
          route.resolvePortableEnableRefInDaemon(
            {
              enableRef: {
                kind: 'plugin',
                marketplaceId: 'builtin/app',
                pluginName: 'obsolete-builtin',
              },
            },
            portableFallback,
          ),
        ).resolves.toMatchObject({ success: false });
        expect(portableFallback).toHaveBeenCalledTimes(2);

        // Codex references use their full managed marketplace ID as well.
        await writeFile(
          join(worktreeCheckoutDir, 'canopy.json'),
          JSON.stringify({
            version: 1,
            plugins: [
              {
                type: 'codex_plugin',
                marketplace: { type: 'codex-builtin', id: 'builtin/app' },
                plugin_name: 'obsolete-builtin',
              },
            ],
          }),
        );
        const codexRecommendations =
          await route.inspectRecommendedPluginsInDaemon(
            { workspaceId, worktreeId },
            recommendedFallback,
          );
        expect(codexRecommendations.items[0]?.installState).toBe('unavailable');
        expect(recommendedFallback).toHaveBeenCalledTimes(3);

        // Removing the final bundled plugin must also work with an empty scan.
        await writeFile(
          join(bundledPluginsDir, '.claude-plugin', 'marketplace.json'),
          JSON.stringify({ plugins: [] }),
        );
        resetBuiltInMarketplaceScanCacheForTests();
        const emptyCatalog = await route.listPluginCatalogInDaemon(
          workspaceId,
          catalogFallback,
        );
        expect(
          emptyCatalog.plugins.filter(
            (plugin) => plugin.marketplaceId === 'builtin/app',
          ),
        ).toEqual([]);
        const emptyRecommendations =
          await route.inspectRecommendedPluginsInDaemon(
            { workspaceId, worktreeId },
            recommendedFallback,
          );
        expect(
          emptyRecommendations.items.every(
            (item) => item.installState === 'unavailable',
          ),
        ).toBe(true);
        expect(catalogFallback).toHaveBeenCalledTimes(3);
        expect(recommendedFallback).toHaveBeenCalledTimes(4);

        // Future-version documents decline to the existing host recovery reader.
        await writeFile(
          join(root, 'plugins-cache.json'),
          JSON.stringify({
            version: 99,
            lastRefreshed: checkedAt,
            marketplaces: [
              {
                ...builtIn,
                id: 'recoverable-marketplace',
                builtIn: false,
                plugins: [fresh],
              },
            ],
          }),
        );
        catalogStore.notePluginCatalogEffects();
        const recoveryFallback = jest.fn(() =>
          service.loadMarketplacesForPresentation(undefined, true),
        );
        const recovered =
          await route.loadPluginMarketplacesCacheOnlyInDaemon(recoveryFallback);
        expect(recoveryFallback).toHaveBeenCalledTimes(1);
        expect(recovered.success).toBe(true);
        expect(
          recovered.data?.marketplaces.map((marketplace) => marketplace.id),
        ).toContain('recoverable-marketplace');
      } finally {
        for (const spy of routeSpies) spy.mockRestore();
        await routedConnections?.dispose();
        await gapClient?.close().catch(() => undefined);
        await gapDaemon?.stop('test-done').catch(() => undefined);
        resetBuiltInMarketplaceScanCacheForTests();
        if (prevDataDir === undefined) {
          delete process.env.CANOPY_DATA_DIR;
        } else {
          process.env.CANOPY_DATA_DIR = prevDataDir;
        }
        if (prevBundledDir === undefined) {
          delete process.env.CANOPY_BUNDLED_RESOURCES_DIR;
        } else {
          process.env.CANOPY_BUNDLED_RESOURCES_DIR = prevBundledDir;
        }
        resetResolvedCanopyDataDirCache();
        resetBuiltInMarketplaceScanCacheForTests();
        rmSync(root, { recursive: true, force: true });
      }
    });
  },
);

/**
 * CAN-9909 (agent_models flip): core-daemon is the only writer of
 * agent-models.json on macOS, Linux and Windows. Electron main keeps no
 * in-process Agent definitions store: a host the platform table does not
 * select, an attached desktop the daemon offers no Agent definition
 * operation, and a read the daemon refuses all fail closed as unavailable,
 * and main's Agent modules neither read nor write the file. A session that
 * attached before the owner handover is replaced once.
 */
type AgentDefsRouteModule = typeof AgentDefsRoute;
type AgentDefinitionsDaemonClient = AgentDefsRoute.AgentDefinitionsDaemonClient;

describe('daemon agent definitions route platform gate (CAN-3166)', () => {
  let dataRoot: string;
  let DAEMON_AGENT_DEFINITIONS_PLATFORMS: AgentDefsRouteModule['DAEMON_AGENT_DEFINITIONS_PLATFORMS'];
  let createDaemonAgentDefinitionsRoute: AgentDefsRouteModule['createDaemonAgentDefinitionsRoute'];
  let selectDaemonAgentDefinitions: AgentDefsRouteModule['selectDaemonAgentDefinitions'];
  let createAgentDefinitionsStore: typeof AgentDefsStore.createAgentDefinitionsStore;
  let CanopyClientError: typeof AgentDefsCoreClient.CanopyClientError;
  let readFile: typeof AgentDefsNodeFs.readFile;
  let rm: typeof AgentDefsNodeFs.rm;

  beforeAll(async () => {
    ({
      DAEMON_AGENT_DEFINITIONS_PLATFORMS,
      createDaemonAgentDefinitionsRoute,
      selectDaemonAgentDefinitions,
    } = await import('../daemon-agent-definitions-route'));
    ({ createAgentDefinitionsStore } =
      await import('@canopy/core-runtime/node/agent/definitions'));
    ({ CanopyClientError } = await import('@canopy/core-client'));
    ({ readFile, rm } = await import('node:fs/promises'));
  });

  // The data root Electron main's retired in-process store wrote: nothing in
  // main may create or read agent-models.json there any more.
  const removeAgentModelsFile = async (): Promise<void> => {
    await rm(join(dataRoot, 'agent-models.json'), { force: true });
    await rm(join(dataRoot, 'agent-models.json.lock'), { force: true });
  };

  beforeEach(async () => {
    dataRoot = (await import('../../lib/paths')).getDataDir();
    mkdirSync(dataRoot, { recursive: true });
    await removeAgentModelsFile();
  });

  afterEach(async () => {
    await removeAgentModelsFile();
  });

  const agentModelsFileExists = async (): Promise<boolean> =>
    readFile(join(dataRoot, 'agent-models.json'), 'utf8').then(
      () => true,
      () => false,
    );

  /** Seeds agent-models.json as core-daemon's store would write it. */
  async function seedAgent(name: string): Promise<{ id: string }> {
    return createAgentDefinitionsStore({ dataRoot }).save({
      name,
      baseModel: 'default',
      instructions: '',
      pluginSelections: { collectionIds: [], skillRefs: [], pluginRefs: [] },
    });
  }

  const capabilityUnavailable = (): InstanceType<typeof CanopyClientError> =>
    new CanopyClientError({
      kind: 'capability_unavailable',
      message: 'not offered on this connection',
      retry: { kind: 'never' },
    });

  function fakeDaemon(): {
    readonly connect: () => Promise<AgentDefinitionsDaemonClient>;
    readonly instructions: string[];
  } {
    const instructions: string[] = [];
    const client = {
      signal: new AbortController().signal,
      manifest: { has: (): boolean => true },
      query: jest.fn(),
      openStream: jest.fn(() => new Promise<never>(() => undefined)),
      instruction: jest.fn((operation: string) => {
        instructions.push(operation);
        return Promise.resolve({
          agent: { id: 'agent_model_daemon' },
          deleted: true,
        });
      }),
    } as unknown as AgentDefinitionsDaemonClient;
    return { connect: () => Promise.resolve(client), instructions };
  }

  it('routes agent definitions on macOS, Linux and Windows', () => {
    expect(DAEMON_AGENT_DEFINITIONS_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    expect(selectDaemonAgentDefinitions('darwin')).toBe(true);
    expect(selectDaemonAgentDefinitions('linux')).toBe(true);
    expect(selectDaemonAgentDefinitions('win32')).toBe(true);
    expect(selectDaemonAgentDefinitions(null)).toBe(false);
  });

  it('keeps no in-process Agent definitions store in Electron main (CAN-9909)', async () => {
    const routeModule: Record<string, unknown> =
      await import('../daemon-agent-definitions-route');
    expect(routeModule).not.toHaveProperty('getInProcessAgentDefinitionsStore');
    const definitionsModule: Record<string, unknown> =
      await import('@canopy/core-runtime/node/agent/definitions/store');
    expect(definitionsModule).not.toHaveProperty(
      'createAgentDefinitionsLocalStore',
    );
    // Main's Agent modules name neither the file's resolver nor the store
    // module that writes it; core-daemon serves every read and write.
    const nodePath = await import('node:path');
    for (const relative of [
      '../daemon-agent-definitions-route.ts',
      '../../agents/agent-model-store.ts',
      '../../services/background-capability-context.ts',
    ]) {
      const source = await readFile(
        nodePath.resolve(__dirname, relative),
        'utf8',
      );
      expect({
        relative,
        resolver: /getAgentModelsFilePath/.test(source),
      }).toEqual({ relative, resolver: false });
      expect({
        relative,
        store: /node\/agent\/definitions(\/store)?['"]/.test(source),
      }).toEqual({ relative, store: false });
    }
  });

  it('refuses reads and writes on an attached Windows desktop the daemon offers no Agent definition operation, writing nothing in process (CAN-9909)', async () => {
    // CAN-9905: a Windows desktop that only attached sends no peer proof, so
    // the daemon offers none of the peer-only agent definition ops. Since
    // CAN-9909 main never answers them itself: the person sees the service
    // as unavailable and agent-models.json stays the daemon's.
    const instruction = jest.fn();
    const connect = jest.fn(() =>
      Promise.resolve({
        signal: new AbortController().signal,
        manifest: { has: (): boolean => false },
        query: () => Promise.reject(capabilityUnavailable()),
        instruction,
        openStream: () => Promise.reject(capabilityUnavailable()),
      } as unknown as AgentDefinitionsDaemonClient),
    );
    const onClose = jest.fn();
    const route = createDaemonAgentDefinitionsRoute({
      connect,
      reattachDelayMs: 60_000,
      selectDaemon: () => selectDaemonAgentDefinitions('win32'),
      onClose,
    });
    const events: CoreAgentDefinitionsEventsItem[] = [];
    const unsubscribe = route.subscribeEvents((item) => events.push(item));
    try {
      await expect(
        route.save({
          name: 'Windows Agent',
          baseModel: 'default',
          instructions: 'Local write.',
          pluginSelections: {
            collectionIds: [],
            skillRefs: [],
            pluginRefs: [],
          },
        }),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });
      await expect(
        route.delete({ id: 'agent_model_windows_agent' }),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      await expect(route.list()).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      expect(await agentModelsFileExists()).toBe(false);
      expect(instruction).not.toHaveBeenCalled();
      expect(events).toEqual([]);
    } finally {
      unsubscribe();
      route.close();
      expect(onClose).toHaveBeenCalledTimes(1);
    }
  });

  it('replaces the pre-handover session on the shared events lane once main is the launching peer, through the production route (CAN-9909)', async () => {
    // A reopened desktop attaches to a surviving daemon before the CAN-6986
    // owner handover. 'electron-main:agent-definitions' shares the events
    // lane: closing this route's view leaves the shared socket and its
    // pre-handover handshake in place, so a plain attach hands back the same
    // non-peer session. Only a reprobe that names it in `replacing` opens a
    // fresh handshake (electron-daemon-connection.ts).
    type Session = {
      readonly signal: AbortSignal;
      readonly client: AgentDefinitionsDaemonClient;
      readonly lease: object;
      readonly close: jest.Mock;
    };
    // The route under test loads in its own module registry, so a refusal
    // must be that registry's CanopyClientError to be recognised as one.
    let refusal: () => Error = capabilityUnavailable;
    const makeSession = (peer: boolean): Session => {
      const instruction = jest.fn(() =>
        Promise.resolve({ agent: { id: 'agent_model_daemon' } }),
      );
      return {
        signal: new AbortController().signal,
        lease: {},
        close: jest.fn(() => Promise.resolve()),
        client: {
          signal: new AbortController().signal,
          manifest: { has: (): boolean => peer },
          query: jest.fn(() =>
            peer ? Promise.resolve({ agents: [] }) : Promise.reject(refusal()),
          ),
          instruction,
          openStream: () => new Promise<never>(() => undefined),
        } as unknown as AgentDefinitionsDaemonClient,
      };
    };
    let spawned = false;
    let daemonDown = false;
    let replacementOffers = true;
    let pooled = makeSession(false);
    let preHandover = pooled;
    const get = jest.fn(
      (
        _caller: unknown,
        _owner: AbortSignal,
        options?: { reprobe?: boolean; replacing?: readonly object[] },
      ): Promise<Session> => {
        if (daemonDown)
          return Promise.reject(new Error('core-daemon unreachable'));
        if (options?.replacing?.includes(pooled))
          pooled = makeSession(replacementOffers);
        return Promise.resolve(pooled);
      },
    );
    const replacingCalls = (): number =>
      get.mock.calls.filter(([, , options]) => options?.replacing).length;
    const save = (
      route: AgentDefsRoute.DaemonAgentDefinitionsRoute,
    ): ReturnType<AgentDefsRoute.DaemonAgentDefinitionsRoute['save']> =>
      route.save({
        name: 'Handover Agent',
        baseModel: 'default',
        instructions: '',
        pluginSelections: { collectionIds: [], skillRefs: [], pluginRefs: [] },
      });
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../electron-daemon-access', () => ({
        ...jest.requireActual<typeof DaemonAccessModule>(
          '../electron-daemon-access',
        ),
        getElectronDaemonFilesContext: (): Promise<{ authorityId: string }> =>
          Promise.resolve({ authorityId: 'daemon-auth-agents' }),
        getElectronDaemonConnections: (): { get: typeof get } => ({ get }),
        peekElectronDaemonHost: (): object => ({
          owner: { hasSpawned: (): boolean => spawned },
        }),
        onElectronDaemonLeaseActive: (): (() => void) => () => undefined,
        onElectronDaemonConnectionsDisposed: (): (() => void) => () =>
          undefined,
      }));
      jest.doMock('../electron-daemon-health', () => ({
        ...jest.requireActual<typeof DaemonHealthModule>(
          '../electron-daemon-health',
        ),
        getElectronDaemonHealth: (): { isLatched: () => boolean } => ({
          isLatched: (): boolean => false,
        }),
      }));
      const isolatedClient = await import('@canopy/core-client');
      refusal = (): Error =>
        new isolatedClient.CanopyClientError({
          kind: 'capability_unavailable',
          message: 'not offered on this connection',
          retry: { kind: 'never' },
        });
      pooled = makeSession(false);
      preHandover = pooled;
      const routeModule = await import('../daemon-agent-definitions-route');
      const route = routeModule.getDaemonAgentDefinitionsRoute();
      try {
        // Before the handover: refused, and no replacement is attempted.
        await expect(save(route)).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
        await expect(route.list()).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
        expect(replacingCalls()).toBe(0);

        // After it: one replacement of the pre-handover session, and the
        // daemon serves the call on it.
        spawned = true;
        await expect(save(route)).resolves.toEqual({
          agent: { id: 'agent_model_daemon' },
        });
        expect(get).toHaveBeenLastCalledWith(
          expect.objectContaining({
            clientInstanceId: 'electron-main:agent-definitions',
          }),
          expect.any(AbortSignal),
          { reprobe: true, replacing: [preHandover] },
        );
        expect(pooled).not.toBe(preHandover);
        expect(
          (preHandover.client.instruction as jest.Mock).mock.calls,
        ).toEqual([]);
        expect(
          (pooled.client.instruction as jest.Mock).mock.calls.map(
            ([op]: unknown[]) => op,
          ),
        ).toEqual(['core.agentDefinitions.save']);
        await expect(route.list()).resolves.toEqual({ agents: [] });
        expect(replacingCalls()).toBe(1);
        expect(await agentModelsFileExists()).toBe(false);
      } finally {
        route.close();
      }

      // A daemon that withholds the operations even from the replacement
      // (two replacements at most, then final): unavailable, never again
      // replaced. A down daemon is unavailable with no replacement at all.
      routeModule.setDaemonAgentDefinitionsRouteForTests(undefined);
      pooled = makeSession(false);
      replacementOffers = false;
      const before = replacingCalls();
      const withheld = routeModule.getDaemonAgentDefinitionsRoute();
      try {
        await expect(save(withheld)).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
        expect(replacingCalls() - before).toBe(2);
        await expect(withheld.list()).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
        expect(replacingCalls() - before).toBe(2);
      } finally {
        withheld.close();
      }
      routeModule.setDaemonAgentDefinitionsRouteForTests(undefined);
      daemonDown = true;
      const down = routeModule.getDaemonAgentDefinitionsRoute();
      const beforeDown = replacingCalls();
      try {
        await expect(save(down)).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
        await expect(down.list()).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
        expect(replacingCalls()).toBe(beforeDown);
      } finally {
        down.close();
        jest.dontMock('../electron-daemon-access');
        jest.dontMock('../electron-daemon-health');
      }
      expect(await agentModelsFileExists()).toBe(false);
    });
  });

  it('refuses reads and writes on a host the platform table does not select, writing nothing in process (CAN-9909)', async () => {
    const connect = jest.fn();
    const route = createDaemonAgentDefinitionsRoute({
      connect,
      selectDaemon: () => selectDaemonAgentDefinitions(null),
    });
    try {
      await expect(
        route.save({
          name: 'Unknown Host Agent',
          baseModel: 'default',
          instructions: '',
          pluginSelections: {
            collectionIds: [],
            skillRefs: [],
            pluginRefs: [],
          },
        }),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      await expect(route.list()).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      await expect(
        route.get({ id: 'agent_model_unknown_host_agent' }),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      expect(await agentModelsFileExists()).toBe(false);
      expect(connect).not.toHaveBeenCalled();
    } finally {
      route.close();
    }
  });

  it('sends writes to core-daemon where the platform selects it', async () => {
    const daemon = fakeDaemon();
    const route = createDaemonAgentDefinitionsRoute({
      connect: daemon.connect,
      selectDaemon: () => selectDaemonAgentDefinitions('linux'),
    });
    try {
      await route.save({
        name: 'Linux Agent',
        baseModel: 'default',
        instructions: '',
        pluginSelections: { collectionIds: [], skillRefs: [], pluginRefs: [] },
      });
      await route.delete({ id: 'agent_model_linux_agent' });
      expect(daemon.instructions).toEqual([
        'core.agentDefinitions.save',
        'core.agentDefinitions.delete',
      ]);
      expect(await agentModelsFileExists()).toBe(false);
    } finally {
      route.close();
    }
  });

  it('fails reads closed when the daemon is unreachable or refuses them, never reading agent-models.json in process (CAN-9909)', async () => {
    const unreachable = createDaemonAgentDefinitionsRoute({
      connect: () => Promise.reject(new Error('daemon unreachable')),
      selectDaemon: () => true,
    });
    const refused = createDaemonAgentDefinitionsRoute({
      connect: () =>
        Promise.resolve({
          signal: new AbortController().signal,
          query: () => Promise.reject(capabilityUnavailable()),
        } as unknown as AgentDefinitionsDaemonClient),
      selectDaemon: () => true,
    });
    try {
      const agent = await seedAgent('Offline Agent');
      // CAN-9913 PR 7.11d: an unreachable daemon reads nothing in process.
      await expect(unreachable.list()).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });
      // CAN-9909: nor does a daemon that refuses the read.
      await expect(refused.get({ id: agent.id })).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });
      await expect(refused.list()).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
    } finally {
      unreachable.close();
      refused.close();
    }
  });

  it('lists every stored Agent for the install backfill through core-daemon, across contexts (CAN-9909)', async () => {
    const routeModule = await import('../daemon-agent-definitions-route');
    const storeModule = await import('../../agents/agent-model-store');
    // A file the daemon does not serve must never be what main reports.
    await seedAgent('Stale File Agent');
    const served = {
      id: 'agent_model_served',
      name: 'Served',
      baseModel: 'default',
      instructions: '',
      pluginSelections: { collectionIds: [], skillRefs: [], pluginRefs: [] },
      importedFromRemoteId: 'remote-served',
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
    };
    const list = jest.fn(() => Promise.resolve({ agents: [served] }));
    routeModule.setDaemonAgentDefinitionsRouteForTests({
      list,
      subscribeEvents: () => (): void => undefined,
      close: (): void => undefined,
    } as unknown as Parameters<
      typeof routeModule.setDaemonAgentDefinitionsRouteForTests
    >[0]);
    try {
      await expect(
        storeModule.listAgentModelsForInstallBackfill(),
      ).resolves.toEqual([served]);
      expect(list).toHaveBeenCalledWith({ resourceContextEnabled: false });

      list.mockImplementationOnce(() =>
        Promise.reject(
          new CanopyClientError({
            kind: 'unavailable',
            message: 'The Agent service is unavailable. Try again in a moment.',
            retry: { kind: 'same_request', delayMs: 1_000 },
          }),
        ),
      );
      // The backfill fails closed rather than reporting no installs.
      await expect(
        storeModule.listAgentModelsForInstallBackfill(),
      ).rejects.toThrow('The Agent service is unavailable.');
    } finally {
      routeModule.setDaemonAgentDefinitionsRouteForTests(undefined);
    }
  });

  it('drops fields the protocol does not declare before calling the daemon', async () => {
    const sent: unknown[] = [];
    const route = createDaemonAgentDefinitionsRoute({
      connect: () =>
        Promise.resolve({
          signal: new AbortController().signal,
          query: (_operation: string, params: unknown) => {
            sent.push(params);
            return Promise.resolve({});
          },
        } as unknown as AgentDefinitionsDaemonClient),
      selectDaemon: () => true,
    });
    try {
      await route.importReadiness({
        agentId: 'agent_model_cloud',
        sharedAgent: {
          id: 'remote-1',
          name: 'Cloud Agent',
          modelId: 'agent_model_cloud',
          baseModel: 'default',
          instructionsPreview: '',
          contentHash: 'hash',
          shareScope: 'private',
          owner: { type: 'user', id: 'u-1', name: null },
          createdAt: 'now',
          updatedAt: 'now',
          createdBy: { id: 'u-1', name: null, email: null, avatarUrl: 'x' },
          canUpdate: true,
          newCloudField: { anything: true },
        },
      } as unknown as Parameters<typeof route.importReadiness>[0]);
      const params = sent[0] as {
        sharedAgent: Record<string, unknown> & {
          createdBy: Record<string, unknown>;
        };
      };
      expect(params.sharedAgent).not.toHaveProperty('newCloudField');
      expect(params.sharedAgent.createdBy).toEqual({
        id: 'u-1',
        name: null,
        email: null,
      });
      expect(params.sharedAgent.name).toBe('Cloud Agent');
    } finally {
      route.close();
    }
  });

  it('fails reads and writes closed on an unreachable daemon on macOS and Linux too', async () => {
    const route = createDaemonAgentDefinitionsRoute({
      connect: () => Promise.reject(new Error('daemon unreachable')),
      selectDaemon: () => true,
    });
    try {
      await expect(route.list()).rejects.toThrow(
        'The Agent service is unavailable.',
      );
      await expect(
        route.save({
          name: 'Daemon Only',
          baseModel: 'default',
          instructions: '',
          pluginSelections: {
            collectionIds: [],
            skillRefs: [],
            pluginRefs: [],
          },
        }),
      ).rejects.toThrow('The Agent service is unavailable.');
      await expect(route.list()).rejects.toThrow(
        'The Agent service is unavailable.',
      );
    } finally {
      route.close();
    }
  });

  it('waits passively on onDaemonReady, emits refresh on reattach, and stops reattaching on close', async () => {
    const readyListeners = new Set<() => void>();
    const openCalls: Array<{
      readonly emitEnd: () => void;
      readonly close: jest.Mock;
    }> = [];
    const connect = jest.fn(() => {
      const controller = new AbortController();
      return Promise.resolve({
        signal: controller.signal,
        query: jest.fn(),
        instruction: jest.fn(),
        openStream: jest.fn(() => {
          let frameListener:
            | ((frame: {
                kind: string;
                item?: CoreAgentDefinitionsEventsItem;
              }) => void)
            | undefined;
          const close = jest.fn();
          openCalls.push({
            emitEnd: () => frameListener?.({ kind: 'end' }),
            close,
          });
          return Promise.resolve({
            onFrame: (
              fn: (frame: {
                kind: string;
                item?: CoreAgentDefinitionsEventsItem;
              }) => void,
            ) => {
              frameListener = fn;
              return (): void => {
                frameListener = undefined;
              };
            },
            close,
          });
        }),
      } as unknown as AgentDefinitionsDaemonClient);
    });
    const route = createDaemonAgentDefinitionsRoute({
      connect,
      reattachDelayMs: 10,
      selectDaemon: () => true,
      onDaemonReady: (listener) => {
        readyListeners.add(listener);
        return (): void => {
          readyListeners.delete(listener);
        };
      },
    });
    const events: CoreAgentDefinitionsEventsItem[] = [];
    const unsubscribe = route.subscribeEvents((item) => events.push(item));
    try {
      // Passive start: subscribing alone does not eagerly connect or spawn.
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(connect).not.toHaveBeenCalled();

      for (const listener of readyListeners) listener();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(connect).toHaveBeenCalledTimes(1);
      expect(openCalls).toHaveLength(1);
      expect(events).toEqual([]);

      // Stream ends: reattaches after delay and emits a refresh notification.
      openCalls[0].emitEnd();
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(connect).toHaveBeenCalledTimes(2);
      expect(openCalls).toHaveLength(2);
      expect(events).toHaveLength(1);
      expect(events[0].reason).toBe('updated');
      expect(events[0].agentId).toBeNull();

      // Closing tears down the active stream, listener, and any future retries.
      route.close();
      expect(openCalls[1].close).toHaveBeenCalledTimes(1);
      expect(readyListeners.size).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(connect).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
      route.close();
    }
  });
});

/*
 * CAN-9911 (#12978 audit P1-3): a daemon-served shared-plugin list keeps the
 * per-lane conditional cache. Main sends each lane's cached ETag as
 * ifNoneMatch, and a `{ notModified: true }` reply reuses the cached rows.
 */
describe('S15 shared-plugin daemon list ETag pass-through (CAN-9911)', () => {
  it('sends each lane its cached ETag as ifNoneMatch and keeps cached rows on notModified', async () => {
    const { PLUGINS_CHANNELS } =
      await import('@canopy/desktop-shared/constants/plugin-channels');
    const registerMod = await import('../../ipc/register');
    const cloudClient = await import('../../canopy-cloud/client');
    const resourceContext = await import('../../lib/resource-context');
    const workspaceContext =
      await import('../../lib/workspace-context-service');
    const daemonRoute = await import('../../lib/daemon-plugin-shared-route');
    const pluginHandlers = await import('../../plugins/plugin-handlers');
    const routedResult = await import('../../plugins/routed-plugin-result');
    // The handler modules load in this test's registry: throw their error class.
    const runtime = await import('@canopy/core-runtime');

    const row = (
      externalId: string,
      ownerType: 'user' | 'organization',
    ): Record<string, unknown> => ({
      owner:
        ownerType === 'user'
          ? { type: 'user' as const, id: 'user-1', name: 'Alice' }
          : { type: 'organization' as const, id: 'org-1', name: 'Acme' },
      shareScope:
        ownerType === 'user' ? ('private' as const) : ('organization' as const),
      createdBy: { id: 'user-1', name: 'Alice' },
      externalId,
      refKey: `github:acme/plugins::${externalId}`,
      ref: {
        type: 'plugin' as const,
        marketplace: { type: 'github' as const, repo: 'acme/plugins' },
        plugin_name: externalId,
      },
      name: externalId,
      description: null,
      marketplaceOrigin: 'github:acme/plugins',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    });
    const personal = row('personal-p1', 'user');
    const org = row('org-p1', 'organization');
    const changedOrg = { ...org, name: 'org-p1 v2' };

    type SharedListHandler = (
      event: unknown,
      request?: { createdBy?: 'me' | 'anyone'; query?: string },
    ) => Promise<{ success: boolean; data?: { data: unknown[] } }>;
    let sharedList: SharedListHandler | undefined;
    const spies = [
      jest
        .spyOn(registerMod, 'registerIpcHandler')
        .mockImplementation((channel, handler) => {
          if (channel === PLUGINS_CHANNELS.SHARED_LIST) {
            sharedList = handler as unknown as SharedListHandler;
          }
        }),
      jest
        .spyOn(cloudClient, 'assertCanopyCloudCapability')
        .mockResolvedValue(undefined),
      jest
        .spyOn(resourceContext, 'resourceContextEnabled')
        .mockReturnValue(true),
      jest
        .spyOn(resourceContext, 'resourceContextSnapshot')
        .mockResolvedValue('s15-etag-snap-1'),
      jest
        .spyOn(resourceContext, 'assertResourceContextSnapshot')
        .mockResolvedValue(undefined),
      jest
        .spyOn(resourceContext, 'assertResourceContext')
        .mockResolvedValue(undefined),
      jest
        .spyOn(workspaceContext, 'getWorkspaceContextService')
        .mockReturnValue({
          accountEpoch: () => 42,
          personalOrganizationId: () => null,
          getState: () => ({
            context: { kind: 'organization', organizationId: 'org-1' },
            revision: 1,
            organizations: [],
            ready: true,
          }),
        } as unknown as ReturnType<
          typeof workspaceContext.getWorkspaceContextService
        >),
    ];
    // No in-process cloud read may run: every lane is daemon-served.
    const conditional = jest
      .spyOn(cloudClient, 'requestCanopyCloudJsonConditional')
      .mockRejectedValue(new Error('in-process read must not run'));
    const sent: Array<{ shareScope?: string; ifNoneMatch?: string }> = [];
    let orgChanged = false;
    const daemonList = jest
      .spyOn(daemonRoute, 'daemonPluginSharedList')
      .mockImplementation((params) => {
        sent.push({
          shareScope: params.shareScope,
          ifNoneMatch: params.ifNoneMatch,
        });
        const personalLane = params.shareScope === 'private';
        const etag = personalLane ? '"p-1"' : orgChanged ? '"o-2"' : '"o-1"';
        const result =
          params.ifNoneMatch === etag
            ? { notModified: true }
            : {
                data: [personalLane ? personal : orgChanged ? changedOrg : org],
                etag,
              };
        return Promise.resolve({ routed: true, result });
      });

    try {
      pluginHandlers.registerPluginHandlers();
      expect(sharedList).toBeDefined();

      // Call 1: no cached ETags, so both lanes read unconditionally.
      const first = await sharedList?.({}, {});
      expect(first?.data?.data).toEqual([personal, org]);
      expect(sent.map((s) => s.ifNoneMatch)).toEqual([undefined, undefined]);

      // Call 2: each lane sends its cached ETag; both reply notModified and
      // the cached rows come back unchanged.
      sent.length = 0;
      const second = await sharedList?.({}, {});
      expect(second?.data?.data).toEqual([personal, org]);
      expect(sent).toEqual(
        expect.arrayContaining([
          { shareScope: 'private', ifNoneMatch: '"p-1"' },
          { shareScope: 'organization', ifNoneMatch: '"o-1"' },
        ]),
      );

      // Call 3: the org lane changed, so it comes back fresh with a new ETag
      // while the personal lane stays notModified.
      orgChanged = true;
      sent.length = 0;
      const third = await sharedList?.({}, {});
      expect(third?.data?.data).toEqual([personal, changedOrg]);
      expect(sent.map((s) => s.ifNoneMatch)).toEqual(['"p-1"', '"o-1"']);

      // Call 4: the org lane now sends the new ETag it cached.
      sent.length = 0;
      const fourth = await sharedList?.({}, {});
      expect(fourth?.data?.data).toEqual([personal, changedOrg]);
      expect(sent.map((s) => s.ifNoneMatch)).toEqual(['"p-1"', '"o-2"']);

      // A daemon built before ifNoneMatch refuses it before any cloud
      // request; the lane is read once more without it.
      sent.length = 0;
      daemonList.mockImplementation((params) => {
        sent.push({
          shareScope: params.shareScope,
          ifNoneMatch: params.ifNoneMatch,
        });
        if (params.ifNoneMatch !== undefined) {
          return Promise.reject(
            new runtime.CanopyOperationError({
              kind: 'invalid_argument',
              message: 'Invalid params.',
              retry: { kind: 'never' },
            }),
          );
        }
        const personalLane = params.shareScope === 'private';
        return Promise.resolve({
          routed: true,
          result: { data: [personalLane ? personal : changedOrg], etag: null },
        });
      });
      const fifth = await sharedList?.({}, {});
      expect(fifth?.data?.data).toEqual([personal, changedOrg]);
      expect(sent.map((s) => s.ifNoneMatch).sort()).toEqual([
        '"o-2"',
        '"p-1"',
        undefined,
        undefined,
      ]);
      sent.length = 0;
      const sixth = await sharedList?.({}, {});
      expect(sixth?.data?.data).toEqual([personal, changedOrg]);
      expect(sent.map((s) => s.ifNoneMatch)).toEqual([undefined, undefined]);

      // A cached tag the protocol would refuse (an in-process one) is never
      // sent: the lane reads unconditionally.
      const conditionals: unknown[] = [];
      for (const cached of [' "padded"', 'x'.repeat(513)]) {
        await expect(
          routedResult.routeSharedPluginLane(cached, (conditional) => {
            conditionals.push(conditional);
            return Promise.resolve({ data: [], etag: null });
          }),
        ).resolves.toEqual({ status: 'fresh', data: [], etag: null });
      }
      expect(conditionals).toEqual([{}, {}]);

      // Any other daemon error is not retried and fails the list.
      sent.length = 0;
      daemonList.mockImplementation((params) => {
        sent.push({ shareScope: params.shareScope });
        return Promise.reject(
          new runtime.CanopyOperationError({
            kind: 'unavailable',
            message: 'Cloud service returned an invalid response.',
            retry: { kind: 'never' },
          }),
        );
      });
      const failed = await sharedList?.({}, {});
      expect(failed?.success).toBe(false);
      expect(sent).toHaveLength(2);
      expect(conditional).not.toHaveBeenCalled();
    } finally {
      daemonList.mockRestore();
      conditional.mockRestore();
      for (const spy of spies) spy.mockRestore();
    }
  });
});

/**
 * CAN-3166: the single agent-models.json writer path. A store write never
 * replaces a file it couldn't read and keeps rows this build can't read; the
 * shared cross-process lock serializes writers, breaks only a stale lock, and
 * releases only its own; the daemon's portable normalizer matches Electron
 * main's canonical one, so content hashes agree across writers.
 */
describe('agent-models.json store, lock and normalizer (CAN-3166)', () => {
  let store: typeof AgentDefsStore;
  let canonical: typeof AgentDefsNormalizer;
  let fs: typeof AgentDefsNodeFs;
  let os: typeof AgentDefsNodeOs;
  let dataRoot: string;
  const emptySelections = { collectionIds: [], skillRefs: [], pluginRefs: [] };

  beforeAll(async () => {
    store = await import('@canopy/core-runtime/node/agent/definitions');
    canonical =
      await import('@canopy/execution-engine/lib/plugin-selections-normalization');
    fs = await import('node:fs/promises');
    os = await import('node:os');
  });

  beforeEach(async () => {
    dataRoot = await fs.mkdtemp(join(os.tmpdir(), 'agent-models-store-'));
  });

  afterEach(async () => {
    await fs.rm(dataRoot, { recursive: true, force: true });
  });

  const filePath = (): string => join(dataRoot, 'agent-models.json');

  it('refuses to rewrite an unreadable file and keeps rows it cannot read', async () => {
    const agents = store.createAgentDefinitionsStore({ dataRoot });
    await fs.writeFile(filePath(), '{"version":1,"agents":[', 'utf8');
    await expect(
      agents.save({
        name: 'Fresh',
        baseModel: 'default',
        instructions: '',
        pluginSelections: emptySelections,
      }),
    ).rejects.toThrow('agent-models.json could not be read');
    expect(await fs.readFile(filePath(), 'utf8')).toBe(
      '{"version":1,"agents":[',
    );
    // CAN-9909: a read of it is unavailable and retried, never an empty list
    // that would turn a stored Agent into a missing one.
    const unreadable = {
      payload: {
        kind: 'unavailable',
        code: 'core.agentDefinitions.unavailable',
        retry: { kind: 'same_request' },
      },
    };
    await expect(agents.list()).rejects.toMatchObject(unreadable);
    await expect(agents.get('agent_model_fresh')).rejects.toMatchObject(
      unreadable,
    );
    await fs.writeFile(filePath(), '{"version":2,"agents":[]}', 'utf8');
    await expect(agents.list()).rejects.toMatchObject(unreadable);
    await fs.rm(filePath());
    expect(await agents.list()).toEqual([]);
    await fs.writeFile(filePath(), '{"version":1,"agents":[', 'utf8');

    const oversized = {
      id: 'agent_model_oversized',
      name: 'x'.repeat(600),
      baseModel: 'default',
      instructions: '',
      pluginSelections: emptySelections,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const oversizedHash = {
      id: 'agent_model_oversized_hash',
      name: 'Oversized Hash',
      baseModel: 'default',
      instructions: '',
      pluginSelections: emptySelections,
      contentHash: 'h'.repeat(600),
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    await fs.writeFile(
      filePath(),
      JSON.stringify({
        version: 1,
        agents: [oversized, oversizedHash, { id: 7 }],
      }),
      'utf8',
    );
    expect(await agents.list()).toEqual([]);
    const { id } = await agents.save({
      name: 'Kept Alongside',
      baseModel: 'default',
      instructions: '',
      pluginSelections: emptySelections,
    });
    const stored = JSON.parse(await fs.readFile(filePath(), 'utf8')) as {
      agents: Array<{ id: unknown }>;
    };
    expect(stored.agents.map((entry) => entry.id)).toEqual([
      'agent_model_oversized',
      'agent_model_oversized_hash',
      7,
      id,
    ]);
    await expect(
      agents.save({
        name: 'y'.repeat(513),
        baseModel: 'default',
        instructions: '',
        pluginSelections: emptySelections,
      }),
    ).rejects.toThrow('Agent name exceeds 512 characters.');

    // Fresh non-existent dataRoot: withAgentModelsLock creates the parent dir cleanly.
    const nestedRoot = join(dataRoot, 'nested', 'fresh-data-root');
    const freshStore = store.createAgentDefinitionsStore({
      dataRoot: nestedRoot,
    });
    const fresh = await freshStore.save({
      name: 'Fresh Root Agent',
      baseModel: 'default',
      instructions: '',
      pluginSelections: emptySelections,
    });
    expect(fresh.id).toBe('agent_model_fresh_root_agent');
  });

  it('serializes writers, breaks only a stale lock, and releases only its own', async () => {
    const target = filePath();
    const order: string[] = [];
    let releaseFirst = (): void => undefined;
    const first = store.withAgentModelsLock(target, async () => {
      order.push('first:start');
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      order.push('first:end');
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = store.withAgentModelsLock(target, () => {
      order.push('second');
      return Promise.resolve();
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(order).toEqual(['first:start']);
    releaseFirst();
    await Promise.all([first, second]);
    expect(order).toEqual(['first:start', 'first:end', 'second']);
    await expect(fs.stat(`${target}.lock`)).rejects.toThrow();

    // A crashed holder's lock (older than 30 s) is broken.
    await fs.writeFile(`${target}.lock`, 'crashed:token', 'utf8');
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(`${target}.lock`, old, old);
    await expect(
      store.withAgentModelsLock(target, () => Promise.resolve('ran')),
    ).resolves.toBe('ran');

    // A holder whose lock was replaced leaves the new holder's lock alone.
    await store.withAgentModelsLock(target, async () => {
      await fs.writeFile(`${target}.lock`, 'other:token', 'utf8');
    });
    expect(await fs.readFile(`${target}.lock`, 'utf8')).toBe('other:token');
  });

  it('keeps untouched rows byte-for-byte and refuses writes it cannot make safely', async () => {
    const agents = store.createAgentDefinitionsStore({ dataRoot });
    const untouched = {
      id: 'agent_model_untouched',
      name: 'Untouched',
      baseModel: 'default',
      instructions: '',
      pluginSelections: {
        collectionIds: ['c-1'],
        skillRefs: [],
        pluginRefs: [],
      },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      contentHash: 'stored-hash-kept-as-is',
      futureField: { kept: true },
    };
    const unreadableTwin = { id: 'agent_model_twin', name: 7 };
    await fs.writeFile(
      filePath(),
      JSON.stringify({ version: 1, agents: [untouched, unreadableTwin] }),
      'utf8',
    );
    await agents.save({
      name: 'Neighbor',
      baseModel: 'default',
      instructions: '',
      pluginSelections: emptySelections,
      resourceContextEnabled: true,
    });
    const stored = JSON.parse(await fs.readFile(filePath(), 'utf8')) as {
      agents: unknown[];
    };
    expect(stored.agents[0]).toEqual(untouched);
    expect(stored.agents[1]).toEqual(unreadableTwin);

    // A hidden row's id is taken: the new Agent gets the next free id.
    const twin = await agents.save({
      name: 'Twin',
      baseModel: 'default',
      instructions: '',
      pluginSelections: emptySelections,
    });
    expect(twin.id).toBe('agent_model_twin_2');

    await fs.writeFile(filePath(), 'not json', 'utf8');
    await expect(
      agents.delete({ id: 'agent_model_untouched' }),
    ).rejects.toThrow('agent-models.json could not be read');
    expect(await fs.readFile(filePath(), 'utf8')).toBe('not json');
  });

  it('lets exactly one of several waiters break a stale lock', async () => {
    const target = filePath();
    await fs.writeFile(`${target}.lock`, 'crashed:token', 'utf8');
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(`${target}.lock`, old, old);
    let inside = 0;
    let maxInside = 0;
    await Promise.all(
      Array.from({ length: 4 }, () =>
        store.withAgentModelsLock(target, async () => {
          inside += 1;
          maxInside = Math.max(maxInside, inside);
          await new Promise((resolve) => setTimeout(resolve, 30));
          inside -= 1;
        }),
      ),
    );
    expect(maxInside).toBe(1);
    await expect(fs.stat(`${target}.lock`)).rejects.toThrow();
    await expect(fs.stat(`${target}.lock.break`)).rejects.toThrow();
  });

  it('never passes an option-shaped command name to which/where', async () => {
    const probe = store.createDefaultProbeRequirement('linux');
    await expect(
      probe({
        id: 'r-1',
        kind: 'command',
        displayName: '-a',
        required: true,
      } as Parameters<typeof probe>[0]),
    ).resolves.toEqual(store.UNKNOWN_REQUIREMENT);
  });

  it('never stores a row it could not read back, keeps newer fields, sweeps crashed temps', async () => {
    const agents = store.createAgentDefinitionsStore({ dataRoot });
    await expect(
      agents.save({
        name: 'Long Slug',
        modelIdSlug: 'a'.repeat(505),
        baseModel: 'default',
        instructions: '',
        pluginSelections: emptySelections,
      }),
    ).rejects.toThrow('exceeds the stored size limits');
    await expect(fs.stat(filePath())).rejects.toThrow();

    const { id } = await agents.save({
      name: 'Versioned',
      baseModel: 'default',
      instructions: 'v1',
      pluginSelections: emptySelections,
    });
    const before = JSON.parse(await fs.readFile(filePath(), 'utf8')) as {
      version: 1;
      agents: Array<Record<string, unknown>>;
    };
    before.agents[0] = { ...before.agents[0], newerBuildField: 'kept' };
    await fs.writeFile(filePath(), JSON.stringify(before), 'utf8');
    const crashed = `${filePath()}.999.crashed.tmp`;
    await fs.writeFile(crashed, 'partial', 'utf8');
    const old = new Date(Date.now() - 60 * 60_000);
    await fs.utimes(crashed, old, old);

    await agents.save({
      id,
      name: 'Versioned',
      baseModel: 'default',
      instructions: 'v2',
      pluginSelections: emptySelections,
    });
    const after = JSON.parse(await fs.readFile(filePath(), 'utf8')) as {
      agents: Array<Record<string, unknown>>;
    };
    expect(after.agents[0]).toMatchObject({
      id,
      instructions: 'v2',
      newerBuildField: 'kept',
    });
    await expect(fs.stat(crashed)).rejects.toThrow();
  });

  it('normalizes plugin selections exactly as Electron main does', async () => {
    const input = {
      collectionIds: ['c-1', 'c-1', ''],
      bundleIds: ['b-1'],
      skillRefs: [
        { sourceId: 'builtin:canopy', skillName: 'review' },
        { sourceId: 'builtin/app', skillName: 'review' },
        { sourceId: 'repo:one', skillName: 'lint', extra: true },
        { sourceId: '../escape', skillName: 'bad' },
      ],
      pluginRefs: [
        { marketplaceId: 'm', pluginName: 'p' },
        { marketplaceId: 'm', pluginName: 'p' },
      ],
      mcpServerRefs: [{ serverId: 's', configId: 'c' }],
    };
    const agents = store.createAgentDefinitionsStore({
      dataRoot,
      brandInternalName: 'canopy',
    });
    // Raw (un-normalized) input: the portable normalizer alone must land
    // where Electron main's canonical one does.
    const raw = input as unknown as AgentDefsProtocol.CoreAgentPluginSelections;
    const saved = await agents.save({
      name: 'Parity',
      baseModel: 'default',
      instructions: '',
      pluginSelections: raw,
    });
    expect(saved.pluginSelections).toEqual(
      canonical.normalizePluginSelections(input),
    );
    const viaCanonical = store.createAgentDefinitionsStore({
      dataRoot: await fs.mkdtemp(join(os.tmpdir(), 'agent-models-parity-')),
      normalizePluginSelections: canonical.normalizePluginSelections,
    });
    const savedCanonical = await viaCanonical.save({
      name: 'Parity',
      baseModel: 'default',
      instructions: '',
      pluginSelections: raw,
    });
    expect(saved.contentHash).toBe(savedCanonical.contentHash);
  });
});

/*
 * CAN-9910: the receipt ops need the ownerImport grant only the owner session
 * holds, so the route sends them over the owner session (`connectedOwner`)
 * and never over the interface session, on every platform. The daemon's side
 * of the refusal is pinned in pipeline-definition-owner-import.test.ts
 * ('owner receipts on the daemon route').
 */
describe('the receipt ops go only over the owner session (CAN-9910)', () => {
  const RECEIPT_OPS = [
    ['queries', 'core.pipeline.definition.receipt.get'],
    ['instructions', 'core.pipeline.definition.receipt.unpin'],
    ['instructions', 'core.pipeline.definition.receipt.recordRecovered'],
  ] as const;
  const KEY = 'a'.repeat(64);

  /** A session stand-in that records every call it is asked to send. */
  function session(answer: unknown): {
    readonly calls: string[];
    readonly query: jest.Mock;
    readonly instruction: jest.Mock;
  } {
    const calls: string[] = [];
    const send = jest.fn((operation: string): Promise<unknown> => {
      calls.push(operation);
      return Promise.resolve(answer);
    });
    return { calls, query: send, instruction: send };
  }

  type Stub = ReturnType<typeof session>;

  async function sendEveryReceiptOp(
    route: ReturnType<typeof createDaemonPipelineDefinitionRoute>,
  ): Promise<PromiseSettledResult<unknown>[]> {
    return Promise.allSettled([
      route.receiptGet({
        operation: 'core.pipeline.definition.import',
        key: KEY,
      }),
      route.receiptUnpin({
        operation: 'core.pipeline.definition.import',
        key: KEY,
        _meta: { idempotencyKey: 'receipt-unpin' },
      }),
      route.receiptRecordRecovered({
        operation: 'core.pipeline.definition.upsert',
        key: KEY,
        fingerprint: 'f'.repeat(64),
        receipt: {
          kind: 'definition',
          definitionId: 'recovered-definition',
          revision: 1,
          checksum: 'recovered-checksum',
          enabled: true,
        },
        _meta: { idempotencyKey: 'receipt-record' },
      }),
    ]);
  }

  it('declares every receipt op on the owner session, which holds the ownerImport grant they need', () => {
    for (const [kind, operation] of RECEIPT_OPS) {
      expect(Object.keys(ELECTRON_DAEMON_OWNER_DEFINITIONS[kind])).toContain(
        operation,
      );
    }
    for (const definition of [
      ELECTRON_DAEMON_OWNER_DEFINITIONS.queries[
        'core.pipeline.definition.receipt.get'
      ],
      ELECTRON_DAEMON_OWNER_DEFINITIONS.instructions[
        'core.pipeline.definition.receipt.unpin'
      ],
      ELECTRON_DAEMON_OWNER_DEFINITIONS.instructions[
        'core.pipeline.definition.receipt.recordRecovered'
      ],
    ])
      expect(definition.requiredGrants).toContain(PIPELINE_GRANTS.ownerImport);
  });

  it.each(['darwin', 'linux', 'win32'] as const)(
    'on %s sends every receipt op over the owner session and none over the interface session',
    async (platform) => {
      const iface = session({});
      const owner = session({ status: 'missing', unpinned: false });
      const route = createDaemonPipelineDefinitionRoute({
        platform,
        client: (): Promise<Stub> => Promise.resolve(iface),
        ownerClient: (): Promise<Stub> => Promise.resolve(owner),
      });
      const settled = await sendEveryReceiptOp(route);
      expect(settled.map((result) => result.status)).toEqual([
        'fulfilled',
        'fulfilled',
        'fulfilled',
      ]);
      expect(owner.calls).toEqual(
        RECEIPT_OPS.map(([, operation]) => operation),
      );
      expect(iface.calls).toEqual([]);
    },
  );

  it('refuses every receipt op without an owner session and never falls back to the interface session', async () => {
    const iface = session({ status: 'missing', unpinned: false });
    const route = createDaemonPipelineDefinitionRoute({
      platform: 'win32',
      client: (): Promise<Stub> => Promise.resolve(iface),
    });
    const settled = await sendEveryReceiptOp(route);
    for (const result of settled)
      expect(result).toMatchObject({
        status: 'rejected',
        reason: {
          payload: {
            kind: 'unavailable',
            code: 'core.pipeline.targetUnavailable',
            message: 'No background service owner session is open.',
          },
        },
      });
    expect(iface.calls).toEqual([]);
  });
});

import type * as ExecutionReadsRoute from '../../lib/daemon-pipeline-execution-route';
import type { DesktopCanopyDispatcher } from '../desktop-runtime';
import type {
  RendererRelay,
  RendererRelayEvent,
} from '../renderer-relay/relay';
import type * as ExecutionReadsConnection from '../electron-daemon-connection';
import type * as ExecutionReadsCoreClient from '@canopy/core-client';
import type * as ExecutionReadsProtocol from '@canopy/protocol/canopy-core';

// CAN-9913 L7-S79l: the five remaining pipeline execution reads go to the
// daemon over the S4 session and refuse sourceUnavailable when it is not served.
describe('pipeline execution reads routed to the daemon (CAN-9913 L7-S79l)', () => {
  const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
  const mockFilesContext = jest.fn<Promise<unknown>, []>();
  const mockNoteFallback = jest.fn();
  let mockLatched = false;

  let route: typeof ExecutionReadsRoute;
  let runtime: DesktopCanopyDispatcher;
  let relay: RendererRelay;
  let ungranted: RendererRelay;
  const frame = {
    url: 'canopy://app',
    detached: false,
    isDestroyed: (): boolean => false,
  };
  const event: RendererRelayEvent = {
    sender: {
      id: 7,
      mainFrame: frame,
      getURL: () => frame.url,
      isDestroyed: (): boolean => false,
      on: jest.fn(),
      removeListener: jest.fn(),
    },
    senderFrame: frame,
  };
  let ClientError: typeof ExecutionReadsCoreClient.CanopyClientError;
  let markHostUnreachable: typeof ExecutionReadsConnection.markUnreachable;

  beforeEach(() => {
    mockGet.mockReset();
    mockFilesContext.mockReset().mockResolvedValue({ authorityId: 'local' });
    mockNoteFallback.mockReset();
    mockLatched = false;
  });

  beforeAll(async () => {
    // The jest setup mocks the @canopy/core-runtime/node/pipeline barrel, and
    // isolateModules reuses a mock the outer registry already built, so the
    // route's sourceUnavailable error is the outer registry's
    // CanopyOperationError. The isolated dispatcher takes that same class
    // here; resetting the registry instead would leave later describes with
    // a second @canopy/core-client next to this file's imports.
    const outerErrors = jest.requireActual<Record<string, unknown>>(
      '../../../../../../packages/core-runtime/src/runtime/errors',
    );
    jest.doMock(
      '../../../../../../packages/core-runtime/src/runtime/errors',
      () => outerErrors,
    );
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../electron-daemon-access', () => ({
        getElectronDaemonPreferenceSessions: (): unknown => ({
          onReached: jest.fn(),
          attempted: new Promise<void>(() => {}),
        }),
        getElectronDaemonConnections: (): unknown => ({
          get: (caller: unknown, signal: unknown) => mockGet(caller, signal),
        }),
        getElectronDaemonFilesContext: (): Promise<unknown> =>
          mockFilesContext(),
      }));
      jest.doMock('../electron-daemon-health', () => ({
        getElectronDaemonHealth: (): unknown => ({
          noteSettingsHeld: jest.fn(),
          setConsumerEnabled: (): void => undefined,
          isLatched: (): boolean => mockLatched,
          noteFallback: (...args: unknown[]): void => {
            mockNoteFallback(...args);
          },
        }),
      }));
      ({ CanopyClientError: ClientError } =
        await import('@canopy/core-client'));
      ({ markUnreachable: markHostUnreachable } =
        await import('../electron-daemon-connection'));
      route = await import('../../lib/daemon-pipeline-execution-route');
      const { createDesktopRuntime } = await import('../desktop-runtime');
      const { createInterimInMemoryBindingProvider } =
        await import('../renderer-relay/interim-in-memory-binding');
      const { createRendererRelay } = await import('../renderer-relay/relay');
      runtime = createDesktopRuntime({ shutdownTimeoutMs: 25 });
      const mainRelay = (
        grants: CanopyCallerDescriptor['grants'],
      ): RendererRelay =>
        createRendererRelay({
          bindingProvider: createInterimInMemoryBindingProvider(runtime),
          resolveSurface: () => ({
            surface: 'main',
            caller: { ...CALLER, grants },
          }),
        });
      relay = mainRelay(['core.pipeline.execution.read']);
      ungranted = mainRelay([]);
    });
  });

  afterAll(async () => {
    relay?.dispose();
    ungranted?.dispose();
    await runtime?.shutdown();
    jest.dontMock('../../../../../../packages/core-runtime/src/runtime/errors');
    jest.dontMock('../electron-daemon-access');
    jest.dontMock('../electron-daemon-health');
    route = RELEASED;
    runtime = RELEASED;
    relay = RELEASED;
    ungranted = RELEASED;
    ClientError = RELEASED;
    markHostUnreachable = RELEASED;
  });

  const QUEUED: ExecutionReadsProtocol.CorePipelineExecutionQueuedListResult = {
    entries: [],
  };
  const HISTORY: ExecutionReadsProtocol.CorePipelineHistoryGetResult = {
    history: null,
  };
  const WT_EXEC_LIST: ExecutionReadsProtocol.CorePipelineWorktreeExecutionListResult =
    { executions: [], totalMatches: 0, truncated: false };
  const WT_EXEC_GET: ExecutionReadsProtocol.CorePipelineWorktreeExecutionGetResult =
    { execution: null };
  const WT_LIST: ExecutionReadsProtocol.CorePipelineWorktreeListResult = {
    worktreeId: null,
    pipelines: [],
  };

  function sessionServing(
    ops: readonly string[],
    answer: (op: string, params: unknown) => Promise<unknown>,
    signal = new AbortController().signal,
  ): string[] {
    const sent: string[] = [];
    mockGet.mockResolvedValue({
      client: {
        manifest: {
          has: (_kind: string, op: string): boolean => ops.includes(op),
        },
        signal,
        query: (op: string, params: unknown) => {
          sent.push(op);
          return answer(op, params);
        },
      },
    });
    return sent;
  }

  it('forwards each read to the daemon session and returns its answer', async () => {
    const answers: Record<string, unknown> = {
      'core.pipeline.execution.queued.list': QUEUED,
      'core.pipeline.history.get': HISTORY,
      'core.pipeline.worktree.execution.list': WT_EXEC_LIST,
      'core.pipeline.worktree.execution.get': WT_EXEC_GET,
      'core.pipeline.worktree.list': WT_LIST,
    };
    const sent = sessionServing(Object.keys(answers), (op) =>
      Promise.resolve(answers[op]),
    );
    expect(await route.listQueuedPipelineExecutionsInDaemon({})).toEqual({
      served: true,
      data: QUEUED,
    });
    expect(
      await route.getPipelineHistoryInDaemon({ pipelineId: 'pipe-1' }),
    ).toEqual({ served: true, data: HISTORY });
    expect(
      await route.listWorktreePipelineExecutionsInDaemon({
        projectId: 'proj-1',
        worktreeId: 'wt-1',
      }),
    ).toEqual({ served: true, data: WT_EXEC_LIST });
    expect(
      await route.getWorktreePipelineExecutionInDaemon({
        projectId: 'proj-1',
        worktreeId: 'wt-1',
        executionId: 'exec-1',
      }),
    ).toEqual({ served: true, data: WT_EXEC_GET });
    expect(
      await route.listWorktreePipelinesInDaemon({ projectId: 'proj-1' }),
    ).toEqual({ served: true, data: WT_LIST });
    expect(sent).toEqual(Object.keys(answers));
  });

  it('is unserved when latched, unreachable, unadvertised or capability_unavailable', async () => {
    mockLatched = true;
    expect(await route.listQueuedPipelineExecutionsInDaemon({})).toEqual({
      served: false,
    });
    mockLatched = false;

    mockFilesContext.mockRejectedValueOnce(
      markHostUnreachable(new Error('no host'), 'host_unavailable'),
    );
    expect(await route.getPipelineHistoryInDaemon({ pipelineId: 'p' })).toEqual(
      { served: false },
    );
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'pipelines',
      'host_unavailable',
    );

    sessionServing([], () => Promise.resolve(null));
    expect(
      await route.listWorktreePipelinesInDaemon({ projectId: 'p' }),
    ).toEqual({ served: false });

    sessionServing(['core.pipeline.worktree.execution.list'], () =>
      Promise.reject(
        new ClientError({
          kind: 'capability_unavailable',
          message: 'not granted',
          retry: { kind: 'never' },
        }),
      ),
    );
    expect(
      await route.listWorktreePipelineExecutionsInDaemon({
        projectId: 'p',
        worktreeId: 'w',
      }),
    ).toEqual({ served: false });
  });

  const calls = [
    ['core.pipeline.execution.queued.list', {}, QUEUED],
    ['core.pipeline.history.get', { pipelineId: 'p' }, HISTORY],
    [
      'core.pipeline.worktree.execution.list',
      { projectId: 'p', worktreeId: 'w' },
      WT_EXEC_LIST,
    ],
    [
      'core.pipeline.worktree.execution.get',
      { projectId: 'p', worktreeId: 'w', executionId: 'e' },
      WT_EXEC_GET,
    ],
    ['core.pipeline.worktree.list', { projectId: 'p' }, WT_LIST],
  ] as const;
  const unavailable = {
    ok: false,
    error: { kind: 'unavailable', code: 'core.pipeline.sourceUnavailable' },
  };

  it('binds the five relay queries without loading a separate execution reads adapter', async () => {
    const { existsSync } = await import('node:fs');
    expect(
      existsSync(
        join(__dirname, '../core-pipeline-execution-reads-adapter.ts'),
      ),
    ).toBe(false);
    const deadlineAt: unknown = expect.any(String);
    for (const [method, params, value] of calls) {
      const answer = jest.fn().mockResolvedValue(value);
      sessionServing([method], answer);
      await expect(
        relay.invoke(event, { kind: 'request', method, params }),
      ).resolves.toEqual({ ok: true, value });
      expect(answer).toHaveBeenCalledTimes(1);
      expect(answer).toHaveBeenCalledWith(method, {
        ...params,
        _meta: { deadlineAt },
      });
    }
  });

  it('rejects invalid parameters and missing grants before opening a daemon session', async () => {
    const method = 'core.pipeline.history.get';
    await expect(
      relay.invoke(event, {
        kind: 'request',
        method,
        params: { pipelineId: 'p', extra: true },
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: 'invalid_argument' },
    });
    await expect(
      ungranted.invoke(event, {
        kind: 'request',
        method,
        params: { pipelineId: 'p' },
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: 'capability_unavailable' },
    });
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('refuses every latched relay read with sourceUnavailable and no in-process fallback', async () => {
    mockLatched = true;
    for (const [method, params] of calls) {
      await expect(
        relay.invoke(event, { kind: 'request', method, params }),
      ).resolves.toMatchObject(unavailable);
    }
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('fails closed on unavailable and lost sessions and preserves typed refusals', async () => {
    const method = 'core.pipeline.history.get';
    const read = (): ReturnType<RendererRelay['invoke']> =>
      relay.invoke(event, {
        kind: 'request',
        method,
        params: { pipelineId: 'p' },
      });
    mockFilesContext.mockRejectedValueOnce(new Error('no host'));
    await expect(read()).resolves.toMatchObject(unavailable);
    expect(mockGet).not.toHaveBeenCalled();

    const unadvertised = sessionServing([], () => Promise.resolve(HISTORY));
    await expect(read()).resolves.toMatchObject(unavailable);
    expect(unadvertised).toEqual([]);

    const refused = sessionServing([method], () =>
      Promise.reject(
        new ClientError({
          kind: 'capability_unavailable',
          message: 'unavailable',
          retry: { kind: 'never' },
        }),
      ),
    );
    await expect(read()).resolves.toMatchObject(unavailable);
    expect(refused).toEqual([method]);

    const session = new AbortController();
    const lost = sessionServing(
      [method],
      () => {
        session.abort();
        return Promise.reject(new Error('disconnected'));
      },
      session.signal,
    );
    await expect(read()).resolves.toMatchObject(unavailable);
    expect(lost).toEqual([method]);

    const error = {
      kind: 'not_found',
      code: 'core.pipeline.definitionNotFound',
      message: 'Missing pipeline.',
      retry: { kind: 'never' },
    } as const;
    const sent = sessionServing([method], () =>
      Promise.reject(new ClientError(error)),
    );
    await expect(read()).resolves.toMatchObject({ ok: false, error });
    expect(sent).toEqual([method]);
  });
});

describe('S15 shared-plugin single lane inventory and per-lane fallback (CAN-9911)', () => {
  it('uses one lane inventory across daemon and in-process paths and falls back per lane without re-running succeeded lanes', async () => {
    const { PLUGINS_CHANNELS } =
      await import('@canopy/desktop-shared/constants/plugin-channels');
    const { CANOPY_CLOUD_SERVER_ID } =
      await import('@canopy/desktop-shared/constants/canopy-cloud');
    const registerMod = await import('../../ipc/register');
    const cloudClient = await import('../../canopy-cloud/client');
    const resourceContext = await import('../../lib/resource-context');
    const workspaceContext =
      await import('../../lib/workspace-context-service');
    const daemonRoute = await import('../../lib/daemon-plugin-shared-route');
    const serverClient = await import('../../plugins/canopy-server-client');
    const pluginHandlers = await import('../../plugins/plugin-handlers');

    const makePlugin = (
      externalId: string,
      name: string,
      owner:
        | { type: 'user'; id: string; name: string }
        | { type: 'organization'; id: string; name: string },
      shareScope: 'private' | 'organization',
    ): {
      owner:
        | { type: 'user'; id: string; name: string }
        | { type: 'organization'; id: string; name: string };
      shareScope: 'private' | 'organization';
      createdBy: { id: string; name: string };
      externalId: string;
      refKey: string;
      ref: {
        type: 'plugin';
        marketplace: { type: 'github'; repo: string };
        plugin_name: string;
      };
      name: string;
      description: null;
      marketplaceOrigin: string;
      createdAt: string;
      updatedAt: string;
    } => ({
      owner,
      shareScope,
      createdBy: { id: 'user-1', name: 'Alice' },
      externalId,
      refKey: `github:acme/plugins::${externalId}`,
      ref: {
        type: 'plugin' as const,
        marketplace: { type: 'github' as const, repo: 'acme/plugins' },
        plugin_name: externalId,
      },
      name,
      description: null,
      marketplaceOrigin: 'github:acme/plugins',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    });

    const personalV1 = makePlugin(
      'personal-p1',
      'Personal V1',
      { type: 'user', id: 'user-1', name: 'Alice' },
      'private',
    );
    const personalV2 = makePlugin(
      'personal-p1',
      'Personal V2',
      { type: 'user', id: 'user-1', name: 'Alice' },
      'private',
    );
    const orgV1 = makePlugin(
      'org-p1',
      'Org V1',
      { type: 'organization', id: 'org-1', name: 'Acme' },
      'organization',
    );

    type SharedListHandler = (
      event: unknown,
      request?: { createdBy?: 'me' | 'anyone'; query?: string },
    ) => Promise<{
      success: boolean;
      data?: { serverId: string; data: unknown[] };
      error?: string;
    }>;

    let sharedListHandler: SharedListHandler | undefined;
    const registerSpy = jest
      .spyOn(registerMod, 'registerIpcHandler')
      .mockImplementation((channel, handler) => {
        if (channel === PLUGINS_CHANNELS.SHARED_LIST) {
          sharedListHandler = handler as unknown as SharedListHandler;
        }
      });
    const capSpy = jest
      .spyOn(cloudClient, 'assertCanopyCloudCapability')
      .mockResolvedValue(undefined);
    const rcEnabledSpy = jest
      .spyOn(resourceContext, 'resourceContextEnabled')
      .mockReturnValue(true);
    const rcSnapSpy = jest
      .spyOn(resourceContext, 'resourceContextSnapshot')
      .mockResolvedValue('s15-lane-snap-1');
    const rcAssertSnapSpy = jest
      .spyOn(resourceContext, 'assertResourceContextSnapshot')
      .mockResolvedValue(undefined);
    const rcAssertSpy = jest
      .spyOn(resourceContext, 'assertResourceContext')
      .mockResolvedValue(undefined);
    const wsCtxSpy = jest
      .spyOn(workspaceContext, 'getWorkspaceContextService')
      .mockReturnValue({
        accountEpoch: () => 42,
        personalOrganizationId: () => null,
        getState: () => ({
          context: { kind: 'organization', organizationId: 'org-1' },
          revision: 1,
          organizations: [],
          ready: true,
        }),
      } as unknown as ReturnType<
        typeof workspaceContext.getWorkspaceContextService
      >);

    const conditionalCalls: Array<{ pathname: string; etag: string | null }> =
      [];
    const conditionalSpy = jest
      .spyOn(cloudClient, 'requestCanopyCloudJsonConditional')
      .mockImplementation((pathname, opts) => {
        conditionalCalls.push({ pathname, etag: opts.etag });
        if (pathname.includes('shareScope=private')) {
          return Promise.resolve({
            status: 'fresh',
            body: { data: [personalV1] },
            etag: '"etag-personal-1"',
          });
        }
        if (opts.etag === '"etag-org-1"') {
          return Promise.resolve({ status: 'not-modified' });
        }
        return Promise.resolve({
          status: 'fresh',
          body: { data: [orgV1] },
          etag: '"etag-org-1"',
        });
      });

    let midListFallback = false;
    const daemonListSpy = jest
      .spyOn(daemonRoute, 'daemonPluginSharedList')
      .mockImplementation(async (params, inProcess) => {
        if (midListFallback && params.shareScope === 'private') {
          return { routed: true, result: { data: [personalV2] } };
        }
        return { routed: false, result: await inProcess() };
      });

    try {
      pluginHandlers.registerPluginHandlers();
      expect(sharedListHandler).toBeDefined();

      // Call 1: both lanes fall back to in-process, seeding the single shared lane inventory.
      const first = await sharedListHandler?.({}, {});
      expect(first).toEqual({
        success: true,
        data: {
          serverId: CANOPY_CLOUD_SERVER_ID,
          data: [personalV1, orgV1],
        },
      });
      expect(conditionalCalls).toHaveLength(2);
      expect(conditionalCalls).toEqual(
        expect.arrayContaining([expect.objectContaining({ etag: null })]),
      );

      // Call 2 (mid-list fallback): personal lane succeeds on daemon; org lane falls back.
      // Personal lane must NOT be re-run in process, and org lane must reuse its cached ETag.
      conditionalCalls.length = 0;
      midListFallback = true;
      const second = await sharedListHandler?.({}, {});
      expect(second).toEqual({
        success: true,
        data: {
          serverId: CANOPY_CLOUD_SERVER_ID,
          data: [personalV2, orgV1],
        },
      });
      expect(conditionalCalls).toHaveLength(1);
      expect(conditionalCalls[0]?.pathname).toContain(
        'shareScope=organization',
      );
      expect(conditionalCalls[0]?.etag).toBe('"etag-org-1"');

      // Call 3: direct listSharedPlugins shares the exact same lane inventory and ETag state.
      conditionalCalls.length = 0;
      const third = await serverClient.listSharedPlugins({});
      expect(third).toEqual([personalV1, orgV1]);
      expect(conditionalCalls).toHaveLength(2);
      const orgDirectCall = conditionalCalls.find((c) =>
        c.pathname.includes('shareScope=organization'),
      );
      expect(orgDirectCall?.etag).toBe('"etag-org-1"');
    } finally {
      daemonListSpy.mockRestore();
      conditionalSpy.mockRestore();
      wsCtxSpy.mockRestore();
      rcAssertSpy.mockRestore();
      rcAssertSnapSpy.mockRestore();
      rcSnapSpy.mockRestore();
      rcEnabledSpy.mockRestore();
      capSpy.mockRestore();
      registerSpy.mockRestore();
    }
  });
});

import type * as C9910SplitAdapterModule from '../core-pipeline-definition-adapter';
import type * as C9910GatedRouteModule from '../daemon-pipeline-definition-route';
import type * as C9910OwnerImportModule from '../daemon-pipeline-definition-import';
import type * as C9910InstalledWritesModule from '../../pipelines/installed-definition-writes';
import type * as C9910CoreRuntimeNodePipeline from '@canopy/core-runtime/node/pipeline';

describe('every definition source and prepared imports once the daemon owns the definitions (CAN-9910)', () => {
  const { createRoutedCorePipelineDefinitionAdapter } = jest.requireActual<
    typeof C9910SplitAdapterModule
  >('../core-pipeline-definition-adapter');
  const { createGatedDaemonPipelineDefinitionRoute } = jest.requireActual<
    typeof C9910GatedRouteModule
  >('../daemon-pipeline-definition-route');
  const { createDaemonPipelineDefinitionImport } = jest.requireActual<
    typeof C9910OwnerImportModule
  >('../daemon-pipeline-definition-import');
  const { routedRemoteImports } = jest.requireActual<
    typeof C9910InstalledWritesModule
  >('../../pipelines/installed-definition-writes');
  type Handlers =
    C7524CorePipelineDefinitionAdapter.DesktopPipelineDefinitionHandlers;
  type ImportHandler =
    Handlers['instructions']['core.pipeline.definition.import'];
  type ListHandler = Handlers['queries']['core.pipeline.definition.list'];
  type HandlerContext = Parameters<ListHandler>[1];
  type GatedConnection = C9910GatedRouteModule.DaemonDefinitionConnection;
  const IMPORT = 'core.pipeline.definition.import';
  const UPSERT = 'core.pipeline.definition.upsert';

  const context = {
    caller: {
      principalId: 'local-desktop-user',
      clientInstanceId: 'split-golden',
      authorityId: 'local-desktop',
      interfaceKind: 'desktop',
      grants: [],
    },
    metadata: {},
  } as unknown as HandlerContext;

  /** An interface session: it serves the writes, never the owner-only import. */
  function interfaceSession(): GatedConnection {
    return {
      query: jest.fn(),
      instruction: jest.fn(),
      serves: (operation: string): boolean => operation === UPSERT,
      revision: (operation: string): number => (operation === UPSERT ? 3 : 1),
    };
  }

  it("reads a current daemon's prepared-import revision from the owner session, not the interface session", async () => {
    const route = createGatedDaemonPipelineDefinitionRoute({
      clientInstanceId: 'split-golden',
      importClientInstanceId: 'split-golden-owner',
      connect: () => Promise.resolve(interfaceSession()),
      import: () => Promise.reject(new Error('No import in this golden.')),
      importRevision: () => Promise.resolve(3),
      waitMs: 50,
      pollMs: 10,
    });
    await expect(route.preparedImports?.()).resolves.toBeUndefined();
  });

  it('waits out an older owner session that takes no prepared import, then answers still updating', async () => {
    const revisions = [2, 2, 2, 2, 2, 2, 2, 2, 2, 2];
    const records: string[] = [];
    const route = createGatedDaemonPipelineDefinitionRoute({
      clientInstanceId: 'split-golden',
      importClientInstanceId: 'split-golden-owner',
      connect: () => Promise.resolve(interfaceSession()),
      import: () => Promise.reject(new Error('No import in this golden.')),
      importRevision: () => Promise.resolve(revisions.shift() ?? 2),
      waitMs: 30,
      pollMs: 10,
      record: (reason) => {
        records.push(reason);
      },
    });
    await expect(route.preparedImports?.()).rejects.toMatchObject({
      payload: { code: 'core.pipeline.targetUnavailable' },
    });
    expect(records).toContain('not_capable_expired');
  });

  it("answers the owner session's advertised import revision, and 0 where it serves no import", async () => {
    const manifest = (
      served: boolean,
      revision?: number,
    ): C9910OwnerImportModule.DaemonPipelineOwnerImportClient['manifest'] => ({
      has: (_kind, name) => served && name === IMPORT,
      schemaRevisions: new Map(
        revision === undefined ? [] : [[IMPORT, revision]],
      ),
    });
    const owner = (
      served: boolean,
      revision?: number,
    ): C9910OwnerImportModule.DaemonPipelineDefinitionImport =>
      createDaemonPipelineDefinitionImport({
        ownerClient: () =>
          Promise.resolve({
            instruction: jest.fn(),
            manifest: manifest(served, revision),
          }),
      });
    await expect(owner(true, 3).importRevision()).resolves.toBe(3);
    await expect(owner(true).importRevision()).resolves.toBe(1);
    await expect(owner(false, 3).importRevision()).resolves.toBe(0);
  });

  function splitAdapter(options: {
    readonly writeRoute?: C9910GatedRouteModule.DaemonPipelineDefinitionRoute & {
      serves(operation: string): boolean;
      preparedImports?(signal?: AbortSignal): Promise<void>;
    };
  }): {
    adapter: Handlers;
    localList: jest.Mock;
    localImport: jest.Mock;
    daemonCall: jest.Mock;
  } {
    const localList = jest.fn(() =>
      Promise.resolve({
        items: [{ definitionId: 'curated:review', source: 'curated' }],
      }),
    );
    const localImport = jest.fn(() =>
      Promise.resolve({
        inside: routedRemoteImports.getStore() !== undefined,
      }),
    );
    const daemonCall = jest.fn((operation: string, params: unknown) =>
      Promise.resolve({ operation, params }),
    );
    const daemonRoute = new Proxy(
      {},
      {
        get: (
          _target,
          name,
        ): ((params: unknown) => Promise<unknown>) | undefined =>
          typeof name === 'string'
            ? (params: unknown): Promise<unknown> => daemonCall(name, params)
            : undefined,
      },
    ) as unknown as C9910GatedRouteModule.DaemonPipelineDefinitionRoute;
    const local = {
      queries: {
        'core.pipeline.definition.list': localList,
        'core.pipeline.definition.get': jest.fn(),
        'core.pipeline.definition.validate': jest.fn(),
      },
      instructions: { [IMPORT]: localImport },
    } as unknown as Handlers;
    const adapter = createRoutedCorePipelineDefinitionAdapter({
      route: daemonRoute,
      writeRoute: () => options.writeRoute ?? null,
      hiddenFromAgents: () => Promise.resolve(new Set()),
      local,
    });
    return { adapter, localList, localImport, daemonCall };
  }

  it('lists through the daemon, which reads the curated, shared and project sources from main (CAN-9910 PR-1)', async () => {
    const { adapter, localList, daemonCall } = splitAdapter({});
    daemonCall.mockImplementation((operation: string, params: unknown) =>
      Promise.resolve(
        operation === 'list'
          ? {
              items: [{ definitionId: 'curated:review', source: 'curated' }],
              nextCursor: null,
              unavailableSources: [],
            }
          : { operation, params },
      ),
    );
    const listed = await adapter.queries['core.pipeline.definition.list'](
      {
        scope: { sources: ['bundled', 'user', 'curated'] },
      } as Parameters<ListHandler>[0],
      context,
    );
    expect(listed.items.map((item) => item.definitionId)).toEqual([
      'curated:review',
    ]);
    expect(localList).not.toHaveBeenCalled();
    expect(daemonCall).toHaveBeenCalledWith('list', expect.anything());
  });

  it('prepares a remote import in main under the routed import, and sends only a prepared one to the daemon', async () => {
    const preparedImports = jest.fn(() => Promise.resolve());
    const writeRoute = {
      serves: (): boolean => true,
      preparedImports,
    } as unknown as NonNullable<
      Parameters<typeof splitAdapter>[0]['writeRoute']
    >;
    const { adapter, localImport, daemonCall } = splitAdapter({ writeRoute });
    const importHandler: ImportHandler =
      adapter.instructions['core.pipeline.definition.import'];
    const params = {
      remoteDefinitionId: 'curated:review',
      targetScope: {},
      expectedRemoteVersion: null,
      nameOverride: null,
      _meta: { idempotencyKey: 'split-import' },
    } as Parameters<ImportHandler>[0];
    await expect(importHandler(params, context)).resolves.toEqual({
      inside: true,
    });
    expect(preparedImports).toHaveBeenCalledTimes(1);
    expect(localImport).toHaveBeenCalledTimes(1);
    expect(daemonCall).not.toHaveBeenCalled();

    const prepared = {
      ...params,
      prepared: { remoteVersion: 'v1' },
    } as unknown as Parameters<ImportHandler>[0];
    await importHandler(prepared, context);
    expect(localImport).toHaveBeenCalledTimes(1);
    expect(daemonCall).toHaveBeenCalledWith('import', prepared);
  });

  it('refuses a remote import, typed and before reading anything, where no route takes a prepared one', async () => {
    const { adapter, localImport } = splitAdapter({});
    await expect(
      adapter.instructions['core.pipeline.definition.import'](
        {
          remoteDefinitionId: 'shared:abc',
          targetScope: {},
          expectedRemoteVersion: null,
          nameOverride: null,
          _meta: { idempotencyKey: 'split-refused' },
        },
        context,
      ),
    ).rejects.toMatchObject({
      payload: { code: 'core.pipeline.sourceUnavailable' },
    });
    expect(localImport).not.toHaveBeenCalled();
  });
});

import type * as C9910DispatchModule from '../pipeline-definition-dispatch';
import type * as C9910PendingOwnersModule from '../../pipelines/daemon-definition-pending-owners';
import type * as C9910OwnerIdentityModule from '../daemon-owner-identity';
import type * as C9910ServerClientModule from '../../pipelines/canopy-server-client';
import type * as C9910CloudClientModule from '../../canopy-cloud/client';
import type * as C9910ProtocolModule from '@canopy/protocol/canopy-core';

describe('main sends the runtime writes, keys their receipts and keeps its sessions as the daemon does (CAN-9910)', () => {
  const { createRoutedCorePipelineDefinitionAdapter } = jest.requireActual<
    typeof C9910SplitAdapterModule
  >('../core-pipeline-definition-adapter');
  const {
    desktopDefinitionReplayKey,
    setDefaultPipelineDefinitionRouteProvider,
  } = jest.requireActual<typeof C9910DispatchModule>(
    '../pipeline-definition-dispatch',
  );
  const { isOwnerlessDefinitionWrite } = jest.requireActual<
    typeof C9910PendingOwnersModule
  >('../../pipelines/daemon-definition-pending-owners');
  const { DESKTOP_PIPELINE_DEFINITIONS_CLIENT_INSTANCE_ID } =
    jest.requireActual<typeof C9910OwnerIdentityModule>(
      '../daemon-owner-identity',
    );
  const { pipelineDefinitionOwnerKey, pipelineDefinitionReplayKey } =
    jest.requireActual<typeof C9910CoreRuntimeNodePipeline>(
      '@canopy/core-runtime/node/pipeline',
    );
  type Handlers =
    C7524CorePipelineDefinitionAdapter.DesktopPipelineDefinitionHandlers;
  type UpsertHandler =
    Handlers['instructions']['core.pipeline.definition.upsert'];
  type HandlerContext = Parameters<UpsertHandler>[1];
  type WriteRoute = C9910DispatchModule.PipelineDefinitionWriteRoute;
  const CLIENT = 'electron-main:pipeline-definitions';

  const contextFor = (interfaceKind: string): HandlerContext =>
    ({
      caller: {
        principalId: 'local-desktop-user',
        clientInstanceId: 'renderer-relay',
        authorityId: 'local-desktop',
        interfaceKind,
        grants: [],
      },
      metadata: { idempotencyKey: 'runtime-write' },
      signal: new AbortController().signal,
    }) as unknown as HandlerContext;

  const upsertParams = {
    definitionId: null,
    expectedRevision: null,
    scope: {},
    source: 'user',
    name: 'Runtime',
    format: 'yaml',
    document: 'name: Runtime\n',
    _meta: { idempotencyKey: 'runtime-write' },
  } as unknown as Parameters<UpsertHandler>[0];

  function adapterOver(writeRoute: WriteRoute): Handlers {
    const daemonRoute = new Proxy(
      {},
      {
        get: (): (() => Promise<never>) => () =>
          Promise.reject(new Error('Sent unregistered, around main.')),
      },
    ) as unknown as C9910GatedRouteModule.DaemonPipelineDefinitionRoute;
    return createRoutedCorePipelineDefinitionAdapter({
      route: daemonRoute,
      writeRoute: () => writeRoute,
      hiddenFromAgents: () => Promise.resolve(new Set()),
      local: { queries: {}, instructions: {} } as unknown as Handlers,
    });
  }

  it.each(['desktop', 'portal', 'mcp'])(
    'CAN-9910 R8 refuses recovery deletes from %s at every adapter',
    async (kind) => {
      const {
        createCorePipelineDefinitionAdapter,
        createDaemonCorePipelineDefinitionAdapter,
      } = jest.requireActual<typeof C9910SplitAdapterModule>(
        '../core-pipeline-definition-adapter',
      );
      const remove = jest.fn();
      const load = jest.fn();
      const route = {
        clientInstanceId: CLIENT,
        serves: () => true,
        delete: remove,
      } as unknown as WriteRoute &
        C9910GatedRouteModule.DaemonPipelineDefinitionRoute;
      for (const adapter of [
        adapterOver(route),
        createDaemonCorePipelineDefinitionAdapter(route),
        createCorePipelineDefinitionAdapter({
          authorityId: 'local-desktop',
          load,
        }),
      ]) {
        for (const unlisted of [{ contentSha256: 'c'.repeat(64) }, true]) {
          const params = {
            definitionId: 'hidden',
            expectedRevision: null,
            unlisted,
            _meta: { idempotencyKey: 'runtime-write' },
          };
          const run = adapter.instructions['core.pipeline.definition.delete'];
          await expect(
            Promise.resolve().then(() =>
              run(params as Parameters<typeof run>[0], contextFor(kind)),
            ),
          ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
        }
      }
      expect(remove).not.toHaveBeenCalled();
      expect(load).not.toHaveBeenCalled();
    },
  );

  it.each(['probe', 'send'] as const)(
    'CAN-9910 R5 classifies cancellation during %s in both dispatchers',
    async (stage) => {
      const { createGatedDaemonPipelineDefinitionRoute } = jest.requireActual<
        typeof C9910GatedRouteModule
      >('../daemon-pipeline-definition-route');
      const controller = new AbortController();
      const instruction = jest.fn(() => {
        controller.abort();
        return Promise.reject(new Error('Lost reply'));
      });
      const route = createGatedDaemonPipelineDefinitionRoute({
        clientInstanceId: CLIENT,
        importClientInstanceId: 'owner',
        connect: () => {
          if (stage === 'probe') controller.abort();
          return Promise.resolve({
            query: jest.fn(),
            instruction,
            serves: (): boolean => true,
            revision: (): number => 2,
          });
        },
        import: jest.fn(),
      });
      const adapter = adapterOver(route);
      const name = 'core.pipeline.definition.upsert';
      const forward = jest.fn(adapter.instructions[name]);
      const dispatcher = createCanopyDispatcher({
        profile: 'core',
        definitions: {
          queries: MAIN_PIPELINE_DEFINITION_QUERIES,
          instructions: PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
          streams: {},
        },
        handlers: {
          queries: adapter.queries,
          instructions: { ...adapter.instructions, [name]: forward },
          streams: {},
        },
      });
      const expected = {
        payload:
          stage === 'probe'
            ? { kind: 'cancelled' }
            : {
                kind: 'unavailable',
                message: 'The outcome is unknown.',
                retry: { kind: 'never' },
              },
      };
      await expect(
        dispatcher.instruction(name, upsertParams, {
          caller: CALLER,
          signal: controller.signal,
          metadata: upsertParams._meta,
        }),
      ).rejects.toMatchObject(expected);
      await expect(forward.mock.results[0]?.value).rejects.toMatchObject(
        expected,
      );
      expect(instruction).toHaveBeenCalledTimes(stage === 'probe' ? 0 : 1);
    },
  );

  it.each(['connect', 'backoff', 'expiry'] as const)(
    'CAN-9910 R5 reports a write that fails before the send (%s) as not sent in both dispatchers',
    async (stage) => {
      const { createGatedDaemonPipelineDefinitionRoute } = jest.requireActual<
        typeof C9910GatedRouteModule
      >('../daemon-pipeline-definition-route');
      const controller = new AbortController();
      const instruction = jest.fn();
      // `backoff`: the owner can't subscribe, a refusal asking for the same
      // key, and the caller cancels while delivery waits to resend it.
      // `expiry`: the same refusal, then the resend's connection is still
      // opening when the write's deadline passes, so neither attempt sent.
      const ownerReady = jest.fn(() => {
        if (stage === 'backoff') setTimeout(() => controller.abort(), 0);
        return Promise.reject(new Error('Owner subscription failed'));
      });
      let connects = 0;
      const route = createGatedDaemonPipelineDefinitionRoute({
        clientInstanceId: CLIENT,
        importClientInstanceId: 'owner',
        connect: () => {
          connects += 1;
          if (stage === 'connect')
            return Promise.reject(new Error('Daemon socket refused'));
          if (stage === 'expiry' && connects > 1)
            return new Promise<never>(() => undefined);
          return Promise.resolve({
            query: jest.fn(),
            instruction,
            serves: (): boolean => true,
            revision: (): number => 2,
          });
        },
        import: jest.fn(),
        ...(stage !== 'connect' && { ownerReady }),
      });
      const adapter = adapterOver(route);
      const name = 'core.pipeline.definition.upsert';
      const forward = jest.fn(adapter.instructions[name]);
      const dispatcher = createCanopyDispatcher({
        profile: 'core',
        definitions: {
          queries: MAIN_PIPELINE_DEFINITION_QUERIES,
          instructions: PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
          streams: {},
        },
        handlers: {
          queries: adapter.queries,
          instructions: { ...adapter.instructions, [name]: forward },
          streams: {},
        },
      });
      const expected = {
        payload:
          stage === 'connect'
            ? {
                kind: 'unavailable',
                code: 'core.pipeline.targetUnavailable',
                message: 'No daemon session is open.',
              }
            : { kind: stage === 'backoff' ? 'cancelled' : 'deadline_exceeded' },
      };
      // Past the first resend's 1 s wait, while its connection still opens.
      // Sent to the handler with a live signal: through the dispatcher its
      // own deadline races delivery's and may cancel the handler first.
      const deadlineAt = new Date(Date.now() + 1_500).toISOString();
      await expect(
        stage === 'expiry'
          ? forward(upsertParams, {
              ...contextFor('desktop'),
              metadata: { ...upsertParams._meta, deadlineAt },
            })
          : dispatcher.instruction(name, upsertParams, {
              caller: CALLER,
              signal: controller.signal,
              metadata: upsertParams._meta,
            }),
      ).rejects.toMatchObject(expected);
      await expect(forward.mock.results[0]?.value).rejects.toMatchObject(
        expected,
      );
      expect(instruction).not.toHaveBeenCalled();
      expect(ownerReady).toHaveBeenCalledTimes(stage === 'connect' ? 0 : 1);
      expect(connects).toBe(stage === 'expiry' ? 2 : 1);
    },
  );

  it.each(['after', 'before'] as const)(
    'CAN-9910 R5 reads a session closed %s the write is forwarded as unknown only once it was forwarded',
    async (closed) => {
      const { createGatedDaemonPipelineDefinitionRoute } = jest.requireActual<
        typeof C9910GatedRouteModule
      >('../daemon-pipeline-definition-route');
      const controller = new AbortController();
      const session = new AbortController();
      // The session fence answers a call out when its session closes with
      // this cancel, whatever the daemon said, and refuses a call on a closed
      // session with it before forwarding anything
      // (electron-daemon-connection.ts).
      const fenceCancel = (): CanopyClientError =>
        new CanopyClientError({
          kind: 'cancelled',
          message: 'Desktop connection owner is closed.',
          retry: { kind: 'never' },
        });
      const forwarded = jest.fn();
      const instruction = jest.fn(() => {
        if (session.signal.aborted) return Promise.reject(fenceCancel());
        forwarded();
        session.abort();
        return Promise.reject(fenceCancel());
      });
      const route = createGatedDaemonPipelineDefinitionRoute({
        clientInstanceId: CLIENT,
        importClientInstanceId: 'owner',
        connect: () =>
          Promise.resolve({
            query: jest.fn(),
            instruction,
            serves: (): boolean => true,
            revision: (): number => 2,
            signal: session.signal,
          } as unknown as C9910GatedRouteModule.DaemonDefinitionConnection),
        import: jest.fn(),
        // `before`: the session closes while the write waits for its owner.
        ownerReady: () => {
          if (closed === 'before') session.abort();
          return Promise.resolve();
        },
      });
      const adapter = adapterOver(route);
      const name = 'core.pipeline.definition.upsert';
      const forward = jest.fn(adapter.instructions[name]);
      const dispatcher = createCanopyDispatcher({
        profile: 'core',
        definitions: {
          queries: MAIN_PIPELINE_DEFINITION_QUERIES,
          instructions: PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
          streams: {},
        },
        handlers: {
          queries: adapter.queries,
          instructions: { ...adapter.instructions, [name]: forward },
          streams: {},
        },
      });
      const unknown = {
        payload: {
          kind: 'unavailable',
          message: 'The outcome is unknown.',
          retry: { kind: 'never' },
        },
      };
      const notSent = {
        payload: {
          kind: 'cancelled',
          message: 'Desktop connection owner is closed.',
        },
      };
      await expect(
        dispatcher.instruction(name, upsertParams, {
          caller: CALLER,
          signal: controller.signal,
          metadata: upsertParams._meta,
        }),
      ).rejects.toMatchObject(closed === 'after' ? unknown : notSent);
      await expect(forward.mock.results[0]?.value).rejects.toMatchObject(
        closed === 'after' ? unknown : notSent,
      );
      // Nothing reached the daemon when the session closed first, so the
      // write fails definite and its caller's cleanup runs.
      expect(forwarded).toHaveBeenCalledTimes(closed === 'after' ? 1 : 0);
      expect(controller.signal.aborted).toBe(false);
    },
  );

  it('CAN-9910 Run 6 resends a save under its key when its session closed with a same-request closure before forwarding', async () => {
    const { createGatedDaemonPipelineDefinitionRoute } = jest.requireActual<
      typeof C9910GatedRouteModule
    >('../daemon-pipeline-definition-route');
    // The client's error class as the route loaded it: an earlier describe
    // resets the module registry.
    const { CanopyClientError: RouteClientError } = jest.requireActual<
      typeof AgentDefsCoreClient
    >('@canopy/core-client');
    // A client that loses its connection aborts its signal with its raw
    // close reason; its own instruction would answer that reason keyed
    // (`forDefinition`, packages/core-client/src/client.ts), so a keyed
    // write resends under its key on the next session.
    const lost = new AbortController();
    lost.abort(
      new RouteClientError({
        kind: 'unavailable',
        message: 'The connection closed.',
        retry: { kind: 'same_request' },
      }),
    );
    const live = new AbortController();
    const instruction = jest.fn<
      Promise<unknown>,
      [string, unknown, { readonly metadata?: { idempotencyKey?: string } }?]
    >(() => Promise.resolve({ definition: { definitionId: 'created' } }));
    let sessions = 0;
    const connect = jest.fn(() => {
      sessions += 1;
      return Promise.resolve({
        query: jest.fn(),
        instruction,
        serves: (): boolean => true,
        revision: (): number => 2,
        signal: sessions === 1 ? lost.signal : live.signal,
      } as unknown as C9910GatedRouteModule.DaemonDefinitionConnection);
    });
    const route = createGatedDaemonPipelineDefinitionRoute({
      clientInstanceId: CLIENT,
      importClientInstanceId: 'owner',
      connect,
      import: jest.fn(),
    });
    await expect(
      adapterOver(route).instructions['core.pipeline.definition.upsert'](
        upsertParams,
        contextFor('desktop'),
      ),
    ).resolves.toMatchObject({ definition: { definitionId: 'created' } });
    // The closed session forwarded nothing; the next one sent it once, keyed.
    expect(connect).toHaveBeenCalledTimes(2);
    expect(instruction).toHaveBeenCalledTimes(1);
    expect(
      typeof instruction.mock.calls[0]?.[2]?.metadata?.idempotencyKey,
    ).toBe('string');
  });

  it('CAN-9910 R3 lets a taken-over daemon idle out before subscribing to its replacement', async () => {
    const mocks = [
      '../electron-daemon-access',
      '../electron-daemon-connection',
      '../electron-daemon-health',
      '../../pipelines/daemon-definition-owner-requests',
      '../../pipelines/daemon-pipeline-owner',
      '@canopy/core-runtime/node/agent/hosting',
    ];
    try {
      await jest.isolateModulesAsync(async () => {
        const events: string[] = [];
        let old = true;
        const identity = { runtimeId: 'core', daemonEpoch: 'old' };
        const record = (event: string): Promise<void> => {
          events.push(event);
          return Promise.resolve();
        };
        const ownerClose = jest.fn(() => record('owner released'));
        const instruction = jest.fn(() => record('sent'));
        const wait = jest.fn(() => {
          events.push('waiting');
          if (!ownerClose.mock.calls.length)
            return Promise.reject(new Error('Owner lease still renewing'));
          old = false;
          return Promise.resolve();
        });
        const get = jest.fn(() =>
          Promise.resolve({
            client: {
              identity: old ? identity : { ...identity, daemonEpoch: 'new' },
              query: jest.fn(),
              instruction,
              manifest: {
                has: (): boolean => !old,
                schemaRevisions: new Map(),
              },
            },
            close: (): Promise<void> => record('definitions released'),
          }),
        );
        const host = { authorityId: 'local-desktop' };
        jest.doMock('../electron-daemon-access', () => ({
          getElectronDaemonHost: jest.fn().mockResolvedValue(host),
          getElectronDaemonFilesContext: jest.fn().mockResolvedValue(host),
          getElectronDaemonConnections: jest.fn().mockReturnValue({ get }),
          readPublishedElectronDaemon: jest
            .fn()
            .mockResolvedValue({ pid: 123 }),
          waitForElectronDaemonRelease: wait,
        }));
        jest.doMock('../electron-daemon-health', () => ({
          getElectronDaemonHealth: jest.fn().mockReturnValue({}),
        }));
        jest.doMock('@canopy/core-runtime/node/agent/hosting', () => ({
          isAgentDaemonHostingRequired: (): boolean => false,
        }));
        jest.doMock('../electron-daemon-connection', () => ({
          createElectronDaemonConnectionService: jest.fn().mockReturnValue({
            get: jest.fn().mockResolvedValue({
              signal: new AbortController().signal,
              client: { identity },
              close: ownerClose,
            }),
          }),
        }));
        jest.doMock('../../pipelines/daemon-definition-owner-requests', () => ({
          registerDaemonDefinitionOwnerRequests: jest.fn(),
        }));
        jest.doMock('../../pipelines/daemon-pipeline-owner', () => ({
          ensureDaemonPipelineOwnerSettlement: (): Promise<void> =>
            record(old ? 'stale subscription' : 'subscribed'),
        }));
        const owner = await import('../electron-daemon-owner');
        await owner.getDaemonOwnerSession();
        const { getDesktopPipelineDefinitionRoute } =
          await import('../daemon-pipeline-definition-route');
        const route = getDesktopPipelineDefinitionRoute();
        await route?.delete({
          definitionId: 'test',
          expectedRevision: null,
          _meta: upsertParams._meta,
        });
        expect(events).toEqual([
          'definitions released',
          'owner released',
          'waiting',
          'subscribed',
          'sent',
        ]);
      });
    } finally {
      for (const name of mocks) jest.dontMock(name);
    }
  });

  it('CAN-9910 R5 carries the deadline and cancels an interface delivery', async () => {
    const controller = new AbortController();
    const deadlineAt = new Date(Date.now() + 5000).toISOString();
    const context = {
      ...contextFor('desktop'),
      signal: controller.signal,
      metadata: { idempotencyKey: 'runtime-write', deadlineAt },
    };
    const upsert = jest.fn<
      ReturnType<WriteRoute['upsert']>,
      Parameters<WriteRoute['upsert']>
    >(() => {
      controller.abort();
      return Promise.reject(new Error('Cancelled during delivery'));
    });
    const adapter = adapterOver({
      clientInstanceId: CLIENT,
      serves: () => true,
      upsert,
    } as unknown as WriteRoute);
    await Promise.resolve(
      adapter.instructions['core.pipeline.definition.upsert'](
        upsertParams,
        context,
      ),
    ).catch(() => undefined);
    expect(upsert.mock.calls[0]?.[1]?.metadata?.deadlineAt).toBe(deadlineAt);
    expect(upsert.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await expect(
      Promise.resolve().then(() =>
        adapter.instructions['core.pipeline.definition.upsert'](
          upsertParams,
          context,
        ),
      ),
    ).rejects.toBeDefined();
    expect(upsert).toHaveBeenCalledTimes(1);
  });

  it('CAN-9910 R3 releases a concurrent probe cancelled during connection setup, so the first caller still hands off', async () => {
    const { createGatedDaemonPipelineDefinitionRoute } = jest.requireActual<
      typeof C9910GatedRouteModule
    >('../daemon-pipeline-definition-route');
    // Sessions still open on the old daemon: it idles out only once none is.
    const held = new Set<number>();
    let retired = false;
    let opened = 0;
    const cancel = new AbortController();
    let reachedWait: () => void = () => undefined;
    const waiting = new Promise<void>((resolve) => {
      reachedWait = resolve;
    });
    let probeSettled: () => void = () => undefined;
    const settled = new Promise<void>((resolve) => {
      probeSettled = resolve;
    });
    const route = createGatedDaemonPipelineDefinitionRoute({
      clientInstanceId: CLIENT,
      importClientInstanceId: 'owner',
      connect: () => {
        opened += 1;
        const id = opened;
        const old = !retired;
        if (old) held.add(id);
        // The second caller is cancelled while its session opens.
        if (id === 2) cancel.abort(new Error('Second caller cancelled'));
        return Promise.resolve({
          query: jest.fn(() =>
            Promise.resolve({ items: [] }),
          ) as unknown as C9910GatedRouteModule.DaemonDefinitionConnection['query'],
          instruction: jest.fn(),
          serves: (): boolean => !old,
          revision: (): number => 2,
          release: (): Promise<void> => {
            held.delete(id);
            return Promise.resolve();
          },
          waitForRelease: async (): Promise<void> => {
            reachedWait();
            await settled;
            if (held.size > 0)
              throw new Error('A definitions lease still holds the daemon');
            retired = true;
          },
        });
      },
      import: jest.fn(),
      waitMs: 60_000,
      pollMs: 1,
    });
    const first = route.list({});
    await waiting;
    await expect(
      route.upsert(upsertParams, {
        signal: cancel.signal,
        metadata: upsertParams._meta,
      }),
    ).rejects.toThrow('Second caller cancelled');
    probeSettled();
    await expect(first).resolves.toEqual({ items: [] });
    expect(held.size).toBe(0);
    expect(opened).toBe(3);
  });

  it('CAN-9910 R3 waits through the idle grace without taking another lease and still sends', async () => {
    jest.useFakeTimers();
    try {
      const { createGatedDaemonPipelineDefinitionRoute } = jest.requireActual<
        typeof C9910GatedRouteModule
      >('../daemon-pipeline-definition-route');
      let ready = false;
      const instruction = jest
        .fn()
        .mockResolvedValue({ definition: { definitionId: 'created' } });
      const connect = jest.fn(() =>
        Promise.resolve({
          serves: (): boolean => ready,
          revision: (): number => 2,
          query: jest.fn(),
          instruction,
          release: (): Promise<void> => Promise.resolve(),
          waitForRelease: async (): Promise<void> => {
            await new Promise((resolve) => setTimeout(resolve, 31000));
            ready = true;
          },
        }),
      );
      const route = createGatedDaemonPipelineDefinitionRoute({
        clientInstanceId: CLIENT,
        importClientInstanceId: 'owner',
        connect,
        import: jest.fn(),
      });
      const result = Promise.resolve(
        adapterOver(route).instructions['core.pipeline.definition.upsert'](
          upsertParams,
          contextFor('desktop'),
        ),
      );
      void result.catch(() => undefined);
      await jest.advanceTimersByTimeAsync(32000);
      expect(connect).toHaveBeenCalledTimes(2);
      await expect(result).resolves.toMatchObject({
        definition: { definitionId: 'created' },
      });
      expect(instruction).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it("sends an interface's write on main's write route, registered so the owner answers its marked effect", async () => {
    let registered: boolean | undefined;
    const upsert = jest.fn(() => {
      registered = isOwnerlessDefinitionWrite(
        pipelineDefinitionOwnerKey(CLIENT, 'runtime-write'),
      );
      return Promise.resolve({
        definition: { definitionId: 'created', revision: 1 },
      });
    });
    const writeRoute = {
      clientInstanceId: CLIENT,
      serves: (): boolean => true,
      upsert,
    } as unknown as WriteRoute;
    await expect(
      adapterOver(writeRoute).instructions['core.pipeline.definition.upsert'](
        upsertParams,
        contextFor('desktop'),
      ),
    ).resolves.toMatchObject({ definition: { definitionId: 'created' } });
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(registered).toBe(true);
    // Released once answered.
    expect(
      isOwnerlessDefinitionWrite(
        pipelineDefinitionOwnerKey(CLIENT, 'runtime-write'),
      ),
    ).toBe(false);
  });

  it("refuses an agent's write, typed, and sends nothing, since only its workflow tools record its authorship", async () => {
    const upsert = jest.fn();
    const writeRoute = {
      clientInstanceId: CLIENT,
      serves: (): boolean => true,
      upsert,
    } as unknown as WriteRoute;
    await expect(
      adapterOver(writeRoute).instructions['core.pipeline.definition.upsert'](
        upsertParams,
        contextFor('mcp'),
      ),
    ).rejects.toMatchObject({
      payload: { code: 'core.pipeline.sourceUnavailable' },
    });
    expect(upsert).not.toHaveBeenCalled();
  });

  it("keys a routed write's receipt as the daemon does: a save by main's leased session, an import by the owner session", () => {
    const protocol = jest.requireActual<typeof C9910ProtocolModule>(
      '@canopy/protocol/canopy-core',
    );
    try {
      setDefaultPipelineDefinitionRouteProvider(
        () =>
          ({
            clientInstanceId: DESKTOP_PIPELINE_DEFINITIONS_CLIENT_INSTANCE_ID,
            importClientInstanceId: 'electron-main:pipeline-owner',
            serves: (): boolean => true,
          }) as unknown as WriteRoute,
      );
      // The daemon names a leased connection's principal itself.
      expect(protocol.CANOPY_DAEMON_LEASED_PRINCIPAL_ID).toBe('local-user');
      expect(desktopDefinitionReplayKey('upsert', 'draft-key')).toBe(
        pipelineDefinitionReplayKey(
          {
            principalId: protocol.CANOPY_DAEMON_LEASED_PRINCIPAL_ID,
            clientInstanceId: DESKTOP_PIPELINE_DEFINITIONS_CLIENT_INSTANCE_ID,
          },
          'draft-key',
        ),
      );
      expect(desktopDefinitionReplayKey('import', 'draft-key')).toBe(
        pipelineDefinitionReplayKey(
          {
            principalId: protocol.CANOPY_DAEMON_OWNER_PRINCIPAL_ID,
            clientInstanceId: 'electron-main:pipeline-owner',
          },
          'draft-key',
        ),
      );
    } finally {
      setDefaultPipelineDefinitionRouteProvider(null);
    }
  });

  it("leases main's definitions session under one lifetime for reads and writes, so a read never closes a save's session", async () => {
    const owners: AbortSignal[] = [];
    const mocks = [
      '../electron-daemon-access',
      '../../pipelines/daemon-definition-owner-requests',
    ];
    try {
      await jest.isolateModulesAsync(async () => {
        const client = {
          query: jest.fn(() => Promise.resolve({ items: [] })),
          instruction: jest.fn(),
          manifest: { has: (): boolean => true, schemaRevisions: new Map() },
        };
        jest.doMock('../electron-daemon-access', () => ({
          getElectronDaemonConnections: (): {
            get: (
              caller: unknown,
              owner: AbortSignal,
            ) => Promise<{ client: typeof client }>;
          } => ({
            get: (
              _caller: unknown,
              owner: AbortSignal,
            ): Promise<{ client: typeof client }> => {
              owners.push(owner);
              return Promise.resolve({ client });
            },
          }),
          getElectronDaemonFilesContext: (): Promise<{ authorityId: string }> =>
            Promise.resolve({ authorityId: 'local-desktop' }),
        }));
        jest.doMock('../../pipelines/daemon-definition-owner-requests', () => ({
          registerDaemonDefinitionOwnerRequests: jest.fn(),
        }));
        const route = await import('../daemon-pipeline-definition-route');
        await route.getDesktopPipelineDefinitionRoute()?.list({});
        await route.createDesktopDaemonPipelineDefinitionRoute().list({});
      });
    } finally {
      // These stand-ins outlive the isolated registry; later blocks load the
      // real modules.
      for (const name of mocks) jest.dontMock(name);
    }
    expect(owners).toHaveLength(2);
    expect(owners[0]).toBe(owners[1]);
  });

  it("clears a deleted share's local link on a retry that finds the share already gone", async () => {
    const cloud = jest.requireActual<typeof C9910CloudClientModule>(
      '../../canopy-cloud/client',
    );
    const { deleteSharedPipelineIfPresent } = jest.requireActual<
      typeof C9910ServerClientModule
    >('../../pipelines/canopy-server-client');
    const failing =
      (status: number, message = `HTTP ${status}`) =>
      (): Promise<void> =>
        Promise.reject(
          new cloud.CanopyCloudClientError('http-error', message, status),
        );
    await expect(
      deleteSharedPipelineIfPresent('share-1', () => Promise.resolve()),
    ).resolves.toBe('deleted');
    // An earlier attempt deleted it in the cloud: the link is still cleared.
    await expect(
      deleteSharedPipelineIfPresent(
        'share-1',
        failing(404, 'Workflow not found'),
      ),
    ).resolves.toBe('gone');
    // A 404 from anything but the workflow service, such as a route the
    // gateway doesn't know, keeps the link.
    await expect(
      deleteSharedPipelineIfPresent('share-1', failing(404, 'Not Found')),
    ).rejects.toThrow('Not Found');
    // Any other failure stops the delete before the link is touched.
    await expect(
      deleteSharedPipelineIfPresent('share-1', failing(500)),
    ).rejects.toThrow('HTTP 500');
  });
});

describe('a routed definition write waits for the owner subscription (CAN-9910)', () => {
  const { createGatedDaemonPipelineDefinitionRoute } = jest.requireActual<
    typeof C9910GatedRouteModule
  >('../daemon-pipeline-definition-route');
  type GatedConnection = C9910GatedRouteModule.DaemonDefinitionConnection;

  it('sends nothing while the owner subscription cannot open, and sends once a retry opens it', async () => {
    const instruction = jest.fn(() => Promise.resolve({ committed: true }));
    const ownerReady = jest
      .fn<Promise<void>, []>()
      .mockRejectedValueOnce(new Error('The daemon is still starting.'))
      .mockResolvedValue(undefined);
    const route = createGatedDaemonPipelineDefinitionRoute({
      clientInstanceId: 'owner-ready-golden',
      importClientInstanceId: 'owner-ready-golden-owner',
      connect: () =>
        Promise.resolve({
          query: jest.fn(),
          instruction: instruction as unknown as GatedConnection['instruction'],
          serves: (): boolean => true,
          revision: (): number => 3,
        }),
      import: () => Promise.reject(new Error('No import in this golden.')),
      ownerReady,
    });
    const params = {} as Parameters<typeof route.setEnabled>[0];
    await expect(route.setEnabled(params)).rejects.toMatchObject({
      payload: {
        code: 'core.pipeline.targetUnavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    expect(instruction).not.toHaveBeenCalled();
    await expect(route.setEnabled(params)).resolves.toEqual({
      committed: true,
    });
    expect(ownerReady).toHaveBeenCalledTimes(2);
    expect(instruction).toHaveBeenCalledTimes(1);
  });

  it("releases an older daemon's session before each reprobe, so its lease neither keeps it alive nor hides the daemon that replaces it", async () => {
    const releases: number[] = [];
    let probes = 0;
    const route = createGatedDaemonPipelineDefinitionRoute({
      clientInstanceId: 'release-golden',
      importClientInstanceId: 'release-golden-owner',
      connect: () => {
        probes += 1;
        const probe = probes;
        const serving = probe > 2;
        return Promise.resolve({
          query: jest.fn(() =>
            Promise.resolve({ items: [] }),
          ) as unknown as GatedConnection['query'],
          instruction: jest.fn(),
          serves: (): boolean => serving,
          revision: (): number => 1,
          release: (): Promise<void> => {
            releases.push(probe);
            return Promise.resolve();
          },
        });
      },
      import: () => Promise.reject(new Error('No import in this golden.')),
      waitMs: 1_000,
      pollMs: 1,
    });
    await expect(route.list({})).resolves.toEqual({ items: [] });
    // Each session that served nothing was released; the serving one kept.
    expect(releases).toEqual([1, 2]);
    expect(probes).toBe(3);
  });
});

import type * as T05Route from '../../lib/daemon-catalog-selection-route';

// CAN-9911 T05: Electron main's route for core.catalog.snapshot.get,
// .selection.get and .selection.update (served only by core-daemon), and its
// answer to the daemon's interim owner.catalog.mainFacts request. Each failure
// is unavailable; nothing runs in process.
describe('catalog snapshot and selection route and main facts (CAN-9911 T05)', () => {
  const UNAVAILABLE = { payload: { kind: 'unavailable' } };
  type T05Session = {
    signal: AbortSignal;
    query: jest.Mock;
    instruction: jest.Mock;
  };
  const caller = (principalId: string): CanopyCallerDescriptor => ({
    principalId,
    clientInstanceId: `client-${principalId}`,
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: ['core.catalog.read', 'core.catalog.write'],
  });
  const context = (
    principalId = 'local-desktop-user',
  ): { caller: CanopyCallerDescriptor } => ({ caller: caller(principalId) });

  const T05_PREIMAGE = 'ab'.repeat(32);

  async function routeWith(options: {
    filesContext?: () => Promise<{
      authorityId: string;
      canonicalDataRoot: string;
    }>;
    sameDataRoot?: boolean;
    session?: T05Session;
  }): Promise<{
    route: typeof T05Route;
    health: { noteFallback: jest.Mock; setConsumerEnabled: jest.Mock };
    dirty: jest.SpyInstance;
    mark: jest.SpyInstance;
    inlineReconcile: jest.SpyInstance;
    prepare: jest.SpyInstance;
    /** The save's effects on main, in order, and `answered` once it settles. */
    effects: string[];
    answer: (save: unknown) => Promise<unknown>;
    ownerHandler: () => unknown;
    connectionsGet: jest.Mock;
  }> {
    const access = await import('../electron-daemon-access');
    const healthModule = await import('../electron-daemon-health');
    const owner = await import('../../pipelines/daemon-pipeline-owner');
    const paths = await import('../../lib/paths');
    const curated = await import('../../lib/daemon-mcp-curated-route');
    const cache = await import('../w5-read-cache-server');
    const defaults = await import('../../lib/workspace-plugin-defaults');
    const persistence = await import('../../lib/workspace-persistence');
    const structure = await import('../../services/desktop-structure-signal');
    const layerCache =
      await import('../../plugins/project-plugin-defaults-cache');
    const route = await import('../../lib/daemon-catalog-selection-route');
    const health = {
      isLatched: (): boolean => false,
      noteFallback: jest.fn(),
      setConsumerEnabled: jest.fn(),
    };
    let handler: unknown;
    const connectionsGet = jest.fn(() =>
      Promise.resolve({
        client:
          options.session ??
          ({
            signal: new AbortController().signal,
            query: jest.fn(),
            instruction: jest.fn(),
          } satisfies T05Session),
      }),
    );
    jest.spyOn(curated, 'daemonHostPlatform').mockReturnValue('linux');
    jest
      .spyOn(healthModule, 'getElectronDaemonHealth')
      .mockReturnValue(
        health as unknown as ReturnType<
          typeof healthModule.getElectronDaemonHealth
        >,
      );
    const filesContext =
      options.filesContext ??
      ((): Promise<{ authorityId: string; canonicalDataRoot: string }> =>
        Promise.resolve({
          authorityId: 'local-desktop',
          canonicalDataRoot: '/data',
        }));
    jest
      .spyOn(access, 'getElectronDaemonFilesContext')
      .mockImplementation(filesContext);
    jest.spyOn(access, 'getElectronDaemonConnections').mockReturnValue({
      get: connectionsGet,
    } as unknown as ReturnType<typeof access.getElectronDaemonConnections>);
    jest
      .spyOn(owner, 'ensureDaemonPipelineOwnerSettlement')
      .mockResolvedValue(undefined);
    jest
      .spyOn(owner, 'setDaemonPipelineOwnerScopeHandler')
      .mockImplementation((_scope, registered) => {
        handler = registered;
      });
    jest
      .spyOn(paths, 'isSameDataRoot')
      .mockResolvedValue(options.sameDataRoot ?? true);
    jest.spyOn(paths, 'getDataDir').mockReturnValue('/data');
    const effects: string[] = [];
    const dirty = jest
      .spyOn(cache, 'markDesktopW5ReadCacheDirty')
      .mockImplementation(() => {
        effects.push('dirty');
      });
    // Calls through: the real mark owes a reconcile but must not start one.
    const markLayer = defaults.markDaemonPluginDefaultsUnsettled;
    const mark = jest
      .spyOn(defaults, 'markDaemonPluginDefaultsUnsettled')
      .mockImplementation((workspaceId, layerMayHaveChanged) => {
        effects.push('unsettled');
        markLayer(workspaceId, layerMayHaveChanged);
      });
    jest
      .spyOn(structure, 'scheduleDesktopStructureChanged')
      .mockImplementation(() => {
        effects.push('structure');
      });
    // CAN-10572: no reconcile, inline or background, runs for the route; the
    // daemon's commit event or the first chat read settles the layer.
    const inlineReconcile = jest.spyOn(
      layerCache,
      'reconcileProjectPluginDefaults',
    );
    const prepare = jest
      .spyOn(persistence, 'prepareDaemonPluginDefaultsSave')
      .mockResolvedValue(T05_PREIMAGE);
    const answer = (save: unknown): Promise<unknown> =>
      Promise.resolve(save).finally(() => effects.push('answered'));
    return {
      route,
      health,
      dirty,
      mark,
      inlineReconcile,
      prepare,
      effects,
      answer,
      ownerHandler: () => handler,
      connectionsGet,
    };
  }

  // Fresh modules per case, since main registers its owner answer once per
  // process. Each case runs in an isolated registry dropped after it:
  // replacing the file's main registry instead keeps a second copy of the
  // main-process graph alive for the rest of the file (CI Jest OOM).
  const it = (name: string, run: () => Promise<void>): void => {
    test(name, () => jest.isolateModulesAsync(run));
  };
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('answers unavailable, with the fallback noted, when the daemon host cannot be reached', async () => {
    const { route, health, connectionsGet } = await routeWith({
      filesContext: () => Promise.reject(new Error('no daemon host')),
    });
    await expect(
      route.daemonCatalogSnapshot(
        { scope: {}, kinds: [], includeUnavailable: true },
        context() as never,
      ),
    ).rejects.toMatchObject(UNAVAILABLE);
    expect(health.noteFallback).toHaveBeenCalledWith(
      'catalog_plugin_reads',
      'host_unavailable',
    );
    expect(connectionsGet).not.toHaveBeenCalled();
  });

  it('answers unavailable without opening a session for another data root', async () => {
    const { route, connectionsGet } = await routeWith({ sameDataRoot: false });
    await expect(
      route.daemonCatalogSelectionGet({ scope: {} }, context() as never),
    ).rejects.toMatchObject(UNAVAILABLE);
    expect(connectionsGet).not.toHaveBeenCalled();
  });

  it("requests the peer marker and passes the daemon's own refusal through", async () => {
    const session: T05Session = {
      signal: new AbortController().signal,
      query: jest.fn(() =>
        Promise.reject(
          new CanopyClientError({
            kind: 'not_found',
            code: 'core.catalog.selection.notFound',
            message: 'The selection was not found.',
            retry: { kind: 'never' },
          }),
        ),
      ),
      instruction: jest.fn(),
    };
    const { route, connectionsGet } = await routeWith({ session });
    await expect(
      route.daemonCatalogSelectionGet(
        { scope: { workspaceId: 'ws-1' } },
        context() as never,
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'not_found', code: 'core.catalog.selection.notFound' },
    });
    const [sessionCaller] = connectionsGet.mock.calls[0] as [
      CanopyCallerDescriptor,
    ];
    expect(sessionCaller.grants).toEqual(
      expect.arrayContaining([
        'core.catalog.read',
        'core.catalog.write',
        'core.catalog.selection.peer',
        'core.workspace.plugins.write',
      ]),
    );
  });

  it("scopes a selection change's idempotency key by the original caller's principal", async () => {
    const { route } = await routeWith({});
    const key = 'selection-key-1';
    const a = route.daemonCatalogSelectionKey('principal-a', key);
    const b = route.daemonCatalogSelectionKey('principal-b', key);
    expect(a).not.toBe(b);
    expect(a).toBe(route.daemonCatalogSelectionKey('principal-a', key));
    expect(a).toMatch(/^p:[0-9a-f]{16}:selection-key-1$/);
    // A key that would pass 512 characters is hashed, still per principal.
    const long = 'k'.repeat(512);
    const hashed = route.daemonCatalogSelectionKey('principal-a', long);
    expect(hashed).toMatch(/^p:[0-9a-f]{16}:sha256:[0-9a-f]{64}$/);
    expect(hashed.length).toBeLessThanOrEqual(512);
    expect(hashed).not.toBe(
      route.daemonCatalogSelectionKey('principal-b', long),
    );
  });

  it('sends a workspace selection change under the scoped key, then marks the manifest dirty and the plugin layer unsettled before answering, with no inline reconcile', async () => {
    const session: T05Session = {
      signal: new AbortController().signal,
      query: jest.fn(),
      instruction: jest.fn(() =>
        Promise.resolve({
          revision: 3,
          selectedItemIds: ['plugin:acme/tools'],
          materializationOperation: null,
        }),
      ),
    };
    const { route, dirty, mark, inlineReconcile, prepare, effects, answer } =
      await routeWith({ session });
    const params = {
      scope: { workspaceId: 'ws-1' },
      expectedRevision: 2,
      selectedItemIds: ['plugin:acme/tools'],
      _meta: { idempotencyKey: 'ws-key' },
    };
    await expect(
      answer(
        route.daemonCatalogSelectionUpdate(
          {
            ...params,
            // Host-reserved: a caller's own preimage never reaches the daemon.
            _meta: {
              ...params._meta,
              pluginDefaultsPreimage: 'cd'.repeat(32),
            },
          },
          context('principal-a') as never,
        ),
      ),
    ).resolves.toMatchObject({ revision: 3 });
    // CAN-9912's handshake: main normalizes the legacy chats first, for
    // defaults only the daemon derives, and sends that manifest's preimage.
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenCalledWith('ws-1', null);
    expect(session.instruction).toHaveBeenCalledWith(
      'core.catalog.selection.update',
      {
        ...params,
        _meta: {
          idempotencyKey: route.daemonCatalogSelectionKey(
            'principal-a',
            'ws-key',
          ),
          pluginDefaultsPreimage: T05_PREIMAGE,
        },
      },
    );
    // CAN-10387's one rule for daemon plugin defaults saves: the defaults
    // revision advances, and the commit event settles the layer.
    expect(dirty).toHaveBeenCalledWith([
      { kind: 'manifest', workspaceId: 'ws-1' },
    ]);
    expect(mark).toHaveBeenCalledWith('ws-1', true);
    expect(effects).toEqual(['dirty', 'unsettled', 'structure', 'answered']);
    const { getProjectPluginDefaultsRevision } =
      await import('../../plugins/plugin-defaults-revision');
    expect(getProjectPluginDefaultsRevision('ws-1')).toBe(1);
    expect(inlineReconcile).not.toHaveBeenCalled();
  });

  it('marks after a workspace change the daemon may have applied, advancing the defaults revision, and never after a global or chat one', async () => {
    // The route loads in this case's fresh module registry, so its error
    // class must come from that registry too.
    let ClientError: typeof CanopyClientError = CanopyClientError;
    const session: T05Session = {
      signal: new AbortController().signal,
      query: jest.fn(),
      instruction: jest.fn(() =>
        Promise.reject(
          new ClientError({
            kind: 'unavailable',
            message: 'This change is still being saved.',
            retry: { kind: 'same_idempotency_key' },
          }),
        ),
      ),
    };
    const { route, dirty, mark, inlineReconcile, prepare, effects, answer } =
      await routeWith({ session });
    ({ CanopyClientError: ClientError } = await import('@canopy/core-client'));
    const { getProjectPluginDefaultsRevision } =
      await import('../../plugins/plugin-defaults-revision');
    const uncertain = {
      scope: { workspaceId: 'ws-2' },
      expectedRevision: 1,
      selectedItemIds: [],
      _meta: { idempotencyKey: 'k' },
    };
    const before = getProjectPluginDefaultsRevision('ws-2');
    await expect(
      answer(route.daemonCatalogSelectionUpdate(uncertain, context() as never)),
    ).rejects.toMatchObject(UNAVAILABLE);
    expect(mark).toHaveBeenCalledWith('ws-2', true);
    expect(effects).toEqual(['dirty', 'unsettled', 'structure', 'answered']);
    expect(getProjectPluginDefaultsRevision('ws-2')).toBe(before + 1);
    // A retry of the uncertain key reuses its preimage and never re-prepares.
    prepare.mockResolvedValueOnce('ef'.repeat(32));
    await expect(
      route.daemonCatalogSelectionUpdate(uncertain, context() as never),
    ).rejects.toMatchObject(UNAVAILABLE);
    expect(prepare).toHaveBeenCalledTimes(1);
    const sent = session.instruction.mock.calls.map(
      (call: unknown[]) =>
        (call[1] as { _meta: Record<string, unknown> })._meta,
    );
    expect(sent.map((meta) => meta.pluginDefaultsPreimage)).toEqual([
      T05_PREIMAGE,
      T05_PREIMAGE,
    ]);
    expect(inlineReconcile).not.toHaveBeenCalled();
    prepare.mockClear();
    dirty.mockClear();
    mark.mockClear();
    session.instruction.mockClear();
    effects.length = 0;
    await expect(
      route.daemonCatalogSelectionUpdate(
        {
          scope: {},
          expectedRevision: 1,
          selectedItemIds: [],
          _meta: { idempotencyKey: 'g' },
        },
        context() as never,
      ),
    ).rejects.toMatchObject(UNAVAILABLE);
    // A chat's selection changes through core.chat.update: the daemon
    // refuses the full chat scope, and main marks nothing for it.
    const chatScope = {
      workspaceId: 'ws-2',
      worktreeId: 'wt-1',
      chatId: 'c-1',
    };
    session.instruction.mockImplementationOnce(() =>
      Promise.reject(
        new ClientError({
          kind: 'capability_unavailable',
          message: "A chat's selection changes through core.chat.update.",
          retry: { kind: 'never' },
        }),
      ),
    );
    await expect(
      route.daemonCatalogSelectionUpdate(
        {
          scope: chatScope,
          expectedRevision: 1,
          selectedItemIds: [],
          _meta: { idempotencyKey: 'c' },
        },
        context() as never,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
    expect(session.instruction).toHaveBeenLastCalledWith(
      'core.catalog.selection.update',
      expect.objectContaining({ scope: chatScope }),
    );
    expect(dirty).not.toHaveBeenCalled();
    expect(mark).not.toHaveBeenCalled();
    expect(effects).toEqual([]);
    expect(inlineReconcile).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(getProjectPluginDefaultsRevision('ws-2')).toBe(before + 2);
  });

  it('marks a workspace change refused or never sent unsettled before answering, without advancing the defaults revision', async () => {
    let ClientError: typeof CanopyClientError = CanopyClientError;
    const session: T05Session = {
      signal: new AbortController().signal,
      query: jest.fn(),
      instruction: jest.fn(() =>
        Promise.reject(
          new ClientError({
            kind: 'invalid_argument',
            message: 'The selection names an unknown entry.',
            retry: { kind: 'never' },
          }),
        ),
      ),
    };
    const { route, mark, inlineReconcile, prepare, effects, answer } =
      await routeWith({ session });
    ({ CanopyClientError: ClientError } = await import('@canopy/core-client'));
    const { CanopyOperationError: OperationError } =
      await import('@canopy/core-runtime/runtime/errors');
    const { getProjectPluginDefaultsRevision } =
      await import('../../plugins/plugin-defaults-revision');
    const paths = await import('../../lib/paths');
    const save = (workspaceId: string, key: string): Promise<unknown> =>
      answer(
        route.daemonCatalogSelectionUpdate(
          {
            scope: { workspaceId },
            expectedRevision: 1,
            selectedItemIds: [],
            _meta: { idempotencyKey: key },
          },
          context() as never,
        ),
      );
    const expectMarkedOnly = (workspaceId: string): void => {
      expect(mark.mock.calls).toEqual([[workspaceId, false]]);
      expect(effects).toEqual(['dirty', 'unsettled', 'answered']);
      expect(getProjectPluginDefaultsRevision(workspaceId)).toBe(0);
      mark.mockClear();
      effects.length = 0;
    };
    // The daemon's final refusal decided nothing.
    await expect(save('ws-refused', 'r')).rejects.toMatchObject({
      payload: { kind: 'invalid_argument' },
    });
    expectMarkedOnly('ws-refused');
    // Preparation refused a workspace with no manifest: nothing was sent.
    prepare.mockRejectedValueOnce(
      new OperationError({
        kind: 'not_found',
        message: 'The workspace was not found.',
        retry: { kind: 'never' },
      }),
    );
    await expect(save('ws-absent', 'a')).rejects.toMatchObject({
      payload: { kind: 'not_found' },
    });
    expectMarkedOnly('ws-absent');
    // Preparation failed: unavailable, still never sent.
    prepare.mockRejectedValueOnce(new Error('manifest unreadable'));
    await expect(save('ws-unprepared', 'u')).rejects.toMatchObject(UNAVAILABLE);
    expectMarkedOnly('ws-unprepared');
    // Another data root: no session was opened.
    jest.spyOn(paths, 'isSameDataRoot').mockResolvedValueOnce(false);
    await expect(save('ws-elsewhere', 'e')).rejects.toMatchObject(UNAVAILABLE);
    expectMarkedOnly('ws-elsewhere');
    expect(session.instruction).toHaveBeenCalledTimes(1);
    expect(inlineReconcile).not.toHaveBeenCalled();
  });

  it('marks a workspace change the session stopped before forwarding unsettled only, and keeps the save answer when a mark throws', async () => {
    let ClientError: typeof CanopyClientError = CanopyClientError;
    const session: T05Session = {
      signal: new AbortController().signal,
      query: jest.fn(),
      instruction: jest.fn(),
    };
    const { route, dirty, mark, effects, answer } = await routeWith({
      session,
    });
    ({ CanopyClientError: ClientError } = await import('@canopy/core-client'));
    const connection = await import('../electron-daemon-connection');
    const logging = await import('../../lib/main-process-logging');
    const { getProjectPluginDefaultsRevision } =
      await import('../../plugins/plugin-defaults-revision');
    // The proxy's tag is private: this registry's predicate recognizes these.
    const preForward = new Set<unknown>();
    jest
      .spyOn(connection, 'isElectronDaemonPreForwardRefusal')
      .mockImplementation((error) => preForward.has(error));
    const warn = jest
      .spyOn(logging, 'logMainProcessWarn')
      .mockImplementation(() => undefined);
    const save = (workspaceId: string, key: string): Promise<unknown> =>
      answer(
        route.daemonCatalogSelectionUpdate(
          {
            scope: { workspaceId },
            expectedRevision: 1,
            selectedItemIds: [],
            _meta: { idempotencyKey: key },
          },
          context() as never,
        ),
      );
    // An error that would read as uncertain, except the daemon never got it.
    const stopped = new ClientError({
      kind: 'unavailable',
      message: 'Desktop daemon is not accepting this call now.',
      retry: { kind: 'same_request' },
    });
    preForward.add(stopped);
    session.instruction.mockRejectedValueOnce(stopped);
    await expect(save('ws-stopped', 's')).rejects.toMatchObject(UNAVAILABLE);
    expect(mark.mock.calls).toEqual([['ws-stopped', false]]);
    expect(effects).toEqual(['dirty', 'unsettled', 'answered']);
    expect(getProjectPluginDefaultsRevision('ws-stopped')).toBe(0);
    mark.mockClear();
    effects.length = 0;

    // A mark that throws never replaces the save's own answer or error.
    const throwOnce = (): void => {
      dirty.mockImplementationOnce(() => {
        throw new TypeError('Invalid workspace id');
      });
    };
    throwOnce();
    session.instruction.mockResolvedValueOnce({
      revision: 2,
      selectedItemIds: [],
      materializationOperation: null,
    });
    await expect(save('ws-written', 'w')).resolves.toMatchObject({
      revision: 2,
    });
    throwOnce();
    session.instruction.mockRejectedValueOnce(
      new ClientError({
        kind: 'unavailable',
        message: 'This change is still being saved.',
        retry: { kind: 'same_idempotency_key' },
      }),
    );
    await expect(save('ws-uncertain', 'u')).rejects.toMatchObject(UNAVAILABLE);
    throwOnce();
    session.instruction.mockRejectedValueOnce(
      new ClientError({
        kind: 'invalid_argument',
        message: 'The selection names an unknown entry.',
        retry: { kind: 'never' },
      }),
    );
    await expect(save('ws-refused', 'r')).rejects.toMatchObject({
      payload: { kind: 'invalid_argument' },
    });
    expect(
      warn.mock.calls.filter(
        ([message]) => message === 'Catalog selection mark failed',
      ),
    ).toEqual(
      Array(3).fill(['Catalog selection mark failed', { reason: 'TypeError' }]),
    );
  });

  it('releases the preimage of a change the daemon refused before writing, through its real keyed error normalization, so fresh changes resume once it recovers', async () => {
    let catalogUp = false;
    let writeLost = false;
    const session: T05Session = {
      signal: new AbortController().signal,
      query: jest.fn(),
      // Set below, once this case's fresh registry is loaded.
      instruction: jest.fn(),
    };
    const { route, prepare, mark } = await routeWith({ session });
    const { getProjectPluginDefaultsRevision } =
      await import('../../plugins/plugin-defaults-revision');
    const { CanopyClientError: ClientError } =
      await import('@canopy/core-client');
    const {
      translateCanopyHandlerError,
      CanopyOperationError: OperationError,
    } = await import('@canopy/core-runtime');
    const { createCoreCatalogHandlers } =
      await import('@canopy/core-runtime/node/catalog');
    const { CORE_CATALOG_INSTRUCTION_DEFINITIONS, emptyCatalogSelectionRefs } =
      await import('@canopy/protocol/canopy-core');
    const read = (revision: number): Record<string, unknown> => ({
      revision,
      selections: emptyCatalogSelectionRefs(),
      tombstones: emptyCatalogSelectionRefs(),
    });
    const written: unknown[] = [];
    // The daemon's own selection handler over a host whose catalog read
    // fails until it recovers; its W5 write only records the preimage.
    const { instructions } = createCoreCatalogHandlers({
      host: {
        readSelection: () => Promise.resolve(read(3)),
        snapshot: () =>
          catalogUp
            ? Promise.resolve({
                entries: [],
                refs: emptyCatalogSelectionRefs(),
              })
            : Promise.reject(new Error('catalog read failed')),
        replaceWorkspaceSelection: (request: {
          pluginDefaultsPreimage?: string;
        }) => {
          written.push(request.pluginDefaultsPreimage);
          // A lost W5 connection after the write began: outcome unknown.
          return writeLost
            ? Promise.reject(
                new OperationError({
                  kind: 'unavailable',
                  message: 'The connection was lost.',
                  retry: { kind: 'same_request' },
                }),
              )
            : Promise.resolve(read(4));
        },
      } as never,
      runs: {} as never,
    });
    const definition =
      CORE_CATALOG_INSTRUCTION_DEFINITIONS['core.catalog.selection.update'];
    // What the wire delivers: the dispatcher's keyed normalization of the
    // handler's error, decoded by the client.
    session.instruction.mockImplementation(
      async (
        _operation: string,
        params: { _meta: { idempotencyKey: string } },
      ): Promise<unknown> => {
        try {
          return await instructions['core.catalog.selection.update'](
            params as never,
            {
              requestId: 'request',
              caller: caller('local-desktop'),
              metadata: { idempotencyKey: params._meta.idempotencyKey },
              signal: new AbortController().signal,
            },
          );
        } catch (error) {
          throw new ClientError(
            translateCanopyHandlerError(definition, error).payload,
          );
        }
      },
    );
    const change = (key: string): Record<string, unknown> => ({
      scope: { workspaceId: 'ws-3' },
      expectedRevision: 3,
      selectedItemIds: [],
      _meta: { idempotencyKey: key },
    });
    const update = async (key: string): Promise<unknown> =>
      route.daemonCatalogSelectionUpdate(
        change(key) as never,
        context() as never,
      );
    // More abandoned refusals than main keeps preimages for, each arriving
    // as the keyed `same_idempotency_key` the dispatcher answers.
    for (let index = 0; index < 129; index += 1)
      await expect(update(`refused-${index}`)).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
        },
      });
    expect(prepare).toHaveBeenCalledTimes(129);
    expect(written).toEqual([]);
    // Each refusal owes a reconcile but never advances the defaults revision.
    expect(mark).toHaveBeenCalledTimes(129);
    expect(mark).not.toHaveBeenCalledWith('ws-3', true);
    expect(getProjectPluginDefaultsRevision('ws-3')).toBe(0);
    catalogUp = true;
    const fresh = 'cd'.repeat(32);
    prepare.mockResolvedValue(fresh);
    // A new change after recovery reaches the daemon with a fresh preimage.
    await expect(update('after-recovery')).resolves.toMatchObject({
      revision: 4,
    });
    // A refused key resent after recovery prepares again, never the old one.
    await expect(update('refused-0')).resolves.toMatchObject({ revision: 4 });
    expect(prepare).toHaveBeenCalledTimes(131);
    expect(written).toEqual([fresh, fresh]);
    expect(getProjectPluginDefaultsRevision('ws-3')).toBe(2);
    // An uncertain outcome keeps its preimage, even when a same-key retry is
    // then refused before writing: the first send may have written.
    const uncertain = 'ef'.repeat(32);
    prepare.mockResolvedValue(uncertain);
    writeLost = true;
    await expect(update('uncertain')).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } },
    });
    catalogUp = false;
    await expect(update('uncertain')).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } },
    });
    catalogUp = true;
    writeLost = false;
    prepare.mockResolvedValue('01'.repeat(32));
    await expect(update('uncertain')).resolves.toMatchObject({ revision: 4 });
    expect(prepare).toHaveBeenCalledTimes(132);
    expect(written.slice(2)).toEqual([uncertain, uncertain]);
  });

  it("keeps an uncertain write's preimage when a later send of its key is refused for good before writing", async () => {
    let known = true;
    let writeLost = true;
    const session: T05Session = {
      signal: new AbortController().signal,
      query: jest.fn(),
      instruction: jest.fn(),
    };
    const { route, prepare } = await routeWith({ session });
    const { CanopyClientError: ClientError } =
      await import('@canopy/core-client');
    const {
      translateCanopyHandlerError,
      CanopyOperationError: OperationError,
    } = await import('@canopy/core-runtime');
    const { createCoreCatalogHandlers } =
      await import('@canopy/core-runtime/node/catalog');
    const { CORE_CATALOG_INSTRUCTION_DEFINITIONS, emptyCatalogSelectionRefs } =
      await import('@canopy/protocol/canopy-core');
    const read = (revision: number): Record<string, unknown> => ({
      revision,
      selections: emptyCatalogSelectionRefs(),
      tombstones: emptyCatalogSelectionRefs(),
    });
    const written: unknown[] = [];
    // The daemon's own handler: while the Collection is unknown, its id
    // check refuses with `invalid_argument`, retry `never`, before W5.
    const { instructions } = createCoreCatalogHandlers({
      host: {
        readSelection: () => Promise.resolve(read(3)),
        snapshot: () =>
          Promise.resolve({
            entries: [],
            refs: {
              ...emptyCatalogSelectionRefs(),
              collectionIds: known ? ['col-a'] : [],
            },
          }),
        replaceWorkspaceSelection: (request: {
          pluginDefaultsPreimage?: string;
        }) => {
          written.push(request.pluginDefaultsPreimage);
          return writeLost
            ? Promise.reject(
                new OperationError({
                  kind: 'unavailable',
                  message: 'The connection was lost.',
                  retry: { kind: 'same_request' },
                }),
              )
            : Promise.resolve(read(4));
        },
      } as never,
      runs: {} as never,
    });
    const definition =
      CORE_CATALOG_INSTRUCTION_DEFINITIONS['core.catalog.selection.update'];
    session.instruction.mockImplementation(
      async (
        _operation: string,
        params: { _meta: { idempotencyKey: string } },
      ): Promise<unknown> => {
        try {
          return await instructions['core.catalog.selection.update'](
            params as never,
            {
              requestId: 'request',
              caller: caller('local-desktop'),
              metadata: { idempotencyKey: params._meta.idempotencyKey },
              signal: new AbortController().signal,
            },
          );
        } catch (error) {
          throw new ClientError(
            translateCanopyHandlerError(definition, error).payload,
          );
        }
      },
    );
    const update = async (): Promise<unknown> =>
      route.daemonCatalogSelectionUpdate(
        {
          scope: { workspaceId: 'ws-5' },
          expectedRevision: 3,
          selectedItemIds: ['collection:col-a'],
          _meta: { idempotencyKey: 'lost-then-refused' },
        },
        context() as never,
      );
    // Send A's reply is lost after its write began: outcome unknown.
    await expect(update()).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } },
    });
    const original = written[0];
    expect(original).toBe(T05_PREIMAGE);
    // Send B of the same key is refused for good before W5. That says only
    // that B wrote nothing; A may still have written.
    known = false;
    await expect(update()).rejects.toMatchObject({
      payload: { kind: 'invalid_argument', retry: { kind: 'never' } },
    });
    expect(written).toHaveLength(1);
    // A's retry sends A's own preimage, with no second preparation.
    known = true;
    writeLost = false;
    prepare.mockRejectedValue(new Error('preparation would fail now'));
    await expect(update()).resolves.toMatchObject({ revision: 4 });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(written).toEqual([original, original]);
  });

  it("keeps a committed write's preimage when its reply can't be read, so the same-key retry replays it with no second preparation", async () => {
    // How the committed write's answer fails: main can't read the daemon's
    // reply, or the daemon's own reread after W5 fails (an uncoded internal).
    let failure: 'reply' | 'reread' | null = 'reply';
    const session: T05Session = {
      signal: new AbortController().signal,
      query: jest.fn(),
      instruction: jest.fn(),
    };
    const { route, prepare } = await routeWith({ session });
    const { CanopyClientError: ClientError, toCanopyClientError } =
      await import('@canopy/core-client');
    const { translateCanopyHandlerError } =
      await import('@canopy/core-runtime');
    const { createCoreCatalogHandlers } =
      await import('@canopy/core-runtime/node/catalog');
    const { CORE_CATALOG_INSTRUCTION_DEFINITIONS, emptyCatalogSelectionRefs } =
      await import('@canopy/protocol/canopy-core');
    const read = (revision: number): Record<string, unknown> => ({
      revision,
      selections: emptyCatalogSelectionRefs(),
      tombstones: emptyCatalogSelectionRefs(),
    });
    // The W5 receipt of each key: a same-key send replays it only with the
    // preimage it committed.
    const receipts = new Map<string, unknown>();
    const written: unknown[] = [];
    const { instructions } = createCoreCatalogHandlers({
      host: {
        readSelection: () => Promise.resolve(read(3)),
        snapshot: () =>
          Promise.resolve({ entries: [], refs: emptyCatalogSelectionRefs() }),
        replaceWorkspaceSelection: (request: {
          idempotencyKey: string;
          pluginDefaultsPreimage?: string;
        }) => {
          const receipt = receipts.get(request.idempotencyKey);
          if (receipt !== undefined)
            return receipt === request.pluginDefaultsPreimage
              ? Promise.resolve(read(4))
              : Promise.reject(new Error('preimage mismatch on replay'));
          receipts.set(request.idempotencyKey, request.pluginDefaultsPreimage);
          written.push(request.pluginDefaultsPreimage);
          // The workspace reread after the committed write fails.
          return failure === 'reread'
            ? Promise.reject(new Error('workspace reread failed'))
            : Promise.resolve(read(4));
        },
      } as never,
      runs: {} as never,
    });
    const definition =
      CORE_CATALOG_INSTRUCTION_DEFINITIONS['core.catalog.selection.update'];
    session.instruction.mockImplementation(
      async (
        _operation: string,
        params: { _meta: { idempotencyKey: string } },
      ): Promise<unknown> => {
        let result: unknown;
        try {
          result = await instructions['core.catalog.selection.update'](
            params as never,
            {
              requestId: 'request',
              caller: caller('local-desktop'),
              metadata: { idempotencyKey: params._meta.idempotencyKey },
              signal: new AbortController().signal,
            },
          );
        } catch (error) {
          throw new ClientError(
            translateCanopyHandlerError(definition, error).payload,
          );
        }
        // The client's own reading of the reply fails after the commit.
        if (failure === 'reply')
          throw toCanopyClientError(new TypeError('Invalid result.'));
        return result;
      },
    );
    const update = async (key: string): Promise<unknown> =>
      route.daemonCatalogSelectionUpdate(
        {
          scope: { workspaceId: 'ws-9' },
          expectedRevision: 3,
          selectedItemIds: [],
          _meta: { idempotencyKey: key },
        },
        context() as never,
      );
    const UNCODED_INTERNAL = {
      payload: { kind: 'internal', retry: { kind: 'never' } },
    };
    // Any second preparation fails.
    prepare.mockRejectedValue(new Error('preparation would fail now'));
    for (const [key, preimage] of [
      ['reply-unread', T05_PREIMAGE],
      ['reread-failed', 'cd'.repeat(32)],
    ] as const) {
      failure = key === 'reply-unread' ? 'reply' : 'reread';
      prepare.mockResolvedValueOnce(preimage);
      const sent = written.length;
      const error: unknown = await update(key).catch(
        (caught: unknown) => caught,
      );
      expect(error).toMatchObject(UNCODED_INTERNAL);
      expect((error as { payload: { code?: string } }).payload.code).toBe(
        undefined,
      );
      expect(written.slice(sent)).toEqual([preimage]);
      // The write committed: its retry replays that receipt with the
      // original preimage and never prepares again.
      failure = null;
      await expect(update(key)).resolves.toMatchObject({ revision: 4 });
      const sends = session.instruction.mock.calls.map(
        (call: unknown[]) =>
          (call[1] as { _meta: Record<string, unknown> })._meta
            .pluginDefaultsPreimage,
      );
      expect(sends.slice(-2)).toEqual([preimage, preimage]);
    }
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(written).toHaveLength(2);
  });

  it('keeps a preimage an overlapping send of its key left uncertain, and releases one every send of the key confirmed not written', async () => {
    type Send = {
      catalogUp: boolean;
      writeLost?: boolean;
      arrive?: () => void;
      before?: Promise<void>;
    };
    const sends: Send[] = [];
    const connects: Promise<void>[] = [];
    let current: Send = { catalogUp: true };
    const session: T05Session = {
      signal: new AbortController().signal,
      query: jest.fn(),
      instruction: jest.fn(),
    };
    const { route, prepare, connectionsGet } = await routeWith({ session });
    connectionsGet.mockImplementation(async () => {
      await connects.shift();
      return { client: session };
    });
    let prepared = 0;
    prepare.mockImplementation(() =>
      Promise.resolve((prepared += 1).toString(16).padStart(64, '0')),
    );
    const { CanopyClientError: ClientError } =
      await import('@canopy/core-client');
    const {
      translateCanopyHandlerError,
      CanopyOperationError: OperationError,
    } = await import('@canopy/core-runtime');
    const { createCoreCatalogHandlers } =
      await import('@canopy/core-runtime/node/catalog');
    const { CORE_CATALOG_INSTRUCTION_DEFINITIONS, emptyCatalogSelectionRefs } =
      await import('@canopy/protocol/canopy-core');
    const read = (revision: number): Record<string, unknown> => ({
      revision,
      selections: emptyCatalogSelectionRefs(),
      tombstones: emptyCatalogSelectionRefs(),
    });
    const written: unknown[] = [];
    const { instructions } = createCoreCatalogHandlers({
      host: {
        readSelection: () => Promise.resolve(read(3)),
        snapshot: () =>
          current.catalogUp
            ? Promise.resolve({
                entries: [],
                refs: emptyCatalogSelectionRefs(),
              })
            : Promise.reject(new Error('catalog read failed')),
        replaceWorkspaceSelection: (request: {
          pluginDefaultsPreimage?: string;
        }) => {
          written.push(request.pluginDefaultsPreimage);
          return current.writeLost
            ? Promise.reject(
                new OperationError({
                  kind: 'unavailable',
                  message: 'The connection was lost.',
                  retry: { kind: 'same_request' },
                }),
              )
            : Promise.resolve(read(4));
        },
      } as never,
      runs: {} as never,
    });
    const definition =
      CORE_CATALOG_INSTRUCTION_DEFINITIONS['core.catalog.selection.update'];
    session.instruction.mockImplementation(
      async (
        _operation: string,
        params: { _meta: { idempotencyKey: string } },
      ): Promise<unknown> => {
        const send = sends.shift() ?? { catalogUp: true };
        send.arrive?.();
        await send.before;
        current = send;
        try {
          return await instructions['core.catalog.selection.update'](
            params as never,
            {
              requestId: 'request',
              caller: caller('local-desktop'),
              metadata: { idempotencyKey: params._meta.idempotencyKey },
              signal: new AbortController().signal,
            },
          );
        } catch (error) {
          throw new ClientError(
            translateCanopyHandlerError(definition, error).payload,
          );
        }
      },
    );
    const update = async (key: string): Promise<unknown> =>
      route.daemonCatalogSelectionUpdate(
        {
          scope: { workspaceId: 'ws-4' },
          expectedRevision: 3,
          selectedItemIds: [],
          _meta: { idempotencyKey: key },
        },
        context() as never,
      );
    const keyed = {
      payload: { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } },
    };
    // A second send's connection lookup finishes at every point around the
    // first send's confirmed refusal. Its write then goes uncertain, so its
    // retry must send the very preimage that write carried.
    for (let ticks = 0; ticks < 48; ticks += 1) {
      let arrived!: () => void;
      const opened = new Promise<void>((resolve) => {
        arrived = resolve;
      });
      connects.push(
        Promise.resolve(),
        opened.then(async () => {
          for (let tick = 0; tick < ticks; tick += 1) await Promise.resolve();
        }),
      );
      sends.push(
        { catalogUp: false, arrive: arrived },
        { catalogUp: true, writeLost: true },
      );
      const key = `overlap-${ticks}`;
      await Promise.all([
        expect(update(key)).rejects.toMatchObject(keyed),
        expect(update(key)).rejects.toMatchObject(keyed),
      ]);
      const uncertain = written.at(-1);
      await expect(update(key)).resolves.toMatchObject({ revision: 4 });
      expect(written.at(-1)).toBe(uncertain);
    }
    // Two sends of one key that both confirm not written settle it: more of
    // them than main keeps preimages for never fill its cache.
    for (let index = 0; index < 129; index += 1) {
      let arrived!: () => void;
      const second = new Promise<void>((resolve) => {
        arrived = resolve;
      });
      sends.push(
        { catalogUp: false, before: second },
        { catalogUp: false, arrive: arrived },
      );
      const key = `refused-twice-${index}`;
      await Promise.all([
        expect(update(key)).rejects.toMatchObject(keyed),
        expect(update(key)).rejects.toMatchObject(keyed),
      ]);
    }
    const before = written.length;
    await expect(update('after-refusals')).resolves.toMatchObject({
      revision: 4,
    });
    expect(written).toHaveLength(before + 1);
  });

  it("answers the daemon's main facts request with a fixed failure when a piece cannot be read, and refuses other actions", async () => {
    const { route, ownerHandler } = await routeWith({});
    const host = await import('../core-catalog-host');
    const facts = jest
      .spyOn(host, 'readDesktopCatalogMainFacts')
      .mockRejectedValue(new Error('/private/path/skills unreadable'));
    route.registerDaemonCatalogOwnerHandler();
    const handler = ownerHandler() as (envelope: {
      request: Record<string, unknown>;
    }) => Promise<{ result: Record<string, unknown> }>;
    const failed = await handler({
      request: {
        action: 'owner.catalog.mainFacts',
        snapshot: true,
        accountConnections: false,
        organization: null,
      },
    });
    expect(failed.result).toEqual({
      status: 'failure',
      failureReason: null,
      message: 'The catalog facts cannot be read right now.',
      outputs: {},
    });
    expect(JSON.stringify(failed)).not.toContain('/private/path');
    const other = await handler({
      request: { action: 'owner.bots.share.read' },
    });
    expect(other.result).toMatchObject({ status: 'failure' });
    expect(facts).toHaveBeenCalledTimes(1);
  });

  it("answers the daemon's snapshot facts with the fixed failure, before any defaults write, when live authorization denies a listed Collection", async () => {
    const { route, ownerHandler, dirty, mark, prepare } = await routeWith({});
    const service = await import('../../services/plugin-catalog-service');
    const plugins = await import('../../plugins/plugin-service');
    const policy = await import('../../installed-items/installed-item-policy');
    // The jest.mock module itself: `await import` hands back a copy, so the
    // spies go on the object main's own lazy import reads.
    const store = jest.requireMock<typeof CollectionStoreModule>(
      '../../collections/collection-store',
    );
    jest.spyOn(service, 'readCatalogMainSnapshotRows').mockResolvedValue({
      skills: [],
      plugins: [],
      accountMcpServers: [],
    });
    jest.spyOn(plugins, 'loadMarketplacesCacheOnly').mockResolvedValue({
      success: true,
      data: { marketplaces: [] },
    } as never);
    jest.spyOn(policy, 'readCodexDisabledPluginRefs').mockResolvedValue([]);
    // Both Collections still have a local snapshot, so the index lists both.
    jest.spyOn(store, 'readCollectionIndex').mockResolvedValue({
      collections: [{ id: 'col-mine' }, { id: 'col-denied' }],
    } as never);
    const live = jest
      .spyOn(store, 'readCollectionConfig')
      .mockImplementation((id) =>
        id === 'col-denied'
          ? Promise.reject(new Error('Resource unavailable (access-removed)'))
          : Promise.resolve({ collection: { id } } as never),
      );
    route.registerDaemonCatalogOwnerHandler();
    const handler = ownerHandler() as (envelope: {
      request: Record<string, unknown>;
    }) => Promise<{ result: Record<string, unknown> }>;
    const answer = await handler({
      request: {
        action: 'owner.catalog.mainFacts',
        snapshot: true,
        accountConnections: false,
        organization: null,
      },
    });
    // The daemon refuses the snapshot read and any defaults write on this
    // answer, writing nothing (daemon.test.ts: 'refuses the whole read when
    // main fails the facts').
    expect(answer.result).toEqual({
      status: 'failure',
      failureReason: null,
      message: 'The catalog facts cannot be read right now.',
      outputs: {},
    });
    expect(JSON.stringify(answer)).not.toContain('col-');
    expect(live).toHaveBeenCalledWith('col-denied');
    // Main prepared no workspace defaults preimage and marked nothing.
    expect(prepare).not.toHaveBeenCalled();
    expect(mark).not.toHaveBeenCalled();
    expect(dirty).not.toHaveBeenCalled();
  });

  it('builds main facts strictly: an unreadable cache or organization layer throws, and the connections read may say none', async () => {
    const host = await import('../core-catalog-host');
    const service = await import('../../services/plugin-catalog-service');
    const organizations =
      await import('../../organization-capabilities/service');
    const accounts = await import('../../mcp/account-catalog');
    jest.spyOn(service, 'readCatalogMainSnapshotRows').mockResolvedValue({
      skills: [],
      plugins: [],
      accountMcpServers: [],
    });
    await expect(
      host.readDesktopCatalogMainFacts(
        {
          action: 'owner.catalog.mainFacts',
          snapshot: true,
          accountConnections: false,
          organization: null,
        },
        {
          loadMarketplacesCacheOnly: () =>
            Promise.resolve({ success: false, error: 'unreadable' }),
        },
      ),
    ).rejects.toThrow('The plugin cache cannot be read right now.');
    jest
      .spyOn(organizations, 'organizationLayerForWorkspace')
      .mockRejectedValue(new Error('project access unavailable'));
    await expect(
      host.readDesktopCatalogMainFacts({
        action: 'owner.catalog.mainFacts',
        snapshot: false,
        accountConnections: false,
        organization: {
          workspaceId: 'ws-1',
          connectorScope: { kind: 'org-workspace', organizationId: 'org-1' },
        },
      }),
    ).rejects.toThrow('project access unavailable');
    jest
      .spyOn(accounts, 'loadAccountMcpRefConnections')
      .mockResolvedValue(null);
    await expect(
      host.readDesktopCatalogMainFacts({
        action: 'owner.catalog.mainFacts',
        snapshot: false,
        accountConnections: true,
        organization: null,
      }),
    ).resolves.toEqual({
      kind: 'catalog.mainFacts',
      accountConnections: null,
    });
    // While main owns chats: a read-only projection of the worktree's tabs,
    // legacy bundle ids merged; a tabs file main can't read throws.
    const chatRequest = {
      action: 'owner.catalog.mainFacts' as const,
      snapshot: false,
      accountConnections: false,
      organization: null,
      chatTabs: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
    };
    const readChatTabs = jest.fn(() =>
      Promise.resolve({
        tabs: [
          {
            id: 'chat-1',
            title: 'not sent',
            pluginSelections: {
              collectionIds: [],
              bundleIds: ['b-1'],
              skillRefs: [],
              pluginRefs: [{ marketplaceId: 'acme', pluginName: 'tools' }],
            },
            disabledGlobalPluginSelections: { collectionIds: ['c-2'] },
            inheritedPluginDefaultsVersion: 1,
          },
          { id: 'chat-2' },
        ],
      } as never),
    );
    await expect(
      host.readDesktopCatalogMainFacts(chatRequest, { readChatTabs }),
    ).resolves.toEqual({
      kind: 'catalog.mainFacts',
      chatTabs: [
        {
          id: 'chat-1',
          pluginSelections: {
            collectionIds: ['b-1'],
            skillRefs: [],
            pluginRefs: [{ marketplaceId: 'acme', pluginName: 'tools' }],
          },
          disabledGlobalPluginSelections: { collectionIds: ['c-2'] },
          inheritedPluginDefaultsVersion: 1,
        },
        { id: 'chat-2' },
      ],
    });
    expect(readChatTabs).toHaveBeenCalledWith('ws-1', 'wt-1');
    await expect(
      host.readDesktopCatalogMainFacts(chatRequest, {
        readChatTabs: () => Promise.reject(new Error('tabs unreadable')),
      }),
    ).rejects.toThrow('tabs unreadable');
  });

  // CAN-6995: under the agent-host flip main builds no chat state, so the
  // daemon sends the chat's own tab row; main validates it and never reads.
  it("takes the chat's composer fields core-daemon sends, validated, and reads no chat storage of its own", async () => {
    const host = await import('../core-catalog-host');
    const readChatTabs = jest.fn(() =>
      Promise.reject(new Error('main read its own chats')),
    );
    const request = (
      tab: AgentDefsProtocol.WorkerPipelineCatalogComposerChat,
    ): Parameters<typeof host.readDesktopCatalogMainFacts>[0] => ({
      action: 'owner.catalog.mainFacts' as const,
      snapshot: false,
      accountConnections: false,
      organization: null,
      invocableChat: { workspaceId: 'ws-1', worktreeId: 'wt-1', chatId: 'chat-1', tab }, // prettier-ignore
    });
    // A file tab under that id is no chat: no facts, and no read.
    await expect(
      host.readDesktopCatalogMainFacts(
        request({ id: 'chat-1', kind: 'file', started: false }),
        { readChatTabs },
      ),
    ).resolves.toEqual({ kind: 'catalog.mainFacts', invocableChat: null });
    // sec S5: no transcript crosses, so `started` picks the provider through
    // main's own facts: a started legacy antigravity chat stays on its
    // harness; an unstarted one takes main's unstarted rule (a non-Claude
    // provider type runs on codex).
    for (const [started, provider] of [
      [true, 'antigravity'],
      [false, 'codex'],
    ] as const)
      await expect(
        host.readDesktopCatalogMainFacts(
          request({
            id: 'chat-1',
            model: 'claude-opus-4-6',
            providerType: 'antigravity',
            started,
          }),
          { readChatTabs },
        ),
      ).resolves.toMatchObject({ invocableChat: { provider } });
    // A row that names another chat refuses.
    await expect(
      host.readDesktopCatalogMainFacts(
        request({ id: 'chat-2', started: false }),
        { readChatTabs },
      ),
    ).rejects.toThrow('The chat tab is not valid.');
    expect(readChatTabs).not.toHaveBeenCalled();
  });

  // CAN-9911 editor:list-invocables: the composer facts are a read. An
  // imported Agent with no install receipt is authorized as a turn's check
  // would, and nothing is written in Electron main; a check that may write
  // still records the receipt.
  it('checks an imported Agent for the composer facts without writing its install receipt in main', async () => {
    const lanes = await import('../../agents/resource-lanes');
    const receipts = await import('../../lib/resource-install-receipts');
    const account = await import('../../lib/canopy-cloud-account-store');
    const server = await import('../../agents/canopy-server-client');
    const definitions = await import('../daemon-agent-definitions-route');
    const store = await import('../../agents/agent-model-store');
    const editor = await import('../../services/editor-service');
    const record = jest.fn(() => Promise.resolve());
    const agent = {
      id: 'agent_model_shared',
      importedFromRemoteId: 'remote-1',
      pluginSelections: {
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [{ marketplaceId: 'acme', pluginName: 'agent-tools' }],
      },
    };
    const sharedAgent = jest.fn(() =>
      Promise.resolve({
        id: 'remote-1',
        owner: { type: 'user', id: 'u-1', name: 'Owner' },
        agent: {},
      } as never),
    );
    const authorize = jest.fn(() => Promise.resolve());
    const spies = [
      jest.spyOn(lanes, 'agentResourceContextEnabled').mockReturnValue(true),
      jest.spyOn(lanes, 'agentContextSnapshot').mockResolvedValue('snap'),
      jest
        .spyOn(lanes, 'assertAgentContextSnapshot')
        .mockResolvedValue(undefined),
      jest.spyOn(lanes, 'assertAgentContext').mockImplementation(authorize),
      jest
        .spyOn(receipts, 'createResourceInstallReceiptsStore')
        .mockReturnValue({
          findLocal: () => Promise.resolve(null),
          record,
        } as never),
      jest
        .spyOn(account, 'readCanopyCloudAccountWithStatus')
        .mockResolvedValue({
          status: 'ok',
          entry: { account: { id: 'acct-1' } },
        } as never),
      jest.spyOn(server, 'getSharedAgent').mockImplementation(sharedAgent),
      jest
        .spyOn(definitions, 'getDaemonAgentDefinitionsRoute')
        .mockReturnValue({
          get: () => Promise.resolve({ agent }),
        } as never),
    ];
    try {
      await expect(
        store.getAgentModel(agent.id, 'ws-1', { recordMissingReceipt: false }),
      ).resolves.toBe(agent);
      // The composer facts merge the Agent's selections after the same
      // authorization: the remote Agent is read and its context checked.
      const facts = await editor.readInvocableChatFacts(
        { workspaceId: 'ws-1', worktreeId: 'wt-1' },
        { id: 'chat-1', model: agent.id, messages: [] } as never,
        undefined,
        false,
      );
      expect(facts.localSelections?.pluginRefs).toEqual(
        agent.pluginSelections.pluginRefs,
      );
      expect(sharedAgent).toHaveBeenCalledTimes(2);
      expect(authorize).toHaveBeenCalledTimes(2);
      expect(record).not.toHaveBeenCalled();
      // A check that may write still records the missing receipt.
      await expect(store.getAgentModel(agent.id, 'ws-1')).resolves.toBe(agent);
      expect(record).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledWith(
        expect.objectContaining({
          family: 'agents',
          remoteId: 'remote-1',
          localResourceIds: [agent.id],
        }),
      );
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  // CAN-9911 editor:list-invocables / editor:resolve-invocable: main reads
  // no chat state for the menu (under the agent-host rows it builds none);
  // core-daemon reads the chat and refuses a missing one. The caller still
  // needs the chat read grant main's own read asked of it.
  it('reads no chat in main for the composer menu, checks the caller chat read grant, and maps the daemon chat refusal', async () => {
    const registerMod = await import('../../ipc/register');
    const route = await import('../../lib/daemon-invocable-inventory-route');
    const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');
    const { CanopyOperationError } = await import('@canopy/core-runtime');
    const handlers = new Map<
      string,
      (event: unknown, payload: unknown) => Promise<unknown>
    >();
    const list = jest.fn(() =>
      Promise.resolve({ entries: [], provider: 'claude' } as never),
    );
    const resolve = jest.fn(() =>
      Promise.resolve({ insertText: '/x ', invocationKey: '/x' } as never),
    );
    const spies = [
      jest
        .spyOn(registerMod, 'registerIpcHandler')
        .mockImplementation((channel, handler) => {
          handlers.set(channel, handler as never);
        }),
      jest.spyOn(route, 'listChatInvocablesInDaemon').mockImplementation(list),
      jest
        .spyOn(route, 'resolveChatInvocableInDaemon')
        .mockImplementation(resolve),
    ];
    try {
      let grants: AgentDefsProtocol.CanopyGrantName[] = [
        'core.chat.read',
        'core.worktree.read',
      ];
      const caller = (): AgentDefsProtocol.CanopyCallerDescriptor => ({
        principalId: 'remote',
        clientInstanceId: 'browser-1',
        authorityId: 'local',
        interfaceKind: 'desktop',
        grants: [...grants],
      });
      const { registerEditorMenuHandlers } =
        await import('../../ipc/editor-menus');
      // No chat-state dispatcher: a main chat read would throw here.
      registerEditorMenuHandlers({ resolveCaller: caller });
      const listHandler = handlers.get(IPC_CHANNELS.editorListInvocables);
      const resolveHandler = handlers.get(IPC_CHANNELS.editorResolveInvocable);
      if (!listHandler || !resolveHandler) throw new Error('not registered');
      const target = { kind: 'worktree', projectId: 'p-1', worktreeId: 'w-1', chatId: 'chat-1' }; // prettier-ignore
      await expect(listHandler({}, { target })).resolves.toEqual({
        entries: [],
        provider: 'claude',
      });
      expect(list).toHaveBeenCalledWith({
        scope: { workspaceId: 'p-1', worktreeId: 'w-1' },
        chatId: 'chat-1',
        readWorktreeDiscovery: true,
      });
      await expect(
        resolveHandler({}, { target, entryId: 'e-1' }),
      ).resolves.toEqual({ insertText: '/x ', invocationKey: '/x' });
      expect(resolve).toHaveBeenCalledWith({
        scope: { workspaceId: 'p-1', worktreeId: 'w-1' },
        chatId: 'chat-1',
        entryId: 'e-1',
      });
      // The daemon's refusal of a missing chat is the caller's not_found.
      list.mockImplementationOnce(() =>
        Promise.reject(
          new CanopyOperationError({
            kind: 'not_found',
            code: 'core.catalog.invocableInventory.chatNotFound',
            message: 'The chat was not found.',
            retry: { kind: 'never' },
          }),
        ),
      );
      await expect(listHandler({}, { target })).rejects.toMatchObject({
        code: 'not_found',
      });
      // A caller without the chat read grant is refused before any read.
      grants = ['core.worktree.read'];
      list.mockClear();
      resolve.mockClear();
      await expect(listHandler({}, { target })).rejects.toMatchObject({
        payload: { kind: 'permission_denied' },
      });
      await expect(
        resolveHandler({}, { target, entryId: 'e-1' }),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      expect(list).not.toHaveBeenCalled();
      expect(resolve).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("sends main's Collection allow-list and Codex-disabled plugins with the snapshot facts, and throws when either can't be read", async () => {
    const host = await import('../core-catalog-host');
    const service = await import('../../services/plugin-catalog-service');
    const policy = await import('../../installed-items/installed-item-policy');
    jest.spyOn(service, 'readCatalogMainSnapshotRows').mockResolvedValue({
      skills: [],
      plugins: [],
      accountMcpServers: [],
    });
    // The jest.mock module itself: `await import` hands back a copy, so the
    // spies go on the object main's own lazy import reads.
    const store = jest.requireMock<typeof CollectionStoreModule>(
      '../../collections/collection-store',
    );
    // The index main's own resource-context filter returns: only its ids.
    const index = jest
      .fn<Promise<{ collections: { id: string }[] }>, []>()
      .mockResolvedValue({ collections: [{ id: 'col-mine' }] });
    // Each listed id still goes through the live authorization read
    // (readCollectionConfig runs assertInstalledResourceContext): a denial
    // throws, a Collection that is gone reads null.
    const denial = new Error('Resource unavailable (access-removed)');
    const live = jest
      .spyOn(store, 'readCollectionConfig')
      .mockImplementation((id) =>
        id === 'col-denied'
          ? Promise.reject(denial)
          : Promise.resolve(
              id === 'col-gone'
                ? null
                : ({ collection: { id } } as unknown as Awaited<
                    ReturnType<typeof store.readCollectionConfig>
                  >),
            ),
      );
    const cacheOnly = {
      loadMarketplacesCacheOnly: (): Promise<never> =>
        Promise.resolve({ success: true, data: { marketplaces: [] } } as never),
      readCollectionIndex: index,
    };
    const request = {
      action: 'owner.catalog.mainFacts' as const,
      snapshot: true,
      accountConnections: false,
      organization: null,
    };
    const codex = jest
      .spyOn(policy, 'readCodexDisabledPluginRefs')
      .mockResolvedValue([{ marketplaceId: 'acme', pluginName: 'tools' }]);
    await expect(
      host.readDesktopCatalogMainFacts(request, cacheOnly),
    ).resolves.toMatchObject({
      snapshot: {
        allowedCollectionIds: ['col-mine'],
        codexDisabledPluginRefs: [
          { marketplaceId: 'acme', pluginName: 'tools' },
        ],
      },
    });
    expect(live).toHaveBeenCalledWith('col-mine');
    // A Collection whose config is gone since the index read is left out.
    index.mockResolvedValueOnce({
      collections: [{ id: 'col-mine' }, { id: 'col-gone' }],
    });
    await expect(
      host.readDesktopCatalogMainFacts(request, cacheOnly),
    ).resolves.toMatchObject({
      snapshot: { allowedCollectionIds: ['col-mine'] },
    });
    // Live authorization denies one listed Collection that still has a local
    // snapshot: the whole read is refused, never a shorter allow-list.
    live.mockClear();
    index.mockResolvedValueOnce({
      collections: [{ id: 'col-mine' }, { id: 'col-denied' }],
    });
    await expect(
      host.readDesktopCatalogMainFacts(request, cacheOnly),
    ).rejects.toBe(denial);
    expect(live.mock.calls.map(([id]) => id).sort()).toEqual([
      'col-denied',
      'col-mine',
    ]);
    // No Codex marketplace, or no Codex: none disabled by Codex.
    codex.mockResolvedValueOnce(null);
    await expect(
      host.readDesktopCatalogMainFacts(request, cacheOnly),
    ).resolves.toMatchObject({ snapshot: { codexDisabledPluginRefs: [] } });
    // Workspace context unavailable: the answer fails, never unfiltered.
    index.mockRejectedValueOnce(new Error('workspace context unavailable'));
    await expect(
      host.readDesktopCatalogMainFacts(request, cacheOnly),
    ).rejects.toThrow('workspace context unavailable');
    // Codex's plugin state unreadable: the answer fails.
    codex.mockRejectedValueOnce(
      new Error('Codex installed plugin state is unavailable.'),
    );
    await expect(
      host.readDesktopCatalogMainFacts(request, cacheOnly),
    ).rejects.toThrow('Codex installed plugin state is unavailable.');
  });

  it('reads the account rows strictly for the daemon snapshot: an error, a late answer or an unreadable credential store throws, signed out is none', async () => {
    const service = await import('../../services/plugin-catalog-service');
    const skills = await import('../../skills/skill-service');
    const contexts = await import('../../skills/skill-install-context');
    const plugins = await import('../../plugins/plugin-service');
    const paths = await import('../../lib/paths');
    const accounts = await import('../../mcp/account-catalog');
    const connections = await import('../../canopy-cloud/mcp-connections');
    const cloud = await import('../../canopy-cloud/client');
    jest
      .spyOn(skills, 'loadSkills')
      .mockReturnValue({ success: true, data: [] });
    jest
      .spyOn(contexts, 'filterStoredSkillContexts')
      .mockImplementation((value) => Promise.resolve(value));
    jest.spyOn(plugins, 'loadMarketplacesCacheOnly').mockResolvedValue({
      success: true,
      data: { marketplaces: [] },
    } as never);
    jest
      .spyOn(paths, 'getMcpServersIndexFilePath')
      .mockReturnValue('/nonexistent/t05/mcp-servers/index.json');
    // CAN-10371: the device rows come from the daemon's index.list; no index.
    const mcpRoute = await import('../../lib/daemon-mcp-server-route');
    jest
      .spyOn(mcpRoute, 'readMcpServerIndexStrict')
      .mockResolvedValue({ version: 1, servers: [] });
    jest
      .spyOn(accounts, 'accountMcpConnectionsAvailable')
      .mockReturnValue(true);
    const list = jest.spyOn(connections, 'listAccountMcpConnections');

    list.mockRejectedValueOnce(
      new cloud.CanopyCloudClientError('network-error', 'offline'),
    );
    await expect(service.readCatalogMainSnapshotRows()).rejects.toThrow(
      'offline',
    );
    list.mockImplementationOnce(() => new Promise(() => undefined));
    await expect(
      service.readCatalogMainSnapshotRows({ accountWaitMs: 10 }),
    ).rejects.toThrow('The account MCP connections did not answer.');
    list.mockRejectedValueOnce(
      new cloud.CanopyCloudClientError('missing-api-key', 'Sign in'),
    );
    await expect(service.readCatalogMainSnapshotRows()).resolves.toEqual({
      skills: [],
      plugins: [],
      accountMcpServers: [],
    });

    // A credential store that can't be read is not a sign-out: the lenient
    // read collapses it to `missing-api-key`, the strict one keeps the
    // storage error, so the snapshot facts (and the daemon's read and any
    // selection write behind them) are refused, never empty account rows.
    list.mockRestore();
    const store = await import('../../lib/canopy-cloud-account-store');
    const { CanopyCloudConfigError } =
      await import('../../canopy-cloud/config');
    const storageFailure = new Error('secure storage is locked');
    const credentials = jest
      .spyOn(store, 'getCanopyCloudCredentials')
      .mockImplementation((options) =>
        Promise.reject(
          options?.preserveAccountReadErrors
            ? storageFailure
            : new CanopyCloudConfigError('api-key-required', 'Sign in'),
        ),
      );
    await expect(connections.listAccountMcpConnections()).rejects.toMatchObject(
      { code: 'missing-api-key' },
    );
    await expect(service.readCatalogMainSnapshotRows()).rejects.toBe(
      storageFailure,
    );
    const host = await import('../core-catalog-host');
    await expect(
      host.readDesktopCatalogMainFacts({
        action: 'owner.catalog.mainFacts',
        snapshot: true,
        accountConnections: false,
        organization: null,
      }),
    ).rejects.toBe(storageFailure);
    expect(credentials).toHaveBeenCalledWith({
      preserveAccountReadErrors: true,
    });
  });

  it('keeps lenient device-inventory fallback and strict fail-closed error separate when a lenient caller overlaps an in-flight strict read', async () => {
    const service = await import('../../services/plugin-catalog-service');
    const skills = await import('../../skills/skill-service');
    const contexts = await import('../../skills/skill-install-context');
    const plugins = await import('../../plugins/plugin-service');
    const paths = await import('../../lib/paths');
    const accounts = await import('../../mcp/account-catalog');
    const connections = await import('../../canopy-cloud/mcp-connections');
    const cloud = await import('../../canopy-cloud/client');
    const store = await import('../../lib/canopy-cloud-account-store');
    const { CanopyCloudConfigError } =
      await import('../../canopy-cloud/config');

    jest
      .spyOn(skills, 'loadSkills')
      .mockReturnValue({ success: true, data: [] });
    jest
      .spyOn(contexts, 'filterStoredSkillContexts')
      .mockImplementation((value) => Promise.resolve(value));
    jest.spyOn(plugins, 'loadMarketplacesCacheOnly').mockResolvedValue({
      success: true,
      data: { marketplaces: [] },
    } as never);
    jest
      .spyOn(paths, 'getMcpServersIndexFilePath')
      .mockReturnValue('/nonexistent/t05/mcp-servers/index.json');
    // CAN-10371: the device rows come from the daemon's index.list; no index.
    const mcpRoute = await import('../../lib/daemon-mcp-server-route');
    jest
      .spyOn(mcpRoute, 'readMcpServerIndexStrict')
      .mockResolvedValue({ version: 1, servers: [] });
    jest
      .spyOn(accounts, 'accountMcpConnectionsAvailable')
      .mockReturnValue(true);
    jest
      .spyOn(cloud, 'assertCanopyCloudCapability')
      .mockResolvedValue(undefined);

    const storageFailure = new Error('secure storage locked on revalidation');
    const validCredentials = {
      baseUrl: 'https://cloud.example',
      apiKey: 'token-1',
      capabilities: ['mcp-connections-v1'],
      memorySearchOrganizationExternalIds: [],
    };
    let credentialReads = 0;
    jest
      .spyOn(store, 'getCanopyCloudCredentials')
      .mockImplementation((options) => {
        credentialReads += 1;
        // First two reads are the strict and lenient callers' initial checks;
        // subsequent revalidation reads observe the locked credential store.
        if (credentialReads <= 2) return Promise.resolve(validCredentials);
        return Promise.reject(
          options?.preserveAccountReadErrors
            ? storageFailure
            : new CanopyCloudConfigError('api-key-required', 'Sign in'),
        );
      });

    let resolveCloudList: ((value: unknown) => void) | undefined;
    const cloudList = new Promise<unknown>((resolve) => {
      resolveCloudList = resolve;
    });
    let markStrictInFlight: (() => void) | undefined;
    const strictInFlight = new Promise<void>((resolve) => {
      markStrictInFlight = resolve;
    });
    jest.spyOn(cloud, 'requestCanopyCloudJson').mockImplementation(() => {
      markStrictInFlight?.();
      return cloudList;
    });

    const deviceIndex = {
      version: 1 as const,
      servers: [
        {
          id: 'device-server-1',
          name: 'Device Server',
          description: 'Local device MCP server',
          type: 'command' as const,
          configs: [],
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    };

    try {
      connections.invalidateAccountMcpConnections();
      const strictRead = service.readCatalogMainSnapshotRows();
      await strictInFlight;

      const lenientRead = accounts.withAccountMcpInventory(deviceIndex);
      await new Promise((resolve) => setImmediate(resolve));

      resolveCloudList?.({ connections: [] });

      await Promise.all([
        expect(strictRead).rejects.toBe(storageFailure),
        expect(lenientRead).resolves.toEqual({
          ...deviceIndex,
          accountConnectionsAvailable: false,
          accountConnectionsUnavailableReason: 'sign-in-required',
        }),
      ]);
    } finally {
      connections.invalidateAccountMcpConnections();
    }
  });
});

describe('CAN-9909 deferred tools route on core-daemon', () => {
  it('routes core.agent.deferredTools.search and .load through core-daemon on all desktop platforms with no in-process fallback', async () => {
    const {
      DAEMON_DEFERRED_TOOLS_PLATFORMS,
      createDaemonDeferredToolsRoute,
      selectDaemonDeferredTools,
    } = await import('../daemon-deferred-tools-route');
    expect(DAEMON_DEFERRED_TOOLS_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    expect(selectDaemonDeferredTools('darwin')).toBe(true);
    expect(selectDaemonDeferredTools('linux')).toBe(true);
    expect(selectDaemonDeferredTools('win32')).toBe(true);

    const {
      mkdtempSync: makeTempDir,
      realpathSync: realPathSync,
      rmSync: removeSync,
    } = await import('node:fs');
    const { tmpdir: tempDir } = await import('node:os');
    const nodePath = await import('node:path');
    const dataRoot = realPathSync(
      makeTempDir(nodePath.join(tempDir(), 'canopy-deferred-tools-route-')),
    );
    const ownerSecret = randomBytes(32);
    const rootHash = createHash('sha256').update(dataRoot).digest('hex');
    const daemon = await startCanopyDaemon({
      dataRoot,
      runtimeMode: 'dev',
      buildVersion: 'test',
      brandId: 'canopy',
      ownerSecret,
      secureDataRoot: nodePath.join(dataRoot, 'daemon-secure'),
      coworkManagedDirName: '.canopy',
      environment: process.env,
    });
    let client:
      | Awaited<
          ReturnType<
            typeof connectCanopyClient<
              (typeof ELECTRON_DAEMON_DEFINITIONS)['queries'],
              (typeof ELECTRON_DAEMON_DEFINITIONS)['instructions'],
              (typeof ELECTRON_DAEMON_DEFINITIONS)['streams']
            >
          >
        >
      | undefined;

    let reloadRequests = 0;
    const activeReloads = new Map<
      string,
      { requestId: string; toolCallId: string; state: 'result_pending' }
    >();
    const route = createDaemonDeferredToolsRoute({
      connect: async () => {
        if (!client || client.signal.aborted) {
          const token = await readFile(daemon.descriptor.tokenRef, 'utf8');
          client = await connectCanopyClient({
            endpoint: {
              kind: 'socket',
              path: daemon.descriptor.endpoint.path,
              auth: { secret: token, dataRootHash: rootHash },
            },
            desktopPeerProof: (connectionId: string): string =>
              createCanopyDesktopPeerProof(ownerSecret, connectionId, rootHash),
            clientName: 'desktop',
            clientVersion: '1.0.0',
            definitions: ELECTRON_DAEMON_DEFINITIONS,
          });
          await client.instruction('core.client.lease.acquire', {
            clientInstanceId: 'electron-main:deferred-tools',
            interfaceKind: 'desktop',
            label: 'Deferred tools route test',
            interactive: false,
            foreground: false,
            renewalIntervalMs: 30_000,
            _meta: { idempotencyKey: 'can9909-deferred-tools-route-lease' },
          });
        }
        return client;
      },
      handleHostRequest: (payload) => {
        if (payload.action === 'catalog.read') {
          return Promise.resolve({
            action: 'catalog.read' as const,
            entries: [
              {
                kind: 'skill' as const,
                name: 'route-skill',
                description: 'Skill verified across daemon route',
                sourceLabel: 'User',
                availability: 'available' as const,
                selectionRef: { sourceId: 'user', skillName: 'route-skill' },
              },
            ],
            effectiveSelections: {
              skillRefs: [],
              pluginRefs: [],
              mcpServerRefs: [],
            },
          });
        }
        if (payload.action === 'reload.request') {
          reloadRequests += 1;
          const requestId = `route-reload-${reloadRequests}`;
          const key = `${payload.recipient.workspaceId}/${payload.recipient.worktreeId}/${payload.recipient.chatId}`;
          activeReloads.set(key, {
            requestId,
            toolCallId: payload.toolCallId,
            state: 'result_pending',
          });
          return Promise.resolve({
            action: 'reload.request' as const,
            admission: {
              accepted: true as const,
              requestId,
            },
          });
        }
        const key = `${payload.recipient.workspaceId}/${payload.recipient.worktreeId}/${payload.recipient.chatId}`;
        const active = activeReloads.get(key);
        if (
          payload.action === 'reload.begin' ||
          payload.action === 'reload.finish'
        ) {
          if (active && active.toolCallId === payload.toolCallId) {
            return Promise.resolve({
              action: payload.action,
              ack:
                active.requestId === payload.requestId
                  ? {
                      requestId: payload.requestId,
                      accepted: true,
                      lifecycle: {
                        kind: 'state' as const,
                        state: active.state,
                      },
                    }
                  : {
                      requestId: payload.requestId,
                      accepted: false,
                      lifecycle: {
                        kind: 'outcome' as const,
                        outcome: 'rejected' as const,
                      },
                      rejection: {
                        code: 'stale_request' as const,
                        message:
                          'Deferred-tools reload request id does not match the active reload.',
                      },
                    },
            });
          }
          return Promise.resolve({
            action: payload.action,
            ack: {
              requestId: payload.requestId,
              accepted: false,
              lifecycle: {
                kind: 'outcome' as const,
                outcome: 'rejected' as const,
              },
              rejection: {
                code: 'unknown_request' as const,
                message: 'Deferred-tools reload request was not found.',
              },
            },
          });
        }
        if (
          active &&
          active.toolCallId === payload.toolCallId &&
          active.requestId === payload.requestId
        ) {
          activeReloads.delete(key);
          return Promise.resolve({
            action: 'reload.cancel' as const,
            ack: {
              requestId: payload.requestId,
              accepted: true,
              lifecycle: {
                kind: 'outcome' as const,
                outcome: 'cancelled' as const,
              },
            },
          });
        }
        if (active && active.toolCallId === payload.toolCallId) {
          return Promise.resolve({
            action: 'reload.cancel' as const,
            ack: {
              requestId: payload.requestId,
              accepted: false,
              lifecycle: {
                kind: 'outcome' as const,
                outcome: 'rejected' as const,
              },
              rejection: {
                code: 'stale_request' as const,
                message:
                  'Deferred-tools reload request id does not match the active reload.',
              },
            },
          });
        }
        return Promise.resolve({
          action: 'reload.cancel' as const,
          ack: {
            requestId: payload.requestId,
            accepted: false,
            lifecycle: {
              kind: 'outcome' as const,
              outcome: 'rejected' as const,
            },
            rejection: {
              code: 'unknown_request' as const,
              message: 'Deferred-tools reload request was not found.',
            },
          },
        });
      },
    });

    try {
      const recipient = {
        workspaceId: 'ws-route',
        worktreeId: 'wt-route',
        chatId: 'chat-route',
      };
      const searchReport = await route.search({
        recipient,
        session: { providerType: 'claude' },
        input: { queries: [{ text: 'route-skill' }] },
      });
      expect(searchReport.accepted).toBe(true);
      const parsedSearch = JSON.parse(searchReport.report) as {
        results: Array<{ matches: Array<{ ref: string; name: string }> }>;
      };
      const ref = parsedSearch.results[0]?.matches[0]?.ref;
      expect(ref).toMatch(/^deferred:v1:/);

      const loadReport = await route.load(
        {
          recipient,
          session: { providerType: 'claude' },
          input: { items: [{ ref: ref ?? '' }] },
          toolCallId: 'route-tool-1',
          _meta: { idempotencyKey: 'route-load-key-1' },
        },
        { metadata: { idempotencyKey: 'route-load-key-1' } },
      );
      expect(loadReport.accepted).toBe(true);
      expect(reloadRequests).toBe(1);

      const replay = await route.load(
        {
          recipient,
          session: { providerType: 'claude' },
          input: { items: [{ ref: ref ?? '' }] },
          toolCallId: 'route-tool-1',
          _meta: { idempotencyKey: 'route-load-key-1' },
        },
        { metadata: { idempotencyKey: 'route-load-key-1' } },
      );
      expect(replay).toEqual(loadReport);
      expect(reloadRequests).toBe(1);

      // CAN-9908: reload begin/finish read-only status & cancel over core-daemon.
      const beginAck = await route.reloadBegin({
        recipient,
        toolCallId: 'route-tool-1',
        requestId: 'route-reload-1',
      });
      expect(beginAck).toEqual({
        requestId: 'route-reload-1',
        accepted: true,
        lifecycle: { kind: 'state', state: 'result_pending' },
      });

      const staleFinishAck = await route.reloadFinish({
        recipient,
        toolCallId: 'route-tool-1',
        requestId: 'stale-request-id',
      });
      expect(staleFinishAck).toMatchObject({
        requestId: 'stale-request-id',
        accepted: false,
        rejection: { code: 'stale_request' },
      });

      const staleCancelAck = await route.reloadCancel({
        recipient,
        toolCallId: 'route-tool-1',
        requestId: 'stale-request-id',
      });
      expect(staleCancelAck).toMatchObject({
        requestId: 'stale-request-id',
        accepted: false,
        rejection: { code: 'stale_request' },
      });

      const cancelAck = await route.reloadCancel({
        recipient,
        toolCallId: 'route-tool-1',
        requestId: 'route-reload-1',
        reason: 'User cancelled',
      });
      expect(cancelAck).toEqual({
        requestId: 'route-reload-1',
        accepted: true,
        lifecycle: { kind: 'outcome', outcome: 'cancelled' },
      });

      const afterCancelAck = await route.reloadCancel({
        recipient,
        toolCallId: 'route-tool-1',
        requestId: 'route-reload-1',
      });
      expect(afterCancelAck).toMatchObject({
        requestId: 'route-reload-1',
        accepted: false,
        rejection: { code: 'unknown_request' },
      });

      // Read-only viewer scope refused by core-daemon before crossing host bridge.
      await expect(
        route.reloadCancel({
          recipient: {
            workspaceId: 'shared-container-viewer',
            worktreeId: 'wt-route',
            chatId: 'chat-route',
          },
          toolCallId: 'route-tool-1',
          requestId: 'route-reload-1',
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          code: 'core.chat.scopeReadOnly',
        },
      });
    } finally {
      route.close();
      await client?.close();
      await daemon.stop('test');
      removeSync(dataRoot, { recursive: true, force: true });
    }
  }, 60_000);
});

import type * as PluginReadsFailClosedRoute from '../../lib/daemon-plugin-read-route';
import type * as PluginReadsFailClosedFallback from '../../lib/daemon-mcp-curated-route';
import type * as PluginReadsFailClosedConnection from '../electron-daemon-connection';
import type * as PluginReadsFailClosedCoreClient from '@canopy/core-client';
import type * as PluginReadsFailClosedCoreRuntime from '@canopy/core-runtime';

describe('plugin catalog and component reads fail closed for local windows (CAN-9913 PR 7.11v)', () => {
  const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
  const mockFilesContext = jest.fn<Promise<unknown>, []>();
  const mockNoteFallback = jest.fn();
  let mockLatched = false;
  let mockPlatform: 'darwin' | 'linux' | 'win32' = 'darwin';
  // This computer's own window, and a Remote Control bridge sender.
  const LOCAL_WINDOW = { id: 1 };
  const REMOTE_BRIDGE = { id: 2 };

  const inProcessLoad = jest.fn();
  let loadHandler: (event: { sender: { id: number } }) => Promise<unknown>;
  let route: typeof PluginReadsFailClosedRoute;
  let fallback: typeof PluginReadsFailClosedFallback.failClosedReadFallback;
  let ClientError: typeof PluginReadsFailClosedCoreClient.CanopyClientError;
  let OperationError: typeof PluginReadsFailClosedCoreRuntime.CanopyOperationError;
  let leaseMessage: string;
  let markHostUnreachable: typeof PluginReadsFailClosedConnection.markUnreachable;
  let dataDir: string;

  beforeAll(async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock('@canopy/core-platform', () => ({
        ...jest.requireActual<object>('@canopy/core-platform'),
        hostPlatformOperatingSystem: (): string => mockPlatform,
      }));
      jest.doMock('../electron-daemon-access', () => ({
        getElectronDaemonConnections: (): unknown => ({
          get: (caller: unknown, signal: unknown) => mockGet(caller, signal),
        }),
        getElectronDaemonFilesContext: (): Promise<unknown> =>
          mockFilesContext(),
      }));
      jest.doMock('../electron-daemon-health', () => ({
        getElectronDaemonHealth: (): unknown => ({
          setConsumerEnabled: (): void => undefined,
          isLatched: (): boolean => mockLatched,
          noteFallback: (...args: unknown[]): void => {
            mockNoteFallback(...args);
          },
        }),
      }));
      jest.doMock('../../remote-control/host/bridge-window', () => ({
        ...jest.requireActual<object>(
          '../../remote-control/host/bridge-window',
        ),
        isRemoteBridgeSender: (sender: { id: number }): boolean =>
          sender.id === REMOTE_BRIDGE.id,
      }));
      jest.doMock('../core-catalog-mutation-host', () => ({
        catalogRefreshState: (): unknown => ({ running: false, generation: 1 }),
      }));
      jest.doMock('../../plugins/plugin-catalog-store', () => ({
        pluginCatalogReadValidator: (): (() => boolean) => () => true,
        projectComponentReadTarget: (): Promise<unknown> =>
          Promise.resolve({ kind: 'plugin-cache', relativePluginDir: 'pkg' }),
      }));
      jest.doMock('../../lib/workspace-persistence', () => ({
        ...jest.requireActual<object>('../../lib/workspace-persistence'),
        loadWorkspaceWorktreeCheckoutRoot: (): Promise<void> =>
          Promise.resolve(),
      }));
      ({ CanopyClientError: ClientError } =
        await import('@canopy/core-client'));
      ({
        CanopyOperationError: OperationError,
        DAEMON_LEASE_REQUIRED_MESSAGE: leaseMessage,
      } = await import('@canopy/core-runtime'));
      ({ markUnreachable: markHostUnreachable } =
        await import('../electron-daemon-connection'));
      dataDir = (await import('../../lib/paths')).getDataDir();
      jest.doMock('../../ipc/register', () => ({
        registerIpcHandler(channel: string, handler: typeof loadHandler): void {
          if (channel === 'plugins:load') loadHandler = handler;
        },
      }));
      jest.doMock('../../plugins/plugin-service', () => ({
        loadMarketplacesForPresentation: inProcessLoad,
        // Served rows are marked with the CAN-10137 Codex pins, read from the
        // Codex config and share record on disk; none here, like the other
        // disk reads this load path makes.
        codexPinnedMarketplaceNames: (): Promise<ReadonlySet<string>> =>
          Promise.resolve(new Set()),
      }));
      jest.doMock('../../services/catalog-account-mcp-rows', () => ({
        projectDaemonMarketplacesCache: (data: unknown): Promise<object> =>
          Promise.resolve({
            success: true,
            data,
          }),
      }));
      jest.doMock('../../plugins/harness-install-runtime', () => ({
        itemHarnessInstallStore: {
          read: (): Promise<object> => Promise.resolve({}),
        },
        servedPluginHarnessInstalls: (): Promise<object> => Promise.resolve({}),
      }));
      (await import('../../plugins/plugin-handlers')).registerPluginHandlers();
      route = await import('../../lib/daemon-plugin-read-route');
      ({ failClosedReadFallback: fallback } =
        await import('../../lib/daemon-mcp-curated-route'));
    });
  });

  afterAll(() => {
    jest.dontMock('../../ipc/register');
    jest.dontMock('../../plugins/plugin-service');
    jest.dontMock('../../services/catalog-account-mcp-rows');
    jest.dontMock('../../plugins/harness-install-runtime');
    jest.dontMock('@canopy/core-platform');
    jest.dontMock('../electron-daemon-access');
    jest.dontMock('../electron-daemon-health');
    jest.dontMock('../../remote-control/host/bridge-window');
    jest.dontMock('../core-catalog-mutation-host');
    jest.dontMock('../../plugins/plugin-catalog-store');
    jest.dontMock('../../lib/workspace-persistence');
    loadHandler = RELEASED;
    route = RELEASED;
    fallback = RELEASED;
    ClientError = RELEASED;
    OperationError = RELEASED;
    markHostUnreachable = RELEASED;
  });

  beforeEach(() => {
    mockGet.mockReset();
    mockFilesContext
      .mockReset()
      .mockResolvedValue({ authorityId: 'local', canonicalDataRoot: dataDir });
    mockNoteFallback.mockReset();
    mockLatched = false;
    mockPlatform = 'darwin';
  });

  type Read = (
    inProcess: (outage?: boolean) => Promise<never>,
  ) => Promise<unknown>;
  const READS: ReadonlyArray<readonly [string, Read]> = [
    [
      'core.catalog.plugin.marketplaces.load (plugins:load)',
      (inProcess) => route.loadPluginMarketplacesInDaemon(undefined, inProcess),
    ],
    [
      'core.catalog.plugin.marketplaces.loadCacheOnly (plugins:loadCacheOnly)',
      (inProcess) => route.loadPluginMarketplacesCacheOnlyInDaemon(inProcess),
    ],
    [
      'core.catalog.plugin.component.read (plugins:read-component)',
      (inProcess) =>
        route.readPluginComponentInDaemon(
          {
            installLocation: '/data/plugin-cache/pkg',
            pluginSourcePath: '',
            componentFile: 'c.md',
          },
          inProcess,
        ),
    ],
    [
      'core.catalog.plugin.manifest.preview (plugins:preview-manifest)',
      (inProcess) =>
        route.previewPluginManifestInDaemon(
          { marketplaceId: 'm', pluginName: 'p' },
          inProcess,
        ),
    ],
    [
      'core.catalog.plugin.portableRefs.resolve (plugins:resolve-portable-refs)',
      (inProcess) =>
        route.resolvePortablePluginRefsInDaemon({ refs: [] }, inProcess),
    ],
    [
      'core.catalog.plugin.portableEnableRef.resolve (plugins:resolve-portable-enable-ref)',
      (inProcess) =>
        route.resolvePortableEnableRefInDaemon(
          {
            enableRef: { kind: 'plugin', marketplaceId: 'm', pluginName: 'p' },
          },
          inProcess,
        ),
    ],
    [
      'core.catalog.plugin.catalog.list (plugin-catalog:list)',
      (inProcess) => route.listPluginCatalogInDaemon('proj-1', inProcess),
    ],
    [
      'core.catalog.plugin.recommended.inspect (recommended-plugins:inspect)',
      (inProcess) =>
        route.inspectRecommendedPluginsInDaemon(
          { workspaceId: 'ws-1', worktreeId: 'wt-1' },
          inProcess,
        ),
    ],
  ];

  function serving(query: (op: string) => Promise<unknown>): string[] {
    const sent: string[] = [];
    mockGet.mockResolvedValue({
      client: {
        signal: new AbortController().signal,
        query: (op: string) => {
          sent.push(op);
          return query(op);
        },
      },
    });
    return sent;
  }

  const OUTAGES: ReadonlyArray<readonly [string, () => void, string | null]> = [
    [
      'latched unavailable',
      () => {
        mockLatched = true;
      },
      null,
    ],
    [
      'unreachable daemon',
      () => {
        mockGet.mockRejectedValue(
          markHostUnreachable(new Error('offline'), 'connection_lost'),
        );
      },
      'connection_lost',
    ],
    [
      'host setup failure',
      () => {
        mockFilesContext.mockRejectedValue(new Error('no host'));
      },
      'host_unavailable',
    ],
    [
      'session dropped under the read',
      () => {
        const controller = new AbortController();
        mockGet.mockResolvedValue({
          client: {
            signal: controller.signal,
            query: (): Promise<never> => {
              controller.abort();
              return Promise.reject(new Error('session closed'));
            },
          },
        });
      },
      'connection_lost',
    ],
    [
      'lease lapsed',
      () => {
        serving(() =>
          Promise.reject(
            new ClientError({
              kind: 'not_found',
              message: leaseMessage,
              retry: { kind: 'never' },
            }),
          ),
        );
      },
      null,
    ],
  ];

  async function settle(read: Promise<unknown>): Promise<unknown> {
    try {
      return await read;
    } catch (error) {
      return error;
    }
  }

  function refusedKind(outcome: unknown): string | undefined {
    if (outcome instanceof OperationError) return outcome.payload.kind;
    // The component read answers its channel's IPC result shape.
    if (
      typeof outcome === 'object' &&
      outcome !== null &&
      Reflect.get(outcome, 'success') === false &&
      Reflect.get(outcome, 'error') ===
        "The app's background service is unavailable. Try again in a moment."
    ) {
      return 'unavailable';
    }
    return undefined;
  }

  describe.each(READS)('%s', (_op, read) => {
    it.each(OUTAGES)(
      'refuses a %s as unavailable with nothing read in process',
      async (_name, arrange, noted) => {
        arrange();
        const inProcess = jest.fn(() =>
          Promise.reject(new Error('read in process')),
        );
        expect(
          refusedKind(await settle(read(fallback(LOCAL_WINDOW, inProcess)))),
        ).toBe('unavailable');
        expect(inProcess).not.toHaveBeenCalled();
        if (noted !== null) {
          expect(mockNoteFallback).toHaveBeenCalledWith(
            'catalog_plugin_reads',
            noted,
          );
        }
      },
    );

    it('keeps an unadvertised operation (capability_unavailable) in process', async () => {
      serving(() =>
        Promise.reject(
          new ClientError({
            kind: 'capability_unavailable',
            message: 'not served',
            retry: { kind: 'never' },
          }),
        ),
      );
      const inProcess = jest.fn(() =>
        Promise.reject(new Error('read in process')),
      );
      await settle(read(fallback(LOCAL_WINDOW, inProcess)));
      expect(inProcess).toHaveBeenCalled();
    });

    it('keeps the Remote Control path unchanged: an unreachable daemon still reads in process', async () => {
      mockGet.mockRejectedValue(
        markHostUnreachable(new Error('offline'), 'connection_lost'),
      );
      const inProcess = jest.fn(() =>
        Promise.reject(new Error('read in process')),
      );
      await settle(read(fallback(REMOTE_BRIDGE, inProcess)));
      expect(inProcess).toHaveBeenCalled();
    });
  });

  it.each(['reopen', 'service recovery', 'reopen after a failed recovery'])(
    'recovers the composer plugin picker on %s after the first plugins:load hit a latched daemon',
    async (recovery) => {
      const { JSDOM } = await import('jsdom');
      const dom = new JSDOM('<!doctype html><div id="root"></div>');
      const { document } = dom.window;
      const { act, createElement } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const host = document.querySelector('div');
      if (!host) throw new Error('Missing composer host');
      const root = createRoot(host);
      const { readIpcOperationFailure } =
        await import('@canopy/desktop-shared/ipc/operation-failure');
      let refusal: unknown;
      const loadMarketplaces = jest.fn(async () => {
        try {
          return await loadHandler({ sender: LOCAL_WINDOW });
        } catch (error) {
          refusal = error;
          throw error;
        }
      });
      const listeners = new Set<(status: { state: string }) => void>();
      const recovered = async (): Promise<void> => {
        await act(() => {
          for (const listener of listeners) listener({ state: 'ok' });
          return Promise.resolve();
        });
      };
      Object.assign(dom.window, {
        plugins: { loadMarketplaces },
        appErrors: {
          resolveOperationFailure: () => readIpcOperationFailure(refusal),
        },
        api: {
          remoteControl: { getContext: () => ({ mode: 'local' }) },
          backgroundService: {
            onStatusChanged(listener: (status: { state: string }) => void) {
              listeners.add(listener);
              return (): void => {
                listeners.delete(listener);
              };
            },
          },
        },
      });
      const restoreDomGlobals = installDomGlobals(dom.window);
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
      // Drive the real desktop host and shared menu, replacing only the floating
      // presentation so opening and closing need no browser layout.
      jest.doMock('@canopy/ui-app', composerMenuMock);
      jest.doMock(
        '@canopy/ui-shared/components',
        composerPresentationMock(createElement),
      );
      try {
        const { ComposerPlusMenu } =
          await import('../../../renderer/src/components/shared/ComposerPlusMenu');
        const toggle = async (): Promise<void> => {
          await act(() => {
            host.querySelector('button')?.click();
            return Promise.resolve();
          });
        };
        mockPlatform = 'linux';
        mockLatched = true;
        act(() =>
          root.render(
            createElement(ComposerPlusMenu, {
              dataTestIdPrefix: 'plugin-picker',
              onSelectPlugin: jest.fn(),
            }),
          ),
        );
        expect(loadMarketplaces).not.toHaveBeenCalled();
        await toggle();
        expect(loadMarketplaces).toHaveBeenCalledTimes(1);
        expect(refusal).toBeInstanceOf(OperationError);
        expect(readIpcOperationFailure(refusal)).toEqual({
          status: 'unavailable',
          retry: { kind: 'same_request' },
        });
        expect(inProcessLoad).not.toHaveBeenCalled();
        const earlyRecovery = recovery === 'reopen after a failed recovery';
        if (earlyRecovery) {
          // A recovery push can race another outage. Only one automatic
          // attempt is allowed until the user opens the picker again.
          await recovered();
          await recovered();
          expect(loadMarketplaces).toHaveBeenCalledTimes(2);
        }
        if (recovery !== 'service recovery') {
          await toggle();
          expect(listeners.size).toBe(0);
        }
        mockLatched = false;
        const sent = serving(() =>
          Promise.resolve({
            version: 2,
            marketplaces: [
              { id: 'm', plugins: [{ name: 'recovered-plugin' }] },
            ],
          }),
        );
        if (recovery === 'service recovery') await recovered();
        else await toggle();
        expect(host.textContent).toContain('recovered-plugin');
        expect(listeners.size).toBe(0);
        await recovered();
        await toggle();
        await toggle();
        expect(host.textContent).toContain('recovered-plugin');
        expect(sent).toEqual(['core.catalog.plugin.marketplaces.load']);
        expect(loadMarketplaces).toHaveBeenCalledTimes(earlyRecovery ? 3 : 2);
        expect(inProcessLoad).not.toHaveBeenCalled();
      } finally {
        act(() => root.unmount());
        jest.dontMock('@canopy/ui-app');
        jest.dontMock('@canopy/ui-shared/components');
        restoreDomGlobals();
        Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
        // A closed jsdom window outlives the case; drop the closures that
        // reach this case's scope and its module registry.
        for (const key of ['plugins', 'appErrors', 'api'])
          Reflect.deleteProperty(dom.window, key);
        dom.window.close();
      }
    },
  );

  it('routes Windows to the daemon and fails closed there too', async () => {
    expect(route.DAEMON_PLUGIN_READ_PLATFORMS.win32).toBe(true);
    mockPlatform = 'win32';
    mockLatched = true;
    const inProcess = jest.fn(() =>
      Promise.reject(new Error('read in process')),
    );
    expect(
      refusedKind(
        await settle(
          route.loadPluginMarketplacesCacheOnlyInDaemon(
            fallback(LOCAL_WINDOW, inProcess),
          ),
        ),
      ),
    ).toBe('unavailable');
    expect(inProcess).not.toHaveBeenCalled();
  });
});

import type * as ArchiveJsdom from 'jsdom';
import type * as ArchiveReact from 'react';
import type * as ArchiveReactDom from 'react-dom/client';
import type * as ArchiveOperationFailure from '@canopy/desktop-shared/ipc/operation-failure';
import type * as ArchivedExecV2NodeFs from 'node:fs';
import type * as ArchivedExecV2Promises from 'node:fs/promises';
import type * as ArchivedExecV2Os from 'node:os';
import type * as ArchivedExecV2Path from 'node:path';
import type * as ArchivedExecV2Events from 'node:events';
import type * as ArchivedExecV2DaemonReads from '../../../../../core-daemon/src/archive-execution-reads';
import type * as ArchivedExecV2Route from '../../lib/daemon-archive-execution-reads';
import type * as ArchivedExecV2Protocol from '@canopy/protocol/canopy-core';
import type * as ArchivedExecV2ChatTargets from '@canopy/protocol/chat-targets';

/**
 * CAN-9910 s20v2: the four archived-containers execution IPC reads go to the
 * daemon only, through one admission gate in main. Each handler answers
 * through the daemon's real read module with the paths the renderer always
 * got (rebuilt under main's archive folder from archive-relative replies,
 * origin values put back); nothing is read in process, and the IPC module no
 * longer imports an in-process reader. A daemon that doesn't advertise
 * version 2, is latched or unreachable, lapsed the lease or ran past the
 * deadline answers unavailable; a too-large refusal keeps its message. An
 * app-managed project is sent with layout `appManaged`. At most two reads
 * are on the daemon at once, a slot is held until the daemon answers even
 * when the caller left, a read whose caller left before the send is never
 * sent, and past four waiting per caller or sixteen in all a read is busy.
 */
describe('CAN-9910 s20v2 archived execution reads (main gate)', () => {
  type Handler = (event: unknown, request: unknown) => Promise<unknown>;
  type Query = (
    op: string,
    params: Record<string, unknown>,
    options?: { signal?: AbortSignal; metadata?: { deadlineAt?: string } },
  ) => Promise<unknown>;
  const { mkdtempSync, rmSync, readFileSync } =
    jest.requireActual<typeof ArchivedExecV2NodeFs>('node:fs');
  const { mkdir, writeFile } =
    jest.requireActual<typeof ArchivedExecV2Promises>('node:fs/promises');
  const { tmpdir } = jest.requireActual<typeof ArchivedExecV2Os>('node:os');
  const nodePath = jest.requireActual<typeof ArchivedExecV2Path>('node:path');
  const { EventEmitter } =
    jest.requireActual<typeof ArchivedExecV2Events>('node:events');
  const pjoin = (...parts: string[]): string => nodePath.join(...parts);
  const { createDaemonArchiveExecutionReadsModule } = jest.requireActual<
    typeof ArchivedExecV2DaemonReads
  >('../../../../../core-daemon/src/archive-execution-reads');
  const protocol = jest.requireActual<typeof ArchivedExecV2Protocol>(
    '@canopy/protocol/canopy-core',
  );
  const { PLAN_EXPLORE_CHAT_PROJECT_ID } = jest.requireActual<
    typeof ArchivedExecV2ChatTargets
  >('@canopy/protocol/chat-targets');
  const PROJECT = 'archived-exec-v2-project';
  const CONTAINER = 'archived-exec-v2-container';
  const DAY = 24 * 60 * 60 * 1000;

  let dataDir: string;
  let previousDataDir: string | undefined;
  let handlers: Map<string, Handler>;
  let channel: Record<'list' | 'get' | 'report' | 'log', string>;
  let daemonModule: ReturnType<typeof createDaemonArchiveExecutionReadsModule>;
  let route: typeof ArchivedExecV2Route;
  let advertised: boolean;
  let revision: number | undefined;
  let latched: boolean;
  let unreachable: boolean;
  let session: AbortController;
  let realSessions: unknown[];
  let closeHook: ((id: string) => Promise<void>) | undefined;
  let acquireHook: (() => Promise<void>) | undefined;
  let queryHook: Query | undefined;
  let sent: {
    op: string;
    params: Record<string, unknown>;
    deadlineAt?: string;
  }[];
  let markUnreachable: (error: unknown, reason: string) => unknown;
  let ClientError: new (payload: unknown) => Error;

  function executionsDir(): string {
    return pjoin(
      dataDir,
      'workspaces',
      PROJECT,
      'archived-containers',
      CONTAINER,
      'pipeline-executions',
    );
  }

  async function seed(id: string, startedAt: string): Promise<void> {
    const out = pjoin(executionsDir(), id);
    await mkdir(pjoin(out, 'logs'), { recursive: true });
    await writeFile(pjoin(out, 'report.md'), '# Report\n');
    await writeFile(pjoin(out, 'logs', 'build--compile.log'), 'one\r\ntwo\n');
    await writeFile(
      pjoin(out, 'logs', 'build--compile--attempt2--iter3--recovery1.log'),
      'retried\n',
    );
    await writeFile(
      pjoin(executionsDir(), `${id}.json`),
      JSON.stringify({
        version: 10,
        id,
        pipeline_id: 'archived-workflow',
        pipeline_name: 'Archived workflow',
        project_id: PROJECT,
        worktree_id: 'archived-worktree',
        cwd: '/live/checkout',
        env: { CANOPY_OUTPUT_DIR: out, BUILD_OUTPUT_DIR: 'dist' },
        event_name: 'dispatch',
        event_data: {
          task_ready: {
            task_path: '/live/tasks/task.md',
            plan_path: '/live/plans/plan.md',
          },
        },
        inputs: {},
        inputs_persisted: true,
        status: 'success',
        started_at: startedAt,
        completed_at: startedAt,
        report_outputs: {
          report_file: `/live/data/pipeline-executions/${id}/report.md`,
        },
        pipeline_snapshot: {
          name: 'Archived workflow',
          scope: ['directory'],
          jobs: { build: { name: 'Build', steps: [{ id: 'compile' }] } },
        },
        job_groups: {
          build: {
            kind: 'single',
            status: 'success',
            variant_job_ids: ['build'],
          },
        },
        job_definitions: {
          build: {
            logical_job_id: 'build',
            name: 'Build',
            steps: [{ id: 'compile' }],
          },
        },
        jobs: {
          build: {
            status: 'success',
            steps: {
              compile: {
                status: 'success',
                log_format_hint: 'agent',
                outputs: {
                  text_response_file: pjoin(out, 'answers', 'text.txt'),
                },
                log_file: pjoin(out, 'logs', 'build--compile.log'),
              },
            },
          },
        },
        pending_pauses: [],
      }),
    );
  }

  /** The daemon's real module behind a JSON wire that validates replies. */
  const realQuery: Query = async (op, params) => {
    const handler: unknown = Reflect.get(daemonModule.handlers.queries, op);
    if (typeof handler !== 'function') throw new Error(`no ${op}`);
    let answer: unknown;
    try {
      answer = await Reflect.apply(handler, undefined, [
        JSON.parse(JSON.stringify(params)),
        { requestId: 'v2', metadata: {}, signal: new AbortController().signal },
      ]);
    } catch (error) {
      const payload: unknown = Reflect.get(Object(error), 'payload');
      if (typeof payload === 'object' && payload !== null)
        throw new ClientError(payload);
      throw error;
    }
    const definition: unknown = Reflect.get(
      protocol.CORE_ARCHIVE_EXECUTION_QUERY_DEFINITIONS,
      op,
    );
    const result: unknown = Reflect.get(Object(definition), 'result');
    const parsed = (
      result as { safeParse: (value: unknown) => { success: boolean } }
    ).safeParse(JSON.parse(JSON.stringify(answer)));
    // The client refuses a reply that fails the operation's result schema.
    if (!parsed.success)
      throw new ClientError({
        kind: 'internal',
        message: 'Invalid result.',
        retry: { kind: 'never' },
      });
    const wire: unknown = JSON.parse(JSON.stringify(answer));
    return wire;
  };

  function newSender(): {
    event: { sender: unknown };
    destroy: () => void;
  } {
    const emitter = new EventEmitter();
    let destroyed = false;
    const sender = Object.assign(emitter, {
      isDestroyed: (): boolean => destroyed,
    });
    return {
      event: { sender },
      destroy: () => {
        destroyed = true;
        emitter.emit('destroyed');
      },
    };
  }
  let defaultSender: ReturnType<typeof newSender>;
  afterAll(() => {
    defaultSender = RELEASED;
    handlers = RELEASED;
    route = RELEASED;
    markUnreachable = RELEASED;
    ClientError = RELEASED;
  });

  function invoke(
    which: keyof typeof channel,
    request: Record<string, unknown>,
    event: { sender: unknown } = defaultSender.event,
  ): Promise<unknown> {
    const handler = handlers.get(channel[which]);
    if (!handler) throw new Error(`no handler for ${which}`);
    return handler(event, request);
  }
  const identity = { projectId: PROJECT, containerId: CONTAINER };
  /** Polls until `condition` holds: real reads take many event-loop turns. */
  const waitFor = async (condition: () => boolean): Promise<void> => {
    const until = Date.now() + 10_000;
    while (!condition()) {
      if (Date.now() > until) throw new Error('condition never held');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  async function rejection(promise: Promise<unknown>): Promise<unknown> {
    try {
      await promise;
    } catch (error) {
      return error;
    }
    throw new Error('expected a rejection');
  }
  const payloadOf = (error: unknown): unknown =>
    Reflect.get(Object(error), 'payload');

  /** A query held until the test answers it. */
  function holdQueries(): {
    outstanding: () => number;
    peak: () => number;
    answer: (index?: number) => void;
    answerAll: () => void;
  } {
    const pending: (() => void)[] = [];
    let now = 0;
    let peak = 0;
    queryHook = (op, params, options): Promise<unknown> => {
      now += 1;
      peak = Math.max(peak, now);
      return new Promise((resolve, reject) => {
        const closed = (): void => {
          now -= 1;
          reject(new Error('session closed'));
        };
        options?.signal?.addEventListener('abort', closed, { once: true });
        pending.push(() => {
          if (options?.signal?.aborted) return;
          options?.signal?.removeEventListener('abort', closed);
          now -= 1;
          realQuery(op, params, options).then(resolve, reject);
        });
      });
    };
    return {
      outstanding: () => now,
      peak: () => peak,
      answer: (index = 0) => {
        const [next] = pending.splice(index, 1);
        next?.();
      },
      answerAll: () => {
        while (pending.length > 0) pending.shift()?.();
      },
    };
  }

  beforeEach(async () => {
    dataDir = mkdtempSync(pjoin(tmpdir(), 'archived-exec-v2-'));
    previousDataDir = process.env['CANOPY_DATA_DIR'];
    process.env['CANOPY_DATA_DIR'] = dataDir;
    handlers = new Map();
    advertised = true;
    revision = 2;
    latched = false;
    unreachable = false;
    session = new AbortController();
    realSessions = [];
    closeHook = undefined;
    acquireHook = undefined;
    queryHook = undefined;
    sent = [];
    daemonModule = createDaemonArchiveExecutionReadsModule({
      dataRoot: dataDir,
    });
    defaultSender = newSender();
    jest.doMock('../../remote-control/host/bridge-window', () => ({
      isRemoteBridgeSender: (sender: unknown): boolean =>
        sender !== defaultSender.event.sender,
    }));
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../../ipc/register', () => ({
        registerIpcHandler: (name: string, handler: Handler): void => {
          handlers.set(name, handler);
        },
      }));
      jest.doMock('../electron-daemon-access', () => ({
        getElectronDaemonFilesContext: (): Promise<unknown> =>
          Promise.resolve({ authorityId: 'local' }),
        getElectronDaemonConnections: (): unknown => ({
          get: async (caller: {
            clientInstanceId: string;
          }): Promise<unknown> => {
            if (acquireHook) await acquireHook();
            if (realSessions.length) return realSessions.shift();
            if (unreachable)
              throw markUnreachable(new Error('gone'), 'connection_lost');
            return {
              close: () =>
                closeHook?.(caller.clientInstanceId) ?? Promise.resolve(),
              client: {
                connection: { transportClosed: Promise.resolve() },
                close: (): Promise<void> => Promise.resolve(),
                manifest: {
                  has: (_kind: string, op: string): boolean =>
                    advertised && op.startsWith('core.archive.'),
                  schemaRevisions: new Map(
                    revision === undefined
                      ? []
                      : Object.keys(
                          protocol.CORE_ARCHIVE_EXECUTION_QUERY_DEFINITIONS,
                        ).map((op) => [op, revision]),
                  ),
                },
                signal: session.signal,
                query: (
                  op: string,
                  params: Record<string, unknown>,
                  options?: {
                    signal?: AbortSignal;
                    metadata?: { deadlineAt?: string };
                  },
                ): Promise<unknown> => {
                  sent.push({
                    op,
                    params,
                    deadlineAt: options?.metadata?.deadlineAt,
                  });
                  return (queryHook ?? realQuery)(op, params, options);
                },
              },
            };
          },
        }),
      }));
      jest.doMock('../electron-daemon-health', () => ({
        getElectronDaemonHealth: (): unknown => ({
          setConsumerEnabled: (): void => undefined,
          isLatched: (): boolean => latched,
          noteFallback: (): void => undefined,
        }),
      }));
      ({ markUnreachable } =
        (await import('../electron-daemon-connection')) as unknown as {
          markUnreachable: typeof markUnreachable;
        });
      ({ CanopyClientError: ClientError } =
        (await import('@canopy/core-client')) as unknown as {
          CanopyClientError: typeof ClientError;
        });
      const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');
      channel = {
        list: IPC_CHANNELS.archivedContainersListExecutions,
        get: IPC_CHANNELS.archivedContainersReadExecution,
        report: IPC_CHANNELS.archivedContainersReadExecutionReport,
        log: IPC_CHANNELS.archivedContainersReadExecutionStepLog,
      };
      route = await import('../../lib/daemon-archive-execution-reads');
      const ipc = await import('../../ipc/archived-containers');
      ipc.registerArchivedContainerHandlers(
        { dispatcher: { instruction: jest.fn() }, resolveCaller: jest.fn() },
        {} as never,
      );
    });
    await mkdir(executionsDir(), { recursive: true });
    await writeFile(
      pjoin(executionsDir(), '..', 'container.json'),
      JSON.stringify({
        version: 1,
        kind: 'worktree',
        id: CONTAINER,
        projectId: PROJECT,
        name: 'Archived',
        createdAt: '2026-11-01T00:00:00.000Z',
        archivedAt: '2026-11-02T00:00:00.000Z',
        retentionDays: 60,
        expiresAt: new Date(Date.now() + 30 * DAY).toISOString(),
        chatCount: 0,
        archivedChatCount: 0,
        executionCount: 2,
        branchName: 'feature/archived',
      }),
    );
    await seed('exec-new', '2026-11-03T00:00:00.000Z');
    await seed('exec-old', '2026-11-01T00:00:00.000Z');
  });

  afterEach(() => {
    jest.dontMock('../../remote-control/host/bridge-window');
    jest.dontMock('../../ipc/register');
    jest.dontMock('../electron-daemon-access');
    jest.dontMock('../electron-daemon-health');
    if (previousDataDir === undefined) delete process.env['CANOPY_DATA_DIR'];
    else process.env['CANOPY_DATA_DIR'] = previousDataDir;
    rmSync(dataDir, { recursive: true, force: true });
    // Release the case's module registry (~450 MB) before the next one loads.
    handlers = undefined as never;
    route = undefined as never;
    daemonModule = undefined as never;
    markUnreachable = undefined as never;
    ClientError = undefined as never;
  });

  it('answers all four reads from the daemon with the paths the renderer always got', async () => {
    const before = Date.now();
    const out = pjoin(executionsDir(), 'exec-new');
    const list = (await invoke('list', identity)) as {
      executions: { id: string; cwd: string }[];
      statesById: Record<string, Record<string, unknown>>;
    };
    expect(list.executions.map((entry) => [entry.id, entry.cwd])).toEqual([
      ['exec-new', '/live/checkout'],
      ['exec-old', '/live/checkout'],
    ]);
    const state = list.statesById['exec-new'];
    expect(state).toMatchObject({
      cwd: '/live/checkout',
      env: { CANOPY_OUTPUT_DIR: out, BUILD_OUTPUT_DIR: 'dist' },
      event_data: {
        task_ready: {
          task_path: '/live/tasks/task.md',
          plan_path: '/live/plans/plan.md',
        },
      },
      report_outputs: { report_file: pjoin(out, 'report.md') },
      jobs: {
        build: {
          steps: {
            compile: {
              outputs: {
                text_response_file: pjoin(out, 'answers', 'text.txt'),
              },
              log_file: pjoin(out, 'logs', 'build--compile.log'),
            },
          },
        },
      },
    });
    expect(
      await invoke('get', { ...identity, executionId: 'exec-new' }),
    ).toEqual(state);
    expect(
      await invoke('report', {
        ...identity,
        executionId: 'exec-new',
        kind: 'text',
      }),
    ).toEqual({ content: '# Report\n', filePath: pjoin(out, 'report.md') });
    // A legacy run saved without its inputs still reads as not persisted.
    const legacy = JSON.parse(
      readFileSync(pjoin(executionsDir(), 'exec-old.json'), 'utf8'),
    ) as Record<string, unknown>;
    delete legacy.inputs;
    delete legacy.inputs_persisted;
    await writeFile(
      pjoin(executionsDir(), 'exec-old.json'),
      JSON.stringify(legacy),
    );
    expect(
      await invoke('get', { ...identity, executionId: 'exec-old' }),
    ).toMatchObject({ inputs: {}, inputs_persisted: false });
    // The renderer passes back the log path it was given.
    expect(
      await invoke('log', {
        ...identity,
        executionId: 'exec-new',
        jobId: 'build',
        stepId: 'compile',
        logFilePath: pjoin(out, 'logs', 'build--compile.log'),
      }),
    ).toEqual({ lines: ['one', 'two'] });
    expect(
      await invoke('log', {
        ...identity,
        executionId: 'exec-new',
        jobId: 'build',
        stepId: 'compile',
        attempt: 2,
        iteration: 3,
        recovery: 1,
      }),
    ).toEqual({ lines: ['retried'] });
    expect(sent.map((entry) => entry.op)).toEqual([
      'core.archive.execution.list',
      'core.archive.execution.get',
      'core.archive.execution.report.read',
      'core.archive.execution.get',
      'core.archive.execution.log.read',
      'core.archive.execution.log.read',
    ]);
    expect(sent[4]?.params.locator).toEqual({
      kind: 'relativePath',
      relativePath: 'logs/build--compile.log',
    });
    for (const entry of sent) {
      expect(entry.params.layout).toBe('workspace');
      // No host path is sent.
      expect(JSON.stringify(entry.params)).not.toContain(dataDir);
      const deadline = Date.parse(entry.deadlineAt ?? '');
      expect(deadline).toBeGreaterThanOrEqual(before + 29_000);
      expect(deadline).toBeLessThanOrEqual(Date.now() + 30_000);
    }
    // The IPC module reads no archive file itself.
    const source = readFileSync(
      pjoin(__dirname, '..', '..', 'ipc', 'archived-containers.ts'),
      'utf8',
    );
    for (const reader of [
      'loadExecutionState',
      'listExecutionSummariesWithStates',
      'readArchivedContainerFile',
      'getStepLogFilePath',
    ])
      expect(source).not.toContain(reader);
  });

  it('refuses unavailable, never in process, and keeps the archive refusal messages', async () => {
    const reads: [keyof typeof channel, Record<string, unknown>][] = [
      ['list', identity],
      ['get', { ...identity, executionId: 'exec-new' }],
      ['report', { ...identity, executionId: 'exec-new', kind: 'text' }],
      [
        'log',
        {
          ...identity,
          executionId: 'exec-new',
          jobId: 'build',
          stepId: 'compile',
        },
      ],
    ];
    const expectUnavailable = async (): Promise<void> => {
      for (const [which, request] of reads)
        expect(
          payloadOf(await rejection(invoke(which, request))),
        ).toMatchObject({
          kind: 'unavailable',
          retry: { kind: 'same_request' },
        });
    };
    advertised = false;
    await expectUnavailable();
    advertised = true;
    // A daemon serving only an older shape is not sent to.
    revision = undefined;
    await expectUnavailable();
    expect(sent).toEqual([]);
    revision = 2;
    latched = true;
    await expectUnavailable();
    latched = false;
    unreachable = true;
    await expectUnavailable();
    unreachable = false;
    expect(sent).toEqual([]);
    // A lapsed lease.
    queryHook = (): Promise<unknown> =>
      Promise.reject(
        new ClientError({
          kind: 'not_found',
          message: 'lapsed',
          retry: { kind: 'never' },
        }),
      );
    await expectUnavailable();
    // An explicit deadline reply is unavailable and frees its slot immediately.
    queryHook = (): Promise<unknown> =>
      Promise.reject(
        new ClientError({
          kind: 'deadline_exceeded',
          message: 'late',
          retry: { kind: 'same_request' },
        }),
      );
    for (const [which, request] of reads.slice(0, 2))
      expect(payloadOf(await rejection(invoke(which, request)))).toMatchObject({
        kind: 'unavailable',
      });
    queryHook = undefined;
    const before = sent.length;
    const afterDeadline = holdQueries();
    const nextReads = [invoke('list', identity), invoke('list', identity)];
    await sleep(100);
    const admitted = sent.length - before;
    await drain(afterDeadline, nextReads);
    expect(admitted).toBe(2);
    queryHook = undefined;
    // A request the wire would refuse never takes a slot.
    const count = sent.length;
    expect(
      String(
        Reflect.get(
          Object(
            await rejection(
              invoke('log', {
                ...identity,
                executionId: 'exec-new',
                jobId: 'build',
                stepId: 's'.repeat(600),
              }),
            ),
          ),
          'message',
        ),
      ),
    ).toBe('Invalid archived execution request');
    expect(sent.length).toBe(count);
    queryHook = undefined;
    // The slots all came back: a read now goes through.
    expect(
      await invoke('get', { ...identity, executionId: 'exec-new' }),
    ).toMatchObject({ id: 'exec-new' });
    // Too large keeps the daemon's message, and nothing reads it in process.
    daemonModule = createDaemonArchiveExecutionReadsModule({
      dataRoot: dataDir,
      maxFileBytes: 64,
    });
    const tooLarge = await rejection(
      invoke('get', { ...identity, executionId: 'exec-new' }),
    );
    expect(tooLarge).toBeInstanceOf(Error);
    expect(payloadOf(tooLarge)).toMatchObject({
      kind: 'resource_exhausted',
      code: 'core.archive.execution.tooLarge',
      message: 'The archived execution file is too large to read.',
    });
    expect(
      String(
        Reflect.get(
          Object(
            await rejection(
              invoke('get', { ...identity, executionId: 'exec-none' }),
            ),
          ),
          'message',
        ),
      ),
    ).toBe('Execution exec-none was not found');
  });

  it('sends an app-managed project with its layout, never a folder', async () => {
    queryHook = (): Promise<unknown> =>
      Promise.resolve({ pathForm: 'archiveRelative', states: [], omitted: [] });
    expect(
      await invoke('list', {
        projectId: PLAN_EXPLORE_CHAT_PROJECT_ID,
        containerId: CONTAINER,
      }),
    ).toEqual({ executions: [], statesById: {} });
    expect(sent[0]?.params).toEqual({
      workspaceId: PLAN_EXPLORE_CHAT_PROJECT_ID,
      archiveId: CONTAINER,
      layout: 'appManaged',
    });
  });

  /** Answers held reads until every one of `promises` settles. */
  async function drain(
    held: ReturnType<typeof holdQueries>,
    promises: Promise<unknown>[],
  ): Promise<PromiseSettledResult<unknown>[]> {
    let done = false;
    const all = Promise.allSettled(promises).then((results) => {
      done = true;
      return results;
    });
    while (!done) {
      held.answerAll();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return all;
  }
  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms));

  it('keeps two reads on the daemon, holds a slot until it answers, and never sends a read whose caller left', async () => {
    const held = holdQueries();
    const get = { ...identity, executionId: 'exec-new' };
    const first = invoke('list', identity);
    const second = invoke('get', get);
    const third = invoke('report', { ...get, kind: 'text' });
    await waitFor(() => sent.length === 2);
    await sleep(50);
    expect(sent.length).toBe(2);
    held.answer();
    await first;
    await waitFor(() => sent.length === 3);
    expect(held.outstanding()).toBe(2);
    await drain(held, [second, third]);
    expect(held.peak()).toBe(2);

    // Abort after send: the caller is cancelled at once, and its slot stays
    // taken until the daemon answers.
    const leaving = newSender();
    const sentThenLeft = invoke('get', get, leaving.event);
    const other = invoke('get', get);
    const waitingRead = invoke('list', identity);
    await waitFor(() => sent.length === 5);
    leaving.destroy();
    expect(payloadOf(await rejection(sentThenLeft))).toMatchObject({
      kind: 'cancelled',
    });
    await sleep(50);
    expect(sent.length).toBe(5);
    held.answer();
    await waitFor(() => sent.length === 6);
    expect(
      (await drain(held, [other, waitingRead])).map((entry) => entry.status),
    ).toEqual(['fulfilled', 'fulfilled']);

    // Abort while the session is acquired: never sent, the slot freed.
    let release: () => void = () => undefined;
    acquireHook = (): Promise<void> =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    const gone = newSender();
    const neverSent = invoke('get', get, gone.event);
    await sleep(50);
    gone.destroy();
    acquireHook = undefined;
    release();
    expect(payloadOf(await rejection(neverSent))).toMatchObject({
      kind: 'cancelled',
    });
    const count = sent.length;
    const a = invoke('get', get);
    const b = invoke('get', get);
    await waitFor(() => sent.length === count + 2);
    await drain(held, [a, b]);
    expect(sent.length).toBe(count + 2);

    // The session closes under a read: unavailable, the slot freed once.
    queryHook = (): Promise<unknown> => {
      session.abort();
      return Promise.reject(new Error('closed'));
    };
    expect(payloadOf(await rejection(invoke('get', get)))).toMatchObject({
      kind: 'unavailable',
    });
    session = new AbortController();
    const again = holdQueries();
    const before = sent.length;
    const reads = [invoke('get', get), invoke('get', get), invoke('get', get)];
    await waitFor(() => sent.length === before + 2);
    await sleep(50);
    expect(sent.length).toBe(before + 2);
    await drain(again, reads);
    expect(again.peak()).toBe(2);

    // A daemon latched while a read waited: refused, never sent.
    const latching = holdQueries();
    const first2 = invoke('get', get);
    const second2 = invoke('get', get);
    const queued = invoke('get', get);
    await waitFor(() => latching.outstanding() === 2);
    const sentBefore = sent.length;
    latched = true;
    latching.answer();
    expect(payloadOf(await rejection(queued))).toMatchObject({
      kind: 'unavailable',
    });
    expect(sent.length).toBe(sentBefore);
    latched = false;
    await drain(latching, [first2, second2]);
  });

  it('waits for the actual duplex close after both client receive loops end', async () => {
    const operation = 'core.archive.execution.get';
    const connect = async (): Promise<{
      server: Awaited<ReturnType<typeof createInMemoryFramedPair>>['server'];
      client: { close(): Promise<void> };
      clientWire: Duplex;
      close: () => Promise<void>;
      finish: () => void;
    }> => {
      const {
        client: connection,
        server,
        clientWire,
      } = await createInMemoryFramedPair();
      if (!(clientWire instanceof Duplex)) throw new Error('expected duplex');
      const connecting = createCanopyClient({
        connection,
        clientName: 'archive-test',
        clientVersion: '1.0.0',
        definitions: {
          queries: protocol.CORE_ARCHIVE_EXECUTION_QUERY_DEFINITIONS,
          instructions: {},
          streams: {},
        },
      });
      const init = await server.receive();
      if (!('id' in init) || init.id == null)
        throw new Error('missing initialize');
      await server.send({
        jsonrpc: '2.0',
        id: init.id,
        result: {
          runtime: {
            runtimeId: 'runtime',
            hostId: 'host',
            authorityId: 'local',
            profile: 'core+worker',
            daemonEpoch: 'epoch',
            protocolVersions: [1],
            state: 'ready',
            buildVersion: '1.0.0',
          },
          selectedProtocolVersion: 1,
          capabilities: {
            operations: [operation],
            events: [],
            streams: [],
            schemaRevisions: { [operation]: 2 },
          },
          limits: {},
          authentication: { required: true, methods: [] },
        },
      });
      const client = await connecting;
      // Delay the duplex close event independently of EOF, shutdown and lease cleanup.
      let finish: (() => void) | undefined;
      const destroy = clientWire._destroy.bind(clientWire);
      clientWire._destroy = (error, done): void => {
        finish = (): void => destroy(error, done);
      };
      const close = jest.fn(() => client.close());
      realSessions.push({ client, close });
      return {
        server,
        client,
        clientWire,
        close,
        finish: (): void => {
          finish?.();
          finish = undefined;
        },
      };
    };
    const peers = [await connect(), await connect()];
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const pending = Array.from({ length: 3 }, () =>
      invoke('get', { ...identity, executionId: 'exec-new' }).catch(payloadOf),
    );
    try {
      for (const peer of peers)
        expect(await peer.server.receive()).toMatchObject({
          method: operation,
        });
      await jest.advanceTimersByTimeAsync(30_000);
      for (const peer of peers) {
        expect(peer.close).toHaveBeenCalledTimes(1);
        await peer.client.close();
        expect(peer.clientWire.closed).toBe(false);
      }
      expect(await Promise.all(pending.slice(0, 2))).toMatchObject([
        { kind: 'unavailable' },
        { kind: 'unavailable' },
      ]);
      await jest.advanceTimersByTimeAsync(0);
      expect(sent).toHaveLength(0);
      peers[0].finish();
      await jest.advanceTimersByTimeAsync(0);
      expect(sent).toHaveLength(1);
      expect(peers[1].clientWire.closed).toBe(false);
    } finally {
      for (const peer of peers) peer.finish();
      jest.useRealTimers();
      await Promise.all(pending);
    }
  });

  it('aborts unanswered queries and releases both slots at the wire deadline', async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const closing = new Map<string, () => void>();
    closeHook = (id): Promise<void> =>
      new Promise<void>((resolve) => {
        closing.set(id, resolve);
      });
    const held = holdQueries();
    const hold = queryHook;
    queryHook = (op, params, options): Promise<unknown> => {
      signals.push(options?.signal);
      if (!hold) throw new Error('expected held queries');
      return hold(op, params, options);
    };
    const get = { ...identity, executionId: 'exec-new' };
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const pending = Array.from({ length: 3 }, () =>
      invoke('get', get).catch(payloadOf),
    );
    try {
      await jest.advanceTimersByTimeAsync(0);
      expect(sent).toHaveLength(2);
      await jest.advanceTimersByTimeAsync(29_999);
      expect(sent).toHaveLength(2);
      await jest.advanceTimersByTimeAsync(1);
      expect(sent).toHaveLength(2);
      expect(closing.size).toBe(2);
      expect(closing.has('electron-main:archive-list-reads')).toBe(false);
      for (const finish of closing.values()) finish();
      await jest.advanceTimersByTimeAsync(0);
      expect(sent).toHaveLength(3);
      expect(held.peak()).toBe(2);
      expect(signals.map((signal) => signal?.aborted)).toEqual([
        true,
        true,
        false,
      ]);
      expect(await Promise.all(pending.slice(0, 2))).toMatchObject([
        { kind: 'unavailable' },
        { kind: 'unavailable' },
      ]);
    } finally {
      for (const finish of closing.values()) finish();
      jest.useRealTimers();
      await drain(held, pending);
    }
  });

  it('shows the same truncated log prefix locally and through the tunnel', async () => {
    daemonModule = createDaemonArchiveExecutionReadsModule({
      dataRoot: dataDir,
      maxLogLines: 1,
    });
    const request = {
      ...identity,
      executionId: 'exec-new',
      jobId: 'build',
      stepId: 'compile',
    };
    const remote = newSender().event;
    expect(await invoke('log', request)).toEqual({
      lines: ['one'],
      truncatedBytes: 5,
      truncated: true,
    });
    expect(await invoke('log', request, remote)).toEqual({
      lines: ['one'],
      truncated: true,
      truncatedBytes: 5,
    });
    const report = { ...identity, executionId: 'exec-new', kind: 'text' };
    queryHook = (): Promise<unknown> =>
      Promise.resolve({
        content: 'tail',
        relativePath: 'report.md',
        truncated: true,
      });
    expect(await invoke('report', report)).toHaveProperty('truncated', true);
    expect(await invoke('report', report, remote)).not.toHaveProperty(
      'truncated',
    );
  });

  it('keeps children reachable when their parent exceeds the state cap', async () => {
    const { archivedRootRuns } = jest.requireActual<{
      archivedRootRuns: (
        entries: { id: string; parent_execution_id?: string }[],
      ) => { id: string }[];
    }>('../../../renderer/src/lib/pipelineRunRowState');
    const child = pjoin(executionsDir(), 'exec-new.json');
    await writeFile(
      child,
      JSON.stringify({
        ...JSON.parse(readFileSync(child, 'utf8')),
        parent_execution_id: 'exec-old',
      }),
    );
    async function visibleIds(): Promise<string[]> {
      const { executions } = (await invoke('list', identity)) as {
        executions: { id: string; parent_execution_id?: string }[];
      };
      return archivedRootRuns(executions).map((run) => run.id);
    }
    expect(await visibleIds()).toEqual(['exec-old']);
    await jest
      .requireActual<typeof ArchivedExecV2Promises>('node:fs/promises')
      .truncate(pjoin(executionsDir(), 'exec-old.json'), 16 * 1024 * 1024 + 1);
    expect(await visibleIds()).toEqual(['exec-new']);
    const parent = { executionId: 'exec-old', reason: 'tooLarge' };
    expect(await invoke('list', identity)).toMatchObject({
      executions: [{ id: 'exec-new' }],
      omitted: [parent],
    });
    expect(
      await invoke('list', identity, newSender().event),
    ).not.toHaveProperty('omitted');

    // With no readable states the notice still replaces the empty-history copy.
    await writeFile(child, '{');
    const allOmitted = await invoke('list', identity);
    expect(allOmitted).toMatchObject({ executions: [], statesById: {} });
    expect(allOmitted).toHaveProperty(
      'omitted',
      expect.arrayContaining([
        parent,
        { executionId: 'exec-new', reason: 'invalid' },
      ]),
    );
  });

  it.each([
    'busy',
    'unavailable',
    'tunneled busy',
    'tunneled never',
    'tunneled unavailable',
  ])(
    'shows %s on archived log remount and retries only a busy refusal',
    async (failure) => {
      const { JSDOM } = jest.requireActual<typeof ArchiveJsdom>('jsdom');
      const dom = new JSDOM('<div></div>');
      const restoreDomGlobals = installDomGlobals(dom.window);
      const { act, createElement } =
        jest.requireActual<typeof ArchiveReact>('react');
      const { createRoot } =
        jest.requireActual<typeof ArchiveReactDom>('react-dom/client');
      type LogView = {
        lines: string[];
        loading: boolean;
        failure?: string;
        retry?: () => void;
        truncatedBytes?: number;
      };
      const {
        useArchivedStepLog,
        archivedStepLogMessage,
        archivedStepLogFooter,
      } = jest.requireActual<{
        useArchivedStepLog: (
          source: typeof identity,
          log: typeof step,
        ) => LogView;
        archivedStepLogMessage: (view: LogView) => string | undefined;
        archivedStepLogFooter: (view: LogView) => string | undefined;
      }>(
        '../../../renderer/src/components/activity/details/useArchivedStepLog',
      );
      const step = {
        executionId: 'exec-new',
        jobId: 'build',
        stepId: 'compile',
        attempt: 1,
        iteration: 1,
      };
      const root = createRoot(dom.window.document.body);
      const held = holdQueries();
      const pending = Array.from({ length: 6 }, () =>
        invoke('log', { ...identity, ...step }),
      );
      await waitFor(() => sent.length === 2);
      const error = await rejection(invoke('log', { ...identity, ...step }));
      expect(payloadOf(error)).toMatchObject({
        code: 'core.archive.execution.busy',
      });
      const { readIpcOperationFailure } = jest.requireActual<
        typeof ArchiveOperationFailure
      >('@canopy/desktop-shared/ipc/operation-failure');
      let advice: unknown =
        failure === 'busy' ? readIpcOperationFailure(error) : undefined;
      if (failure.startsWith('tunneled')) {
        const { readRemoteOperationFailure } =
          await import('@canopy/protocol/remote-control');
        const { RpcRemoteError } =
          await import('../../remote-control/transport/rpc-peer');
        const { toIpcRejection } =
          await import('../../ipc/app-error-rejection');
        const { decodeIpcAppError } =
          await import('@canopy/desktop-shared/ipc/app-error-rejection');
        const decode = (reason: Error): ReturnType<typeof decodeIpcAppError> =>
          decodeIpcAppError(
            `Error invoking remote method '${channel.log}': ${String(reason)}`,
          );
        const projected = readRemoteOperationFailure(
          decode(toIpcRejection(channel.log, error)),
        );
        expect(projected).toEqual({
          status: 'resource_exhausted',
          retry: { kind: 'same_request' },
        });
        if (!projected) throw new Error('missing busy advice');
        if (failure === 'tunneled never') projected.retry.kind = 'never';
        if (failure === 'tunneled unavailable')
          projected.status = 'unavailable';
        const remote = new RpcRemoteError(
          'remote',
          undefined,
          undefined,
          projected,
        );
        const decoded = decode(toIpcRejection(channel.log, remote));
        advice = decoded?.operationFailure;
        expect(advice).toEqual({ ...projected, effects: 'unknown' });
      }
      const readExecutionStepLog = jest.fn(
        (): Promise<{ lines: string[] }> =>
          Promise.reject(
            new Error('Error invoking remote method: ' + String(error)),
          ),
      );
      Object.assign(dom.window, {
        api: { archivedContainers: { readExecutionStepLog } },
        appErrors: {
          resolveOperationFailure: () => advice,
        },
      });
      let retry: (() => void) | undefined;
      function ExpandedStep(): string {
        const log = useArchivedStepLog(identity, step);
        retry = log.retry;
        return (
          archivedStepLogMessage(log) ??
          (log.loading ? 'loading' : log.lines.join(','))
        );
      }
      try {
        jest.useFakeTimers();
        if (failure === 'unavailable')
          readExecutionStepLog.mockRejectedValueOnce(
            new Error('Invalid archived output path'),
          );
        await act(() =>
          Promise.resolve(root.render(createElement(ExpandedStep))),
        );
        if (failure !== 'busy' && failure !== 'tunneled busy') {
          await act(async () => {
            await jest.advanceTimersByTimeAsync(5000);
          });
          expect(dom.window.document.body.textContent).toMatch(
            /log is unavailable/,
          );
          expect(readExecutionStepLog).toHaveBeenCalledTimes(1);
          return;
        }
        expect(dom.window.document.body.textContent).toMatch(/Trying again/);
        expect(readExecutionStepLog).toHaveBeenCalledTimes(1);
        await act(async () => {
          await jest.advanceTimersByTimeAsync(249);
        });
        expect(readExecutionStepLog).toHaveBeenCalledTimes(1);
        await act(async () => {
          await jest.advanceTimersByTimeAsync(1);
        });
        expect(readExecutionStepLog).toHaveBeenCalledTimes(2);
        await act(async () => {
          await jest.advanceTimersByTimeAsync(5000);
        });
        expect(dom.window.document.body.textContent).toMatch(
          /log is unavailable/,
        );
        expect(readExecutionStepLog).toHaveBeenCalledTimes(2);
        expect(retry).toBeDefined();
        readExecutionStepLog.mockResolvedValueOnce({ lines: ['manual'] });
        await act(() => Promise.resolve(retry?.()));
        expect(dom.window.document.body.textContent).toBe('manual');
        expect(readExecutionStepLog).toHaveBeenCalledTimes(3);
        expect(
          archivedStepLogFooter({
            lines: ['prefix'],
            loading: false,
            truncatedBytes: 4096,
          }),
        ).toBe('Log truncated - showing the first 4 KB');
        await act(() => Promise.resolve(root.render(null)));
        readExecutionStepLog
          .mockRejectedValueOnce(error)
          .mockResolvedValueOnce({ lines: ['one', 'two'] });
        await act(() =>
          Promise.resolve(root.render(createElement(ExpandedStep))),
        );
        expect(dom.window.document.body.textContent).toMatch(/Trying again/);
        await act(async () => {
          await jest.advanceTimersByTimeAsync(5000);
        });
        expect(dom.window.document.body.textContent).toBe('one,two');
        expect(readExecutionStepLog).toHaveBeenCalledTimes(5);
      } finally {
        await act(() => Promise.resolve(root.unmount()));
        jest.useRealTimers();
        // A closed jsdom window outlives the case. Its api and appErrors
        // closures reach this case's scope and so its module registry.
        Reflect.deleteProperty(dom.window, 'api');
        Reflect.deleteProperty(dom.window, 'appErrors');
        dom.window.close();
        restoreDomGlobals();
        await drain(held, pending);
      }
    },
  );

  it('refuses busy past four waiting per caller and sixteen in all', async () => {
    const held = holdQueries();
    const get = { ...identity, executionId: 'exec-new' };
    const pending: Promise<unknown>[] = [];
    for (let index = 0; index < 6; index += 1) pending.push(invoke('get', get));
    await waitFor(() => sent.length === 2);
    const busy = {
      kind: 'resource_exhausted',
      code: 'core.archive.execution.busy',
    };
    expect(payloadOf(await rejection(invoke('get', get)))).toMatchObject(busy);
    for (let other = 0; other < 3; other += 1) {
      const caller = newSender();
      for (let index = 0; index < 4; index += 1)
        pending.push(invoke('get', get, caller.event));
    }
    await sleep(20);
    expect(
      payloadOf(await rejection(invoke('get', get, newSender().event))),
    ).toMatchObject(busy);
    expect(held.outstanding()).toBe(2);
    const settled = await drain(held, pending);
    expect(settled.every((entry) => entry.status === 'fulfilled')).toBe(true);
    expect(held.peak()).toBe(2);
  });

  it('rebuilds archive-relative paths under the archive, drops a climbing one, and keeps win32 separators off the wire', async () => {
    const served = {
      id: 'exec-1',
      pipeline_id: 'p',
      status: 'success' as const,
      pipeline_snapshot: {},
      version: 10,
      job_groups: {},
      job_definitions: {},
      started_at: '2026-11-01T00:00:00.000Z',
      jobs: {
        build: {
          steps: {
            ok: { log_file: 'logs/ok.log' },
            climb: { log_file: '../../escape.log' },
          },
        },
      },
      report_outputs: { report_file: 'report.md' },
      pathForm: 'archiveRelative' as const,
      origin: { cwd: 'C:\\live\\checkout' },
    };
    const win = route.rehydrateArchivedExecutionRecord(
      served,
      'C:\\data\\archive\\pipeline-executions',
      nodePath.win32,
    );
    expect(win).toMatchObject({
      cwd: 'C:\\live\\checkout',
      report_outputs: {
        report_file:
          'C:\\data\\archive\\pipeline-executions\\exec-1\\report.md',
      },
      jobs: {
        build: {
          steps: {
            ok: {
              log_file:
                'C:\\data\\archive\\pipeline-executions\\exec-1\\logs\\ok.log',
            },
            climb: {},
          },
        },
      },
    });
    expect(
      Reflect.get(
        Object(
          Reflect.get(Object(Reflect.get(Object(win.jobs), 'build')), 'steps'),
        ),
        'climb',
      ),
    ).toEqual({});
    const request = {
      projectId: PROJECT,
      containerId: CONTAINER,
      executionId: 'exec-1',
      jobId: 'build',
      stepId: 'ok',
    };
    expect(
      route.archivedStepLogLocator(
        {
          ...request,
          logFilePath:
            'C:\\data\\archive\\pipeline-executions\\exec-1\\logs\\ok.log',
        },
        nodePath.win32,
      ),
    ).toEqual({ kind: 'relativePath', relativePath: 'logs/ok.log' });
    // A recorded path that climbs out is refused, as main always refused it;
    // without one the step's own log is read.
    expect(() =>
      route.archivedStepLogLocator(
        { ...request, logFilePath: '/x/exec-1/../../escape.log' },
        nodePath.posix,
      ),
    ).toThrow('Invalid archived output path');
    expect(route.archivedStepLogLocator(request, nodePath.posix)).toEqual({
      kind: 'step',
      jobId: 'build',
      stepId: 'ok',
    });
    // A reply naming an absolute path fails the wire schema: internal.
    expect(
      protocol.ArchiveExecutionReportReadResultSchema.safeParse({
        content: '',
        relativePath: '/etc/passwd',
        truncated: false,
      }).success,
    ).toBe(false);
    expect(
      protocol.ArchiveExecutionGetResultSchema.safeParse({
        execution: { ...served, cwd: '/live/checkout' },
      }).success,
    ).toBe(false);
    queryHook = (): Promise<unknown> =>
      Promise.reject(
        new ClientError({
          kind: 'internal',
          message: 'Invalid result.',
          retry: { kind: 'never' },
        }),
      );
    expect(
      payloadOf(
        await rejection(
          invoke('report', {
            ...identity,
            executionId: 'exec-new',
            kind: 'text',
          }),
        ),
      ),
    ).toMatchObject({ kind: 'internal' });
    // An answer for another execution is refused.
    queryHook = async (op, params, options): Promise<unknown> => {
      const answer = await realQuery(
        op,
        { ...params, executionId: 'exec-old' },
        options,
      );
      return answer;
    };
    expect(
      payloadOf(
        await rejection(
          invoke('get', { ...identity, executionId: 'exec-new' }),
        ),
      ),
    ).toMatchObject({ kind: 'internal' });
  });

  /** CAN-9910 S-AP: archived-containers:list-plans is the fifth read on the daemon. */
  const plansChannel = 'archived-containers:list-plans';
  const containerDir = (): string => pjoin(executionsDir(), '..');
  const plan = (id: string, updatedAt: string): Record<string, unknown> => ({
    id,
    projectId: PROJECT,
    worktreeId: 'archived-worktree',
    source: 'claude',
    title: `Plan ${id}`,
    content: '# Plan\n',
    reviewStatus: 'pending',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt,
    latestRevisionNumber: 1,
    revisions: [
      {
        revisionNumber: 1,
        content: '# Plan\n',
        source: 'claude',
        reviewStatus: 'pending',
        createdAt: '2026-11-01T00:00:00.000Z',
      },
    ],
    linkedExecutionIds: ['exec-new'],
    sourceFilePath: 'docs/plan.md',
    futureField: { kept: [1, 'two'] },
  });
  const writePlans = (body: unknown): Promise<void> =>
    writeFile(
      pjoin(containerDir(), 'tracked-plans.json'),
      typeof body === 'string' ? body : JSON.stringify(body),
    );
  const listPlans = (
    request: Record<string, unknown> = identity,
    event: { sender: unknown } = defaultSender.event,
  ): Promise<unknown> => {
    const handler = handlers.get(plansChannel);
    if (!handler) throw new Error('no list-plans handler');
    return handler(event, request);
  };

  it('answers list-plans from the daemon, newest first, with the stored plans byte for byte on every transport', async () => {
    const older = plan('plan-old', '2026-11-01T00:00:00.000Z');
    const newer = plan('plan-new', '2026-11-03T00:00:00.000Z');
    const middle = plan('plan-mid', '2026-11-02T00:00:00.000Z');
    await writePlans({ version: 1, plans: [older, newer, middle] });
    const expected = JSON.stringify({ plans: [newer, middle, older] });
    expect(JSON.stringify(await listPlans())).toBe(expected);
    // A Remote Control bridge's tunnelled read takes the same route and DTO.
    const bridge = newSender();
    expect(JSON.stringify(await listPlans(identity, bridge.event))).toBe(
      expected,
    );
    expect(sent.map((entry) => [entry.op, entry.params])).toEqual([
      [
        'core.archive.plan.list',
        { workspaceId: PROJECT, archiveId: CONTAINER, layout: 'workspace' },
      ],
      [
        'core.archive.plan.list',
        { workspaceId: PROJECT, archiveId: CONTAINER, layout: 'workspace' },
      ],
    ]);
    for (const entry of sent)
      expect(JSON.stringify(entry.params)).not.toContain(dataDir);
    // Advertised by the archive module at the reads' version.
    expect(protocol.CORE_ARCHIVE_EXECUTION_SCHEMA_REVISIONS).toMatchObject({
      'core.archive.plan.list': 2,
    });
    // The IPC module reads no captured plans file itself.
    const source = readFileSync(
      pjoin(__dirname, '..', '..', 'ipc', 'archived-containers.ts'),
      'utf8',
    );
    expect(source).not.toContain('readArchivedContainerTrackedPlans');
  });

  it('answers a missing or damaged plans capture with no plans, refuses one over the cap typed and keeps the container refusal', async () => {
    expect(await listPlans()).toEqual({ plans: [] });
    await writePlans('{"version":1,"plans":[');
    expect(await listPlans()).toEqual({ plans: [] });
    await writePlans({ version: 2, plans: [] });
    expect(await listPlans()).toEqual({ plans: [] });
    // One unreadable plan empties the capture, as main always read it.
    await writePlans({
      version: 1,
      plans: [plan('plan-ok', '2026-11-01T00:00:00.000Z'), { id: 'broken' }],
    });
    expect(await listPlans()).toEqual({ plans: [] });
    await writePlans({
      version: 1,
      plans: [plan('plan-ok', '2026-11-01T00:00:00.000Z')],
    });
    expect(await listPlans()).toMatchObject({ plans: [{ id: 'plan-ok' }] });
    expect(
      String(
        Reflect.get(
          Object(
            await rejection(
              listPlans({ projectId: PROJECT, containerId: 'missing' }),
            ),
          ),
          'message',
        ),
      ),
    ).toBe('Archived container missing was not found');
    // Over the per-file cap: a typed refusal, never a truncated JSON.
    daemonModule = createDaemonArchiveExecutionReadsModule({
      dataRoot: dataDir,
      maxFileBytes: 64,
    });
    expect(payloadOf(await rejection(listPlans()))).toMatchObject({
      kind: 'resource_exhausted',
      code: 'core.archive.execution.tooLarge',
    });
    // An expired container is not found, as for the execution reads.
    daemonModule = createDaemonArchiveExecutionReadsModule({
      dataRoot: dataDir,
      now: () => Date.now() + 365 * DAY,
    });
    expect(
      String(Reflect.get(Object(await rejection(listPlans())), 'message')),
    ).toBe(`Archived container ${CONTAINER} was not found`);
  });

  it('refuses list-plans unavailable, never in process, when the daemon cannot serve it', async () => {
    await writePlans({
      version: 1,
      plans: [plan('plan-ok', '2026-11-01T00:00:00.000Z')],
    });
    const expectUnavailable = async (): Promise<void> =>
      expect(payloadOf(await rejection(listPlans()))).toMatchObject({
        kind: 'unavailable',
        retry: { kind: 'same_request' },
      });
    advertised = false;
    await expectUnavailable();
    advertised = true;
    revision = undefined;
    await expectUnavailable();
    revision = 2;
    latched = true;
    await expectUnavailable();
    latched = false;
    unreachable = true;
    await expectUnavailable();
    unreachable = false;
    expect(sent).toEqual([]);
  });

  it('sends list-plans for an app-managed project with its layout, never a folder', async () => {
    queryHook = (): Promise<unknown> => Promise.resolve({ plans: [] });
    expect(
      await listPlans({
        projectId: PLAN_EXPLORE_CHAT_PROJECT_ID,
        containerId: CONTAINER,
      }),
    ).toEqual({ plans: [] });
    expect(sent[0]?.params).toEqual({
      workspaceId: PLAN_EXPLORE_CHAT_PROJECT_ID,
      archiveId: CONTAINER,
      layout: 'appManaged',
    });
  });

  it('counts list-plans against the shared two-in-flight budget', async () => {
    await writePlans({ version: 1, plans: [] });
    const held = holdQueries();
    const reads = [
      listPlans(),
      invoke('get', { ...identity, executionId: 'exec-new' }),
      listPlans(),
    ];
    await waitFor(() => sent.length === 2);
    await sleep(50);
    expect(sent.length).toBe(2);
    const settled = await drain(held, reads);
    expect(settled.every((entry) => entry.status === 'fulfilled')).toBe(true);
    expect(held.peak()).toBe(2);
    expect(sent.map((entry) => entry.op)).toEqual([
      'core.archive.plan.list',
      'core.archive.execution.get',
      'core.archive.plan.list',
    ]);
  });

  /** CAN-9908: archived-containers:list-attachments is read on the daemon. */
  const attachmentsChannel = 'archived-containers:list-attachments';
  const attachmentsDir = (): string => pjoin(containerDir(), 'attachments');
  const listAttachments = (
    request: Record<string, unknown> = identity,
    event: { sender: unknown } = defaultSender.event,
  ): Promise<unknown> => {
    const handler = handlers.get(attachmentsChannel);
    if (!handler) throw new Error('no list-attachments handler');
    return handler(event, request);
  };
  const { link, symlink } =
    jest.requireActual<typeof ArchivedExecV2Promises>('node:fs/promises');

  (process.platform === 'win32' ? it.skip : it)(
    'answers list-attachments from the daemon with main-built paths, skipping dotfiles, folders and links, on every transport',
    async () => {
      await mkdir(pjoin(attachmentsDir(), 'nested'), { recursive: true });
      await writeFile(pjoin(attachmentsDir(), 'notes.txt'), 'hello');
      await writeFile(pjoin(attachmentsDir(), 'image.png'), 'png!png!');
      await writeFile(pjoin(attachmentsDir(), '.hidden'), 'x');
      const outside = pjoin(dataDir, 'outside.txt');
      await writeFile(outside, 'secret');
      await symlink(outside, pjoin(attachmentsDir(), 'escape.txt'));
      // A second hard link to a file outside the folder is skipped (POSIX).
      await link(outside, pjoin(attachmentsDir(), 'twin.txt'));
      // A name with a bidi override or a C1 control is hidden.
      await writeFile(pjoin(attachmentsDir(), 'invoice\u202Etxt.exe'), 'x');
      await writeFile(pjoin(attachmentsDir(), 'c1\u0085.txt'), 'x');
      const result = (await listAttachments()) as {
        attachments: {
          filename: string;
          absolutePath: string;
          sizeBytes: number;
          createdAt: string;
        }[];
      };
      expect(
        result.attachments
          .map((entry) => [entry.filename, entry.absolutePath, entry.sizeBytes])
          .sort(),
      ).toEqual([
        ['image.png', pjoin(attachmentsDir(), 'image.png'), 8],
        ['notes.txt', pjoin(attachmentsDir(), 'notes.txt'), 5],
      ]);
      for (const entry of result.attachments)
        expect(Number.isFinite(Date.parse(entry.createdAt))).toBe(true);
      // Newest first, then by name.
      const order = [...result.attachments].sort(
        (left, right) =>
          right.createdAt.localeCompare(left.createdAt) ||
          left.filename.localeCompare(right.filename),
      );
      expect(result.attachments).toEqual(order);
      // A Remote Control bridge's tunnelled read takes the same route and DTO.
      const bridge = newSender();
      expect(await listAttachments(identity, bridge.event)).toEqual(result);
      expect(sent.map((entry) => [entry.op, entry.params])).toEqual([
        [
          'core.archive.attachment.list',
          { workspaceId: PROJECT, archiveId: CONTAINER, layout: 'workspace' },
        ],
        [
          'core.archive.attachment.list',
          { workspaceId: PROJECT, archiveId: CONTAINER, layout: 'workspace' },
        ],
      ]);
      for (const entry of sent)
        expect(JSON.stringify(entry.params)).not.toContain(dataDir);
      expect(protocol.CORE_ARCHIVE_EXECUTION_SCHEMA_REVISIONS).toMatchObject({
        'core.archive.attachment.list': 2,
      });
      // The IPC module lists no attachments folder itself.
      const source = readFileSync(
        pjoin(__dirname, '..', '..', 'ipc', 'archived-containers.ts'),
        'utf8',
      );
      expect(source).not.toContain('listAttachmentsInDir');
    },
  );

  (process.platform === 'win32' ? it.skip : it)(
    'answers list-attachments with none without a folder, keeps the container refusal and refuses a linked folder or a climbing name',
    async () => {
      expect(await listAttachments()).toEqual({ attachments: [] });
      expect(
        String(
          Reflect.get(
            Object(
              await rejection(
                listAttachments({ projectId: PROJECT, containerId: 'missing' }),
              ),
            ),
            'message',
          ),
        ),
      ).toBe('Archived container missing was not found');
      // A linked attachments folder (here, at a sibling folder) is refused.
      const elsewhere = pjoin(dataDir, 'elsewhere');
      await mkdir(elsewhere, { recursive: true });
      await writeFile(pjoin(elsewhere, 'stolen.txt'), 'x');
      await symlink(elsewhere, attachmentsDir());
      // The daemon refuses it typed (core.archive.execution.invalidPath);
      // main keeps the archive refusal's message, as for the other reads.
      expect(
        String(
          Reflect.get(Object(await rejection(listAttachments())), 'message'),
        ),
      ).toBe('Invalid archived output path');
      // A daemon answer naming a file outside the folder is refused by main.
      for (const filename of [
        '../container.json',
        'a/b',
        '.env',
        '',
        'invoice\u202Etxt.exe',
        'c1\u0085.txt',
      ]) {
        queryHook = (): Promise<unknown> =>
          Promise.resolve({
            attachments: [
              {
                filename,
                sizeBytes: 1,
                createdAt: '2026-11-02T00:00:00.000Z',
              },
            ],
          });
        expect(payloadOf(await rejection(listAttachments()))).toMatchObject({
          kind: 'internal',
        });
      }
      queryHook = undefined;
      // An expired container is not found, as for the other archive reads.
      daemonModule = createDaemonArchiveExecutionReadsModule({
        dataRoot: dataDir,
        now: () => Date.now() + 365 * DAY,
      });
      expect(
        String(
          Reflect.get(Object(await rejection(listAttachments())), 'message'),
        ),
      ).toBe(`Archived container ${CONTAINER} was not found`);
    },
  );

  it('refuses list-attachments unavailable, never in process, when the daemon cannot serve it', async () => {
    await mkdir(attachmentsDir(), { recursive: true });
    await writeFile(pjoin(attachmentsDir(), 'notes.txt'), 'hello');
    const expectUnavailable = async (): Promise<void> =>
      expect(payloadOf(await rejection(listAttachments()))).toMatchObject({
        kind: 'unavailable',
        retry: { kind: 'same_request' },
      });
    advertised = false;
    await expectUnavailable();
    advertised = true;
    revision = undefined;
    await expectUnavailable();
    revision = 2;
    unreachable = true;
    await expectUnavailable();
    unreachable = false;
    expect(sent).toEqual([]);
  });
});

import type * as EffectiveStorage from '@canopy/core-runtime/storage';
import type * as EffectiveSidebarItems from '../../lib/sidebar-items';
import type * as EffectiveWorkspacePersistence from '../../lib/workspace-persistence';
import type * as EffectivePaths from '../../lib/paths';
import type * as EffectiveHostedFeatures from '../../local-only/hosted-features';
import type * as EffectiveRoute from '../daemon-worktree-effective-route';
import type * as EffectiveHealth from '../electron-daemon-health';
import type * as EffectiveWorktreeReads from '@canopy/core-runtime/node/worktree/daemon-worktree-reads';
import type * as EffectiveCanopyJson from '@canopy/desktop-shared/node/lib/canopy-json';
import type * as EffectiveHooks from '@canopy/desktop-shared/hooks';
import type * as EffectiveCanopyPaths from '@canopy/execution-engine/canopy-paths';
import type * as EffectiveProtocol from '@canopy/protocol/canopy-core';
import type * as EffectiveNodeFs from 'node:fs';
import type * as EffectiveNodeOs from 'node:os';
import type * as EffectiveChildProcess from 'node:child_process';
import type * as EffectiveInstructions from '@canopy/core-runtime/node/workspace/daemon-workspace-instructions';

/**
 * CAN-9912 golden (Ruling 23:09 "L6 effget option B"): the daemon's
 * `core.worktree.effective.get` answers `worktree:effective-get` exactly as
 * Electron main's resolveWorktreeEffectiveFor did, over one data root: a
 * single-repo and a multi-repo project (local overrides, worktree canopy.json,
 * conductor.json, a repo manifest entry and a source-suppressed repo), a
 * missing, malformed and unreadable canopy.json, a worktree filter, a cowork
 * and an unknown project. An organization-owned project with unbound
 * inherited hooks is refused by the daemon as binding-pending; the desktop
 * route has main write the binding and asks once more, ending with main's
 * answer and main's manifest. A second binding-pending answer and a daemon
 * outage refuse, typed, without main's reader.
 */
describe('worktree effective overrides parity, desktop and daemon (CAN-9912)', () => {
  type Params = EffectiveProtocol.CoreWorktreeEffectiveGetParams;
  type Result = EffectiveProtocol.CoreWorktreeEffectiveGetResult;
  const {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    renameSync,
  } = jest.requireActual<typeof EffectiveNodeFs>('node:fs');
  const { tmpdir } = jest.requireActual<typeof EffectiveNodeOs>('node:os');
  const { resolveWorktreeEffectiveFor } = jest.requireActual<
    typeof EffectiveSidebarItems
  >('../../lib/sidebar-items');
  const { desktopWorkspaceConfigNormalizer } = jest.requireActual<
    typeof EffectiveWorkspacePersistence
  >('../../lib/workspace-persistence');
  const { getWorkspaceDir } =
    jest.requireActual<typeof EffectivePaths>('../../lib/paths');
  const hostedFeatures = jest.requireActual<typeof EffectiveHostedFeatures>(
    '../../local-only/hosted-features',
  );
  const { readWorktreeEffectiveInDaemon, resolveWorktreeEffectiveOnDaemon } =
    jest.requireActual<typeof EffectiveRoute>(
      '../daemon-worktree-effective-route',
    );
  const { getElectronDaemonHealth } = jest.requireActual<
    typeof EffectiveHealth
  >('../electron-daemon-health');
  const { createCoreWorktreeReadModule } = jest.requireActual<
    typeof EffectiveWorktreeReads
  >('@canopy/core-runtime/node/worktree/daemon-worktree-reads');
  const { findExistingProjectConfigFile, readCanopyJson, validateCanopyJson } =
    jest.requireActual<typeof EffectiveCanopyJson>(
      '@canopy/desktop-shared/node/lib/canopy-json',
    );
  const { getProjectConfigFileCandidates } = jest.requireActual<
    typeof EffectiveCanopyJson
  >('@canopy/desktop-shared/node/lib/canopy-json');
  const { normalizeHookInputMap } = jest.requireActual<typeof EffectiveHooks>(
    '@canopy/desktop-shared/hooks',
  );
  const { getCanopyDataDir } = jest.requireActual<typeof EffectiveCanopyPaths>(
    '@canopy/execution-engine/canopy-paths',
  );
  const storageAuthority = jest.requireActual<typeof EffectiveStorage>(
    '@canopy/core-runtime/storage',
  );
  const {
    CORE_WORKTREE_EFFECTIVE_BINDING_PENDING,
    CORE_WORKTREE_READ_QUERY_DEFINITIONS,
    CanopyErrorPayloadSchema,
  } = jest.requireActual<typeof EffectiveProtocol>(
    '@canopy/protocol/canopy-core',
  );
  const { execFileSync } =
    jest.requireActual<typeof EffectiveChildProcess>('node:child_process');
  const {
    gitReferenceRepoRoot,
    NODE_INSTRUCTION_FILE_READS: NODE_INSTRUCTION_FILE_READS_EFF,
  } = jest.requireActual<typeof EffectiveInstructions>(
    '@canopy/core-runtime/node/workspace/daemon-workspace-instructions',
  );
  // The daemon's reference root (daemon.ts) over the Git on this machine.
  const repoRoot = gitReferenceRepoRoot(
    {
      read: (_request, cwd) =>
        Promise.resolve(
          execFileSync('git', ['rev-parse', '--git-common-dir'], {
            cwd,
            encoding: 'utf8',
          }),
        ),
    },
    10_000,
  );

  const TRIGGER = 'pr:create';
  const ORGANIZATION = '44444444-4444-4444-8444-444444444444';
  const command = (text: string): Record<string, string> => ({
    type: 'command',
    command: text,
  });
  const chat = (prompt: string): Record<string, string> => ({
    type: 'chat',
    prompt,
  });
  const owner = {
    type: 'organization',
    organizationId: ORGANIZATION,
    projectId: '55555555-5555-4555-8555-555555555555',
    instanceId: '66666666-6666-4666-8666-666666666666',
    bindingGeneration: 1,
  };
  const context = {
    requestId: 'worktree-effective-golden',
    caller: {
      principalId: 'local-desktop-user',
      clientInstanceId: 'worktree-effective-golden',
      authorityId: 'local',
      interfaceKind: 'desktop',
      grants: ['core.worktree.read'],
    },
    metadata: {},
    signal: new AbortController().signal,
  } as unknown as HookSourceCoreRuntime.CanopyHandlerContext;

  let source = '';
  let indexBackup = '';
  const touched: string[] = [];
  const indexPath = (): string =>
    join(getCanopyDataDir(), 'workspaces', 'index.json');

  function replaceFile(file: string, contents: unknown): void {
    mkdirSync(join(file, '..'), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(
      temp,
      typeof contents === 'string' ? contents : JSON.stringify(contents),
    );
    renameSync(temp, file);
  }

  /** The project's manifest, a one-row worktree list and its index entry. */
  function writeProject(
    id: string,
    type: 'single-repo' | 'multi-repo' | 'cowork',
    manifest: Record<string, unknown>,
  ): string {
    touched.push(getWorkspaceDir(id));
    replaceFile(join(getWorkspaceDir(id), 'workspace.json'), {
      version: 1,
      type,
      repos: [],
      ...manifest,
    });
    replaceFile(join(getWorkspaceDir(id), 'worktrees.json'), {
      version: 1,
      worktrees: [
        { id: 'wt-a', branchName: 'a', createdAt: '2026-12-01T00:00:00.000Z' },
      ],
    });
    const index = JSON.parse(readFileSync(indexPath(), 'utf8')) as {
      workspaces: Record<string, unknown>[];
    };
    index.workspaces.push({
      id,
      name: id,
      type,
      color: '#38BDF8',
      collapsed: false,
      order: index.workspaces.length,
    });
    replaceFile(indexPath(), index);
    return join(getWorkspaceDir(id), 'worktrees', 'wt-a');
  }

  const canopyJson: HookSourceCanopyJsonPort.CanopyJsonSourcePort = {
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
      const parsed: unknown = JSON.parse(await readFile(filePath, 'utf8'));
      return { kind: 'present', file: validateCanopyJson(parsed, filePath) };
    },
    repoEntry: (rootFile, repoId) =>
      rootFile.repos?.find((repo) => repo.id === repoId),
  };

  /**
   * The daemon's handler, in process over this data root, behind the real
   * dispatcher, so every answer passes the declared result schema as the
   * daemon's does (an over-bound result fails there as `internal`).
   */
  function daemonQuery(): (params: Params) => Promise<Result> {
    const module = createCoreWorktreeReadModule({
      dataRoot: getCanopyDataDir(),
      authorityId: 'local',
      effective: {
        canopyJson,
        normalizer: desktopWorkspaceConfigNormalizer,
        normalizeHookInputMap,
        repoRoot,
      },
      readiness: {
        worktreeList: () => Promise.reject(new Error('not read here')),
        instructionFiles: NODE_INSTRUCTION_FILE_READS_EFF,
        platform: 'linux',
        brand: {
          displayName: 'Canopy',
          internalName: 'canopy',
          configFileName: 'canopy.json',
        },
      },
    });
    const dispatcher = createCanopyDispatcher({
      profile: 'core',
      definitions: module.definitions,
      handlers: module.handlers,
    });
    return (params) =>
      dispatcher.query('core.worktree.effective.get', params, {
        caller: context.caller,
      }) as Promise<Result>;
  }

  type Outcome = { ok: unknown } | { error: unknown };
  async function outcome(read: () => Promise<unknown>): Promise<Outcome> {
    try {
      return { ok: await read() };
    } catch (error) {
      const payload: unknown = Reflect.get(error as object, 'payload');
      return {
        error:
          payload === undefined
            ? { message: (error as Error).message }
            : {
                kind: Reflect.get(payload as object, 'kind') as unknown,
                message: Reflect.get(payload as object, 'message') as unknown,
              },
      };
    }
  }

  /** Main's reader and the daemon route over the same files, compared whole. */
  async function expectSame(
    id: string,
    worktreeIds?: readonly string[],
  ): Promise<Outcome> {
    const desktop = await outcome(() =>
      resolveWorktreeEffectiveFor(id, 'worktree.effective', worktreeIds),
    );
    const daemon = await outcome(() =>
      resolveWorktreeEffectiveOnDaemon(id, worktreeIds, daemonQuery()),
    );
    expect(daemon).toEqual(desktop);
    return daemon;
  }

  // The cases add their projects to the data root's index. Earlier cases in
  // this file need not leave one behind, so start from an empty index then
  // and remove it again afterwards.
  let indexSeeded = false;
  beforeEach(() => {
    indexSeeded = !existsSync(indexPath());
    if (indexSeeded) replaceFile(indexPath(), { version: 1, workspaces: [] });
    indexBackup = readFileSync(indexPath(), 'utf8');
    source = realpathSync(mkdtempSync(join(tmpdir(), 'can9912-effget-')));
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (indexSeeded) rmSync(indexPath(), { force: true });
    else replaceFile(indexPath(), indexBackup);
    rmSync(source, { recursive: true, force: true });
    for (const dir of touched.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  it('E1 a single-repo worktree: local, canopy.json and conductor.json layers', async () => {
    const checkout = writeProject('eff-single', 'single-repo', {
      repoPath: source,
      scripts: { setup: 'echo local setup' },
      hooks: { 'pr:update:comments': [command('echo local hook')] },
    });
    replaceFile(join(checkout, 'canopy.json'), {
      version: 1,
      scripts: { setup: 'echo source setup', launch: 'echo launch' },
      hooks: { [TRIGGER]: [command('echo source hook')] },
    });
    replaceFile(join(checkout, 'conductor.json'), {
      scripts: { archive: 'echo teardown' },
    });
    const result = (await expectSame('eff-single')) as {
      ok: Record<string, { effectiveScripts?: unknown }>;
    };
    expect(
      Object.values(result.ok).map((row) => row.effectiveScripts),
    ).toMatchObject([{ setup: 'echo local setup', launch: 'echo launch' }]);
  });

  it('E2 a multi-repo worktree: root, repo, manifest entry and a suppressed repo', async () => {
    replaceFile(join(source, 'canopy.json'), {
      version: 1,
      repos: [
        { id: 'api', name: 'API', url: 'https://example.invalid/api.git' },
        { id: 'web', name: 'Web', url: 'https://example.invalid/web.git' },
      ],
    });
    const checkout = writeProject('eff-multi', 'multi-repo', {
      sourceRepoPath: source,
      suppressedRepoIds: ['web'],
      scripts: { launch: 'echo root local' },
      repos: [
        { id: 'api', name: 'API', repoPath: join(source, 'api') },
        { id: 'web', name: 'Web', repoPath: join(source, 'web') },
      ],
    });
    replaceFile(join(checkout, 'canopy.json'), {
      version: 1,
      hooks: { [TRIGGER]: [command('echo root hook')] },
      repos: [
        {
          id: 'api',
          name: 'API',
          url: 'https://example.invalid/api.git',
          scripts: { setup: 'echo manifest setup' },
        },
      ],
    });
    replaceFile(join(checkout, 'repos', 'api', 'canopy.json'), {
      version: 1,
      scripts: { launch: 'echo api launch' },
      hooks: { [TRIGGER]: [chat('Review the API change')] },
    });
    const result = await expectSame('eff-multi');
    const [row] = Object.values((result as { ok: object }).ok) as {
      repos: Record<string, unknown>;
    }[];
    expect(Object.keys(row?.repos ?? {})).toEqual(['api']);
  });

  it('E3 a worktree without canopy.json answers its local layers alike', async () => {
    writeProject('eff-bare', 'single-repo', {
      repoPath: source,
      scripts: { launch: 'echo only local' },
    });
    await expectSame('eff-bare');
  });

  it('E4 a malformed worktree canopy.json refuses alike, never "no overrides"', async () => {
    const checkout = writeProject('eff-bad', 'single-repo', {
      repoPath: source,
    });
    replaceFile(join(checkout, 'canopy.json'), '{"version": 1, "hooks": 7}');
    expect(await expectSame('eff-bad')).toEqual({
      error: {
        kind: 'unavailable',
        message:
          'Workspace storage is temporarily unavailable. Try again in a moment.',
      },
    });
  });

  it('E5 an unreadable hook source (canopy.json is a directory) refuses alike', async () => {
    const checkout = writeProject('eff-unreadable', 'multi-repo', {
      repos: [{ id: 'api', name: 'API', repoPath: join(source, 'api') }],
    });
    mkdirSync(join(checkout, 'repos', 'api', 'canopy.json'), {
      recursive: true,
    });
    expect(await expectSame('eff-unreadable')).toMatchObject({
      error: { kind: 'unavailable' },
    });
  });

  it('E6 a worktree filter, an unknown worktree, a cowork and an unknown project', async () => {
    const checkout = writeProject('eff-filter', 'single-repo', {
      repoPath: source,
    });
    replaceFile(join(checkout, 'canopy.json'), {
      version: 1,
      scripts: { launch: 'echo filtered' },
    });
    const all = (await expectSame('eff-filter')) as { ok: object };
    const [uuid] = Object.keys(all.ok);
    expect(uuid).toBeDefined();
    await expectSame('eff-filter', [uuid ?? '']);
    expect(await expectSame('eff-filter', ['not-a-worktree'])).toEqual({
      ok: {},
    });
    writeProject('eff-cowork', 'cowork', {});
    expect(await expectSame('eff-cowork')).toEqual({ ok: {} });
    expect(await expectSame('eff-missing')).toEqual({ ok: {} });
  });

  it('E7 an organization-owned project: binding-pending, main writes, the route answers as main', async () => {
    jest
      .spyOn(hostedFeatures, 'organizationProjectsAvailable')
      .mockReturnValue(true);
    const seed = (id: string): void => {
      const checkout = writeProject(id, 'single-repo', {
        repoPath: source,
        owner,
      });
      replaceFile(join(checkout, 'canopy.json'), {
        version: 1,
        hooks: { [TRIGGER]: [chat('Review as the organization')] },
      });
    };
    seed('eff-owned-main');
    seed('eff-owned-daemon');
    // Production sends main's manifest write through the daemon-hosted W5
    // commit log (workspace_manifest is daemon-owned); the in-process store
    // here writes the same bytes, so only that one admission is waived.
    const original = storageAuthority.assertStorageWriteAllowed;
    jest
      .spyOn(storageAuthority, 'assertStorageWriteAllowed')
      .mockImplementation((namespaceId, writer, rows) => {
        if (namespaceId !== 'workspace_manifest')
          original(namespaceId, writer, rows);
      });
    const direct = await outcome(() =>
      daemonQuery()({
        workspaceId: 'eff-owned-daemon',
        bindOrganizationHooks: true,
      }),
    );
    expect(direct).toMatchObject({ error: { kind: 'failed_precondition' } });
    await expect(
      daemonQuery()({
        workspaceId: 'eff-owned-daemon',
        bindOrganizationHooks: true,
      }),
    ).rejects.toMatchObject({
      payload: { code: CORE_WORKTREE_EFFECTIVE_BINDING_PENDING },
    });

    const fromMain = await resolveWorktreeEffectiveFor(
      'eff-owned-main',
      'worktree.effective',
    );
    const fromRoute = await resolveWorktreeEffectiveOnDaemon(
      'eff-owned-daemon',
      undefined,
      daemonQuery(),
    );
    // Row UUIDs derive from each project's id; the overrides must match.
    expect(Object.values(fromRoute)).toEqual(Object.values(fromMain));
    expect(JSON.stringify(fromMain)).toContain(`org:${ORGANIZATION}`);
    const hooksOf = (id: string): unknown =>
      (
        JSON.parse(
          readFileSync(join(getWorkspaceDir(id), 'workspace.json'), 'utf8'),
        ) as { hooks?: unknown }
      ).hooks;
    expect(hooksOf('eff-owned-daemon')).toEqual(hooksOf('eff-owned-main'));
    // Bound now: the stored hooks the second ask reads are main's answer.
    await expect(
      daemonQuery()({
        workspaceId: 'eff-owned-daemon',
        bindOrganizationHooks: false,
      }),
    ).resolves.toEqual({ worktrees: fromRoute });
  });

  it('E8 a second binding-pending answer is a typed refusal, not a loop', async () => {
    jest
      .spyOn(hostedFeatures, 'organizationProjectsAvailable')
      .mockReturnValue(true);
    writeProject('eff-stuck', 'single-repo', { repoPath: source, owner });
    const pending = new CanopyOperationError({
      kind: 'failed_precondition',
      code: CORE_WORKTREE_EFFECTIVE_BINDING_PENDING,
      message: 'pending',
      details: { bindings: [{ sourceHooks: {}, owner }] },
      retry: { kind: 'same_request' },
    });
    const query = jest.fn(() => Promise.reject(pending));
    await expect(
      resolveWorktreeEffectiveOnDaemon('eff-stuck', undefined, query),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        message:
          "This project's organization hooks couldn't be bound. Try again in a moment.",
      },
    });
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('E9 a daemon outage refuses as unavailable with nothing read in process', async () => {
    jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(true);
    await expect(
      readWorktreeEffectiveInDaemon({
        workspaceId: 'eff-single',
        bindOrganizationHooks: false,
      }),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
  });
  it('E10 a binding over the error-details cap still round-trips; a bound project answers at once', async () => {
    jest
      .spyOn(hostedFeatures, 'organizationProjectsAvailable')
      .mockReturnValue(true);
    // Five individually valid 7,000-character hooks: 35,000+ characters.
    const prompts = ['a', 'b', 'c', 'd', 'e'].map(
      (letter) => `${letter} ${'Review the organization change. '.repeat(219)}`,
    );
    const seed = (id: string): void => {
      const checkout = writeProject(id, 'single-repo', {
        repoPath: source,
        owner,
      });
      replaceFile(join(checkout, 'canopy.json'), {
        version: 1,
        hooks: { [TRIGGER]: prompts.map(chat) },
      });
    };
    seed('eff-large-main');
    seed('eff-large-daemon');
    const original = storageAuthority.assertStorageWriteAllowed;
    jest
      .spyOn(storageAuthority, 'assertStorageWriteAllowed')
      .mockImplementation((namespaceId, writer, rows) => {
        if (namespaceId !== 'workspace_manifest')
          original(namespaceId, writer, rows);
      });
    const ask: Params = {
      workspaceId: 'eff-large-daemon',
      bindOrganizationHooks: true,
    };
    // The refusal is binding-pending, inside the details cap and the
    // operation's declared error schema, never an `internal` failure.
    const refusal: unknown = await daemonQuery()(ask).then(
      () => undefined,
      (error: unknown): unknown =>
        Reflect.get(Object(error), 'payload') as unknown,
    );
    expect(refusal).toMatchObject({
      code: CORE_WORKTREE_EFFECTIVE_BINDING_PENDING,
    });
    expect(CanopyErrorPayloadSchema.safeParse(refusal).success).toBe(true);
    expect(
      CORE_WORKTREE_READ_QUERY_DEFINITIONS[
        'core.worktree.effective.get'
      ].error.safeParse(refusal).success,
    ).toBe(true);
    expect(JSON.stringify(refusal ?? null).length).toBeLessThanOrEqual(32_768);

    const fromMain = await resolveWorktreeEffectiveFor(
      'eff-large-main',
      'worktree.effective',
    );
    const fromRoute = await resolveWorktreeEffectiveOnDaemon(
      'eff-large-daemon',
      undefined,
      daemonQuery(),
    );
    expect(Object.values(fromRoute)).toEqual(Object.values(fromMain));
    expect(JSON.stringify(fromMain)).toContain(`org:${ORGANIZATION}`);
    // One trigger's bound actions are past the 32,768-character details cap,
    // yet the retry's answer passed the dispatcher's result validation.
    const [bound] = Object.values(fromRoute);
    expect(
      JSON.stringify(bound?.effectiveHooks?.[TRIGGER]).length,
    ).toBeGreaterThan(32_768);
    const hooksOf = (id: string): unknown =>
      (
        JSON.parse(
          readFileSync(join(getWorkspaceDir(id), 'workspace.json'), 'utf8'),
        ) as { hooks?: unknown }
      ).hooks;
    expect(hooksOf('eff-large-daemon')).toEqual(hooksOf('eff-large-main'));
    // Nothing left to bind: the daemon answers the hosted ask at once.
    await expect(daemonQuery()(ask)).resolves.toEqual({
      worktrees: fromRoute,
    });
  });

  it('E11 a source path inside a Git checkout reads the reference root manifest, as main', async () => {
    execFileSync('git', ['init', '--quiet', source]);
    mkdirSync(join(source, 'sub'), { recursive: true });
    // Only the reference root declares repos; it suppresses `web`.
    replaceFile(join(source, 'canopy.json'), {
      version: 1,
      repos: [
        { id: 'api', name: 'API', url: 'https://example.invalid/api.git' },
        { id: 'web', name: 'Web', url: 'https://example.invalid/web.git' },
      ],
    });
    const checkout = writeProject('eff-subdir', 'multi-repo', {
      sourceRepoPath: join(source, 'sub'),
      suppressedRepoIds: ['web'],
      repos: [
        { id: 'api', name: 'API', repoPath: join(source, 'api') },
        { id: 'web', name: 'Web', repoPath: join(source, 'web') },
      ],
    });
    replaceFile(join(checkout, 'repos', 'api', 'canopy.json'), {
      version: 1,
      scripts: { launch: 'echo api launch' },
    });
    replaceFile(join(checkout, 'repos', 'web', 'canopy.json'), {
      version: 1,
      scripts: { launch: 'echo web launch' },
    });
    const result = await expectSame('eff-subdir');
    const [row] = Object.values((result as { ok: object }).ok) as {
      repos: Record<string, unknown>;
    }[];
    // Main's overlay applied: `web` is suppressed, with only `api`'s override.
    expect(Object.keys(row?.repos ?? {})).toEqual(['api']);
  });
});

import type * as ReadinessRoute from '../../lib/workspace-readiness';
import type * as ReadinessReader from '@canopy/core-runtime/node/worktree/workspace-readiness';
import type * as ReadinessImportJob from '../../memory/local/import/import-job';

/**
 * CAN-9912 golden (Rulings 08:09 and 10:00, PR-R1): `workspace:read-readiness`
 * is answered by the daemon's `core.workspace.readiness.get` through the
 * desktop route, with the answer develop's in-process
 * computeWorkspaceReadinessAudit gave on the same files (pinned below,
 * prompts by SHA-256, captured from develop's main before its deletion):
 * single-repo and multi-repo checkouts, a shared member's owner checkout,
 * incomplete audits, interrupted-creation and orphan-checkout recovery over
 * real Git, cowork, the CLAUDE.md backend fact, win32 wording, organization
 * hook binding, memory import enqueueing, an outage, and each shell brand.
 */
describe('workspace readiness on the daemon (CAN-9912)', () => {
  type Params = EffectiveProtocol.CoreWorkspaceReadinessGetParams;
  type Result = EffectiveProtocol.CoreWorkspaceReadinessGetResult;
  const {
    existsSync: existsSyncReal,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
  } = jest.requireActual<typeof EffectiveNodeFs>('node:fs');
  const { tmpdir } = jest.requireActual<typeof EffectiveNodeOs>('node:os');
  const { execFileSync } =
    jest.requireActual<typeof EffectiveChildProcess>('node:child_process');
  const { computeWorkspaceReadinessAudit, readReadinessInDaemon } =
    jest.requireActual<typeof ReadinessRoute>('../../lib/workspace-readiness');
  const { readinessBrandOf } = jest.requireActual<typeof ReadinessReader>(
    '@canopy/core-runtime/node/worktree/workspace-readiness',
  );
  const importJob = jest.requireActual<typeof ReadinessImportJob>(
    '../../memory/local/import/import-job',
  );
  const readinessHostedFeatures = jest.requireActual<
    typeof EffectiveHostedFeatures
  >('../../local-only/hosted-features');
  const { desktopWorkspaceConfigNormalizer } = jest.requireActual<
    typeof EffectiveWorkspacePersistence
  >('../../lib/workspace-persistence');
  const { getWorkspaceDir } =
    jest.requireActual<typeof EffectivePaths>('../../lib/paths');
  const { getElectronDaemonHealth } = jest.requireActual<
    typeof EffectiveHealth
  >('../electron-daemon-health');
  const { createCoreWorktreeReadModule } = jest.requireActual<
    typeof EffectiveWorktreeReads
  >('@canopy/core-runtime/node/worktree/daemon-worktree-reads');
  const {
    findExistingProjectConfigFile,
    getProjectConfigFileCandidates,
    readCanopyJson,
    validateCanopyJson,
  } = jest.requireActual<typeof EffectiveCanopyJson>(
    '@canopy/desktop-shared/node/lib/canopy-json',
  );
  const { normalizeHookInputMap } = jest.requireActual<typeof EffectiveHooks>(
    '@canopy/desktop-shared/hooks',
  );
  const { getCanopyDataDir } = jest.requireActual<typeof EffectiveCanopyPaths>(
    '@canopy/execution-engine/canopy-paths',
  );
  const storageAuthority = jest.requireActual<typeof EffectiveStorage>(
    '@canopy/core-runtime/storage',
  );
  const { CORE_WORKTREE_EFFECTIVE_BINDING_PENDING } = jest.requireActual<
    typeof EffectiveProtocol
  >('@canopy/protocol/canopy-core');
  const { gitReferenceRepoRoot, NODE_INSTRUCTION_FILE_READS } =
    jest.requireActual<typeof EffectiveInstructions>(
      '@canopy/core-runtime/node/workspace/daemon-workspace-instructions',
    );
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', args, { cwd, encoding: 'utf8' });
  const repoRoot = gitReferenceRepoRoot(
    {
      read: (_request, cwd) =>
        Promise.resolve(git(cwd, 'rev-parse', '--git-common-dir')),
    },
    10_000,
  );
  const ORGANIZATION = '44444444-4444-4444-8444-444444444444';
  const owner = {
    type: 'organization',
    organizationId: ORGANIZATION,
    projectId: '55555555-5555-4555-8555-555555555555',
    instanceId: '66666666-6666-4666-8666-666666666666',
    bindingGeneration: 1,
  };
  const caller = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'readiness-golden',
    authorityId: 'local',
    interfaceKind: 'desktop',
    grants: ['core.worktree.read'],
  } as unknown as HookSourceCoreRuntime.CanopyHandlerContext['caller'];

  let sandbox = '';
  let source = '';
  let indexBackup = '';
  const touched: string[] = [];
  const gitCalls: string[] = [];
  const indexPath = (): string =>
    join(getCanopyDataDir(), 'workspaces', 'index.json');

  function replaceFile(file: string, contents: unknown): void {
    mkdirSync(join(file, '..'), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(
      temp,
      typeof contents === 'string' ? contents : JSON.stringify(contents),
    );
    renameSync(temp, file);
  }

  /** The project's manifest, its worktree rows and its index entry. */
  function writeProject(
    id: string,
    type: 'single-repo' | 'multi-repo' | 'cowork',
    manifest: Record<string, unknown>,
    rows: Record<string, unknown>[] = [
      { id: 'wt-a', branchName: 'a', createdAt: '2026-12-01T00:00:00.000Z' },
    ],
  ): string {
    touched.push(getWorkspaceDir(id));
    replaceFile(join(getWorkspaceDir(id), 'workspace.json'), {
      version: 1,
      type,
      repos: [],
      ...manifest,
    });
    replaceFile(join(getWorkspaceDir(id), 'worktrees.json'), {
      version: 1,
      worktrees: rows,
    });
    const index = JSON.parse(readFileSync(indexPath(), 'utf8')) as {
      workspaces: Record<string, unknown>[];
    };
    index.workspaces.push({
      id,
      name: id,
      type,
      color: '#38BDF8',
      collapsed: false,
      order: index.workspaces.length,
    });
    replaceFile(indexPath(), index);
    return join(getWorkspaceDir(id), 'worktrees', 'wt-a');
  }

  const canopyJson: HookSourceCanopyJsonPort.CanopyJsonSourcePort = {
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
      const parsed: unknown = JSON.parse(await readFile(filePath, 'utf8'));
      return { kind: 'present', file: validateCanopyJson(parsed, filePath) };
    },
    repoEntry: (rootFile, repoId) =>
      rootFile.repos?.find((repo) => repo.id === repoId),
  };

  /** The daemon's handler behind the real dispatcher, as daemon.ts composes it. */
  function daemonQuery(
    brand = readinessBrandOf('canopy', 'Canopy', canopyJson.candidates('')),
    platform?: NodeJS.Platform,
    gitReady?: () => boolean,
  ): (params: Params) => Promise<Result> {
    const module = createCoreWorktreeReadModule({
      dataRoot: getCanopyDataDir(),
      authorityId: 'local',
      effective: {
        canopyJson,
        normalizer: desktopWorkspaceConfigNormalizer,
        normalizeHookInputMap,
        repoRoot,
      },
      readiness: {
        worktreeList: (repositoryPath) => {
          gitCalls.push(repositoryPath);
          return Promise.resolve(
            git(repositoryPath, 'worktree', 'list', '--porcelain'),
          );
        },
        instructionFiles: NODE_INSTRUCTION_FILE_READS,
        brand,
        platform: platform ?? 'linux',
        ...(gitReady ? { gitReady } : {}),
      },
    });
    const dispatcher = createCanopyDispatcher({
      profile: 'core',
      definitions: module.definitions,
      handlers: module.handlers,
    });
    return (params) =>
      dispatcher.query('core.workspace.readiness.get', params, {
        caller,
      }) as Promise<Result>;
  }

  type Outcome = { ok: unknown } | { error: unknown };
  /** An answer with each prompt as its SHA-256 and paths under the fixture root. */
  function summary(read: {
    issues: readonly WorkspaceReadinessIssueLike[];
    complete?: boolean;
  }): unknown {
    const relative = (text: string): string =>
      text.split(source).join('<src>').split(getCanopyDataDir()).join('<data>');
    return {
      complete: read.complete,
      issues: read.issues.map(({ fixPrompt, ...issue }) => ({
        ...(JSON.parse(relative(JSON.stringify(issue))) as object),
        fixPrompt:
          fixPrompt === null
            ? null
            : createHash('sha256')
                .update(relative(fixPrompt))
                .digest('hex')
                .slice(0, 16),
      })),
    };
  }
  type WorkspaceReadinessIssueLike = { fixPrompt: string | null } & Record<
    string,
    unknown
  >;
  async function outcome(read: () => Promise<unknown>): Promise<Outcome> {
    try {
      return { ok: summary((await read()) as Parameters<typeof summary>[0]) };
    } catch (error) {
      const payload: unknown = Reflect.get(error as object, 'payload');
      return {
        error:
          payload === undefined
            ? { message: (error as Error).message }
            : {
                kind: Reflect.get(payload as object, 'kind') as unknown,
                message: Reflect.get(payload as object, 'message') as unknown,
              },
      };
    }
  }
  /** The desktop route over the in-process daemon. */
  const audit = (
    id: string,
    worktreeId?: string,
    query = daemonQuery(),
  ): Promise<Outcome> =>
    outcome(() => computeWorkspaceReadinessAudit(id, worktreeId, query));

  let enqueued: string[] = [];
  beforeEach(() => {
    indexBackup = readFileSync(indexPath(), 'utf8');
    sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'can9912-ready-')));
    // A fixed folder name: repoName and the prompts cite it.
    source = join(sandbox, 'project');
    mkdirSync(source);
    gitCalls.splice(0);
    enqueued = [];
    jest
      .spyOn(importJob, 'enqueueWorkspaceLocalMemoryImportBatch')
      .mockImplementation((id: string) => {
        enqueued.push(id);
        return Promise.resolve() as never;
      });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.CLAUDE_CODE_USE_BEDROCK;
    replaceFile(indexPath(), indexBackup);
    rmSync(sandbox, { recursive: true, force: true });
    for (const dir of touched.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  /** Develop's answer on the same files (PINNED): prompts as SHA-256. */
  async function expectPinned(
    name: string,
    id: string,
    worktreeId?: string,
    platform?: NodeJS.Platform,
  ): Promise<Outcome> {
    const daemon = await audit(
      id,
      worktreeId,
      platform ? daemonQuery(undefined, platform) : daemonQuery(),
    );
    expect(daemon).toEqual(PINNED[name]);
    return daemon;
  }

  it('R1 single-repo: bare baseline, a missing worktree checkout, a configured worktree', async () => {
    const checkout = writeProject('rd-single', 'single-repo', {
      repoPath: source,
    });
    await expectPinned('single-bare', 'rd-single');
    await expectPinned('single-missing-checkout', 'rd-single', 'wt-a');
    replaceFile(join(checkout, 'canopy.json'), {
      version: 1,
      scripts: { setup: 'echo setup' },
      hooks: { 'pr:create': [{ type: 'command', command: 'echo hook' }] },
    });
    replaceFile(join(checkout, 'AGENTS.md'), '# Agents\n');
    await expectPinned('single-worktree', 'rd-single', 'wt-a');
    // One import per answered read, after the answer (develop's rule).
    expect(enqueued).toEqual(['rd-single', 'rd-single', 'rd-single']);
  });

  it('R2 multi-repo worktree: root before/after scripts, a shared member checks its owner checkout', async () => {
    const checkout = writeProject('rd-multi', 'multi-repo', {
      sourceRepoPath: source,
      repos: [
        { id: 'api', name: 'API', repoPath: join(source, 'api') },
        { id: 'api-alias', name: 'API alias', repoPath: join(source, 'api') },
        { id: 'web', name: 'Web', repoPath: join(source, 'web') },
      ],
    });
    replaceFile(join(checkout, 'canopy.json'), {
      version: 1,
      scripts: { 'before-setup': 'echo root setup' },
      repos: [
        {
          id: 'api',
          name: 'API',
          url: 'https://example.invalid/api.git',
          scripts: { launch: 'echo manifest launch' },
        },
      ],
    });
    replaceFile(join(checkout, 'repos', 'api', 'CLAUDE.md'), '# Claude\n');
    replaceFile(join(checkout, 'repos', 'api', 'canopy.json'), {
      version: 1,
      scripts: { setup: 'echo api setup' },
    });
    const answer = await expectPinned('multi-worktree', 'rd-multi', 'wt-a');
    // web has no checkout in this worktree: the audit is not complete.
    expect(answer).toMatchObject({ ok: { complete: false } });
    await expectPinned('multi-baseline', 'rd-multi');
  });

  it('R3 multi-repo: a missing reference root is incomplete', async () => {
    writeProject('rd-gone', 'multi-repo', {
      sourceRepoPath: join(source, 'gone'),
      repos: [],
    });
    expect(await expectPinned('multi-gone', 'rd-gone')).toMatchObject({
      ok: { complete: false },
    });
  });

  it('R4 recovery: an interrupted creation and an orphan checkout, over real Git', async () => {
    const repo = join(source, 'repo');
    mkdirSync(repo, { recursive: true });
    git(repo, 'init', '--quiet', '-b', 'main');
    git(
      repo,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '--quiet',
      '--allow-empty',
      '-m',
      'init',
    );
    writeProject('rd-recover', 'single-repo', { repoPath: repo }, [
      {
        id: 'wt-a',
        branchName: 'feat-a',
        createdAt: '2026-12-01T00:00:00.000Z',
        creation: {
          operationId: 'op-a',
          state: 'recovery-required',
          phase: 'reserved',
          checkouts: [],
        },
      },
    ]);
    git(
      repo,
      'worktree',
      'add',
      '--quiet',
      '-b',
      'stray',
      join(getWorkspaceDir('rd-recover'), 'worktrees', 'stray'),
    );
    const answer = await expectPinned('recovery', 'rd-recover');
    expect(JSON.stringify(answer)).toContain('orphan-checkout');
    expect(JSON.stringify(answer)).toContain('Creation stopped before Git ran');
    // As main: one worktree listing for paths, one for branches.
    expect(gitCalls).toEqual([repo, repo]);
  });

  it('R5 cowork answers nothing to fix with no Git; an unknown project refuses and imports nothing', async () => {
    writeProject('rd-cowork', 'cowork', {});
    expect(await audit('rd-cowork')).toEqual({
      ok: { complete: true, issues: [] },
    });
    expect(gitCalls).toEqual([]);
    expect(enqueued).toEqual(['rd-cowork']);
    expect(await audit('rd-missing')).toEqual({
      error: {
        kind: 'not_found',
        message: 'Workspace rd-missing was not found.',
      },
    });
    expect(enqueued).toEqual(['rd-cowork']);
  });

  it('R6 the CLAUDE.md backend fact crosses as a boolean; win32 wording', async () => {
    writeProject('rd-claude', 'single-repo', { repoPath: source });
    replaceFile(join(source, 'AGENTS.md'), '# Agents\n');
    process.env.CLAUDE_CODE_USE_BEDROCK = '1';
    const sent: Params[] = [];
    const query = daemonQuery();
    await computeWorkspaceReadinessAudit('rd-claude', undefined, (params) => {
      sent.push({ ...params });
      return query(params);
    });
    expect(sent).toEqual([
      {
        workspaceId: 'rd-claude',
        claudeCompatRequired: true,
        bindOrganizationHooks: true,
      },
    ]);
    const answer = await expectPinned('claude-compat', 'rd-claude');
    expect(JSON.stringify(answer)).toContain('needs CLAUDE.md compatibility');
    delete process.env.CLAUDE_CODE_USE_BEDROCK;
    rmSync(join(source, 'AGENTS.md'));
    await expectPinned('win32', 'rd-claude', undefined, 'win32');
  });

  it("R7 an organization owner: binding-pending, main binds once, the answer is develop's", async () => {
    const seed = (id: string): void => {
      writeProject(id, 'single-repo', { repoPath: source, owner });
    };
    replaceFile(join(source, 'canopy.json'), {
      version: 1,
      hooks: {
        'pr:create': [{ type: 'chat', prompt: 'Review as the organization' }],
      },
    });
    seed('rd-owned');
    const original = storageAuthority.assertStorageWriteAllowed;
    jest
      .spyOn(storageAuthority, 'assertStorageWriteAllowed')
      .mockImplementation((namespaceId, writer, rows) => {
        if (namespaceId !== 'workspace_manifest')
          original(namespaceId, writer, rows);
      });
    await expect(
      daemonQuery()({
        workspaceId: 'rd-owned',
        claudeCompatRequired: false,
        bindOrganizationHooks: true,
      }),
    ).rejects.toMatchObject({
      payload: { code: CORE_WORKTREE_EFFECTIVE_BINDING_PENDING },
    });
    const query = jest.fn(daemonQuery());
    const answer = await audit('rd-owned', undefined, query);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1]?.[0]).toMatchObject({
      bindOrganizationHooks: false,
    });
    const hooks = readFileSync(
      join(getWorkspaceDir('rd-owned'), 'workspace.json'),
      'utf8',
    );
    expect(hooks).toContain(`org:${ORGANIZATION}`);
    expect(answer).toEqual(PINNED['owned']);
  });

  it('R8 a second binding-pending answer refuses typed; an outage refuses with nothing read in process', async () => {
    writeProject('rd-stuck', 'single-repo', { repoPath: source, owner });
    const pending = new CanopyOperationError({
      kind: 'failed_precondition',
      code: CORE_WORKTREE_EFFECTIVE_BINDING_PENDING,
      message: 'pending',
      retry: { kind: 'same_request' },
    });
    const query = jest.fn(() => Promise.reject(pending));
    await expect(
      computeWorkspaceReadinessAudit('rd-stuck', undefined, query),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(query).toHaveBeenCalledTimes(2);
    expect(enqueued).toEqual([]);
    jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(true);
    await expect(
      computeWorkspaceReadinessAudit('rd-stuck'),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    await expect(
      readReadinessInDaemon({
        workspaceId: 'rd-stuck',
        claudeCompatRequired: false,
        bindOrganizationHooks: false,
      }),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(enqueued).toEqual([]);
  });

  it('R9 each shell brand id names its own skill, display name and config file', async () => {
    const brandsDir = join(__dirname, '../../../../../../brands');
    const brands = readdirSync(brandsDir).filter((name) =>
      existsSyncReal(join(brandsDir, name, 'brand.json')),
    );
    expect(brands.length).toBeGreaterThanOrEqual(2);
    writeProject('rd-brand', 'single-repo', { repoPath: source });
    for (const name of brands) {
      const brand = JSON.parse(
        readFileSync(join(brandsDir, name, 'brand.json'), 'utf8'),
      ) as {
        id: string;
        displayName: string;
        internalName: string;
        storage: { configFileNames: string[] };
      };
      // The daemon has only the brand id: internal names must equal ids.
      expect(brand.internalName).toBe(brand.id);
      const names = readinessBrandOf(
        brand.id,
        brand.displayName,
        brand.storage.configFileNames.map((file) => join(source, file)),
      );
      expect(names).toEqual({
        displayName: brand.displayName,
        internalName: brand.id,
        configFileName: brand.storage.configFileNames[0],
      });
      const { issues } = await daemonQuery(names)({
        workspaceId: 'rd-brand',
        claudeCompatRequired: false,
        bindOrganizationHooks: false,
      });
      const prompts = issues.map((issue) => issue.fixPrompt ?? '').join('\n');
      expect(prompts).toContain(`$${brand.id}-config skill`);
      expect(prompts).toContain(`${brand.displayName} configuration`);
      expect(prompts).toContain(`Update ${brand.storage.configFileNames[0]} `);
    }
    expect(readinessBrandOf('canopy', 'Canopy', [])).toEqual({
      displayName: 'Canopy',
      internalName: 'canopy',
      configFileName: 'project config file',
    });
  });

  /** Lets main's ownership writer write the manifest in process, as R7. */
  function allowManifestWrites(): void {
    const original = storageAuthority.assertStorageWriteAllowed;
    jest
      .spyOn(storageAuthority, 'assertStorageWriteAllowed')
      .mockImplementation((namespaceId, writer, rows) => {
        if (namespaceId !== 'workspace_manifest')
          original(namespaceId, writer, rows);
      });
  }

  it("R10 main binds only checkouts the audit reads: a missing member's root-manifest hooks stay unbound", async () => {
    const checkout = writeProject('rd-owned-multi', 'multi-repo', {
      sourceRepoPath: source,
      owner,
      repos: [
        { id: 'api', name: 'API', repoPath: join(source, 'api') },
        { id: 'web', name: 'Web', repoPath: join(source, 'web') },
      ],
    });
    const memberHooks = (prompt: string): Record<string, unknown> => ({
      'pr:create': [{ type: 'chat', prompt }],
    });
    replaceFile(join(checkout, 'canopy.json'), {
      version: 1,
      repos: [
        {
          id: 'api',
          name: 'API',
          url: 'https://example.invalid/api.git',
          hooks: memberHooks('Review the API as the organization'),
        },
        {
          id: 'web',
          name: 'Web',
          url: 'https://example.invalid/web.git',
          hooks: memberHooks('Review the web app as the organization'),
        },
      ],
    });
    // api is checked out in this worktree; web is not.
    mkdirSync(join(checkout, 'repos', 'api'), { recursive: true });
    allowManifestWrites();
    const query = jest.fn(daemonQuery());
    const answer = await audit('rd-owned-multi', 'wt-a', query);
    expect(query).toHaveBeenCalledTimes(2);
    expect(answer).toMatchObject({ ok: { complete: false } });
    const { repos } = JSON.parse(
      readFileSync(
        join(getWorkspaceDir('rd-owned-multi'), 'workspace.json'),
        'utf8',
      ),
    ) as { repos: { id: string; hooks?: unknown }[] };
    const hooksOf = (id: string): string =>
      JSON.stringify(repos.find((repo) => repo.id === id)?.hooks ?? null);
    expect(hooksOf('api')).toContain(`org:${ORGANIZATION}`);
    // As develop: no checkout, no read, so nothing bound for web.
    expect(hooksOf('web')).toBe('null');
  });

  it('R11 the organization-projects flag off sends no binding ask and writes nothing', async () => {
    replaceFile(join(source, 'canopy.json'), {
      version: 1,
      hooks: {
        'pr:create': [{ type: 'chat', prompt: 'Review as the organization' }],
      },
    });
    writeProject('rd-flag-off', 'single-repo', { repoPath: source, owner });
    jest
      .spyOn(readinessHostedFeatures, 'organizationProjectsAvailable')
      .mockReturnValue(false);
    allowManifestWrites();
    const before = readFileSync(
      join(getWorkspaceDir('rd-flag-off'), 'workspace.json'),
      'utf8',
    );
    const query = jest.fn(daemonQuery());
    const answer = await audit('rd-flag-off', undefined, query);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[0]).toMatchObject({
      bindOrganizationHooks: false,
    });
    expect(answer).toMatchObject({ ok: { complete: true } });
    expect(
      readFileSync(
        join(getWorkspaceDir('rd-flag-off'), 'workspace.json'),
        'utf8',
      ),
    ).toBe(before);
  });

  it("R12 before the daemon's Git is ready the recovery scan cannot run: incomplete", async () => {
    writeProject('rd-no-git', 'single-repo', { repoPath: source });
    const bare = PINNED['single-bare'] as { ok: { issues: unknown } };
    expect(
      await audit(
        'rd-no-git',
        undefined,
        daemonQuery(undefined, undefined, () => false),
      ),
    ).toEqual({ ok: { complete: false, issues: bare.ok.issues } });
    expect(gitCalls).toEqual([]);
    // Ready again, the same files answer complete.
    expect(await audit('rd-no-git')).toEqual(PINNED['single-bare']);
  });

  it("R13 a malformed canopy.json refuses with the parser's message, as develop's IPC error; nothing imported", async () => {
    writeProject('rd-malformed', 'single-repo', { repoPath: source });
    replaceFile(join(source, 'canopy.json'), '{ "version": 1, ');
    const parserMessage = await readCanopyJson(source).then(
      () => 'parsed',
      (error: Error) => error.message,
    );
    expect(parserMessage).toContain('canopy.json');
    expect(await audit('rd-malformed')).toEqual({
      error: { kind: 'failed_precondition', message: parserMessage },
    });
    expect(enqueued).toEqual([]);
  });

  const PINNED: Record<string, unknown> = {
    'single-bare': {
      ok: {
        complete: true,
        issues: [
          {
            code: 'configure-scripts',
            title: 'Add setup and launch scripts',
            message:
              'project has no effective setup or launch lifecycle scripts.',
            repoName: 'project',
            fixPrompt: '6a326918af2c7ad4',
          },
          {
            code: 'configure-hooks',
            title: 'Add repository hooks',
            message:
              'project has no effective hooks for failed commits or pull-request events.',
            repoName: 'project',
            fixPrompt: '4ad68461167d327f',
          },
          {
            code: 'configure-agent-instructions',
            title: 'Initialize agent instructions',
            message: 'project has no root AGENTS.md guidance.',
            repoName: 'project',
            fixPrompt: '4dd779e5e19fb8da',
          },
        ],
      },
    },
    'single-missing-checkout': { ok: { complete: false, issues: [] } },
    'single-worktree': {
      ok: {
        complete: true,
        issues: [
          {
            code: 'configure-scripts',
            title: 'Add a launch script',
            message: 'project has no effective launch lifecycle script.',
            repoName: 'project',
            fixPrompt: '3a6a33b7c466230b',
          },
        ],
      },
    },
    'multi-worktree': {
      ok: {
        complete: false,
        issues: [
          {
            code: 'configure-scripts',
            title: 'Add a launch script',
            message: 'Project root has no effective launch lifecycle script.',
            repoId: '__workspace_root__',
            repoName: 'Project root',
            fixPrompt: 'e475f8438935acdb',
          },
          {
            code: 'configure-hooks',
            title: 'Add repository hooks',
            message:
              'Project root has no effective hooks for failed commits or pull-request events.',
            repoId: '__workspace_root__',
            repoName: 'Project root',
            fixPrompt: '73eb604f6aadf73f',
          },
          {
            code: 'configure-agent-instructions',
            title: 'Initialize agent instructions',
            message: 'Project root has no root AGENTS.md guidance.',
            repoId: '__workspace_root__',
            repoName: 'Project root',
            fixPrompt: '01b2f6df448fa54d',
          },
          {
            code: 'configure-hooks',
            title: 'Add repository hooks',
            message:
              'API has no effective hooks for failed commits or pull-request events.',
            repoId: 'api',
            repoName: 'API',
            fixPrompt: '5bbe00c14639734a',
          },
          {
            code: 'configure-agent-instructions',
            title: 'Link agent instructions',
            message:
              'API does not expose its existing agent guidance through AGENTS.md.',
            repoId: 'api',
            repoName: 'API',
            fixPrompt: 'f7e5d2f11dc576c0',
          },
          {
            code: 'configure-scripts',
            title: 'Add a launch script',
            message: 'API alias has no effective launch lifecycle script.',
            repoId: 'api-alias',
            repoName: 'API alias',
            fixPrompt: 'c9a859873125c42b',
          },
          {
            code: 'configure-hooks',
            title: 'Add repository hooks',
            message:
              'API alias has no effective hooks for failed commits or pull-request events.',
            repoId: 'api-alias',
            repoName: 'API alias',
            fixPrompt: '5149f8da9c587b6e',
          },
          {
            code: 'configure-agent-instructions',
            title: 'Link agent instructions',
            message:
              'API alias does not expose its existing agent guidance through AGENTS.md.',
            repoId: 'api-alias',
            repoName: 'API alias',
            fixPrompt: '122933f4ed0f2298',
          },
        ],
      },
    },
    'multi-baseline': {
      ok: {
        complete: true,
        issues: [
          {
            code: 'configure-scripts',
            title: 'Add setup and launch scripts',
            message:
              'Project root has no effective setup or launch lifecycle scripts.',
            repoId: '__workspace_root__',
            repoName: 'Project root',
            fixPrompt: '06f9c73fa7cd64d3',
          },
          {
            code: 'configure-hooks',
            title: 'Add repository hooks',
            message:
              'Project root has no effective hooks for failed commits or pull-request events.',
            repoId: '__workspace_root__',
            repoName: 'Project root',
            fixPrompt: '73eb604f6aadf73f',
          },
          {
            code: 'configure-agent-instructions',
            title: 'Initialize agent instructions',
            message: 'Project root has no root AGENTS.md guidance.',
            repoId: '__workspace_root__',
            repoName: 'Project root',
            fixPrompt: '01b2f6df448fa54d',
          },
          {
            code: 'configure-scripts',
            title: 'Add setup and launch scripts',
            message: 'API has no effective setup or launch lifecycle scripts.',
            repoId: 'api',
            repoName: 'API',
            fixPrompt: 'dc4c2c2c741941d4',
          },
          {
            code: 'configure-hooks',
            title: 'Add repository hooks',
            message:
              'API has no effective hooks for failed commits or pull-request events.',
            repoId: 'api',
            repoName: 'API',
            fixPrompt: '5bbe00c14639734a',
          },
          {
            code: 'configure-agent-instructions',
            title: 'Initialize agent instructions',
            message: 'API has no root AGENTS.md guidance.',
            repoId: 'api',
            repoName: 'API',
            fixPrompt: 'f7e5d2f11dc576c0',
          },
          {
            code: 'configure-scripts',
            title: 'Add setup and launch scripts',
            message:
              'API alias has no effective setup or launch lifecycle scripts.',
            repoId: 'api-alias',
            repoName: 'API alias',
            fixPrompt: '6f32fc0b9f6b54e5',
          },
          {
            code: 'configure-hooks',
            title: 'Add repository hooks',
            message:
              'API alias has no effective hooks for failed commits or pull-request events.',
            repoId: 'api-alias',
            repoName: 'API alias',
            fixPrompt: '5149f8da9c587b6e',
          },
          {
            code: 'configure-agent-instructions',
            title: 'Initialize agent instructions',
            message: 'API alias has no root AGENTS.md guidance.',
            repoId: 'api-alias',
            repoName: 'API alias',
            fixPrompt: '122933f4ed0f2298',
          },
          {
            code: 'configure-scripts',
            title: 'Add setup and launch scripts',
            message: 'Web has no effective setup or launch lifecycle scripts.',
            repoId: 'web',
            repoName: 'Web',
            fixPrompt: '75514ef3924fb56d',
          },
          {
            code: 'configure-hooks',
            title: 'Add repository hooks',
            message:
              'Web has no effective hooks for failed commits or pull-request events.',
            repoId: 'web',
            repoName: 'Web',
            fixPrompt: '9243c6f20a00eeb2',
          },
          {
            code: 'configure-agent-instructions',
            title: 'Initialize agent instructions',
            message: 'Web has no root AGENTS.md guidance.',
            repoId: 'web',
            repoName: 'Web',
            fixPrompt: 'ec391ebe06ab54a4',
          },
        ],
      },
    },
    'multi-gone': {
      ok: {
        complete: false,
        issues: [
          {
            code: 'configure-scripts',
            title: 'Add setup and launch scripts',
            message:
              'Project root has no effective setup or launch lifecycle scripts.',
            repoId: '__workspace_root__',
            repoName: 'Project root',
            fixPrompt: '06f9c73fa7cd64d3',
          },
          {
            code: 'configure-hooks',
            title: 'Add repository hooks',
            message:
              'Project root has no effective hooks for failed commits or pull-request events.',
            repoId: '__workspace_root__',
            repoName: 'Project root',
            fixPrompt: '73eb604f6aadf73f',
          },
          {
            code: 'configure-agent-instructions',
            title: 'Initialize agent instructions',
            message: 'Project root has no root AGENTS.md guidance.',
            repoId: '__workspace_root__',
            repoName: 'Project root',
            fixPrompt: '01b2f6df448fa54d',
          },
        ],
      },
    },
    recovery: {
      ok: {
        complete: true,
        issues: [
          {
            code: 'recovery-required',
            title: 'Recover interrupted worktree creation',
            message:
              'feat-a: <data>/workspaces/rd-recover/worktrees/wt-a. Creation stopped before Git ran, so this checkout may not exist. Review this path before creating another worktree. Any files there have been kept.',
            repoName: '<data>/workspaces/rd-recover/worktrees/wt-a',
            recovery: {
              workspaceId: 'rd-recover',
              worktreeId: '5fd105f7-b7e6-560d-a902-d7dda0f32a2e',
              operationId: 'op-a',
              phase: 'reserved',
              branchName: 'feat-a',
              repositoryPath: '<data>/workspaces/rd-recover/worktrees/wt-a',
              checkoutPath: '<data>/workspaces/rd-recover/worktrees/wt-a',
            },
            fixPrompt: null,
          },
          {
            code: 'recovery-required',
            title: 'Recover interrupted worktree creation',
            message:
              'stray: <data>/workspaces/rd-recover/worktrees/stray. Review this checkout before creating another worktree. Its files and Git registration have been kept.',
            repoName: '<src>/repo',
            recovery: {
              workspaceId: 'rd-recover',
              phase: 'orphan-checkout',
              repositoryPath: '<src>/repo',
              checkoutPath: '<data>/workspaces/rd-recover/worktrees/stray',
              branchName: 'stray',
            },
            fixPrompt: null,
          },
          {
            code: 'configure-scripts',
            title: 'Add setup and launch scripts',
            message: 'repo has no effective setup or launch lifecycle scripts.',
            repoName: 'repo',
            fixPrompt: '95f66a2c94f8a25f',
          },
          {
            code: 'configure-hooks',
            title: 'Add repository hooks',
            message:
              'repo has no effective hooks for failed commits or pull-request events.',
            repoName: 'repo',
            fixPrompt: '2f13821fb837794d',
          },
          {
            code: 'configure-agent-instructions',
            title: 'Initialize agent instructions',
            message: 'repo has no root AGENTS.md guidance.',
            repoName: 'repo',
            fixPrompt: 'f485acfcfbfe4480',
          },
        ],
      },
    },
    'claude-compat': {
      ok: {
        complete: true,
        issues: [
          {
            code: 'configure-scripts',
            title: 'Add setup and launch scripts',
            message:
              'project has no effective setup or launch lifecycle scripts.',
            repoName: 'project',
            fixPrompt: '6a326918af2c7ad4',
          },
          {
            code: 'configure-hooks',
            title: 'Add repository hooks',
            message:
              'project has no effective hooks for failed commits or pull-request events.',
            repoName: 'project',
            fixPrompt: '4ad68461167d327f',
          },
          {
            code: 'configure-agent-instructions',
            title: 'Link agent instructions',
            message:
              'project needs CLAUDE.md compatibility for its configured Claude backend.',
            repoName: 'project',
            fixPrompt: 'dc6dd8779b50c151',
          },
        ],
      },
    },
    win32: {
      ok: {
        complete: true,
        issues: [
          {
            code: 'configure-scripts',
            title: 'Add setup and launch scripts',
            message:
              'project has no effective setup or launch lifecycle scripts.',
            repoName: 'project',
            fixPrompt: '6a326918af2c7ad4',
          },
          {
            code: 'configure-hooks',
            title: 'Add repository hooks',
            message:
              'project has no effective hooks for failed commits or pull-request events.',
            repoName: 'project',
            fixPrompt: '4ad68461167d327f',
          },
          {
            code: 'configure-agent-instructions',
            title: 'Initialize agent instructions',
            message: 'project has no root AGENTS.md guidance.',
            repoName: 'project',
            fixPrompt: '03ed1617ce1175d4',
          },
        ],
      },
    },
    owned: {
      ok: {
        complete: true,
        issues: [
          {
            code: 'configure-scripts',
            title: 'Add setup and launch scripts',
            message:
              'project has no effective setup or launch lifecycle scripts.',
            repoName: 'project',
            fixPrompt: '6a326918af2c7ad4',
          },
          {
            code: 'configure-agent-instructions',
            title: 'Initialize agent instructions',
            message: 'project has no root AGENTS.md guidance.',
            repoName: 'project',
            fixPrompt: '4dd779e5e19fb8da',
          },
        ],
      },
    },
  };
});

describe('organization shared connections on core-daemon, no main fallback (CAN-9911)', () => {
  const SHARED_CONNECTION_OPERATIONS = [
    'core.integration.sharedConnection.list',
    'core.integration.sharedConnection.usage.list',
    'core.integration.sharedConnection.tools',
    'core.integration.sharedConnection.connect',
    'core.integration.sharedConnection.reconnect',
    'core.integration.sharedConnection.disconnect',
    'core.integration.sharedConnection.remove',
    'core.integration.sharedConnection.projects.update',
  ] as const;

  it('the real daemon advertises the eight operations to the proven peer and refuses a plain same-user peer before any cloud call', async () => {
    const { tmpdir } = await import('node:os');
    const dataRoot = realpathSync(
      mkdtempSyncOp(join(tmpdir(), 'canopy-shared-connections-route-')),
    );
    const ownerSecret = randomBytes(32);
    const rootHash = createHash('sha256').update(dataRoot).digest('hex');
    const daemon = await startCanopyDaemon({
      dataRoot,
      runtimeMode: 'dev',
      buildVersion: 'test',
      brandId: 'canopy',
      ownerSecret,
      secureDataRoot: join(dataRoot, 'daemon-secure'),
      coworkManagedDirName: '.canopy',
      environment: process.env,
    });
    const token = await readFile(daemon.descriptor.tokenRef, 'utf8');
    const connect = (
      peer: boolean,
    ): ReturnType<
      typeof connectCanopyClient<
        (typeof ELECTRON_DAEMON_DEFINITIONS)['queries'],
        (typeof ELECTRON_DAEMON_DEFINITIONS)['instructions'],
        (typeof ELECTRON_DAEMON_DEFINITIONS)['streams']
      >
    > =>
      connectCanopyClient({
        endpoint: {
          kind: 'socket',
          path: daemon.descriptor.endpoint.path,
          auth: { secret: token, dataRootHash: rootHash },
        },
        ...(peer && {
          desktopPeerProof: (connectionId: string): string =>
            createCanopyDesktopPeerProof(ownerSecret, connectionId, rootHash),
        }),
        clientName: peer ? 'desktop' : 'canopy-cli',
        clientVersion: '1.0.0',
        definitions: ELECTRON_DAEMON_DEFINITIONS,
      });
    const peerClient = await connect(true);
    const plainClient = await connect(false);
    // The operations are lease-bound, like every cloud-credential call.
    for (const [client, clientInstanceId, interfaceKind] of [
      [peerClient, 'electron-main:integration-credential', 'desktop'],
      [plainClient, 'shared-connections-cli', 'cli'],
    ] as const)
      await client.instruction('core.client.lease.acquire', {
        clientInstanceId,
        interfaceKind,
        label: 'Shared connections route test',
        interactive: false,
        foreground: false,
        renewalIntervalMs: 30_000,
        _meta: { idempotencyKey: `lease-${clientInstanceId}` },
      });
    try {
      for (const operation of SHARED_CONNECTION_OPERATIONS)
        expect(peerClient.manifest.has('operations', operation)).toBe(true);
      expect(
        peerClient.manifest.has(
          'operations',
          'core.integration.sharedConnection.session.issue',
        ),
      ).toBe(false);
      const list = (client: typeof peerClient): Promise<unknown> =>
        client.query(
          'core.integration.sharedConnection.list',
          { organizationId: 'org-1' },
          { metadata: { expectedCloudAccountId: 'account-a' } },
        );
      // The proven peer reaches the relay; this daemon has no cloud.
      await expect(list(peerClient)).rejects.toMatchObject({
        payload: { kind: 'capability_unavailable' },
      });
      // Every token holder has core.integration.write; only the peer marker admits.
      await expect(list(plainClient)).rejects.toMatchObject({
        payload: { kind: 'permission_denied' },
      });

      // Main's own calls over this peer session: the daemon answers, and the
      // client refuses invalid input before it is sent.
      const access = await import('../electron-daemon-access');
      const accountStore = await import('../../lib/canopy-cloud-account-store');
      const spies = [
        jest
          .spyOn(access, 'getElectronDaemonFilesContext')
          .mockResolvedValue({ authorityId: 'authority-1' } as never),
        jest.spyOn(access, 'getElectronDaemonConnections').mockReturnValue({
          get: () => Promise.resolve({ client: peerClient }),
        } as never),
        jest
          .spyOn(accountStore, 'loadCanopyCloudAccount')
          .mockResolvedValue({ account: { id: 'account-a' } } as never),
      ];
      try {
        const calls = (
          await import('../../shared-connections/organization-connections-calls')
        ).createWebCoreOrganizationConnectionsCalls();
        const listed: unknown = await calls
          .list('org-1')
          .catch((caught: unknown) => caught);
        expect(listed).toBeInstanceOf(CanopyClientError);
        expect(listed).toMatchObject({
          payload: { kind: 'capability_unavailable' },
        });
        await expect(
          calls.instruction('core.integration.sharedConnection.remove', {
            organizationId: 'org-1',
          }),
        ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    } finally {
      await peerClient.close();
      await plainClient.close();
      await daemon.stop('test');
      rmSync(dataRoot, { recursive: true, force: true });
    }
  }, 60_000);

  it('main sends every call to the daemon on the integration-credential session, bound to the signed-in account, and never runs it in process', async () => {
    const access = await import('../electron-daemon-access');
    const accountStore = await import('../../lib/canopy-cloud-account-store');
    const webCore = await import('../../canopy-cloud/web-core-connection');
    const callsModule =
      await import('../../shared-connections/organization-connections-calls');
    const sent: Array<readonly [string, string, unknown, unknown]> = [];
    const leases: unknown[] = [];
    let refusal: Error | null = null;
    const answer =
      (kind: string) =>
      (name: string, params: unknown, options: unknown): Promise<unknown> => {
        sent.push([kind, name, params, options]);
        return refusal === null
          ? Promise.resolve({ answered: name })
          : Promise.reject(refusal);
      };
    const client = {
      signal: new AbortController().signal,
      query: jest.fn(answer('query')),
      instruction: jest.fn(answer('instruction')),
    };
    let reachable = true;
    let account: string | null = 'account-a';
    const spies = [
      jest
        .spyOn(access, 'getElectronDaemonFilesContext')
        .mockResolvedValue({ authorityId: 'authority-1' } as never),
      jest.spyOn(access, 'getElectronDaemonConnections').mockReturnValue({
        get: (lease: unknown) => {
          leases.push(lease);
          return reachable
            ? Promise.resolve({ client, signal: client.signal })
            : Promise.reject(new Error('connect ECONNREFUSED'));
        },
      } as never),
      jest
        .spyOn(accountStore, 'loadCanopyCloudAccount')
        .mockImplementation(() =>
          Promise.resolve(
            account === null ? null : ({ account: { id: account } } as never),
          ),
        ),
      jest
        .spyOn(webCore, 'connectWebCore')
        .mockRejectedValue(new Error('in-process web core must not run')),
    ];
    try {
      const calls = callsModule.createWebCoreOrganizationConnectionsCalls();
      // Bound to the account, with the removed in-process 30 s bound: a
      // caller signal, and the same deadline for the daemon.
      const bound = {
        metadata: expect.objectContaining({
          expectedCloudAccountId: 'account-a',
          deadlineAt: expect.any(String) as unknown,
        }) as unknown,
        signal: expect.any(AbortSignal) as unknown,
      };

      await expect(calls.list('org-1')).resolves.toEqual({
        answered: 'core.integration.sharedConnection.list',
      });
      await calls.tools('org-1', 'conn-1');
      await calls.tools('org-1', 'conn-1', 'p-1');
      await calls.usage({ organizationId: 'org-1', limit: 5 });
      expect(sent).toEqual([
        [
          'query',
          'core.integration.sharedConnection.list',
          { organizationId: 'org-1' },
          expect.objectContaining(bound),
        ],
        [
          'query',
          'core.integration.sharedConnection.tools',
          { organizationId: 'org-1', connectionId: 'conn-1' },
          expect.objectContaining(bound),
        ],
        [
          'query',
          'core.integration.sharedConnection.tools',
          { organizationId: 'org-1', connectionId: 'conn-1', projectId: 'p-1' },
          expect.objectContaining(bound),
        ],
        [
          'query',
          'core.integration.sharedConnection.usage.list',
          { organizationId: 'org-1', limit: 5 },
          expect.objectContaining(bound),
        ],
      ]);
      // Socket reuse (Ruling 06:34 Q2): the integration-credential id, its one grant.
      expect(leases).toContainEqual(
        expect.objectContaining({
          clientInstanceId: 'electron-main:integration-credential',
          grants: ['core.integration.write'],
        }),
      );

      // The Settings page's Connectors entry, resolved for the
      // account-organization-settings:read channel, takes the same route.
      sent.length = 0;
      const { organizationConnectionsOrchestration } =
        await import('../../services/organization-connections-settings');
      const entry = organizationConnectionsOrchestration(
        'organization.settings.connections',
        { organizationId: 'org-1' },
        () => Promise.resolve(calls),
      );
      await expect(entry?.()).resolves.toEqual({
        answered: 'core.integration.sharedConnection.list',
      });
      expect(sent).toEqual([
        [
          'query',
          'core.integration.sharedConnection.list',
          { organizationId: 'org-1' },
          expect.objectContaining(bound),
        ],
      ]);

      sent.length = 0;
      const writes = {
        'core.integration.sharedConnection.connect': {
          organizationId: 'org-1',
          serverKey: 'github',
        },
        'core.integration.sharedConnection.reconnect': {
          organizationId: 'org-1',
          connectionId: 'conn-1',
        },
        'core.integration.sharedConnection.disconnect': {
          organizationId: 'org-1',
          connectionId: 'conn-1',
        },
        'core.integration.sharedConnection.remove': {
          organizationId: 'org-1',
          connectionId: 'conn-1',
        },
        'core.integration.sharedConnection.projects.update': {
          organizationId: 'org-1',
          connectionId: 'conn-1',
          everyProject: true,
          expectedEveryProject: false,
          changes: [],
        },
      } as const;
      for (const [name, params] of Object.entries(writes))
        await calls.instruction(name as keyof typeof writes, {
          ...params,
          _meta: { idempotencyKey: `key-${name}` },
        });
      expect(sent).toEqual(
        Object.entries(writes).map(([name, params]): unknown[] => [
          'instruction',
          name,
          { ...params, _meta: { idempotencyKey: `key-${name}` } },
          // The client sends this `_meta` (the binding is host-reserved).
          {
            metadata: {
              idempotencyKey: `key-${name}`,
              expectedCloudAccountId: 'account-a',
              deadlineAt: expect.any(String) as unknown,
            },
            signal: expect.any(AbortSignal) as unknown,
          },
        ]),
      );

      // The daemon's (and web core's) refusal reaches the settings page as is.
      refusal = new CanopyClientError({
        kind: 'not_found',
        code: 'core.integration.sharedConnection.notFound',
        message: 'Gone.',
        retry: { kind: 'never' },
      });
      const refused: unknown = await calls
        .list('org-1')
        .catch((caught: unknown) => caught);
      expect(refused).toBeInstanceOf(CanopyClientError);
      expect(refused).toMatchObject({
        payload: {
          kind: 'not_found',
          code: 'core.integration.sharedConnection.notFound',
        },
      });
      refusal = null;

      // Signed out: refused before any daemon call.
      account = null;
      sent.length = 0;
      await expect(calls.list('org-1')).rejects.toMatchObject({
        payload: { kind: 'unauthenticated' },
      });
      expect(sent).toEqual([]);
      account = 'account-a';

      // Daemon unreachable: unavailable, never the in-process web core.
      reachable = false;
      for (const run of [
        (): Promise<unknown> => calls.list('org-1'),
        (): Promise<unknown> =>
          calls.instruction('core.integration.sharedConnection.disconnect', {
            organizationId: 'org-1',
            connectionId: 'conn-1',
            _meta: { idempotencyKey: 'key-down' },
          }),
      ]) {
        const error: unknown = await run().catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(CanopyClientError);
        expect(error).toMatchObject({ payload: { kind: 'unavailable' } });
      }
      expect(webCore.connectWebCore).not.toHaveBeenCalled();
      expect(sent).toEqual([]);
      reachable = true;

      // Input the operation's schema refuses never reaches the daemon.
      sent.length = 0;
      await expect(
        calls.instruction('core.integration.sharedConnection.remove', {
          organizationId: 'org-1',
        }),
      ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
      expect(sent).toEqual([]);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it('a shared-id session view the cloud account route never observed still sends, bound to the signed-in account (Ruling 10:24 Q2)', async () => {
    const access = await import('../electron-daemon-access');
    const accountStore = await import('../../lib/canopy-cloud-account-store');
    const webCore = await import('../../canopy-cloud/web-core-connection');
    const callsModule =
      await import('../../shared-connections/organization-connections-calls');
    const sent: unknown[][] = [];
    // The shared integration-credential id hands the call a view of the
    // pooled client, never a raw client the account route observed.
    const view = {
      signal: new AbortController().signal,
      query: jest.fn(
        (name: string, params: unknown, options: unknown): Promise<unknown> => {
          sent.push([name, params, options]);
          return Promise.resolve({ answered: name });
        },
      ),
      instruction: jest.fn(),
    };
    const spies = [
      jest
        .spyOn(access, 'getElectronDaemonFilesContext')
        .mockResolvedValue({ authorityId: 'authority-1' } as never),
      jest.spyOn(access, 'getElectronDaemonConnections').mockReturnValue({
        get: () => Promise.resolve({ client: view, signal: view.signal }),
      } as never),
      jest
        .spyOn(accountStore, 'loadCanopyCloudAccount')
        .mockResolvedValue({ account: { id: 'account-a' } } as never),
      jest
        .spyOn(webCore, 'connectWebCore')
        .mockRejectedValue(new Error('in-process web core must not run')),
    ];
    try {
      const calls = callsModule.createWebCoreOrganizationConnectionsCalls();
      await expect(calls.list('org-1')).resolves.toEqual({
        answered: 'core.integration.sharedConnection.list',
      });
      // The daemon's own account binding guards it, not main's admission.
      expect(sent).toEqual([
        [
          'core.integration.sharedConnection.list',
          { organizationId: 'org-1' },
          expect.objectContaining({
            metadata: expect.objectContaining({
              expectedCloudAccountId: 'account-a',
            }) as unknown,
          }),
        ],
      ]);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

/*
 * CAN-9911 I1: a daemon-served Install fences the plugin before the daemon's
 * effect, and main runs the companion release and harness resync the daemon
 * does not own (Q2) only after a routed success.
 */
describe('I1 installExternal on core-daemon: main fence and post-effects (CAN-9911)', () => {
  it('notes the direct add before sending, then releases links and resyncs harness installs only after a routed success', async () => {
    const { PLUGINS_CHANNELS } =
      await import('@canopy/desktop-shared/constants/plugin-channels');
    const registerMod = await import('../../ipc/register');
    const writeRoute = await import('../../lib/daemon-plugin-write-route');
    const harness = await import('../../plugins/harness-install-runtime');
    const pluginHandlers = await import('../../plugins/plugin-handlers');
    const { harnessInstallItemKey } = await import('@canopy/protocol/plugins');
    const key = harnessInstallItemKey({
      kind: 'plugin',
      marketplaceId: 'ext-market',
      pluginName: 'hello',
    });

    type InstallHandler = (
      event: { sender: { id: number } },
      marketplaceId: string,
      pluginName: string,
      sourceUrl: string,
    ) => Promise<{ success: boolean }>;
    let install: InstallHandler | undefined;
    const steps: string[] = [];
    let reply: { success: boolean; error?: string } = { success: true };
    const spies = [
      jest
        .spyOn(registerMod, 'registerIpcHandler')
        .mockImplementation((channel, handler) => {
          if (channel === PLUGINS_CHANNELS.INSTALL_PLUGIN)
            install = handler as unknown as InstallHandler;
        }),
      jest
        .spyOn(writeRoute.daemonPluginWriteRoute, 'installExternal')
        .mockImplementation((request: { origin: unknown }) => {
          steps.push(
            `send generation=${harness.directPluginAddGeneration(key)}`,
          );
          expect(request.origin).toEqual({
            kind: 'window',
            clientInstanceId: 'electron-web-contents:7',
          });
          return Promise.resolve({ routed: true, result: reply });
        }),
      jest
        .spyOn(harness, 'releasePluginCompanionLinks')
        .mockImplementation((item) => {
          steps.push(`release ${harnessInstallItemKey(item)}`);
          return Promise.resolve();
        }),
      jest
        .spyOn(harness, 'resyncHarnessInstallsAfterUpdate')
        .mockImplementation((target) => {
          steps.push(`resync ${JSON.stringify(target)}`);
          return Promise.resolve();
        }),
    ];
    try {
      pluginHandlers.registerPluginHandlers();
      const handler = install;
      if (!handler) throw new Error('install handler not registered');
      const before = harness.directPluginAddGeneration(key);
      const call = (): Promise<{ success: boolean }> =>
        handler(
          { sender: { id: 7 } },
          'ext-market',
          'hello',
          'https://github.com/owner/hello',
        );

      await expect(call()).resolves.toMatchObject({ success: true });
      expect(steps).toEqual([
        `send generation=${before + 1}`,
        `release ${key}`,
        `resync ${JSON.stringify({ plugins: { marketplaceId: 'ext-market', name: 'hello' } })}`,
      ]);

      // A routed refusal changes nothing main owns.
      steps.length = 0;
      reply = { success: false, error: 'Refused.' };
      await expect(call()).resolves.toMatchObject({ success: false });
      expect(steps).toEqual([`send generation=${before + 2}`]);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

/*
 * CAN-9911 I3: main sends the catalog install alias to core-daemon under a
 * key derived from the caller's, so a daemon decline never replays into
 * main's own run of that key; identical installs in flight collapse as the
 * Portal install does; main keeps the companion release, the inventory
 * refresh and the Portal row, after a routed success only.
 */
describe('I3 catalog install alias on core-daemon: main fallback and Portal presentation (CAN-9911)', () => {
  it('fences, sends a derived key once for identical installs, and runs the Portal effects only after a routed success', async () => {
    const writeRoute = await import('../../lib/daemon-plugin-write-route');
    const harness = await import('../../plugins/harness-install-runtime');
    const inventory = await import('../../plugins/invocable-inventory-service');
    const portal = await import('../../services/plugin-catalog-service');
    const results = await import('../catalog-remote-control-results');
    const { withDaemonCatalogPluginInstall } =
      await import('../daemon-catalog-plugin-install-route');
    const { harnessInstallItemKey } = await import('@canopy/protocol/plugins');
    const TARGET = {
      entryId: 'plugin:ext-market/hello',
      marketplaceId: 'ext-market',
      pluginName: 'hello',
      install: 'external',
    } as const;
    const key = harnessInstallItemKey({
      kind: 'plugin',
      marketplaceId: 'ext-market',
      pluginName: 'hello',
    });
    const installed = {
      entryId: TARGET.entryId,
      providers: ['claude'],
      installedProviders: ['claude'],
      failedProviders: [],
    };
    const row = { plugin: { name: 'hello' } };
    const context = {
      requestId: 'i3',
      caller: {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-web-contents:7',
        authorityId: 'local',
        interfaceKind: 'desktop',
        grants: ['core.catalog.write'],
      },
      metadata: {},
      signal: new AbortController().signal,
    } as unknown as CanopyHandlerContext;
    const params = (
      idempotencyKey: string,
    ): {
      entryId: string;
      providers: ['claude'];
      _meta: { idempotencyKey: string };
    } => ({
      entryId: TARGET.entryId,
      providers: ['claude'],
      _meta: { idempotencyKey },
    });

    const steps: string[] = [];
    const sent: { idempotencyKey?: string; entryId: string }[] = [];
    let routed = true;
    let open!: () => void;
    let gate = Promise.resolve();
    const spies = [
      jest
        .spyOn(writeRoute.daemonPluginWriteRoute, 'catalogInstall')
        .mockImplementation((async (
          request: { idempotencyKey?: string; entryId: string },
          inProcess: () => Promise<unknown>,
        ) => {
          sent.push(request);
          steps.push(
            `send generation=${harness.directPluginAddGeneration(key)}`,
          );
          await gate;
          return routed
            ? { routed: true, result: installed }
            : { routed: false, result: await inProcess() };
        }) as never),
      jest
        .spyOn(harness, 'releasePluginCompanionLinks')
        .mockImplementation((item) => {
          steps.push(`release ${harnessInstallItemKey(item)}`);
          return Promise.resolve();
        }),
      jest
        .spyOn(inventory, 'refreshInvocableInventoryAfterMutation')
        .mockImplementation((reason) => {
          steps.push(`inventory ${reason}`);
        }),
      jest
        .spyOn(portal, 'remoteControlPluginRow')
        .mockImplementation(() => Promise.resolve(row as never)),
    ];
    try {
      const inProcess = jest.fn(() => Promise.resolve(installed));
      const handler = withDaemonCatalogPluginInstall(inProcess as never, {
        find: () => Promise.resolve(TARGET),
      });
      const before = harness.directPluginAddGeneration(key);

      gate = new Promise<void>((resolve) => (open = resolve));
      const first = results.captureCatalogRemoteControlResult(async () =>
        handler(params('k1') as never, context),
      );
      const second = results.captureCatalogRemoteControlResult(async () =>
        handler(params('k2') as never, context),
      );
      await new Promise((resolve) => setImmediate(resolve));
      open();
      for (const outcome of await Promise.all([first, second])) {
        expect(outcome.result).toEqual(installed);
        expect(outcome.portal).toEqual(row);
      }
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        entryId: TARGET.entryId,
        providers: ['claude'],
      });
      const derived = sent[0].idempotencyKey;
      expect(derived).toEqual(expect.any(String));
      expect(derived).not.toBe('k1');
      expect(steps).toEqual([
        `send generation=${before + 1}`,
        'inventory core.catalog.plugin.install',
        `release ${key}`,
      ]);
      expect(inProcess).not.toHaveBeenCalled();

      // The same caller key derives the same daemon key (a retry joins it).
      await handler(params('k1'), context);
      expect(sent[1].idempotencyKey).toBe(derived);

      // A decline runs main's own handler with the caller's own key and
      // nothing main owns afterwards.
      steps.length = 0;
      routed = false;
      await expect(handler(params('k3') as never, context)).resolves.toEqual(
        installed,
      );
      expect(inProcess).toHaveBeenCalledWith(params('k3'), context);
      expect(steps).toEqual([expect.stringMatching(/^send generation=/)]);

      // An entry main's catalog doesn't list stays in process, unsent.
      const count = sent.length;
      const unknown = withDaemonCatalogPluginInstall(inProcess as never, {
        find: () => Promise.resolve(null),
      });
      await unknown(params('k4'), context);
      expect(sent).toHaveLength(count);
      expect(inProcess).toHaveBeenLastCalledWith(params('k4'), context);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

// CAN-9909 PR A: Electron main's PID records on core-daemon.
registerDaemonProcessPidsRouteSuite();

// CAN-9911 S-E3a: a plugin published without a package is served only by
// core-daemon, under the catalog-selection route's one session (its
// core.catalog.write grant and peer marker, unchanged) and a key scoped to the
// original caller. A skill, a plugin with a package and a collection stay in
// process; a daemon that can't be reached is unavailable, never in process.
describe('plugin publish route on the catalog selection session (CAN-9911 S-E3a)', () => {
  type Session = {
    signal: AbortSignal;
    query: jest.Mock;
    instruction: jest.Mock;
  };
  const PUBLISHED = {
    publicationId: 'mkt-1',
    remoteEntryId: 'plugin:marketplace:mkt-1/tools',
    revision: 'rev-1',
  };
  const request = (
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    entryId: 'plugin:acme/tools',
    kind: 'plugin',
    expectedRevision: 7,
    visibility: 'private',
    teamId: null,
    organizationId: null,
    _meta: { idempotencyKey: 'publish-key-1' },
    ...extra,
  });
  const publishContext = {
    caller: {
      principalId: 'renderer-user',
      clientInstanceId: 'renderer',
      authorityId: 'local-desktop',
      interfaceKind: 'desktop',
      grants: ['core.catalog.read', 'core.catalog.write'],
    } satisfies CanopyCallerDescriptor,
  };

  async function publishRoute(options: { reachable?: boolean } = {}): Promise<{
    publish: (params: Record<string, unknown>) => Promise<unknown>;
    inProcess: jest.Mock;
    session: Session;
    connectionsGet: jest.Mock;
    key: (principalId: string, key: string) => string;
  }> {
    const access = await import('../electron-daemon-access');
    const healthModule = await import('../electron-daemon-health');
    const owner = await import('../../pipelines/daemon-pipeline-owner');
    const paths = await import('../../lib/paths');
    const curated = await import('../../lib/daemon-mcp-curated-route');
    const route = await import('../../lib/daemon-catalog-selection-route');
    const session: Session = {
      signal: new AbortController().signal,
      query: jest.fn(),
      instruction: jest.fn(() => Promise.resolve(PUBLISHED)),
    };
    const connectionsGet = jest.fn(() => Promise.resolve({ client: session }));
    jest.spyOn(curated, 'daemonHostPlatform').mockReturnValue('win32');
    jest.spyOn(healthModule, 'getElectronDaemonHealth').mockReturnValue({
      isLatched: (): boolean => false,
      noteFallback: jest.fn(),
      setConsumerEnabled: jest.fn(),
    } as unknown as ReturnType<typeof healthModule.getElectronDaemonHealth>);
    jest
      .spyOn(access, 'getElectronDaemonFilesContext')
      .mockImplementation(() =>
        options.reachable === false
          ? Promise.reject(new Error('no daemon host'))
          : Promise.resolve({
              authorityId: 'local-desktop',
              canonicalDataRoot: '/data',
            }),
      );
    jest.spyOn(access, 'getElectronDaemonConnections').mockReturnValue({
      get: connectionsGet,
    } as unknown as ReturnType<typeof access.getElectronDaemonConnections>);
    jest
      .spyOn(owner, 'ensureDaemonPipelineOwnerSettlement')
      .mockResolvedValue(undefined);
    jest
      .spyOn(owner, 'setDaemonPipelineOwnerScopeHandler')
      .mockImplementation(() => undefined);
    jest.spyOn(paths, 'isSameDataRoot').mockResolvedValue(true);
    jest.spyOn(paths, 'getDataDir').mockReturnValue('/data');
    const inProcess = jest.fn(() => Promise.resolve({ inProcess: true }));
    const handler = route.withDaemonPluginPublish(inProcess as never);
    return {
      publish: async (params) =>
        handler(params as never, publishContext as never),
      inProcess,
      session,
      connectionsGet,
      key: route.daemonCatalogSelectionKey,
    };
  }

  beforeEach(() => {
    jest.resetModules();
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sends a plugin without a package to the daemon under the catalog-selection session, keyed per caller', async () => {
    const t = await publishRoute();
    await expect(t.publish(request())).resolves.toEqual(PUBLISHED);
    expect(t.inProcess).not.toHaveBeenCalled();
    const [sessionCaller] = t.connectionsGet.mock.calls[0] as [
      CanopyCallerDescriptor,
    ];
    expect(sessionCaller.clientInstanceId).toBe(
      'electron-main:catalog-selection',
    );
    expect(sessionCaller.grants).toEqual([
      'core.catalog.read',
      'core.catalog.write',
      'core.catalog.selection.peer',
      'core.workspace.plugins.write',
    ]);
    expect(t.session.instruction).toHaveBeenCalledWith(
      'core.catalog.entry.publish',
      request({
        _meta: {
          idempotencyKey: t.key('renderer-user', 'publish-key-1'),
        },
      }),
    );
  });

  it('keeps a skill, a plugin with a package and a collection in process without a session', async () => {
    const t = await publishRoute();
    for (const params of [
      request({ kind: 'skill' }),
      request({
        package: {
          analysisId: 'analysis-1',
          selectedOptionalResourceIds: [],
          keepInStep: false,
        },
      }),
      request({ kind: 'collection' }),
    ])
      await expect(t.publish(params)).resolves.toEqual({ inProcess: true });
    expect(t.inProcess).toHaveBeenCalledTimes(3);
    expect(t.connectionsGet).not.toHaveBeenCalled();
  });

  it('answers unavailable, never in process, when the daemon cannot be reached', async () => {
    const t = await publishRoute({ reachable: false });
    await expect(t.publish(request())).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    expect(t.inProcess).not.toHaveBeenCalled();
    expect(t.connectionsGet).not.toHaveBeenCalled();
  });

  it("passes the daemon's own refusal through", async () => {
    const t = await publishRoute();
    t.session.instruction.mockImplementation(() =>
      Promise.reject(
        new CanopyClientError({
          kind: 'failed_precondition',
          code: 'core.catalog.accountMismatch',
          message: 'Another account.',
          retry: { kind: 'never' },
        }),
      ),
    );
    await expect(t.publish(request())).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        code: 'core.catalog.accountMismatch',
      },
    });
    expect(t.inProcess).not.toHaveBeenCalled();
  });

  it('routes core.catalog.entry.unpublish fail-closed on win32 without owner settlement, scoping the key and marking dispatched', async () => {
    const route = await import('../../lib/daemon-catalog-selection-route');
    const access = await import('../electron-daemon-access');
    const health = await import('../electron-daemon-health');
    const owner = await import('../../pipelines/daemon-pipeline-owner');
    const paths = await import('../../lib/paths');
    const platform = await import('@canopy/core-platform');
    const session = {
      signal: new AbortController().signal,
      instruction: jest.fn(() =>
        Promise.resolve({ publicationId: 'shared-skill-1' }),
      ),
    };
    const connectionsGet = jest.fn(() => Promise.resolve({ client: session }));
    jest
      .spyOn(platform, 'hostPlatformOperatingSystem')
      .mockReturnValue('win32');
    jest.spyOn(health, 'getElectronDaemonHealth').mockReturnValue({
      isLatched: () => false,
      setConsumerEnabled: jest.fn(),
      noteFallback: jest.fn(),
    } as never);
    jest.spyOn(access, 'getElectronDaemonFilesContext').mockResolvedValue({
      authorityId: 'local-desktop',
      canonicalDataRoot: '/data',
    });
    jest.spyOn(access, 'getElectronDaemonConnections').mockReturnValue({
      get: connectionsGet,
    } as never);
    const settleSpy = jest
      .spyOn(owner, 'ensureDaemonPipelineOwnerSettlement')
      .mockRejectedValue(new Error('should not settle owner'));
    const registerSpy = jest
      .spyOn(owner, 'setDaemonPipelineOwnerScopeHandler')
      .mockImplementation(() => undefined);
    jest.spyOn(paths, 'isSameDataRoot').mockResolvedValue(true);
    jest.spyOn(paths, 'getDataDir').mockReturnValue('/data');

    const markDispatched = jest.fn();
    const signal = new AbortController().signal;
    const deadlineAt = '2026-12-19T20:00:00.000Z';
    const result = await route.daemonCatalogEntryUnpublish(
      {
        publicationId: 'shared-skill-1',
        kind: 'skill',
        expectedRemoteVersion: 'hash-1',
        _meta: { idempotencyKey: 'unpub-key-1' },
      },
      {
        requestId: 'req-unpub-1',
        caller: {
          principalId: 'renderer-user',
          clientInstanceId: 'renderer-main',
          authorityId: 'local-desktop',
          interfaceKind: 'desktop',
          grants: ['core.catalog.write'],
        },
        metadata: { idempotencyKey: 'unpub-key-1', deadlineAt },
        signal,
        markDispatched,
      },
    );
    expect(result).toEqual({ publicationId: 'shared-skill-1' });
    expect(settleSpy).not.toHaveBeenCalled();
    expect(registerSpy).not.toHaveBeenCalled();
    expect(markDispatched).toHaveBeenCalledTimes(1);
    expect(session.instruction).toHaveBeenCalledWith(
      'core.catalog.entry.unpublish',
      {
        publicationId: 'shared-skill-1',
        kind: 'skill',
        expectedRemoteVersion: 'hash-1',
        _meta: {
          idempotencyKey: route.daemonCatalogSelectionKey(
            'renderer-user',
            'unpub-key-1',
          ),
          deadlineAt,
        },
      },
      { signal },
    );
  });
});

import type * as ArchivedPrNodeFs from 'node:fs';
import type * as ArchivedPrOs from 'node:os';
import type * as ArchivedPrPath from 'node:path';
import type * as ArchivedPrDaemonReads from '../../../../../core-daemon/src/archive-reads-source';
import type * as ArchivedPrListModule from '@canopy/core-runtime/node/archive/daemon-archive-reads';
import type * as ArchivedPrRecordPort from '@canopy/core-runtime/node/w5/record-port/contract';
import type * as ArchivedPrManifestReader from '@canopy/desktop-shared/node/archive/archived-container-manifest-reader';
import type { PrTrackingReader as ArchivedPrTrackingReader } from '@canopy/core-runtime/node/github/pr-tracking-snapshot';

/**
 * CAN-9912: archived-containers:refresh-pull-requests goes to the daemon for a
 * window, through the daemon's real refresh over its archive read session; the
 * daemon resolves each repository where the project records it and reads the
 * pull request through S2c's tracking reader. A daemon that is latched or
 * unreachable, or a read refused for a lapsed lease, answers unavailable and
 * nothing is read in process; a missing container is the daemon's not_found.
 * A daemon that serves no refresh to this peer (attached, not spawned) leaves
 * it to main, as the list. Remote Control's tunnelled senders keep main's
 * in-process read; concurrent refreshes share one read per route.
 */
describe('CAN-9912 archived pull request refresh on the daemon', () => {
  type Handler = (event: unknown, request: unknown) => Promise<unknown>;
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } =
    jest.requireActual<typeof ArchivedPrNodeFs>('node:fs');
  const { tmpdir } = jest.requireActual<typeof ArchivedPrOs>('node:os');
  const nodePath = jest.requireActual<typeof ArchivedPrPath>('node:path');
  const pjoin = (...parts: string[]): string => nodePath.join(...parts);
  const dirname = (path: string): string => nodePath.dirname(path);
  const { withDaemonArchivePullRequestRefresh } = jest.requireActual<
    typeof ArchivedPrDaemonReads
  >('../../../../../core-daemon/src/archive-reads-source');
  const { createCoreArchiveListReadModule } = jest.requireActual<
    typeof ArchivedPrListModule
  >('@canopy/core-runtime/node/archive/daemon-archive-reads');
  const { w5RecordPathFor } = jest.requireActual<typeof ArchivedPrRecordPort>(
    '@canopy/core-runtime/node/w5/record-port/contract',
  );
  const { buildArchivedContainerSnapshotRef } = jest.requireActual<
    typeof ArchivedPrManifestReader
  >('@canopy/desktop-shared/node/archive/archived-container-manifest-reader');
  const PROJECT = 'archived-pr-project';
  const V2 = 'archived-pr-v2';
  const V1 = 'archived-pr-v1';
  const SHA = 'b'.repeat(40);
  const AT = '2026-12-01T00:00:00.000Z';
  const STATUS = {
    prNumber: 12,
    prUrl: 'https://github.com/acme/app/pull/12',
    state: 'merged',
    title: 'Landed',
    checkStatus: 'passing',
    checkDetails: [],
    reviewStatus: 'approved',
    reviewers: [],
    hasConflicts: false,
    commentCount: 0,
    updatedAt: '2026-12-16T00:00:00.000Z',
    mergedAt: '2026-12-16T00:00:00.000Z',
  };

  let dataDir: string;
  let previousDataDir: string | undefined;
  let handlers: Map<string, Handler>;
  let channel: string;
  let advertised: boolean;
  let latched: boolean;
  let unreachable: boolean;
  let lapsed: boolean;
  let sent: { op: string; params: Record<string, unknown> }[];
  let lookups: string[];
  let markUnreachable: (error: unknown, reason: string) => unknown;
  let ClientError: new (payload: unknown) => Error;
  const windowSender = { id: 1 };
  const bridgeSender = { id: 2 };

  function containerFile(id: string): string {
    return pjoin(
      dataDir,
      'workspaces',
      PROJECT,
      'archived-containers',
      id,
      'container.json',
    );
  }

  function write(file: string, value: unknown): void {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(value));
  }

  function seed(): void {
    const base = {
      kind: 'worktree',
      projectId: PROJECT,
      name: 'task',
      createdAt: AT,
      archivedAt: AT,
      retentionDays: 30,
      expiresAt: '2099-01-01T00:00:00.000Z',
      chatCount: 0,
      archivedChatCount: 0,
      executionCount: 0,
    };
    write(containerFile(V1), { ...base, version: 1, id: V1 });
    const repoId = '__single_repo__';
    write(containerFile(V2), {
      ...base,
      version: 2,
      id: V2,
      workspaceType: 'single-repo',
      originalWorktree: { id: V2, createdAt: AT, branchName: 'landed' },
      gitState: {
        version: 2,
        diffFormatVersion: 1,
        repositories: [
          {
            repoId,
            repoName: 'app',
            relativePath: '.',
            referenceRepoPath: '/repos/app',
            branchName: 'landed',
            comparisonBaseCommit: SHA,
            headCommit: SHA,
            indexSnapshotCommit: SHA,
            worktreeSnapshotCommit: SHA,
            snapshotRef: buildArchivedContainerSnapshotRef(PROJECT, V2, repoId),
          },
        ],
      },
      gitChanges: { status: 'unavailable', capturedAt: AT },
      pullRequestMetadata: {
        capturedAt: AT,
        repositories: [{ repoId, repoName: 'app', status: 'unavailable' }],
      },
    });
    write(
      w5RecordPathFor(pjoin(dataDir, 'workspaces'), {
        kind: 'manifest',
        workspaceId: PROJECT,
      }),
      { version: 1, type: 'single-repo', repoPath: '/repos/app' },
    );
  }

  beforeEach(async () => {
    dataDir = mkdtempSync(pjoin(tmpdir(), 'archived-pr-'));
    previousDataDir = process.env['CANOPY_DATA_DIR'];
    process.env['CANOPY_DATA_DIR'] = dataDir;
    handlers = new Map();
    advertised = true;
    latched = false;
    unreachable = false;
    lapsed = false;
    sent = [];
    lookups = [];
    seed();
    const daemon = withDaemonArchivePullRequestRefresh(
      createCoreArchiveListReadModule({
        list: () => Promise.resolve([]),
        workspaceName: () => Promise.resolve(null),
      }),
      {
        dataRoot: dataDir,
        readOriginUrl: (path) =>
          Promise.resolve(
            path === '/repos/app' ? 'git@github.com:acme/app.git' : '',
          ),
        referenceRoot: (path) => Promise.resolve(path),
        prTrackingReader: (): ArchivedPrTrackingReader => ({
          fetchRepoPrTrackingDataForRemote: async (remote, branchName) => {
            lookups.push(`${remote.owner}/${remote.repo}@${branchName}`);
            // A slow GitHub read, so concurrent refreshes overlap.
            await new Promise((resolve) => setTimeout(resolve, 20));
            return {
              status: STATUS as never,
              snapshot: null,
              branchName,
              remote,
            };
          },
          fetchTrackedPullRequestData: () =>
            Promise.reject(new Error('unused')),
        }),
      },
    );
    const realQuery = async (
      op: string,
      params: Record<string, unknown>,
    ): Promise<unknown> => {
      const handler = daemon.handlers.queries[op] as unknown as (
        params: unknown,
        context: unknown,
      ) => Promise<unknown>;
      if (lapsed)
        throw new ClientError({
          kind: 'not_found',
          message: 'No such lease.',
          retry: { kind: 'never' },
        });
      try {
        return await handler(params, {});
      } catch (error) {
        throw new ClientError((error as { payload: unknown }).payload);
      }
    };
    jest.doMock('../../remote-control/host/bridge-window', () => ({
      isRemoteBridgeSender: (sender: unknown): boolean =>
        sender === bridgeSender,
    }));
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../../ipc/register', () => ({
        registerIpcHandler: (name: string, handler: Handler): void => {
          handlers.set(name, handler);
        },
      }));
      jest.doMock('../electron-daemon-access', () => ({
        getElectronDaemonFilesContext: (): Promise<unknown> =>
          Promise.resolve({ authorityId: 'local' }),
        getElectronDaemonConnections: (): unknown => ({
          get: (): Promise<unknown> => {
            if (unreachable) {
              const gone = new Error('gone');
              markUnreachable(gone, 'connection_lost');
              return Promise.reject(gone);
            }
            return Promise.resolve({
              client: {
                manifest: {
                  has: (_kind: string, op: string): boolean =>
                    advertised && op.startsWith('core.archive.'),
                },
                signal: new AbortController().signal,
                query: (
                  op: string,
                  params: Record<string, unknown>,
                ): Promise<unknown> => {
                  sent.push({ op, params });
                  return realQuery(op, params);
                },
              },
            });
          },
        }),
      }));
      jest.doMock('../electron-daemon-health', () => ({
        getElectronDaemonHealth: (): unknown => ({
          setConsumerEnabled: (): void => undefined,
          isLatched: (): boolean => latched,
          noteFallback: (): void => undefined,
        }),
      }));
      ({ markUnreachable } =
        (await import('../electron-daemon-connection')) as unknown as {
          markUnreachable: typeof markUnreachable;
        });
      ({ CanopyClientError: ClientError } =
        (await import('@canopy/core-client')) as unknown as {
          CanopyClientError: typeof ClientError;
        });
      const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');
      channel = IPC_CHANNELS.archivedContainersRefreshPullRequests;
      const ipc = await import('../../ipc/archived-containers');
      ipc.registerArchivedContainerHandlers(
        { dispatcher: { instruction: jest.fn() }, resolveCaller: jest.fn() },
        {} as never,
      );
    });
  });

  afterEach(() => {
    jest.dontMock('../../remote-control/host/bridge-window');
    jest.dontMock('../../ipc/register');
    jest.dontMock('../electron-daemon-access');
    jest.dontMock('../electron-daemon-health');
    if (previousDataDir === undefined) delete process.env['CANOPY_DATA_DIR'];
    else process.env['CANOPY_DATA_DIR'] = previousDataDir;
    rmSync(dataDir, { recursive: true, force: true });
    handlers = undefined as never;
  });

  const refresh = (
    containerId: string,
    sender: unknown = windowSender,
  ): Promise<unknown> => {
    const handler = handlers.get(channel);
    if (!handler) throw new Error('refresh handler not registered');
    return handler({ sender }, { projectId: PROJECT, containerId });
  };
  const OP = 'core.archive.container.pullRequests.refresh';

  it("answers a window's refresh from the daemon, resolving the project's own checkout", async () => {
    const [first, second] = await Promise.all([refresh(V2), refresh(V2)]);
    expect(first).toEqual({
      repos: [{ repoId: '__single_repo__', repoName: 'app', status: STATUS }],
      fetchedAt: expect.any(String) as unknown,
    });
    expect(second).toBe(first);
    expect(sent).toEqual([
      { op: OP, params: { workspaceId: PROJECT, archiveId: V2 } },
    ]);
    expect(lookups).toEqual(['acme/app@landed']);
  });

  it('answers a version 1 archive with no repositories', async () => {
    expect(await refresh(V1)).toEqual({
      repos: [],
      fetchedAt: expect.any(String) as unknown,
    });
    expect(sent).toHaveLength(1);
  });

  it("answers the daemon's not_found for a missing container", async () => {
    await expect(refresh('archived-pr-missing')).rejects.toMatchObject({
      payload: { kind: 'not_found', code: 'core.archive.container.notFound' },
    });
  });

  it.each([
    ['latched', (): boolean => (latched = true)],
    ['unreachable', (): boolean => (unreachable = true)],
    ['refusing a lapsed lease', (): boolean => (lapsed = true)],
  ])(
    'answers a typed unavailable while the daemon is %s, reading nothing in process',
    async (_case, arrange) => {
      arrange();
      await expect(refresh(V2)).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      expect(lookups).toEqual([]);
    },
  );

  it('reads in main when the daemon serves no refresh to this peer', async () => {
    advertised = false;
    expect(await refresh(V1)).toEqual({
      repos: [],
      fetchedAt: expect.any(String) as unknown,
    });
    expect(sent).toEqual([]);
  });

  it("keeps a Remote Control bridge's refresh in main, apart from a window's", async () => {
    const [bridge, window] = await Promise.all([
      refresh(V1, bridgeSender),
      refresh(V1),
    ]);
    expect(bridge).toEqual({
      repos: [],
      fetchedAt: expect.any(String) as unknown,
    });
    expect(window).not.toBe(bridge);
    // Only the window's refresh went to the daemon.
    expect(sent).toHaveLength(1);
  });
});
