import type { SharedAutomationDocument } from '@canopy/protocol/automations';
import type * as SharedAutomationClient from '../../automations/canopy-server-client';
import type * as PlatformModule from '@canopy/core-platform';
import type * as SeedRouteModule from '../daemon-codex-seed-route';
import type * as ConnectionModule from '../electron-daemon-connection';
import type * as HomeRoutes from '../../lib/workspace-reference-repo';
import type * as PipelineOwner from '../../pipelines/daemon-pipeline-owner';
import type * as CoreRuntimeModule from '@canopy/core-runtime';
import type * as PipelineLaunchModule from '@canopy/desktop-shared/node/pipelines/daemon-launch';
import type * as DesktopSharedTypesModule from '@canopy/desktop-shared/types';
import type * as ProtocolCanopyCoreModule from '@canopy/protocol/canopy-core';
import type { CanopyClientError as CanopyClientErrorClass } from '@canopy/core-client';
import type * as LocalMemoryIpcModule from '../../ipc/local-memory';
import type * as CronGeneratorModule from '../../automations/cron-generator';
import type * as IfCommandGeneratorModule from '../../automations/if-command-generator';
import type * as SharedPipelineClientModule from '../../pipelines/canopy-server-client';
import type { PipelineReadDaemonRoute } from '../../lib/daemon-pipeline-read-route';
import type {
  PipelineDaemonRoute,
  PipelineDaemonRouteGateway,
} from '../../pipelines/daemon-pipeline-route';
import type * as DaemonRoutableCallerModule from '../daemon-routable-caller';
import type * as DesktopRuntimeIdentityModule from '../desktop-runtime-identity';
import type * as JsdomModule from 'jsdom';
import type * as ReactModule from 'react';
import type * as ReactDomClientModule from 'react-dom/client';
import type * as AppErrorRejectionModule from '../../ipc/app-error-rejection';
import type * as PreloadIpcAppErrorsModule from '../../../preload/ipc-app-errors';
import type * as AntigravitySettingsModule from '../../../renderer/src/lib/antigravity-settings';
import type * as UnsupportedManagedHarnessesModule from '../../../renderer/src/hooks/useUnsupportedManagedHarnesses';

/**
 * CAN-9913 L7-S1 / L7-S71 / L7-S77 / L7-S78 / PR 7.6: the daemon runtime
 * client seam registers the operations, code-graph, terminal, catalog,
 * cloud-account, pipeline-reads, and pipelines domains
 * and routes each through its daemon adapter/gateway when its gate is on, or
 * returns null for the in-process fallback when the gate is off.
 * The CANOPY_DAEMON_RUNTIME env gate (PR 7.10a) is honoured only in
 * unpackaged or E2E builds, fails closed when electron exposes no `app`, and
 * never forces the operations domain onto a platform where the daemon does
 * not compose the operation-ledger owner.
 */

jest.mock('@canopy/core-platform', () => ({
  ...jest.requireActual<object>('@canopy/core-platform'),
  hostPlatformOperatingSystem: jest.fn(() => 'darwin'),
}));

// win32 is off here only as the gate-OFF fixture; the shipped map holds the
// ledger on the daemon on every platform (CAN-9905).
jest.mock('@canopy/core-runtime/node/operations', () => ({
  ...jest.requireActual<object>('@canopy/core-runtime/node/operations'),
  DAEMON_OPERATION_LEDGER_PLATFORMS: {
    darwin: true,
    linux: true,
    win32: false,
  },
}));
jest.mock('@canopy/core-runtime/node/operations/ledger-path', () => ({
  ...jest.requireActual<object>(
    '@canopy/core-runtime/node/operations/ledger-path',
  ),
  DAEMON_OPERATION_LEDGER_PLATFORMS: {
    darwin: true,
    linux: true,
    win32: false,
  },
}));

const mockPipelinePlatforms: Record<'darwin' | 'linux' | 'win32', boolean> = {
  darwin: true,
  linux: true,
  win32: true,
};
jest.mock('@canopy/desktop-shared/node/pipelines/daemon-launch', () => ({
  ...jest.requireActual<typeof PipelineLaunchModule>(
    '@canopy/desktop-shared/node/pipelines/daemon-launch',
  ),
  get DAEMON_PIPELINE_PLATFORMS(): Record<
    'darwin' | 'linux' | 'win32',
    boolean
  > {
    return mockPipelinePlatforms;
  },
}));

const mockDaemonAdapter = { kind: 'daemon-operations-adapter' };
jest.mock('../core-operation-adapter', () => ({
  createDaemonCoreOperationAdapter: jest.fn(() => mockDaemonAdapter),
}));
// This suite exercises the production cutover gate, not Jest's local ledger.
jest.unmock('../daemon-operations-cutover');

jest.mock('../electron-daemon-owner', () => ({
  getDaemonPipelineOwnerClient: jest.fn(),
  replaceDaemonOwnerConnection: jest.fn(),
}));

const mockCodeGraphRoute = { kind: 'code-graph-daemon-route' };
jest.mock('../../code-graph/daemon-code-graph-route', () => ({
  DAEMON_CODE_GRAPH_PLATFORMS: { darwin: true, linux: true, win32: true },
  createCodeGraphDaemonRoute: jest.fn(() => mockCodeGraphRoute),
}));

const mockTerminalRoute = { kind: 'terminal-daemon-route' };
jest.mock('../../terminal/daemon-terminal-route', () => ({
  DAEMON_TERMINAL_PLATFORMS: { darwin: true, linux: true, win32: true },
  createTerminalDaemonRoute: jest.fn(() => mockTerminalRoute),
}));

jest.mock('../../lib/daemon-memory-maintenance-read-route', () => ({
  DAEMON_MEMORY_MAINTENANCE_READ_PLATFORMS: {
    darwin: true,
    linux: true,
    win32: true,
  },
  listMemorySnapshotsInDaemon: jest.fn(),
  listMemoryImportSourcesInDaemon: jest.fn(),
  noteMemoryImportSourcesChanged: jest.fn(),
}));

const mockCatalogRoute = {
  selectDaemonCatalogSourceList: jest.fn(),
  readCatalogSourcesInDaemon: jest.fn(),
  withDaemonCatalogSourceList: jest.fn(),
};
jest.mock('../../lib/daemon-catalog-source-route', () => ({
  DAEMON_CATALOG_SOURCE_PLATFORMS: {
    darwin: true,
    linux: true,
    win32: true,
  },
  createCatalogSourceDaemonRoute: jest.fn(() => mockCatalogRoute),
}));

const mockCloudAccountRoute: CloudAccountDaemonRoute = {
  observe: jest.fn(),
  provisioned: jest.fn(() => true),
  admissionIdentity: jest.fn(() => Promise.resolve('account-1')),
  admissionRefused: jest.fn(() => true),
  custodyFence: jest.fn(() => Promise.resolve(undefined)),
};
jest.mock('../../canopy-cloud/daemon-account-provisioning', () => ({
  createCloudAccountDaemonRoute: jest.fn(() => mockCloudAccountRoute),
  daemonCloudAccountAdmissionIdentity: jest.fn().mockResolvedValue('account-1'),
}));

const mockPipelineReadRoute: Partial<PipelineReadDaemonRoute> = {
  readPipelineExecutionInDaemon: jest.fn(),
  listPipelineExecutionsInDaemon: jest.fn(),
};
jest.mock('../../lib/daemon-pipeline-read-route', () => ({
  DAEMON_PIPELINE_READ_PLATFORMS: {
    darwin: true,
    linux: true,
    win32: true,
  },
  createPipelineReadDaemonRoute: jest.fn(() => mockPipelineReadRoute),
}));

const mockPipelineGateway: Partial<PipelineDaemonRouteGateway> = {
  selectDaemonPipeline: jest.fn(),
  buildDaemonPipelineLaunch: jest.fn(),
  noteDaemonPipelineIneligible: jest.fn(),
  startPipelineInDaemon: jest.fn(),
  cancelPipelineInDaemon: jest.fn(),
  drainDaemonCommitHooksBeforeTakeover: jest.fn(),
  catchUpDaemonCommitHooksFor: jest.fn(),
  followSurvivingDaemonRuns: jest.fn(),
};
jest.mock('../../pipelines/daemon-pipeline-route', () => ({
  selectDaemonPipeline: jest.fn(),
  buildDaemonPipelineLaunch: jest.fn(),
  noteDaemonPipelineIneligible: jest.fn(),
  startPipelineInDaemon: jest.fn(),
  cancelPipelineInDaemon: jest.fn(),
  drainDaemonCommitHooksBeforeTakeover: jest.fn(),
  catchUpDaemonCommitHooksFor: jest.fn(),
  followSurvivingDaemonRuns: jest.fn(),
  createPipelineDaemonRoute: jest.fn(() => mockPipelineGateway),
}));

import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair, type Duplex } from 'node:stream';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { createDaemonCoreOperationAdapter } from '../core-operation-adapter';
import { createCodeGraphDaemonRoute } from '../../code-graph/daemon-code-graph-route';
import { createTerminalDaemonRoute } from '../../terminal/daemon-terminal-route';
import {
  createCatalogSourceDaemonRoute,
  DAEMON_CATALOG_SOURCE_PLATFORMS,
} from '../../lib/daemon-catalog-source-route';
import {
  createCloudAccountDaemonRoute,
  type CloudAccountDaemonRoute,
} from '../../canopy-cloud/daemon-account-provisioning';
import { createPipelineReadDaemonRoute } from '../../lib/daemon-pipeline-read-route';
import {
  createPipelineDaemonRoute,
  selectDaemonPipeline as mockFallbackSelectDaemonPipeline,
} from '../../pipelines/daemon-pipeline-route';
import { resolvePipelineDaemonRoute } from '../../pipelines/daemon-pipeline-route-context';
import {
  requireDaemonDomainRoute,
  DAEMON_DOMAIN_IDS,
} from '../electron-daemon-runtime-client';
// Side-effect imports register each domain's factory once at module load.
import '../daemon-operations-cutover';
import '../daemon-code-graph-reads-cutover';
import '../daemon-terminal-reads-cutover';
import '../daemon-catalog-reads-cutover';
import '../daemon-cloud-account-cutover';
import '../daemon-pipeline-reads-cutover';
import '../daemon-pipelines-cutover';
import '../daemon-integration-credential-cutover';
import { inspect } from 'node:util';
import { app } from 'electron';
import type { CanopyCallerDescriptor as BudgetCaller } from '@canopy/protocol/canopy-core';
import type {
  CanopyErrorKind,
  CanopyJsonValue,
} from '@canopy/protocol/canopy-core';
import {
  ELECTRON_MAIN_CLIENT_IDS,
  electronMainClientLane,
} from '../electron-daemon-client-ids';
import {
  createElectronDaemonConnectionService,
  createElectronDaemonRouteSessions,
  ELECTRON_DAEMON_MAX_SESSIONS,
  type ElectronDaemonConnectionService,
} from '../electron-daemon-connection';
import { isDaemonRuntimeSelected } from '../daemon-runtime-env-gate';
import {
  createDaemonCloudAccountRoute,
  type DaemonCloudAccountClient,
} from '../../canopy-cloud/daemon-account-route';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  createCanopyDispatcher,
  createRuntimeProfileGraph,
  defineRuntimeModule,
  type CanopyDispatcher,
  type CanopyHandlerContext,
  type PlatformByteStream,
} from '@canopy/core-runtime';
import { serveCanopyControlStream } from '@canopy/core-runtime/node';
import { createCanopyFramedConnection } from '@canopy/core-transport';
import {
  CORE_INTEGRATION_CREDENTIAL_INSTRUCTIONS,
  CORE_INTEGRATION_GRANTS,
  cloudAccountEndpointAuthority,
  type CanopyCallerDescriptor,
  type CloudAccountCustodyView,
  type CoreIntegrationCredentialClearParams,
  type CoreIntegrationCredentialResult,
  type CoreIntegrationCredentialSetParams,
} from '@canopy/protocol/canopy-core';
import type { SidebarItem } from '@canopy/desktop-shared/types';
import { readSidebarItemsViaRuntime } from '../../external-projects/workspace-reads';
import { setWorkspacePrivateMemory } from '../../memory/local/private-memory-setting';
import type { WorkspaceReadIpcDispatcher } from '../../ipc/workspace-reads';
import { CanopyClientError, createCanopyClient } from '@canopy/core-client';
import { createCoreIntegrationAdapter } from '../core-integration-adapter';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../electron-daemon-connection';
import { isProviderPlatformSupportedThroughWorker } from '../../agent-providers/provider-platform-projection';
import { remoteBridgeCaller } from '../desktop-ipc-caller';
import { releaseMocks } from './release-isolated-mocks';
import * as electronDaemonAccess from '../electron-daemon-access';
import * as electronDaemonHealth from '../electron-daemon-health';
import * as desktopPaths from '../../lib/paths';
import * as cloudAccountStore from '../../lib/canopy-cloud-account-store';
import { trackCloudWrites } from '../../canopy-cloud/cloud-write-tracking';
import { resolveCanopyCloudCredentialContext } from '../../canopy-cloud/client';
import {
  DAEMON_PLUGIN_SHARED_PLATFORMS,
  daemonPluginSharedCreate,
  daemonPluginSharedDelete,
  daemonPluginSharedGet,
  daemonPluginSharedList,
  daemonPluginSharedPublishToPublic,
  daemonPluginSharedRevokePublic,
  daemonPluginSharedUpdate,
} from '../../lib/daemon-plugin-shared-route';
import {
  parseRoutedSharedPluginDetail,
  parseRoutedSharedPluginList,
  parseRoutedSharedPluginPublicShare,
} from '../../plugins/routed-plugin-result';

const mockHostPlatform = hostPlatformOperatingSystem as jest.MockedFunction<
  typeof PlatformModule.hostPlatformOperatingSystem
>;
const mockCreateDaemonAdapter =
  createDaemonCoreOperationAdapter as jest.MockedFunction<
    typeof createDaemonCoreOperationAdapter
  >;
const mockCreateCodeGraphRoute =
  createCodeGraphDaemonRoute as jest.MockedFunction<
    typeof createCodeGraphDaemonRoute
  >;
const mockCreateTerminalRoute =
  createTerminalDaemonRoute as jest.MockedFunction<
    typeof createTerminalDaemonRoute
  >;
const mockCreateCatalogRoute =
  createCatalogSourceDaemonRoute as jest.MockedFunction<
    typeof createCatalogSourceDaemonRoute
  >;
const mockCreateCloudAccountRoute =
  createCloudAccountDaemonRoute as jest.MockedFunction<
    typeof createCloudAccountDaemonRoute
  >;
const mockCreatePipelineReadRoute =
  createPipelineReadDaemonRoute as jest.MockedFunction<
    typeof createPipelineReadDaemonRoute
  >;
const mockCreatePipelineRoute =
  createPipelineDaemonRoute as jest.MockedFunction<
    typeof createPipelineDaemonRoute
  >;

beforeAll(() => {
  // Route fixtures need isolated host state, but share the real protocol
  // catalog so each fixture doesn't retain another copy of its schemas.
  const protocol = jest.requireActual<typeof ProtocolCanopyCoreModule>(
    '@canopy/protocol/canopy-core',
  );
  const core = jest.requireActual<object>('@canopy/protocol/canopy-core/core');
  jest.doMock('@canopy/protocol/canopy-core', () => protocol);
  jest.doMock('@canopy/protocol/canopy-core/core', () => core);
});

beforeEach(() => {
  mockHostPlatform.mockReset();
  mockHostPlatform.mockReturnValue('darwin');
  mockPipelinePlatforms.darwin = true;
  mockPipelinePlatforms.linux = true;
  mockPipelinePlatforms.win32 = true;
  mockCreateDaemonAdapter.mockClear();
  mockCreateCodeGraphRoute.mockClear();
  mockCreateTerminalRoute.mockClear();
  mockCreateCatalogRoute.mockClear();
  mockCreateCloudAccountRoute.mockClear();
  mockCreatePipelineReadRoute.mockReset();
  mockCreatePipelineReadRoute.mockReturnValue(
    mockPipelineReadRoute as PipelineReadDaemonRoute,
  );
  mockCreatePipelineRoute.mockReset();
  mockCreatePipelineRoute.mockReturnValue(
    mockPipelineGateway as PipelineDaemonRouteGateway,
  );
});

// The module-scope mocks above outlive every test and record each call's
// arguments. Tests that load module graphs in jest.isolateModulesAsync pass
// objects from those graphs to them (daemonCloudAccountAdmissionIdentity gets
// the daemon client), so one recorded call kept a whole graph, about 360 MB,
// until the file ended and the worker ran out of heap (CAN-10272).
afterEach(() => {
  jest.clearAllMocks();
});

/**
 * The digest the daemon reports for a cloud account key, as
 * `cloudAccountCredentialDigest` computes it. Computed here rather than with
 * the isolated module's copy: a `doMock` factory outlives its isolated
 * registry, so a factory closing over that copy kept the registry alive.
 */
function credentialDigest(apiKey: string): string {
  return createHash('sha256').update(apiKey, 'utf8').digest('hex');
}

describe('operations domain cutover seam (CAN-9913, CAN-9905)', () => {
  // daemon-operations-cutover is imported as a side effect above.
  // The factory checks hostPlatformOperatingSystem() on each call, so we
  // cover both gate branches by changing the mock return value per test.

  it('routes to the daemon adapter on a daemon platform (gate ON)', () => {
    mockHostPlatform.mockReturnValue('darwin');
    const result = requireDaemonDomainRoute(DAEMON_DOMAIN_IDS.operations);
    expect(result).toBe(mockDaemonAdapter);
    expect(mockCreateDaemonAdapter).toHaveBeenCalledTimes(1);
  });

  it('returns null on a non-daemon platform (gate OFF)', () => {
    mockHostPlatform.mockReturnValue('win32');
    // requireDaemonDomainRoute does not throw here: the factory IS registered
    // (daemon-operations-cutover imported above), but its gate returns null.
    const result = requireDaemonDomainRoute(DAEMON_DOMAIN_IDS.operations);
    expect(result).toBeNull();
    expect(mockCreateDaemonAdapter).not.toHaveBeenCalled();
  });

  it('never builds a local operation ledger without daemon ownership (CAN-9905)', () => {
    // The daemon owns the ledger on every platform; Electron main keeps no
    // SQLite-backed fallback, so a platform without daemon ownership refuses
    // to resolve the operations adapter instead of opening a local ledger.
    mockHostPlatform.mockReturnValue('win32');
    const adapterModule = jest.requireActual<object>(
      '../core-operation-adapter',
    );
    expect(adapterModule).not.toHaveProperty('createCoreOperationAdapter');
    const cutover = jest.requireActual<{
      requireDaemonOperationAdapter?: () => unknown;
    }>('../daemon-operations-cutover');
    expect(typeof cutover.requireDaemonOperationAdapter).toBe('function');
    expect(() => cutover.requireDaemonOperationAdapter?.()).toThrow(
      /operation ledger is daemon-owned/,
    );
    expect(mockCreateDaemonAdapter).not.toHaveBeenCalled();
  });
});

describe('code-graph domain cutover seam (CAN-9913)', () => {
  it('routes to the daemon gateway on a daemon platform (gate ON)', () => {
    mockHostPlatform.mockReturnValue('darwin');
    mockCreateCodeGraphRoute.mockReturnValue(mockCodeGraphRoute as never);
    const result = requireDaemonDomainRoute(DAEMON_DOMAIN_IDS.codeGraph);
    expect(result).toBe(mockCodeGraphRoute);
    expect(mockCreateCodeGraphRoute).toHaveBeenCalledTimes(1);
  });

  it('returns null when the factory returns null (gate OFF)', () => {
    mockCreateCodeGraphRoute.mockReturnValue(null);
    const result = requireDaemonDomainRoute(DAEMON_DOMAIN_IDS.codeGraph);
    expect(result).toBeNull();
  });
});

describe('terminal domain cutover seam (CAN-9913)', () => {
  it('routes to the daemon gateway on a daemon platform (gate ON)', () => {
    mockHostPlatform.mockReturnValue('darwin');
    mockCreateTerminalRoute.mockReturnValue(mockTerminalRoute as never);
    const result = requireDaemonDomainRoute(DAEMON_DOMAIN_IDS.terminal);
    expect(result).toBe(mockTerminalRoute);
    expect(mockCreateTerminalRoute).toHaveBeenCalledTimes(1);
  });

  it('returns null when the factory returns null (gate OFF)', () => {
    mockCreateTerminalRoute.mockReturnValue(null);
    const result = requireDaemonDomainRoute(DAEMON_DOMAIN_IDS.terminal);
    expect(result).toBeNull();
  });
});

describe('CANOPY_DAEMON_RUNTIME env gate (CAN-9913 PR 7.10a)', () => {
  const ENV_KEY = 'CANOPY_DAEMON_RUNTIME';
  const savedEnv = process.env[ENV_KEY];
  const testGlobals = globalThis as { __CANOPY_E2E__?: boolean };
  const savedE2e = testGlobals.__CANOPY_E2E__;
  const mockApp = app as unknown as { isPackaged: boolean };

  afterEach(() => {
    mockApp.isPackaged = false;
    testGlobals.__CANOPY_E2E__ = savedE2e;
    mockHostPlatform.mockReturnValue('darwin');
    if (savedEnv === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = savedEnv;
  });

  it('ignores the env in a packaged non-E2E build', () => {
    mockApp.isPackaged = true;
    process.env[ENV_KEY] = '1';
    expect(isDaemonRuntimeSelected()).toBe(false);
    mockHostPlatform.mockReturnValue('win32');
    expect(requireDaemonDomainRoute(DAEMON_DOMAIN_IDS.operations)).toBeNull();
    expect(mockCreateDaemonAdapter).not.toHaveBeenCalled();
  });

  it('honours the env in an unpackaged build', () => {
    mockApp.isPackaged = false;
    process.env[ENV_KEY] = '1';
    expect(isDaemonRuntimeSelected()).toBe(true);
  });

  it('never forces operations where the daemon does not compose the ledger owner', () => {
    // Writes on a daemon without the operation-ledger owner while reads stay
    // in process would split the ledger, so the flag cannot widen this gate.
    mockApp.isPackaged = false;
    process.env[ENV_KEY] = '1';
    mockHostPlatform.mockReturnValue('win32');
    expect(requireDaemonDomainRoute(DAEMON_DOMAIN_IDS.operations)).toBeNull();
    expect(mockCreateDaemonAdapter).not.toHaveBeenCalled();
  });

  it('is off when the env is unset or not exactly 1', () => {
    mockApp.isPackaged = false;
    delete process.env[ENV_KEY];
    expect(isDaemonRuntimeSelected()).toBe(false);
    process.env[ENV_KEY] = 'true';
    expect(isDaemonRuntimeSelected()).toBe(false);
  });

  it('honours the env in a packaged E2E build', () => {
    testGlobals.__CANOPY_E2E__ = true;
    mockApp.isPackaged = true;
    process.env[ENV_KEY] = '1';
    expect(isDaemonRuntimeSelected()).toBe(true);
  });

  it('fails closed when electron exposes no app', () => {
    process.env[ENV_KEY] = '1';
    let gate: (() => boolean) | undefined;
    jest.isolateModules(() => {
      jest.doMock('electron', (): object => ({}));
      ({ isDaemonRuntimeSelected: gate } = jest.requireActual<{
        isDaemonRuntimeSelected: () => boolean;
      }>('../daemon-runtime-env-gate'));
    });
    // doMock outlives isolateModules; later tests get the shared mock again.
    jest.dontMock('electron');
    expect(gate?.()).toBe(false);
  });
});

describe('catalog domain cutover seam (CAN-9913, CAN-9057)', () => {
  it('routes to the daemon catalog source gateway on macOS (gate ON)', () => {
    mockHostPlatform.mockReturnValue('darwin');
    const result = requireDaemonDomainRoute(DAEMON_DOMAIN_IDS.catalog);
    expect(result).toBe(mockCatalogRoute);
    expect(mockCreateCatalogRoute).toHaveBeenCalledTimes(1);
  });

  it('routes to the daemon catalog source gateway on Linux (gate ON)', () => {
    mockHostPlatform.mockReturnValue('linux');
    const result = requireDaemonDomainRoute(DAEMON_DOMAIN_IDS.catalog);
    expect(result).toBe(mockCatalogRoute);
    expect(mockCreateCatalogRoute).toHaveBeenCalledTimes(1);
  });

  it('returns null on Windows when the gate is OFF', () => {
    // The default mock has win32: true (every-platform default); set it to
    // false for this test only to cover the gate-OFF path.
    const platforms = DAEMON_CATALOG_SOURCE_PLATFORMS as Record<
      string,
      boolean
    >;
    platforms.win32 = false;
    try {
      mockHostPlatform.mockReturnValue('win32');
      const result = requireDaemonDomainRoute(DAEMON_DOMAIN_IDS.catalog);
      expect(result).toBeNull();
      expect(mockCreateCatalogRoute).not.toHaveBeenCalled();
    } finally {
      platforms.win32 = true;
    }
  });

  it('fails closed to null when the host platform is unsupported', () => {
    mockHostPlatform.mockImplementationOnce(() => {
      throw new Error('unsupported platform');
    });
    const result = requireDaemonDomainRoute(DAEMON_DOMAIN_IDS.catalog);
    expect(result).toBeNull();
    expect(mockCreateCatalogRoute).not.toHaveBeenCalled();
  });
});

describe('cloud-account domain cutover seam (CAN-9913, CAN-6997)', () => {
  it('routes to the cloud-account daemon gateway when composition is selected (gate ON)', () => {
    mockCreateCloudAccountRoute.mockReturnValue(mockCloudAccountRoute);
    const result = requireDaemonDomainRoute<CloudAccountDaemonRoute>(
      DAEMON_DOMAIN_IDS.cloudAccount,
    );
    expect(result).toBe(mockCloudAccountRoute);
    expect(mockCreateCloudAccountRoute).toHaveBeenCalledTimes(1);
  });

  it('returns null when composition is unselected (gate OFF)', () => {
    mockCreateCloudAccountRoute.mockReturnValue(null);
    const result = requireDaemonDomainRoute<CloudAccountDaemonRoute>(
      DAEMON_DOMAIN_IDS.cloudAccount,
    );
    expect(result).toBeNull();
    expect(mockCreateCloudAccountRoute).toHaveBeenCalledTimes(1);
  });
});

describe('electron-daemon-access onSession cloud-account route (CAN-9913)', () => {
  type OnSession = (
    session: unknown,
    caller: { clientInstanceId: string },
  ) => void;

  const ON_SESSION_MOCKS = [
    '@canopy/core-runtime/node/cloud-account/activation',
    '../../lib/main-process-logging',
    '../../lib/w5-flip-gate',
    '../workspace-commit-events',
    '../workspace-commit-event-handlers',
    '../w5-read-cache',
    '../../lib/worktrees-file-watcher',
    '../electron-daemon-connection',
  ];

  async function withOnSession(
    options: {
      selected: boolean;
      registerRoute?: () => CloudAccountDaemonRoute | null;
    },
    run: (ctx: {
      session: { signal: AbortSignal };
      logError: jest.Mock;
      invoke: () => void;
    }) => void,
  ): Promise<void> {
    let onSession: OnSession | undefined;
    const logError = jest.fn();
    const noop = (): void => undefined;

    await jest.isolateModulesAsync(async () => {
      jest.doMock('@canopy/core-runtime/node/cloud-account/activation', () => ({
        CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED: options.selected,
      }));
      jest.doMock('../../lib/main-process-logging', () => ({
        logMainProcessError: logError,
      }));
      jest.doMock('../../lib/w5-flip-gate', () => ({
        isW5DaemonFlipCompiled: (): boolean => false,
      }));
      jest.doMock('../workspace-commit-events', () => ({
        // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
        createWorkspaceCommitEventBinding: () => ({
          observe: noop,
          close: noop,
        }),
      }));
      jest.doMock('../workspace-commit-event-handlers', () => ({
        // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
        createDesktopWorkspaceCommitEventHandlers: () => ({}),
      }));
      jest.doMock('../w5-read-cache', () => ({
        applyDesktopW5ReadCachePlan: noop,
        setDesktopW5ReadCacheStreamReady: noop,
        revokeDesktopW5ReadCache: noop,
      }));
      jest.doMock('../../lib/worktrees-file-watcher', () => ({
        setWorktreesFileWatchersCommitEventsLive: noop,
      }));
      jest.doMock('../electron-daemon-connection', () => ({
        // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
        createElectronDaemonConnectionService: (opts: {
          onSession?: OnSession;
        }) => {
          onSession = opts.onSession;
          return {
            get: jest.fn(),
            dispose: jest.fn((): Promise<void> => Promise.resolve()),
          };
        },
      }));
      const seam = await import('../electron-daemon-runtime-client');
      if (options.registerRoute)
        seam.registerDaemonDomainCutover<CloudAccountDaemonRoute>(
          seam.DAEMON_DOMAIN_IDS.cloudAccount,
          options.registerRoute,
        );
      const access = await import('../electron-daemon-access');
      // Run and dispose inside the block. Once it returns, the graph's own
      // imports resolve against the file's registry and cache the doMock
      // results above there, which keeps this graph for the rest of the file
      // (see release-isolated-mocks.ts).
      try {
        access.getElectronDaemonConnections();
        const session = { signal: new AbortController().signal };
        if (!onSession) throw new Error('onSession was not registered');
        const captured = onSession;
        run({
          session,
          logError,
          invoke: () => captured(session, { clientInstanceId: 'client-1' }),
        });
      } finally {
        await access.disposeElectronDaemonConnections();
        releaseMocks(ON_SESSION_MOCKS);
      }
    });
  }

  it('does not throw or observe when selection is off', async () => {
    const observe = jest.fn();
    await withOnSession({ selected: false }, ({ invoke, logError }) => {
      expect(invoke).not.toThrow();
      expect(logError).not.toHaveBeenCalled();
    });
    await withOnSession(
      {
        selected: false,
        registerRoute: () => ({ ...mockCloudAccountRoute, observe }),
      },
      ({ invoke, logError }) => {
        expect(invoke).not.toThrow();
        expect(observe).not.toHaveBeenCalled();
        expect(logError).not.toHaveBeenCalled();
      },
    );
  });

  it('observes the session when selection is on and the route is registered', async () => {
    const observe = jest.fn();
    await withOnSession(
      {
        selected: true,
        registerRoute: () => ({ ...mockCloudAccountRoute, observe }),
      },
      ({ invoke, session, logError }) => {
        expect(invoke).not.toThrow();
        expect(observe).toHaveBeenCalledTimes(1);
        expect(observe).toHaveBeenCalledWith(session);
        expect(logError).not.toHaveBeenCalled();
      },
    );
  });

  it('logs and throws when selection is on and the route is missing', async () => {
    await withOnSession({ selected: true }, ({ invoke, logError }) => {
      expect(invoke).toThrow(
        `CAN-9913: daemon domain '${DAEMON_DOMAIN_IDS.cloudAccount}' not registered`,
      );
      expect(logError).toHaveBeenCalledTimes(1);
    });
    await withOnSession(
      { selected: true, registerRoute: () => null },
      ({ invoke, logError }) => {
        expect(invoke).toThrow(
          `CAN-9913: daemon domain '${DAEMON_DOMAIN_IDS.cloudAccount}' returned null`,
        );
        expect(logError).toHaveBeenCalledTimes(1);
      },
    );
  });
});

describe('pipeline reads domain cutover seam (CAN-9913, CAN-9910)', () => {
  it('routes to the daemon read gateway on an eligible platform (gate ON)', () => {
    mockHostPlatform.mockReturnValue('darwin');
    const result = requireDaemonDomainRoute<PipelineReadDaemonRoute>(
      DAEMON_DOMAIN_IDS.pipelineReads,
    );
    expect(result).toBe(mockPipelineReadRoute);
    expect(mockCreatePipelineReadRoute).toHaveBeenCalledTimes(1);
  });

  it('returns null when the platform gate is off (gate OFF)', () => {
    mockCreatePipelineReadRoute.mockReturnValue(null);
    const result = requireDaemonDomainRoute<PipelineReadDaemonRoute>(
      DAEMON_DOMAIN_IDS.pipelineReads,
    );
    expect(result).toBeNull();
  });
});

describe('pipelines domain cutover seam (CAN-9913, CAN-9910)', () => {
  it('returns a lazy loader on an eligible platform and loads the gateway (gate ON)', async () => {
    mockHostPlatform.mockReturnValue('darwin');
    const handle = requireDaemonDomainRoute<PipelineDaemonRoute>(
      DAEMON_DOMAIN_IDS.pipelines,
    );
    expect(handle).not.toBeNull();
    expect(mockCreatePipelineRoute).not.toHaveBeenCalled();
    const gateway = await handle?.load();
    expect(gateway).toBe(mockPipelineGateway);
    expect(mockCreatePipelineRoute).toHaveBeenCalledTimes(1);
  });

  it('returns null on an ineligible platform without loading the route module (gate OFF)', () => {
    mockPipelinePlatforms.win32 = false;
    mockHostPlatform.mockReturnValue('win32');
    const handle = requireDaemonDomainRoute<PipelineDaemonRoute>(
      DAEMON_DOMAIN_IDS.pipelines,
    );
    expect(handle).toBeNull();
    expect(mockCreatePipelineRoute).not.toHaveBeenCalled();
  });

  it('resolvePipelineDaemonRoute uses the seam gateway when gate is ON and falls back when gate is OFF', async () => {
    mockHostPlatform.mockReturnValue('darwin');
    expect(await resolvePipelineDaemonRoute()).toBe(mockPipelineGateway);

    mockPipelinePlatforms.win32 = false;
    mockHostPlatform.mockReturnValue('win32');
    mockCreatePipelineRoute.mockClear();
    const fallback = await resolvePipelineDaemonRoute();
    expect(fallback.selectDaemonPipeline).toBe(
      mockFallbackSelectDaemonPipeline,
    );
    expect(mockCreatePipelineRoute).not.toHaveBeenCalled();
  });
});

describe('local-memory:list-snapshots IPC handler via core.memory.snapshot.list (CAN-9913 PR 7.9e)', () => {
  type RegisteredHandler = (
    event: unknown,
    ...args: unknown[]
  ) => Promise<unknown>;

  const registeredHandlers = new Map<string, RegisteredHandler>();
  const mockQuery = jest.fn<
    Promise<ProtocolCanopyCoreModule.MemorySnapshotListResult>,
    [
      string,
      { target: ProtocolCanopyCoreModule.MemoryTarget },
      { caller: ProtocolCanopyCoreModule.CanopyCallerDescriptor },
    ]
  >();
  const mockGetActiveRuntime = jest.fn<{ query: typeof mockQuery } | null, []>(
    () => ({ query: mockQuery }),
  );
  const mockListSnapshotsDirect = jest.fn<
    Promise<DesktopSharedTypesModule.LocalMemorySnapshotSummary[]>,
    [unknown]
  >(() => Promise.resolve([]));
  const mockResolveRemoteBridgeSender = jest.fn<string | null, [unknown]>(
    () => null,
  );
  const mockResolveLocalMemoryPolicy = jest.fn<
    Promise<{ kind: string; botId?: string }>,
    [unknown]
  >(() => Promise.resolve({ kind: 'none' }));

  let registerLocalMemoryHandlers: typeof LocalMemoryIpcModule.registerLocalMemoryHandlers;
  let IPC_CHANNELS: typeof DesktopSharedTypesModule.IPC_CHANNELS;
  let isDaemonRoutableCaller: typeof DaemonRoutableCallerModule.isDaemonRoutableCaller;
  let LOCAL_DESKTOP_AUTHORITY_ID: typeof DesktopRuntimeIdentityModule.LOCAL_DESKTOP_AUTHORITY_ID;
  let CanopyOperationError: typeof CoreRuntimeModule.CanopyOperationError;

  const MOCKED_MODULES = [
    'electron',
    '../desktop-runtime',
    '../../ipc/register',
    '../../memory/local/memory-store',
    '../../memory/local/policy',
    '../../memory/local/change-events',
    '../../remote-control/host/bridge-window',
    '../../services/labs-experiments-runtime',
    '../../bots/gate',
  ] as const;

  beforeAll(() => {
    jest.isolateModules(() => {
      jest.doMock('electron', () => ({
        BrowserWindow: { fromWebContents: jest.fn(() => null) },
      }));
      jest.doMock('../desktop-runtime', () => ({
        getActiveDesktopRuntimeIfAccepting: (): {
          query: typeof mockQuery;
        } | null => mockGetActiveRuntime(),
      }));
      jest.doMock('../../ipc/register', () => ({
        registerIpcHandler: (
          channel: string,
          handler: RegisteredHandler,
        ): void => {
          registeredHandlers.set(channel, handler);
        },
      }));
      jest.doMock('../../memory/local/memory-store', () => ({
        localMemoryStore: {
          listSnapshots: (
            scope: unknown,
          ): Promise<DesktopSharedTypesModule.LocalMemorySnapshotSummary[]> =>
            mockListSnapshotsDirect(scope),
          resolve: jest.fn(() => ({ dir: '/tmp/memory' })),
        },
      }));
      jest.doMock('../../memory/local/policy', () => ({
        resolveLocalMemoryPolicy: (
          input: unknown,
        ): Promise<{ kind: string; botId?: string }> =>
          mockResolveLocalMemoryPolicy(input),
      }));
      jest.doMock('../../memory/local/change-events', () => ({
        broadcastLocalMemoryChanged: jest.fn(),
        dropBotLocalMemoryWatches: jest.fn(),
        unwatchLocalMemoryScope: jest.fn(),
        watchBotLocalMemoryScope: jest.fn(),
        watchLocalMemoryScope: jest.fn(),
      }));
      jest.doMock('../../remote-control/host/bridge-window', () => ({
        resolveRemoteBridgeSender: (sender: unknown): string | null =>
          mockResolveRemoteBridgeSender(sender),
      }));
      jest.doMock('../../services/labs-experiments-runtime', () => ({
        getLabsExperimentsService: (): { onSnapshotChanged: jest.Mock } => ({
          onSnapshotChanged: jest.fn(() => jest.fn()),
        }),
      }));
      jest.doMock('../../bots/gate', () => ({
        isBotsExperimentEnabled: jest.fn(() => true),
      }));

      ({ registerLocalMemoryHandlers } = jest.requireActual<
        typeof LocalMemoryIpcModule
      >('../../ipc/local-memory'));
      ({ IPC_CHANNELS } = jest.requireActual<typeof DesktopSharedTypesModule>(
        '@canopy/desktop-shared/types',
      ));
      ({ isDaemonRoutableCaller } = jest.requireActual<
        typeof DaemonRoutableCallerModule
      >('../daemon-routable-caller'));
      ({ LOCAL_DESKTOP_AUTHORITY_ID } = jest.requireActual<
        typeof DesktopRuntimeIdentityModule
      >('../desktop-runtime-identity'));
      ({ CanopyOperationError } = jest.requireActual<typeof CoreRuntimeModule>(
        '@canopy/core-runtime',
      ));
    });
  });

  beforeEach(() => {
    registeredHandlers.clear();
    mockQuery.mockReset();
    mockGetActiveRuntime.mockReset();
    mockGetActiveRuntime.mockReturnValue({ query: mockQuery });
    mockListSnapshotsDirect.mockReset();
    mockListSnapshotsDirect.mockResolvedValue([]);
    mockResolveRemoteBridgeSender.mockReset();
    mockResolveRemoteBridgeSender.mockReturnValue(null);
    mockResolveLocalMemoryPolicy.mockReset();
    mockResolveLocalMemoryPolicy.mockResolvedValue({ kind: 'none' });
  });

  afterAll(() => {
    releaseMocks(MOCKED_MODULES);
    // The test closures keep this describe's scope until the file ends.
    registeredHandlers.clear();
    registerLocalMemoryHandlers = undefined as never;
    IPC_CHANNELS = undefined as never;
    isDaemonRoutableCaller = undefined as never;
    LOCAL_DESKTOP_AUTHORITY_ID = undefined as never;
    CanopyOperationError = undefined as never;
  });

  function makeEvent(
    senderId: number,
    options?: {
      destroyed?: boolean;
      frameDestroyed?: boolean;
      childFrame?: boolean;
      nullFrame?: boolean;
    },
  ): {
    sender: {
      id: number;
      mainFrame: {
        url: string;
        detached: boolean;
        isDestroyed: () => boolean;
      };
      getURL: () => string;
      isDestroyed: () => boolean;
      once: jest.Mock;
      removeListener: jest.Mock;
    };
    senderFrame: {
      url: string;
      detached: boolean;
      isDestroyed: () => boolean;
    } | null;
  } {
    const mainFrame = {
      url: 'app://canopy/index.html',
      detached: false,
      isDestroyed: (): boolean => options?.frameDestroyed === true,
    };
    const senderFrame =
      options?.nullFrame === true
        ? null
        : options?.childFrame === true
          ? {
              url: 'app://canopy/child.html',
              detached: false,
              isDestroyed: (): boolean => false,
            }
          : mainFrame;
    return {
      sender: {
        id: senderId,
        mainFrame,
        getURL: (): string => mainFrame.url,
        isDestroyed: (): boolean => options?.destroyed === true,
        once: jest.fn(),
        removeListener: jest.fn(),
      },
      senderFrame,
    };
  }

  function snapshotHandler(
    isLocalAppSurface?: Parameters<typeof registerLocalMemoryHandlers>[0],
  ): { handler: RegisteredHandler; close: () => void } {
    const close = registerLocalMemoryHandlers(isLocalAppSurface);
    const handler = registeredHandlers.get(
      IPC_CHANNELS.localMemoryListSnapshots,
    );
    if (!handler) {
      throw new Error('Missing local-memory:list-snapshots handler');
    }
    return { handler, close };
  }

  it.each([
    { scope: 'user' as const },
    { scope: 'workspace' as const, workspaceId: 'ws-1' },
  ])(
    'refuses %o with unavailable when no desktop runtime is accepting',
    async (request) => {
      mockGetActiveRuntime.mockReturnValue(null);
      const { handler, close } = snapshotHandler(() => true);
      try {
        await expect(handler(makeEvent(42), request)).rejects.toMatchObject({
          name: CanopyOperationError.name,
          payload: { kind: 'unavailable' },
        });
        expect(mockListSnapshotsDirect).not.toHaveBeenCalled();
      } finally {
        close();
      }
    },
  );

  it.each([
    { scope: 'user' as const },
    { scope: 'workspace' as const, workspaceId: 'ws-1' },
  ])(
    'routes %o through core.memory.snapshot.list for a local app window and projects snapshots',
    async (request) => {
      mockQuery.mockResolvedValue({
        revision: 'rev-1',
        snapshots: [
          {
            snapshotId: 'snap-1',
            createdAt: '2026-12-10T12:00:00.000Z',
            reason: 'consolidation',
            topicCount: 4,
          },
        ],
      });
      const { handler, close } = snapshotHandler(() => true);
      try {
        await expect(handler(makeEvent(42), request)).resolves.toEqual([
          {
            id: 'snap-1',
            createdAt: '2026-12-10T12:00:00.000Z',
            reason: 'consolidation',
            topicCount: 4,
          },
        ]);
        expect(mockQuery).toHaveBeenCalledTimes(1);
        const firstCall = mockQuery.mock.calls[0];
        if (!firstCall)
          throw new Error('Expected core.memory.snapshot.list call');
        const [opName, params, options] = firstCall;
        expect(opName).toBe('core.memory.snapshot.list');
        expect(params).toEqual({ target: request });
        expect(options.caller).toEqual({
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-web-contents:42',
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          interfaceKind: 'desktop',
          grants: ['core.memory.read'],
        });
        expect(isDaemonRoutableCaller(options.caller)).toBe(true);
        expect(mockListSnapshotsDirect).not.toHaveBeenCalled();
      } finally {
        close();
      }
    },
  );

  it('keeps remote-control bridge callers non-daemon-routable when dispatching core.memory.snapshot.list', async () => {
    mockResolveRemoteBridgeSender.mockReturnValue('controller-device-1');
    mockQuery.mockResolvedValue({ revision: 'rev-2', snapshots: [] });
    const { handler, close } = snapshotHandler(() => true);
    try {
      await expect(handler(makeEvent(99), { scope: 'user' })).resolves.toEqual(
        [],
      );
      const firstCall = mockQuery.mock.calls[0];
      if (!firstCall)
        throw new Error('Expected core.memory.snapshot.list call');
      const [, , options] = firstCall;
      expect(options.caller).toEqual({
        principalId: 'remote-device:controller-device-1',
        clientInstanceId: 'remote-bridge:99',
        authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
        interfaceKind: 'desktop',
        grants: ['core.memory.read'],
      });
      expect(isDaemonRoutableCaller(options.caller)).toBe(false);
    } finally {
      close();
    }
  });

  it('dispatches unverified senders through core.memory.snapshot.list without claiming a main window identity', async () => {
    mockQuery.mockResolvedValue({ revision: 'rev-3', snapshots: [] });
    const { handler, close } = snapshotHandler(() => false);
    try {
      await expect(handler(makeEvent(77), { scope: 'user' })).resolves.toEqual(
        [],
      );
      const firstCall = mockQuery.mock.calls[0];
      if (!firstCall)
        throw new Error('Expected core.memory.snapshot.list call');
      const [, , options] = firstCall;
      expect(options.caller.clientInstanceId).toBe('ipc-local-memory');
      expect(isDaemonRoutableCaller(options.caller)).toBe(false);
    } finally {
      close();
    }
  });

  it('keeps bot-scoped snapshot listing on localMemoryStore until core.memory.snapshot.list supports bots', async () => {
    const botId = 'bot_01j00000000000000000000000';
    mockResolveLocalMemoryPolicy.mockResolvedValue({
      kind: 'bot',
      botId,
    });
    const botSnapshots: DesktopSharedTypesModule.LocalMemorySnapshotSummary[] =
      [
        {
          id: 'bot-snap-1',
          createdAt: '2026-12-10T12:05:00.000Z',
          reason: 'rebuild',
          topicCount: 1,
        },
      ];
    mockListSnapshotsDirect.mockResolvedValue(botSnapshots);
    mockGetActiveRuntime.mockReturnValue(null);
    const { handler, close } = snapshotHandler(() => true);
    try {
      await expect(
        handler(makeEvent(42), { scope: 'bot', botId }),
      ).resolves.toEqual(botSnapshots);
      expect(mockListSnapshotsDirect).toHaveBeenCalledWith({
        scope: 'bot',
        botId,
      });
      expect(mockQuery).not.toHaveBeenCalled();
    } finally {
      close();
    }
  });

  it.each([
    ['destroyed sender', { destroyed: true }],
    ['destroyed main frame', { frameDestroyed: true }],
    ['child frame', { childFrame: true }],
    ['null senderFrame', { nullFrame: true }],
  ] as const)(
    'refuses %s with permission_denied for both local and remote-bridge senders',
    async (_label, eventOptions) => {
      const { handler, close } = snapshotHandler(() => true);
      try {
        await expect(
          handler(makeEvent(42, eventOptions), { scope: 'user' }),
        ).rejects.toMatchObject({
          name: CanopyOperationError.name,
          payload: { kind: 'permission_denied' },
        });
        mockResolveRemoteBridgeSender.mockReturnValue('controller-device-1');
        await expect(
          handler(makeEvent(99, eventOptions), { scope: 'user' }),
        ).rejects.toMatchObject({
          name: CanopyOperationError.name,
          payload: { kind: 'permission_denied' },
        });
        expect(mockQuery).not.toHaveBeenCalled();
      } finally {
        close();
      }
    },
  );

  it('refuses calls with permission_denied once handlers are closed', async () => {
    const { handler, close } = snapshotHandler(() => true);
    close();
    await expect(
      handler(makeEvent(42), { scope: 'user' }),
    ).rejects.toMatchObject({
      name: CanopyOperationError.name,
      payload: { kind: 'permission_denied' },
    });
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('propagates core.memory.snapshot.list refusals and preserves invalid/unauthorized request errors', async () => {
    const notFound = new CanopyOperationError({
      kind: 'not_found',
      message: 'Project missing-ws was not found.',
      code: 'core.memory.workspace.notFound',
      retry: { kind: 'never' },
    });
    mockQuery.mockRejectedValueOnce(notFound);
    const { handler, close } = snapshotHandler(() => true);
    try {
      await expect(
        handler(makeEvent(42), {
          scope: 'workspace',
          workspaceId: 'missing-ws',
        }),
      ).rejects.toBe(notFound);

      await expect(handler(makeEvent(42), null)).rejects.toThrow(
        'Invalid memory request.',
      );

      mockResolveRemoteBridgeSender.mockReturnValue('controller-device-1');
      await expect(
        handler(makeEvent(99), {
          scope: 'bot',
          botId: 'bot_01j00000000000000000000000',
        }),
      ).rejects.toThrow('Choose a memory workspace.');
      expect(mockListSnapshotsDirect).not.toHaveBeenCalled();
    } finally {
      close();
    }
  });
});

describe('external-projects workspace reads through the runtime dispatcher (CAN-9913 PR 7.2)', () => {
  const items = [
    { id: 'ws-1', type: 'cowork', externalPath: '/tmp/attached' },
  ] as unknown as SidebarItem[];

  it('refuses with unavailable when no runtime is accepting', async () => {
    await expect(
      readSidebarItemsViaRuntime('external-project-discovery'),
    ).rejects.toMatchObject({
      name: 'CanopyOperationError',
      payload: { kind: 'unavailable' },
    });
  });

  it('reads core.workspace.list on the dispatcher with a read-only desktop caller', async () => {
    const queryWorkspaceListForLegacyIpc = jest.fn<
      Promise<{ legacyResult: { items: SidebarItem[] } }>,
      [object, { caller: CanopyCallerDescriptor }]
    >(() => Promise.resolve({ legacyResult: { items } }));
    const dispatcher = {
      query: jest.fn(),
      queryWorkspaceListForLegacyIpc,
    } as unknown as WorkspaceReadIpcDispatcher;

    await expect(
      readSidebarItemsViaRuntime('external-project-invite', { dispatcher }),
    ).resolves.toBe(items);
    expect(queryWorkspaceListForLegacyIpc).toHaveBeenCalledTimes(1);
    expect(queryWorkspaceListForLegacyIpc.mock.calls[0]?.[0]).toEqual({});
    expect(
      queryWorkspaceListForLegacyIpc.mock.calls[0]?.[1].caller,
    ).toMatchObject({
      clientInstanceId: 'external-project-invite',
      interfaceKind: 'desktop',
      grants: ['core.workspace.read'],
    });
  });

  it('maps a dispatcher refusal to its runtime cause like every other workspace-list read', async () => {
    const cause = new Error('sidebar store unreadable');
    const dispatcher = {
      query: jest.fn(),
      queryWorkspaceListForLegacyIpc: jest.fn(() =>
        Promise.reject(
          new CanopyOperationError(
            {
              kind: 'internal',
              message: 'read failed',
              retry: { kind: 'never' },
            },
            cause,
          ),
        ),
      ),
    } as unknown as WorkspaceReadIpcDispatcher;

    await expect(
      readSidebarItemsViaRuntime('external-project-registration', {
        dispatcher,
      }),
    ).rejects.toBe(cause);
  });
});

describe('workspace:set-private-memory reports a committed write (CAN-9913 PR 7.5 follow-up)', () => {
  const item = {
    id: 'ws-1',
    type: 'cowork',
    privateMemory: false,
  } as unknown as SidebarItem;
  const request = {
    projectId: 'ws-1',
    worktreeId: 'ws-1',
    privateMemory: true,
  };
  const committed = jest.fn((update: { workspaceId: string }) =>
    Promise.resolve({ workspaceId: update.workspaceId, privateMemory: true }),
  );

  beforeEach(() => committed.mockClear());

  it('returns the saved row when the runtime stops accepting after the commit', async () => {
    let accepting = true;
    const queryWorkspaceListForLegacyIpc = jest.fn(() =>
      accepting
        ? Promise.resolve({ legacyResult: { items: [item] } })
        : Promise.reject(new Error('runtime is shutting down')),
    );
    const dispatcher = {
      query: jest.fn(),
      queryWorkspaceListForLegacyIpc,
    } as unknown as WorkspaceReadIpcDispatcher;
    committed.mockImplementationOnce((update) => {
      accepting = false;
      return Promise.resolve({
        workspaceId: update.workspaceId,
        privateMemory: true,
      });
    });

    await expect(
      setWorkspacePrivateMemory(request, committed, { dispatcher }),
    ).resolves.toEqual({ ...item, privateMemory: true });
    expect(committed).toHaveBeenCalledTimes(1);
    expect(committed).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      privateMemory: true,
      source: 'workspace_settings',
    });
    expect(queryWorkspaceListForLegacyIpc).toHaveBeenCalledTimes(1);
    expect(
      (
        queryWorkspaceListForLegacyIpc.mock.calls[0] as unknown as [
          object,
          { caller: CanopyCallerDescriptor },
        ]
      )[1].caller,
    ).toMatchObject({
      clientInstanceId: 'local-memory-private-setting',
      interfaceKind: 'desktop',
      grants: ['core.workspace.read'],
    });
  });

  it('writes nothing when no runtime is accepting before the write', async () => {
    await expect(
      setWorkspacePrivateMemory(request, committed),
    ).rejects.toMatchObject({
      name: 'CanopyOperationError',
      payload: { kind: 'unavailable' },
    });
    expect(committed).not.toHaveBeenCalled();
  });

  it('writes nothing for a workspace the list does not hold', async () => {
    const dispatcher = {
      query: jest.fn(),
      queryWorkspaceListForLegacyIpc: jest.fn(() =>
        Promise.resolve({ legacyResult: { items: [] } }),
      ),
    } as unknown as WorkspaceReadIpcDispatcher;
    await expect(
      setWorkspacePrivateMemory(request, committed, { dispatcher }),
    ).rejects.toThrow('Project was not found');
    expect(committed).not.toHaveBeenCalled();
  });

  it('maps a list refusal to its runtime cause, like every workspace-list read', async () => {
    const cause = new Error('sidebar store unreadable');
    const dispatcher = {
      query: jest.fn(),
      queryWorkspaceListForLegacyIpc: jest.fn(() =>
        Promise.reject(
          new CanopyOperationError(
            {
              kind: 'internal',
              message: 'read failed',
              retry: { kind: 'never' },
            },
            cause,
          ),
        ),
      ),
    } as unknown as WorkspaceReadIpcDispatcher;
    await expect(
      setWorkspacePrivateMemory(request, committed, { dispatcher }),
    ).rejects.toBe(cause);
    expect(committed).not.toHaveBeenCalled();
  });
});

describe('daemon shared-plugin cloud CRUD route (CAN-9911 S15)', () => {
  const spies: jest.SpyInstance[] = [];
  /**
   * The account main is signed in as (CAN-9911); null when signed out,
   * undefined while main holds no account snapshot yet.
   */
  let mainAccountId: string | null | undefined = 'account-a';

  type StoredAccount = Awaited<
    ReturnType<typeof cloudAccountStore.loadCanopyCloudAccount>
  >;

  /** Stubs the stored-account read the route makes with no snapshot. */
  function stubAccountRead(read: () => StoredAccount): jest.SpyInstance {
    const spy = jest
      .spyOn(cloudAccountStore, 'loadCanopyCloudAccount')
      .mockImplementation(() => Promise.resolve(read()));
    spies.push(spy);
    return spy;
  }

  function accountEntry(id: string): StoredAccount {
    return {
      apiKey: `key-${id}`,
      account: { id },
    } as unknown as StoredAccount;
  }

  beforeEach(() => {
    mainAccountId = 'account-a';
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  function stubDaemon(
    getMock: jest.Mock<
      Promise<{ client: unknown; signal: AbortSignal }>,
      [unknown, unknown]
    >,
  ): void {
    mockHostPlatform.mockReturnValue('darwin');
    spies.push(
      jest
        .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
        .mockReturnValue({
          setConsumerEnabled: (): void => undefined,
          isLatched: (): boolean => false,
          noteFallback: (): void => undefined,
        } as unknown as ReturnType<
          typeof electronDaemonHealth.getElectronDaemonHealth
        >),
      jest.spyOn(desktopPaths, 'getDataDir').mockReturnValue('/data'),
      jest
        .spyOn(cloudAccountStore, 'peekCanopyCloudAccountId')
        .mockImplementation(() => mainAccountId),
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'local',
          canonicalDataRoot: '/data',
        }),
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({
          get: getMock,
        } as unknown as ReturnType<
          typeof electronDaemonAccess.getElectronDaemonConnections
        >),
    );
  }

  it('selects all platforms including win32', () => {
    expect(DAEMON_PLUGIN_SHARED_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
  });

  it('routes all 7 shared-plugin IPC channels to their daemon operations with least-privilege grants and write tracking', async () => {
    const query = jest.fn<Promise<unknown>, [string, unknown, unknown]>((op) =>
      Promise.resolve({ op }),
    );
    const instruction = jest.fn<Promise<unknown>, [string, unknown, unknown]>(
      (op) => Promise.resolve({ op }),
    );
    const controller = new AbortController();
    const mockGet = jest.fn<
      Promise<{ client: unknown; signal: AbortSignal }>,
      [unknown, unknown]
    >(() =>
      Promise.resolve({
        client: {
          query,
          instruction,
          manifest: { has: (): boolean => true },
        },
        signal: controller.signal,
      }),
    );
    stubDaemon(mockGet);

    const channelToOperation: ReadonlyArray<readonly [string, string]> = [
      ['plugins:shared-list', 'core.catalog.plugin.shared.list'],
      ['plugins:shared-get', 'core.catalog.plugin.shared.get'],
      ['plugins:shared-create', 'core.catalog.plugin.shared.create'],
      ['plugins:shared-update', 'core.catalog.plugin.shared.update'],
      ['plugins:shared-delete', 'core.catalog.plugin.shared.delete'],
      [
        'plugins:shared-public-publish',
        'core.catalog.plugin.shared.publishToPublic',
      ],
      [
        'plugins:shared-public-revoke',
        'core.catalog.plugin.shared.revokePublic',
      ],
    ];
    const unusedFallback = jest.fn(() => Promise.resolve('fallback'));

    const validRef = {
      type: 'plugin',
      marketplace: { type: 'github', repo: 'owner/repo' },
      plugin_name: 'my-plugin',
    };
    const beforeDaemonSend = jest.fn(() => Promise.resolve());

    await daemonPluginSharedList(
      { createdBy: 'me', query: 'foo' },
      unusedFallback,
    );
    await daemonPluginSharedGet({ remoteId: 'p1' }, unusedFallback);
    const createTracked = trackCloudWrites(() =>
      daemonPluginSharedCreate(
        {
          ref: validRef,
          name: 'Plugin',
        },
        unusedFallback,
      ),
    );
    await createTracked.result;
    expect(createTracked.writeSent()).toBe(true);
    await daemonPluginSharedUpdate(
      {
        remoteId: 'p1',
        ref: validRef,
        name: 'Plugin Updated',
      },
      unusedFallback,
      beforeDaemonSend,
    );
    await daemonPluginSharedDelete({ remoteId: 'p1' }, unusedFallback);
    await daemonPluginSharedPublishToPublic({ remoteId: 'p1' }, unusedFallback);
    await daemonPluginSharedRevokePublic({ remoteId: 'p1' }, unusedFallback);

    const dispatched = [
      ...query.mock.calls.map(([op]) => op),
      ...instruction.mock.calls.map(([op]) => op),
    ];
    expect(dispatched).toEqual(channelToOperation.map(([, op]) => op));
    // CAN-9911: every op carries main's account for the daemon to check.
    for (const [, params] of [...query.mock.calls, ...instruction.mock.calls])
      expect(params).toMatchObject({
        _meta: { expectedCloudAccountId: 'account-a' },
      });
    expect(unusedFallback).not.toHaveBeenCalled();
    expect(beforeDaemonSend).toHaveBeenCalledTimes(1);
    expect(mockGet.mock.calls[0]?.[0]).toMatchObject({
      clientInstanceId: 'electron-main:plugin-shared-read',
      grants: ['core.catalog.plugin.shared.read'],
    });
    expect(mockGet.mock.calls[2]?.[0]).toMatchObject({
      clientInstanceId: 'electron-main:plugin-shared-write',
      grants: ['core.catalog.plugin.shared.write'],
    });
  });

  it('runs in process when the daemon declines accountMismatch or main has no account to bind, never after a possible send (CAN-9911)', async () => {
    const controller = new AbortController();
    const mismatch = jest.fn<Promise<unknown>, [string, unknown, unknown]>(() =>
      Promise.reject(
        new CanopyClientError({
          kind: 'failed_precondition',
          code: 'core.catalog.plugin.shared.accountMismatch',
          message: 'Another account.',
          retry: { kind: 'never' },
        }),
      ),
    );
    const mockGet = jest.fn<
      Promise<{ client: unknown; signal: AbortSignal }>,
      [unknown, unknown]
    >(() =>
      Promise.resolve({
        client: {
          query: mismatch,
          instruction: mismatch,
          signal: new AbortController().signal,
          manifest: { has: (): boolean => true },
        },
        signal: controller.signal,
      }),
    );
    stubDaemon(mockGet);
    const ref = {
      type: 'plugin',
      marketplace: { type: 'github', repo: 'owner/repo' },
      plugin_name: 'my-plugin',
    };

    // The daemon's credential is another account's: refused before any
    // cloud call, so the write runs in process under main's own account and
    // is not reported as sent through the daemon.
    const tracked = trackCloudWrites(() =>
      daemonPluginSharedCreate({ ref, name: 'Plugin' }, () =>
        Promise.resolve('in-process-create'),
      ),
    );
    await expect(tracked.result).resolves.toEqual({
      routed: false,
      result: 'in-process-create',
    });
    expect(tracked.writeSent()).toBe(false);
    await expect(
      daemonPluginSharedList({}, () => Promise.resolve(['in-process-list'])),
    ).resolves.toEqual({ routed: false, result: ['in-process-list'] });
    expect(mismatch).toHaveBeenCalledTimes(2);
    expect(mismatch.mock.calls[0]?.[1]).toMatchObject({
      _meta: { expectedCloudAccountId: 'account-a' },
    });

    // Main is signed out (no account to bind): nothing reaches the daemon.
    mainAccountId = null;
    mismatch.mockClear();
    const beforeSend = jest.fn(() => Promise.resolve());
    await expect(
      daemonPluginSharedDelete(
        { remoteId: 'p1' },
        () => Promise.resolve('in-process-delete'),
        beforeSend,
      ),
    ).resolves.toEqual({ routed: false, result: 'in-process-delete' });
    expect(mismatch).not.toHaveBeenCalled();
    expect(beforeSend).not.toHaveBeenCalled();
  });

  it('falls back pre-effect when daemon host fails, manifest lacks op, reads disconnect mid-flight, or daemon returns hostUnattached, and wraps post-send errors without falling back', async () => {
    const controller = new AbortController();
    const clientAbort = new AbortController();
    // 1. Daemon manifest lacks op (production CLOUD_ACCOUNT_AUTHORITY_ACTIVATION_SELECTED=false);
    //    beforeDaemonSend is NOT invoked on fallback.
    const manifestMissingGet = jest.fn<
      Promise<{ client: unknown; signal: AbortSignal }>,
      [unknown, unknown]
    >(() =>
      Promise.resolve({
        client: {
          query: jest.fn(),
          instruction: jest.fn(),
          signal: clientAbort.signal,
          manifest: { has: (): boolean => false },
        },
        signal: controller.signal,
      }),
    );
    stubDaemon(manifestMissingGet);
    const skippedBeforeSend = jest.fn(() => Promise.resolve());
    await expect(
      daemonPluginSharedDelete(
        { remoteId: 'p1' },
        () => Promise.resolve('in-process-delete'),
        skippedBeforeSend,
      ),
    ).resolves.toEqual({ routed: false, result: 'in-process-delete' });
    expect(skippedBeforeSend).not.toHaveBeenCalled();

    // 2. Untagged error from getElectronDaemonFilesContext() falls back cleanly.
    const filesCtxSpy = jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
      .mockRejectedValueOnce(new Error('daemon host unavailable'));
    await expect(
      daemonPluginSharedList({}, () => Promise.resolve(['host-fallback'])),
    ).resolves.toEqual({ routed: false, result: ['host-fallback'] });
    filesCtxSpy.mockRestore();
    stubDaemon(manifestMissingGet);

    // 3. Mid-flight client disconnect on read falls back cleanly.
    const disconnectingClient = new AbortController();
    manifestMissingGet.mockResolvedValueOnce({
      client: {
        query: jest.fn(() => {
          disconnectingClient.abort(new Error('socket closed'));
          return Promise.reject(new Error('socket closed'));
        }),
        instruction: jest.fn(),
        signal: disconnectingClient.signal,
        manifest: { has: (): boolean => true },
      },
      signal: controller.signal,
    });
    await expect(
      daemonPluginSharedList({}, () =>
        Promise.resolve(['disconnect-fallback']),
      ),
    ).resolves.toEqual({ routed: false, result: ['disconnect-fallback'] });

    // 4. Pre-effect hostUnattached falls back without marking writeSent.
    const hostUnattached = jest.fn<
      Promise<unknown>,
      [string, unknown, unknown]
    >(() =>
      Promise.reject(
        new CanopyClientError({
          kind: 'capability_unavailable',
          code: 'core.catalog.plugin.shared.hostUnattached',
          message: 'No cloud account provisioned.',
          retry: { kind: 'never' },
        }),
      ),
    );
    manifestMissingGet.mockResolvedValue({
      client: {
        query: hostUnattached,
        instruction: hostUnattached,
        signal: clientAbort.signal,
        manifest: { has: (): boolean => true },
      },
      signal: controller.signal,
    });
    const trackedFallback = trackCloudWrites(() =>
      daemonPluginSharedCreate(
        {
          ref: {
            type: 'plugin',
            marketplace: { type: 'github', repo: 'owner/repo' },
            plugin_name: 'my-plugin',
          },
          name: 'Plugin',
        },
        () => Promise.resolve('fallback-create'),
      ),
    );
    await expect(trackedFallback.result).resolves.toEqual({
      routed: false,
      result: 'fallback-create',
    });
    expect(trackedFallback.writeSent()).toBe(false);

    // 5. Definite pre-send local error (invalid_argument) does not mark writeSent.
    const invalidArg = jest.fn<Promise<unknown>, [string, unknown, unknown]>(
      () =>
        Promise.reject(
          new CanopyClientError({
            kind: 'invalid_argument',
            code: 'core.catalog.plugin.shared.invalidRequest',
            message: 'Invalid remoteId.',
            retry: { kind: 'never' },
          }),
        ),
    );
    manifestMissingGet.mockResolvedValueOnce({
      client: {
        query: invalidArg,
        instruction: invalidArg,
        signal: clientAbort.signal,
        manifest: { has: (): boolean => true },
      },
      signal: controller.signal,
    });
    const trackedInvalid = trackCloudWrites(() =>
      daemonPluginSharedCreate(
        {
          ref: {
            type: 'plugin',
            marketplace: { type: 'github', repo: 'owner/repo' },
            plugin_name: 'my-plugin',
          },
          name: 'Plugin',
        },
        () => Promise.resolve('should-not-run'),
      ),
    );
    await expect(trackedInvalid.result).rejects.toBeInstanceOf(
      CanopyOperationError,
    );
    expect(trackedInvalid.writeSent()).toBe(false);

    // 6. Post-send 503 never falls back, marks writeSent, and wraps into CanopyOperationError.
    const cloud503 = jest.fn<Promise<unknown>, [string, unknown, unknown]>(() =>
      Promise.reject(
        new CanopyClientError({
          kind: 'unavailable',
          code: 'core.catalog.plugin.shared.cloudUnavailable',
          message: 'Cloud unavailable.',
          retry: { kind: 'never' },
        }),
      ),
    );
    manifestMissingGet.mockResolvedValue({
      client: {
        query: cloud503,
        instruction: cloud503,
        signal: clientAbort.signal,
        manifest: { has: (): boolean => true },
      },
      signal: controller.signal,
    });
    const neverCalled = jest.fn(() => Promise.resolve('should-not-run'));
    const trackedFailure = trackCloudWrites(() =>
      daemonPluginSharedCreate(
        {
          ref: {
            type: 'plugin',
            marketplace: { type: 'github', repo: 'owner/repo' },
            plugin_name: 'my-plugin',
          },
          name: 'Plugin',
        },
        neverCalled,
      ),
    );
    await expect(trackedFailure.result).rejects.toBeInstanceOf(
      CanopyOperationError,
    );
    expect(trackedFailure.writeSent()).toBe(true);
    expect(neverCalled).not.toHaveBeenCalled();

    // 7. Pre-dispatch missing-lease refusal falls back without marking writeSent.
    const leaseRequired = jest.fn<Promise<unknown>, [string, unknown, unknown]>(
      () =>
        Promise.reject(
          new CanopyClientError({
            kind: 'not_found',
            message: DAEMON_LEASE_REQUIRED_MESSAGE,
            retry: { kind: 'never' },
          }),
        ),
    );
    manifestMissingGet.mockResolvedValueOnce({
      client: {
        query: leaseRequired,
        instruction: leaseRequired,
        signal: clientAbort.signal,
        manifest: { has: (): boolean => true },
      },
      signal: controller.signal,
    });
    const trackedLeaseRequired = trackCloudWrites(() =>
      daemonPluginSharedCreate(
        {
          ref: {
            type: 'plugin',
            marketplace: { type: 'github', repo: 'owner/repo' },
            plugin_name: 'my-plugin',
          },
          name: 'Plugin',
        },
        () => Promise.resolve('lease-required-fallback'),
      ),
    );
    await expect(trackedLeaseRequired.result).resolves.toEqual({
      routed: false,
      result: 'lease-required-fallback',
    });
    expect(trackedLeaseRequired.writeSent()).toBe(false);

    // 8. In-flight lease expiry (code-free not_found) must not replay writes
    // and must mark writeSent as uncertain.
    const leaseExpired = jest.fn<Promise<unknown>, [string, unknown, unknown]>(
      () =>
        Promise.reject(
          new CanopyClientError({
            kind: 'not_found',
            message: 'The client lease expired.',
            retry: { kind: 'never' },
          }),
        ),
    );
    manifestMissingGet.mockResolvedValueOnce({
      client: {
        query: leaseExpired,
        instruction: leaseExpired,
        signal: clientAbort.signal,
        manifest: { has: (): boolean => true },
      },
      signal: controller.signal,
    });
    const neverCalledOnExpiry = jest.fn(() =>
      Promise.resolve('should-not-replay'),
    );
    const trackedLeaseExpired = trackCloudWrites(() =>
      daemonPluginSharedCreate(
        {
          ref: {
            type: 'plugin',
            marketplace: { type: 'github', repo: 'owner/repo' },
            plugin_name: 'my-plugin',
          },
          name: 'Plugin',
        },
        neverCalledOnExpiry,
      ),
    );
    await expect(trackedLeaseExpired.result).rejects.toBeInstanceOf(
      CanopyOperationError,
    );
    expect(trackedLeaseExpired.writeSent()).toBe(true);
    expect(neverCalledOnExpiry).not.toHaveBeenCalled();
  });

  it.each([
    ['delete', daemonPluginSharedDelete],
    ['publishToPublic', daemonPluginSharedPublishToPublic],
    ['revokePublic', daemonPluginSharedRevokePublic],
  ] as const)(
    'tracks every %s cloud write the daemon may have sent and never re-runs it in process (CAN-9911)',
    async (opSuffix, route) => {
      const controller = new AbortController();
      const clientAbort = new AbortController();
      let reply: () => Promise<unknown> = () => Promise.resolve({ ok: true });
      const instruction = jest.fn<Promise<unknown>, [string, unknown, unknown]>(
        () => reply(),
      );
      const mockGet = jest.fn<
        Promise<{ client: unknown; signal: AbortSignal }>,
        [unknown, unknown]
      >(() =>
        Promise.resolve({
          client: {
            query: jest.fn(),
            instruction,
            signal: clientAbort.signal,
            manifest: { has: (): boolean => true },
          },
          signal: controller.signal,
        }),
      );
      stubDaemon(mockGet);
      const inProcess = jest.fn(() => Promise.resolve('in-process'));
      const run = (): {
        result: Promise<unknown>;
        writeSent: () => boolean;
      } => trackCloudWrites(() => route({ remoteId: 'p1' }, inProcess));
      const reject =
        (payload: ConstructorParameters<typeof CanopyClientError>[0]) =>
        (): Promise<never> =>
          Promise.reject(new CanopyClientError(payload));

      // The daemon served the write: it was sent.
      const served = run();
      await expect(served.result).resolves.toEqual({
        routed: true,
        result: { ok: true },
      });
      expect(served.writeSent()).toBe(true);
      expect(instruction.mock.calls[0]?.[0]).toBe(
        `core.catalog.plugin.shared.${opSuffix}`,
      );

      // Failures that may follow a sent request: marked sent, never re-run.
      const afterSend: ReadonlyArray<() => Promise<unknown>> = [
        reject({
          kind: 'unavailable',
          code: 'core.catalog.plugin.shared.cloudUnavailable',
          message: 'Cloud unavailable.',
          details: { httpStatus: 503 },
          retry: { kind: 'never' },
        }),
        reject({
          kind: 'not_found',
          message: 'The client lease expired.',
          retry: { kind: 'never' },
        }),
        // Another op family's mismatch code is not this route's decline.
        reject({
          kind: 'failed_precondition',
          code: 'core.catalog.accountMismatch',
          message: 'Another account.',
          retry: { kind: 'never' },
        }),
        () => {
          clientAbort.abort(new Error('socket closed'));
          return Promise.reject(new Error('socket closed'));
        },
      ];
      for (const failure of afterSend) {
        reply = failure;
        const tracked = run();
        await expect(tracked.result).rejects.toBeDefined();
        expect(tracked.writeSent()).toBe(true);
      }
      expect(inProcess).not.toHaveBeenCalled();

      // Exact typed pre-effect declines: nothing was sent, so main runs it.
      const preEffect: ReadonlyArray<() => Promise<unknown>> = [
        reject({
          kind: 'capability_unavailable',
          code: 'core.catalog.plugin.shared.hostUnattached',
          message: 'No cloud account provisioned.',
          retry: { kind: 'never' },
        }),
        reject({
          kind: 'failed_precondition',
          code: 'core.catalog.plugin.shared.accountMismatch',
          message: 'Another account.',
          retry: { kind: 'never' },
        }),
        reject({
          kind: 'not_found',
          message: DAEMON_LEASE_REQUIRED_MESSAGE,
          retry: { kind: 'never' },
        }),
      ];
      for (const decline of preEffect) {
        reply = decline;
        const tracked = run();
        await expect(tracked.result).resolves.toEqual({
          routed: false,
          result: 'in-process',
        });
        expect(tracked.writeSent()).toBe(false);
      }
      expect(inProcess).toHaveBeenCalledTimes(preEffect.length);

      // Definite local refusals before any send are not marked.
      reply = reject({
        kind: 'invalid_argument',
        code: 'core.catalog.plugin.shared.invalidRequest',
        message: 'Invalid remoteId.',
        retry: { kind: 'never' },
      });
      const refused = run();
      await expect(refused.result).rejects.toBeInstanceOf(CanopyOperationError);
      expect(refused.writeSent()).toBe(false);
      expect(inProcess).toHaveBeenCalledTimes(preEffect.length);
    },
  );

  it('never marks a cloud write for shared-plugin reads (CAN-9911)', async () => {
    const controller = new AbortController();
    const query = jest.fn<Promise<unknown>, [string, unknown, unknown]>(() =>
      Promise.resolve({ data: [] }),
    );
    stubDaemon(
      jest.fn<
        Promise<{ client: unknown; signal: AbortSignal }>,
        [unknown, unknown]
      >(() =>
        Promise.resolve({
          client: {
            query,
            instruction: jest.fn(),
            signal: new AbortController().signal,
            manifest: { has: (): boolean => true },
          },
          signal: controller.signal,
        }),
      ),
    );
    const unused = jest.fn(() => Promise.resolve('unused'));
    const list = trackCloudWrites(() => daemonPluginSharedList({}, unused));
    await list.result;
    const get = trackCloudWrites(() =>
      daemonPluginSharedGet({ remoteId: 'p1' }, unused),
    );
    await get.result;
    expect(query).toHaveBeenCalledTimes(2);
    expect(list.writeSent()).toBe(false);
    expect(get.writeSent()).toBe(false);
  });

  it('validates daemon-routed shared plugin payloads without unsafe casts', () => {
    const validItem = {
      owner: { type: 'user', id: 'u1', name: 'Alice' },
      shareScope: 'private',
      createdBy: { id: 'u1', name: 'Alice' },
      externalId: 'p-1',
      refKey: 'github:owner/repo::my-plugin',
      ref: {
        type: 'plugin',
        marketplace: { type: 'github', repo: 'owner/repo' },
        plugin_name: 'my-plugin',
      },
      name: 'My Plugin',
      description: null,
      marketplaceOrigin: 'github:owner/repo',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    expect(parseRoutedSharedPluginList({ data: [validItem] })).toEqual([
      validItem,
    ]);
    expect(parseRoutedSharedPluginDetail(validItem)).toEqual(validItem);
    expect(
      parseRoutedSharedPluginPublicShare({
        publicShare: {
          externalId: 'pub-1',
          pinnedRefKey: 'github:owner/repo::my-plugin',
          upToDate: true,
          sharePath: '/p/pub-1',
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      }),
    ).toMatchObject({ externalId: 'pub-1' });
    expect(() => parseRoutedSharedPluginList(null)).toThrow(
      'Invalid shared plugin response.',
    );
    expect(() => parseRoutedSharedPluginDetail({ bad: true })).toThrow(
      'Invalid shared plugin response.',
    );
    expect(() => parseRoutedSharedPluginPublicShare(null)).toThrow(
      'Invalid shared plugin response.',
    );
  });

  it('awaits cloudAccountRoute.admissionIdentity before binding the account and sending to the daemon (CAN-9911)', async () => {
    const controller = new AbortController();
    const query = jest.fn<Promise<unknown>, [string, unknown, unknown]>(() =>
      Promise.resolve({ data: [] }),
    );
    const client = {
      query,
      instruction: jest.fn(),
      signal: new AbortController().signal,
      manifest: { has: (): boolean => true },
    };
    stubDaemon(
      jest.fn<
        Promise<{ client: unknown; signal: AbortSignal }>,
        [unknown, unknown]
      >(() => Promise.resolve({ client, signal: controller.signal })),
    );
    mockCreateCloudAccountRoute.mockReturnValue(mockCloudAccountRoute);
    let releaseAdmission: ((value: string | undefined) => void) | undefined;
    const admissionSpy = jest
      .spyOn(mockCloudAccountRoute, 'admissionIdentity')
      .mockImplementationOnce(
        () =>
          new Promise<string | undefined>((resolve) => {
            releaseAdmission = resolve;
          }),
      );
    // Startup: main holds no account snapshot yet, so the route reads the
    // signed-in account (CAN-9911) and that read is the call's initiating
    // account; the snapshot settles on it once provisioning finishes.
    mainAccountId = undefined;
    const read = stubAccountRead(() => accountEntry('account-reconciled'));
    const fallback = jest.fn(() => Promise.resolve(['fallback']));
    try {
      const pending = daemonPluginSharedList({}, fallback);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(read).toHaveBeenCalledTimes(1);
      expect(admissionSpy).toHaveBeenCalledWith(client);
      expect(query).not.toHaveBeenCalled();
      expect(fallback).not.toHaveBeenCalled();

      mainAccountId = 'account-reconciled';
      releaseAdmission?.('account-reconciled');
      await expect(pending).resolves.toEqual({
        routed: true,
        result: { data: [] },
      });
      expect(query).toHaveBeenCalledTimes(1);
      expect(query.mock.calls[0]?.[1]).toMatchObject({
        _meta: { expectedCloudAccountId: 'account-reconciled' },
      });
      expect(fallback).not.toHaveBeenCalled();
    } finally {
      admissionSpy.mockRestore();
    }
  });

  it.each([
    ['switches to another account', 'account-b'],
    ['signs out', null],
  ] as const)(
    'fails closed before any send or in-process replay when main %s during the admission wait (CAN-9911)',
    async (_label, accountAfterWait) => {
      const controller = new AbortController();
      const query = jest.fn<Promise<unknown>, [string, unknown, unknown]>(() =>
        Promise.resolve({ data: [] }),
      );
      const instruction = jest.fn<Promise<unknown>, [string, unknown, unknown]>(
        () => Promise.resolve({ ok: true }),
      );
      const client = {
        query,
        instruction,
        signal: new AbortController().signal,
        manifest: { has: (): boolean => true },
      };
      stubDaemon(
        jest.fn<
          Promise<{ client: unknown; signal: AbortSignal }>,
          [unknown, unknown]
        >(() => Promise.resolve({ client, signal: controller.signal })),
      );
      mockCreateCloudAccountRoute.mockReturnValue(mockCloudAccountRoute);
      const releases: Array<(value: string | undefined) => void> = [];
      const admissionSpy = jest
        .spyOn(mockCloudAccountRoute, 'admissionIdentity')
        .mockImplementation(
          () =>
            new Promise<string | undefined>((resolve) => {
              releases.push(resolve);
            }),
        );
      const fallback = jest.fn(() => Promise.resolve('in-process'));
      const beforeSend = jest.fn(() => Promise.resolve());
      mainAccountId = 'account-a';
      try {
        const write = trackCloudWrites(() =>
          daemonPluginSharedDelete({ remoteId: 'p1' }, fallback, beforeSend),
        );
        const read = daemonPluginSharedList({}, fallback);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(releases).toHaveLength(2);

        mainAccountId = accountAfterWait;
        for (const release of releases) release(accountAfterWait ?? undefined);
        const refusal = {
          kind: 'failed_precondition',
          code: 'core.catalog.plugin.shared.accountMismatch',
        };
        await expect(write.result).rejects.toMatchObject({
          name: 'CanopyOperationError',
          payload: refusal,
        });
        await expect(read).rejects.toMatchObject({
          name: 'CanopyOperationError',
          payload: refusal,
        });
        expect(write.writeSent()).toBe(false);
        expect(beforeSend).not.toHaveBeenCalled();
        expect(query).not.toHaveBeenCalled();
        expect(instruction).not.toHaveBeenCalled();
        expect(fallback).not.toHaveBeenCalled();
      } finally {
        admissionSpy.mockRestore();
      }
    },
  );

  /**
   * CAN-9911: the account a call started on stays authoritative through the
   * admission wait. A call that started signed out, or with no snapshot (its
   * initiating account then comes from one authenticated account read), never
   * adopts the account admission or a sign-in settles on.
   */
  it.each([
    ['started signed out; another account signs in', null, 'account-b'],
    [
      'started with no snapshot; another account settles',
      undefined,
      'account-b',
    ],
  ] as const)(
    'refuses a takeover during the admission wait when the call %s (CAN-9911)',
    async (_label, startingAccount, accountAfterWait) => {
      const controller = new AbortController();
      const query = jest.fn<Promise<unknown>, [string, unknown, unknown]>(() =>
        Promise.resolve({ data: [] }),
      );
      const instruction = jest.fn<Promise<unknown>, [string, unknown, unknown]>(
        () => Promise.resolve({ ok: true }),
      );
      const client = {
        query,
        instruction,
        signal: new AbortController().signal,
        manifest: { has: (): boolean => true },
      };
      stubDaemon(
        jest.fn<
          Promise<{ client: unknown; signal: AbortSignal }>,
          [unknown, unknown]
        >(() => Promise.resolve({ client, signal: controller.signal })),
      );
      mockCreateCloudAccountRoute.mockReturnValue(mockCloudAccountRoute);
      const releases: Array<(value: string | undefined) => void> = [];
      const admissionSpy = jest
        .spyOn(mockCloudAccountRoute, 'admissionIdentity')
        .mockImplementation(
          () =>
            new Promise<string | undefined>((resolve) => {
              releases.push(resolve);
            }),
        );
      mainAccountId = startingAccount;
      stubAccountRead(() => accountEntry('account-a'));
      const fallback = jest.fn(() => Promise.resolve('in-process'));
      const beforeSend = jest.fn(() => Promise.resolve());
      try {
        const write = trackCloudWrites(() =>
          daemonPluginSharedDelete({ remoteId: 'p1' }, fallback, beforeSend),
        );
        const read = daemonPluginSharedList({}, fallback);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(releases).toHaveLength(2);

        mainAccountId = accountAfterWait;
        for (const release of releases) release(accountAfterWait);
        const refusal = {
          kind: 'failed_precondition',
          code: 'core.catalog.plugin.shared.accountMismatch',
        };
        await expect(write.result).rejects.toMatchObject({
          name: 'CanopyOperationError',
          payload: refusal,
        });
        await expect(read).rejects.toMatchObject({
          name: 'CanopyOperationError',
          payload: refusal,
        });
        expect(write.writeSent()).toBe(false);
        expect(beforeSend).not.toHaveBeenCalled();
        expect(query).not.toHaveBeenCalled();
        expect(instruction).not.toHaveBeenCalled();
        expect(fallback).not.toHaveBeenCalled();
      } finally {
        admissionSpy.mockRestore();
      }
    },
  );

  /**
   * CAN-9911: every in-process fallback stays bound to the account the call
   * started on (or, after admission, the account it bound). One case per
   * fallback path: a switch before the fallback runs refuses it outright, and
   * a switch while it runs refuses its credential resolution, so nothing
   * reaches the cloud under another account.
   */
  describe('in-process fallbacks keep the initiating account (CAN-9911)', () => {
    const refusal = {
      kind: 'failed_precondition',
      code: 'core.catalog.plugin.shared.accountMismatch',
    };
    type FallbackPath =
      | 'platform latched'
      | 'host unreachable'
      | 'operation not advertised'
      | 'no account to bind'
      | 'pre-effect decline after send'
      | 'read unreachable after send';

    /** Points the route at one fallback path; `onPathAwait` runs at its last await. */
    function arrange(
      path: FallbackPath,
      onPathAwait: () => void,
    ): { run: (inProcess: () => Promise<unknown>) => Promise<unknown> } {
      const controller = new AbortController();
      const clientAbort = new AbortController();
      const reachable = (
        has: boolean,
      ): { client: unknown; signal: AbortSignal } => ({
        client: {
          query: jest.fn<Promise<unknown>, [string, unknown, unknown]>(() => {
            onPathAwait();
            clientAbort.abort(new Error('socket closed'));
            return Promise.reject(new Error('socket closed'));
          }),
          instruction: jest.fn<Promise<unknown>, [string, unknown, unknown]>(
            () => {
              onPathAwait();
              return Promise.reject(
                new CanopyClientError({
                  kind: 'capability_unavailable',
                  code: 'core.catalog.plugin.shared.hostUnattached',
                  message: 'No cloud account provisioned.',
                  retry: { kind: 'never' },
                }),
              );
            },
          ),
          signal: clientAbort.signal,
          manifest: { has: (): boolean => has },
        },
        signal: controller.signal,
      });
      stubDaemon(
        jest.fn<
          Promise<{ client: unknown; signal: AbortSignal }>,
          [unknown, unknown]
        >(() => {
          if (path === 'operation not advertised') onPathAwait();
          return Promise.resolve(
            reachable(path !== 'operation not advertised'),
          );
        }),
      );
      // Admission settles at once on main's account (an earlier case's
      // mockRestore leaves the shared route's jest.fn returning undefined).
      mockCreateCloudAccountRoute.mockReturnValue(mockCloudAccountRoute);
      spies.push(
        jest
          .spyOn(mockCloudAccountRoute, 'admissionIdentity')
          .mockImplementation(() =>
            Promise.resolve(mainAccountId ?? undefined),
          ),
      );
      if (path === 'platform latched') {
        jest
          .mocked(electronDaemonHealth.getElectronDaemonHealth)
          .mockReturnValue({
            setConsumerEnabled: (): void => undefined,
            isLatched: (): boolean => true,
            noteFallback: (): void => undefined,
          } as unknown as ReturnType<
            typeof electronDaemonHealth.getElectronDaemonHealth
          >);
      }
      if (path === 'host unreachable') {
        jest
          .mocked(electronDaemonAccess.getElectronDaemonFilesContext)
          .mockImplementation(() => {
            onPathAwait();
            return Promise.reject(new Error('daemon host unavailable'));
          });
      }
      if (path === 'no account to bind') mainAccountId = null;
      const read = path === 'read unreachable after send';
      return {
        run: (inProcess) =>
          read
            ? daemonPluginSharedList({}, inProcess)
            : daemonPluginSharedDelete({ remoteId: 'p1' }, inProcess, () =>
                Promise.resolve(),
              ),
      };
    }

    beforeEach(() => {
      spies.push(
        jest
          .spyOn(cloudAccountStore, 'getCanopyCloudCredentials')
          .mockImplementation(() =>
            Promise.resolve({
              baseUrl: 'https://cloud.test',
              apiKey: `key-${mainAccountId ?? 'none'}`,
              capabilities: [],
              memorySearchOrganizationExternalIds: [],
              ...(mainAccountId
                ? {
                    account: {
                      id: mainAccountId,
                    } as unknown as NonNullable<
                      Awaited<
                        ReturnType<
                          typeof cloudAccountStore.getCanopyCloudCredentials
                        >
                      >['account']
                    >,
                  }
                : {}),
            }),
          ),
      );
    });

    const allPaths: readonly FallbackPath[] = [
      'platform latched',
      'host unreachable',
      'operation not advertised',
      'no account to bind',
      'pre-effect decline after send',
      'read unreachable after send',
    ];

    it.each(allPaths)(
      '%s: runs in process and resolves the initiating account when nothing changed',
      async (path) => {
        const route = arrange(path, () => undefined);
        const inProcess = jest.fn(async () => {
          const credentials = await resolveCanopyCloudCredentialContext();
          return credentials.account?.id ?? 'signed-out';
        });
        await expect(route.run(inProcess)).resolves.toEqual({
          routed: false,
          result: path === 'no account to bind' ? 'signed-out' : 'account-a',
        });
        expect(inProcess).toHaveBeenCalledTimes(1);
      },
    );

    it.each(
      allPaths.filter(
        (path) => path !== 'platform latched' && path !== 'no account to bind',
      ),
    )(
      '%s: refuses before the fallback runs when the account switched on the way',
      async (path) => {
        const route = arrange(path, () => {
          mainAccountId = 'account-b';
        });
        const inProcess = jest.fn(() => Promise.resolve('in-process'));
        await expect(route.run(inProcess)).rejects.toMatchObject({
          name: 'CanopyOperationError',
          payload: refusal,
        });
        expect(inProcess).not.toHaveBeenCalled();
      },
    );

    it.each(allPaths)(
      '%s: refuses the fallback credential when the account switches while it runs',
      async (path) => {
        const route = arrange(path, () => undefined);
        const resolved = jest.fn();
        const inProcess = jest.fn(async () => {
          mainAccountId = 'account-b';
          const credentials = await resolveCanopyCloudCredentialContext();
          resolved(credentials.apiKey);
          return 'in-process';
        });
        await expect(route.run(inProcess)).rejects.toMatchObject({
          name: 'CanopyOperationError',
          payload: refusal,
        });
        expect(inProcess).toHaveBeenCalledTimes(1);
        expect(resolved).not.toHaveBeenCalled();
      },
    );

    /**
     * No snapshot at the start: the initiating account is the one
     * authenticated account read the route makes up front, never the first
     * credential the fallback happens to resolve (CAN-9911).
     */
    const noSnapshotPaths = allPaths.filter(
      (path) => path !== 'no account to bind',
    );

    it.each(noSnapshotPaths)(
      '%s with no snapshot at the start: runs in process on the account read up front',
      async (path) => {
        const route = arrange(path, () => undefined);
        mainAccountId = undefined;
        const read = stubAccountRead(() => accountEntry('account-a'));
        const inProcess = jest.fn(async () => {
          mainAccountId = 'account-a';
          const credentials = await resolveCanopyCloudCredentialContext();
          return credentials.account?.id;
        });
        await expect(route.run(inProcess)).resolves.toEqual({
          routed: false,
          result: 'account-a',
        });
        expect(read).toHaveBeenCalledTimes(1);
      },
    );

    it.each(noSnapshotPaths.filter((path) => path !== 'platform latched'))(
      '%s with no snapshot at the start: refuses before the fallback when another account settles on the way',
      async (path) => {
        const route = arrange(path, () => {
          mainAccountId = 'account-b';
        });
        mainAccountId = undefined;
        stubAccountRead(() => accountEntry('account-a'));
        const inProcess = jest.fn(() => Promise.resolve('in-process'));
        await expect(route.run(inProcess)).rejects.toMatchObject({
          name: 'CanopyOperationError',
          payload: refusal,
        });
        expect(inProcess).not.toHaveBeenCalled();
      },
    );

    it.each(noSnapshotPaths)(
      "%s with no snapshot at the start: refuses another account's credential while the fallback runs",
      async (path) => {
        const route = arrange(path, () => undefined);
        mainAccountId = undefined;
        stubAccountRead(() => accountEntry('account-a'));
        const resolved = jest.fn();
        const inProcess = jest.fn(async () => {
          mainAccountId = 'account-b';
          const credentials = await resolveCanopyCloudCredentialContext();
          resolved(credentials.apiKey);
          return 'in-process';
        });
        await expect(route.run(inProcess)).rejects.toMatchObject({
          name: 'CanopyOperationError',
          payload: refusal,
        });
        expect(resolved).not.toHaveBeenCalled();
      },
    );

    it('an unreadable or empty account store at the start binds the fallback to signed out, so a later credential is refused', async () => {
      const route = arrange('host unreachable', () => undefined);
      mainAccountId = undefined;
      stubAccountRead(() => null);
      const resolved = jest.fn();
      const inProcess = jest.fn(async () => {
        mainAccountId = 'account-b';
        const credentials = await resolveCanopyCloudCredentialContext();
        resolved(credentials.apiKey);
        return 'in-process';
      });
      await expect(route.run(inProcess)).rejects.toMatchObject({
        name: 'CanopyOperationError',
        payload: refusal,
      });
      expect(resolved).not.toHaveBeenCalled();
    });
  });
});

describe('integration credential daemon seam route (CAN-9913 PR 7.9j)', () => {
  const LOOPBACK_AUTH = {
    secret: 'integration-credential-seam-test',
    dataRootHash: '0'.repeat(64),
  };
  const AUTHORITY_ID = 'local-desktop-authority';
  const CALLER: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:test-caller',
    authorityId: AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: [CORE_INTEGRATION_GRANTS.write],
  };

  function toByteStream(wire: Duplex): PlatformByteStream {
    const closed = new AbortController();
    wire.once('close', () => closed.abort());
    const chunks = wire[Symbol.asyncIterator]();
    return {
      signal: closed.signal,
      read: async (): Promise<Uint8Array | null> => {
        const next = await chunks.next();
        if (next.done) return null;
        const value: unknown = next.value;
        if (!(value instanceof Uint8Array)) throw new Error('Expected bytes');
        return value;
      },
      write: (bytes) =>
        new Promise<void>((resolve, reject) =>
          wire.write(bytes, (error) => (error ? reject(error) : resolve())),
        ),
      close: (): Promise<void> => {
        wire.destroy();
        return Promise.resolve();
      },
    };
  }

  function createDesktopCredentialDispatcher(): CanopyDispatcher<
    Record<never, never>,
    typeof CORE_INTEGRATION_CREDENTIAL_INSTRUCTIONS,
    Record<never, never>
  > {
    const adapter = createCoreIntegrationAdapter();
    return createCanopyDispatcher({
      profile: 'core+worker',
      definitions: {
        queries: {},
        instructions: CORE_INTEGRATION_CREDENTIAL_INSTRUCTIONS,
        streams: {},
      },
      handlers: {
        queries: {},
        instructions: {
          'core.integration.credential.set':
            adapter.instructions['core.integration.credential.set'],
          'core.integration.credential.clear':
            adapter.instructions['core.integration.credential.clear'],
        },
        streams: {},
      },
    });
  }

  async function startCredentialLoopback(handlers: {
    set?: (
      params: CoreIntegrationCredentialSetParams,
      context: CanopyHandlerContext,
    ) => Promise<CoreIntegrationCredentialResult>;
    clear?: (
      params: CoreIntegrationCredentialClearParams,
      context: CanopyHandlerContext,
    ) => Promise<CoreIntegrationCredentialResult>;
  }): Promise<{
    client: Awaited<
      ReturnType<
        typeof createCanopyClient<
          Record<never, never>,
          typeof CORE_INTEGRATION_CREDENTIAL_INSTRUCTIONS
        >
      >
    >;
    dropServerConnection(): void;
    close(): Promise<void>;
  }> {
    const runtime = createRuntimeProfileGraph({
      profile: 'core',
      identity: {
        runtimeId: 'integration-credential-test',
        hostId: 'local',
        authorityId: AUTHORITY_ID,
      },
      modules: [
        defineRuntimeModule({
          name: 'core.integration.credentials',
          plane: 'core',
          services: [],
          definitions: {
            queries: {},
            instructions: CORE_INTEGRATION_CREDENTIAL_INSTRUCTIONS,
            streams: {},
          },
          handlers: {
            queries: {},
            streams: {},
            instructions: {
              'core.integration.credential.set': (params, context) =>
                handlers.set
                  ? handlers.set(params, context)
                  : Promise.resolve({
                      credentialKind: params.credentialKind,
                      configured: true,
                    }),
              'core.integration.credential.clear': (params, context) =>
                handlers.clear
                  ? handlers.clear(params, context)
                  : Promise.resolve({
                      credentialKind: params.credentialKind,
                      configured: false,
                    }),
            },
          },
        }),
      ],
      principalFor: () => 'interface',
      phaseDeadlineMs: 5_000,
    });
    await runtime.start();
    const [clientWire, serverWire] = duplexPair();
    const session = serveCanopyControlStream({
      stream: toByteStream(serverWire),
      auth: LOOPBACK_AUTH,
      dispatcher: runtime.dispatcher,
      operations: runtime.operations,
      caller: {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:integration-credential',
        authorityId: AUTHORITY_ID,
        interfaceKind: 'desktop',
        grants: ['core.runtime.read', CORE_INTEGRATION_GRANTS.write],
      },
      obligations: { hold: () => (): void => undefined },
      buildVersion: 'test',
    });
    const connection = await createCanopyFramedConnection(clientWire, {
      role: 'client',
      auth: LOOPBACK_AUTH,
    });
    const client = await createCanopyClient({
      connection,
      clientName: 'integration-credential-test',
      clientVersion: '1',
      definitions: {
        queries: {},
        instructions: CORE_INTEGRATION_CREDENTIAL_INSTRUCTIONS,
        streams: {},
      },
    });
    return {
      client,
      dropServerConnection(): void {
        serverWire.destroy();
      },
      async close(): Promise<void> {
        await client.close();
        await session.close();
        await runtime.shutdown('test');
      },
    };
  }

  const spies: jest.SpyInstance[] = [];

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  async function captureRejection(
    run: () => Promise<unknown>,
  ): Promise<unknown> {
    try {
      await run();
    } catch (error) {
      return error;
    }
    throw new Error('Expected promise to reject');
  }

  it('forwards credential.clear without idempotencyKey and credential.set with idempotencyKey through the real dispatcher, client envelope, and daemon dispatcher', async () => {
    const receivedClearMeta: Array<Record<string, unknown>> = [];
    const receivedSetMeta: Array<Record<string, unknown>> = [];
    const loopback = await startCredentialLoopback({
      set: (params, context) => {
        receivedSetMeta.push({ ...context.metadata });
        return Promise.resolve({
          credentialKind: params.credentialKind,
          configured: true,
        });
      },
      clear: (params, context) => {
        receivedClearMeta.push({ ...context.metadata });
        return Promise.resolve({
          credentialKind: params.credentialKind,
          configured: false,
        });
      },
    });
    const desktopDispatcher = createDesktopCredentialDispatcher();
    const sessionController = new AbortController();
    spies.push(
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: AUTHORITY_ID,
          canonicalDataRoot: '/data',
        }),
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({
          get: jest.fn(() =>
            Promise.resolve({
              client: loopback.client,
              signal: sessionController.signal,
            }),
          ),
        } as unknown as ReturnType<
          typeof electronDaemonAccess.getElectronDaemonConnections
        >),
    );

    try {
      const clearResult = await desktopDispatcher.instruction(
        'core.integration.credential.clear',
        { credentialKind: 'github.pat' },
        { caller: CALLER },
      );
      expect(clearResult).toEqual({
        credentialKind: 'github.pat',
        configured: false,
      });
      expect(receivedClearMeta).toHaveLength(1);
      expect(receivedClearMeta[0]).not.toHaveProperty('idempotencyKey');

      const setResult = await desktopDispatcher.instruction(
        'core.integration.credential.set',
        {
          credentialKind: 'github.pat',
          secret: 'ghp_test_secret_value_not_logged',
        },
        {
          caller: CALLER,
          metadata: { idempotencyKey: 'cred-set-key-1' },
        },
      );
      expect(setResult).toEqual({
        credentialKind: 'github.pat',
        configured: true,
      });
      expect(receivedSetMeta).toEqual([{ idempotencyKey: 'cred-set-key-1' }]);
    } finally {
      await desktopDispatcher.shutdown();
      await loopback.close();
    }
  });

  it('normalizes mid-flight connection loss into typed retryable CanopyOperationError while preserving connection_lost reachability', async () => {
    const testSecret = 'ghp_midflight_disconnect_secret_value';
    let releaseSetHandler: () => void = () => undefined;
    let markSetStarted: () => void = () => undefined;
    const setStarted = new Promise<void>((resolve) => {
      markSetStarted = resolve;
    });
    const setLoopback = await startCredentialLoopback({
      set: async (params) => {
        markSetStarted();
        await new Promise<void>((resolve) => {
          releaseSetHandler = resolve;
        });
        return { credentialKind: params.credentialKind, configured: true };
      },
    });

    let releaseClearHandler: () => void = () => undefined;
    let markClearStarted: () => void = () => undefined;
    const clearStarted = new Promise<void>((resolve) => {
      markClearStarted = resolve;
    });
    const clearLoopback = await startCredentialLoopback({
      clear: async (params) => {
        markClearStarted();
        await new Promise<void>((resolve) => {
          releaseClearHandler = resolve;
        });
        return { credentialKind: params.credentialKind, configured: false };
      },
    });

    const desktopDispatcher = createDesktopCredentialDispatcher();
    const sessionController = new AbortController();
    const getMock = jest
      .fn()
      .mockResolvedValueOnce({
        client: setLoopback.client,
        signal: sessionController.signal,
      })
      .mockResolvedValueOnce({
        client: clearLoopback.client,
        signal: sessionController.signal,
      });
    spies.push(
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: AUTHORITY_ID,
          canonicalDataRoot: '/data',
        }),
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({
          get: getMock,
        } as unknown as ReturnType<
          typeof electronDaemonAccess.getElectronDaemonConnections
        >),
    );

    try {
      const pendingSet = captureRejection(() =>
        desktopDispatcher.instruction(
          'core.integration.credential.set',
          { credentialKind: 'github.pat', secret: testSecret },
          {
            caller: CALLER,
            metadata: { idempotencyKey: 'cred-set-disconnect-1' },
          },
        ),
      );
      await setStarted;
      setLoopback.dropServerConnection();
      const setError = await pendingSet;
      expect(setError).toBeInstanceOf(CanopyOperationError);
      expect((setError as CanopyOperationError).payload).toMatchObject({
        kind: 'unavailable',
        retry: { kind: 'same_idempotency_key' },
      });
      expect(daemonUnreachableReason(setError)).toBe('connection_lost');
      expect(
        JSON.stringify((setError as CanopyOperationError).payload),
      ).not.toContain(testSecret);

      const pendingClear = captureRejection(() =>
        desktopDispatcher.instruction(
          'core.integration.credential.clear',
          { credentialKind: 'github.pat' },
          { caller: CALLER },
        ),
      );
      await clearStarted;
      clearLoopback.dropServerConnection();
      const clearError = await pendingClear;
      expect(clearError).toBeInstanceOf(CanopyOperationError);
      expect((clearError as CanopyOperationError).payload).toMatchObject({
        kind: 'unavailable',
        retry: { kind: 'same_request' },
      });
      expect(daemonUnreachableReason(clearError)).toBe('connection_lost');
    } finally {
      releaseSetHandler();
      releaseClearHandler();
      await desktopDispatcher.shutdown();
      await setLoopback.close();
      await clearLoopback.close();
    }
  });

  it('normalizes session-acquisition failures (connection get and files context) into typed retryable CanopyOperationError with reachability preserved', async () => {
    const desktopDispatcher = createDesktopCredentialDispatcher();
    const connectFailure = new CanopyClientError({
      kind: 'unavailable',
      message: 'No core accepted the connection.',
      retry: { kind: 'same_request' },
    });
    markUnreachable(connectFailure, 'start_failed');
    const getMock = jest.fn(() => Promise.reject(connectFailure));
    const filesCtxSpy = jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
      .mockResolvedValue({
        authorityId: AUTHORITY_ID,
        canonicalDataRoot: '/data',
      });
    spies.push(
      filesCtxSpy,
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({
          get: getMock,
        } as unknown as ReturnType<
          typeof electronDaemonAccess.getElectronDaemonConnections
        >),
    );

    try {
      const setConnectErr = await captureRejection(() =>
        desktopDispatcher.instruction(
          'core.integration.credential.set',
          { credentialKind: 'github.pat', secret: 'ghp_connect_fail_secret' },
          {
            caller: CALLER,
            metadata: { idempotencyKey: 'cred-set-connect-fail-1' },
          },
        ),
      );
      expect(setConnectErr).toBeInstanceOf(CanopyOperationError);
      expect((setConnectErr as CanopyOperationError).payload).toMatchObject({
        kind: 'unavailable',
        message: 'No core accepted the connection.',
        retry: { kind: 'same_idempotency_key' },
      });
      expect(daemonUnreachableReason(setConnectErr)).toBe('start_failed');

      const clearConnectErr = await captureRejection(() =>
        desktopDispatcher.instruction(
          'core.integration.credential.clear',
          { credentialKind: 'github.pat' },
          { caller: CALLER },
        ),
      );
      expect(clearConnectErr).toBeInstanceOf(CanopyOperationError);
      expect((clearConnectErr as CanopyOperationError).payload).toMatchObject({
        kind: 'unavailable',
        message: 'No core accepted the connection.',
        retry: { kind: 'same_request' },
      });
      expect(daemonUnreachableReason(clearConnectErr)).toBe('start_failed');

      filesCtxSpy.mockRejectedValue(new Error('daemon host unavailable'));
      const setHostErr = await captureRejection(() =>
        desktopDispatcher.instruction(
          'core.integration.credential.set',
          { credentialKind: 'github.pat', secret: 'ghp_host_fail_secret' },
          {
            caller: CALLER,
            metadata: { idempotencyKey: 'cred-set-host-fail-1' },
          },
        ),
      );
      expect(setHostErr).toBeInstanceOf(CanopyOperationError);
      expect((setHostErr as CanopyOperationError).payload).toMatchObject({
        kind: 'unavailable',
        retry: { kind: 'same_idempotency_key' },
      });
      expect(daemonUnreachableReason(setHostErr)).toBe('host_unavailable');

      const clearHostErr = await captureRejection(() =>
        desktopDispatcher.instruction(
          'core.integration.credential.clear',
          { credentialKind: 'github.pat' },
          { caller: CALLER },
        ),
      );
      expect(clearHostErr).toBeInstanceOf(CanopyOperationError);
      expect((clearHostErr as CanopyOperationError).payload).toMatchObject({
        kind: 'unavailable',
        retry: { kind: 'same_request' },
      });
      expect(daemonUnreachableReason(clearHostErr)).toBe('host_unavailable');
    } finally {
      await desktopDispatcher.shutdown();
    }
  });
});

it('routes shared workflows on Windows under the verified generation and never replays a lost write', async () => {
  const schemaRevisions = new Map<string, number>();
  const account = { account: { id: 'account-1' }, apiKey: 'test-workflow-key' };
  const direct = jest.fn();
  const send = jest.fn((op: string, params: unknown) => {
    // The daemon gets a generation binding, never the credential.
    expect(JSON.stringify(params)).not.toContain(account.apiKey);
    return Promise.resolve(
      op.endsWith('publishToPublic')
        ? { publicShare: { externalId: 'link' } }
        : op.endsWith('.list')
          ? { status: 'fresh', data: [], nextCursor: null, etag: null }
          : {},
    );
  });
  let generation = 9;
  let expired = false;
  let unavailable = false;
  let dropCustody = false;
  const modules = {
    '@canopy/core-runtime/node/cloud-account/activation': {
      CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED: true,
    },
    '../../lib/paths': {
      getDataDir: jest.fn().mockReturnValue('/data'),
      isSameDataRoot: jest.fn().mockResolvedValue(true),
    },
    '../../canopy-cloud/config': {
      ...jest.requireActual<object>('../../canopy-cloud/config'),
      getCanopyCloudBaseUrl: jest.fn().mockReturnValue('https://cloud.example'),
    },
    '../../lib/canopy-cloud-account-store': {
      readCanopyCloudAccountWithStatus: jest.fn().mockResolvedValue({
        status: 'ok',
        entry: account,
      }),
      peekCanopyCloudAccount: jest.fn().mockReturnValue(account),
    },
    '../../pipelines/daemon-definition-owner-requests': {
      registerDaemonDefinitionOwnerRequests: jest.fn(),
    },
    '../../pipelines/daemon-pipeline-owner': {
      ensureDaemonPipelineOwnerSettlement: jest
        .fn()
        .mockResolvedValue(undefined),
    },
    '../../pipelines/resource-lanes': {
      pipelineResourceContextEnabled: jest.fn().mockReturnValue(false),
    },
    '../../canopy-cloud/client': {
      ...jest.requireActual<object>('../../canopy-cloud/client'),
      requestCanopyCloudJson: direct,
      requestCanopyCloudNoContent: direct,
    },
    '../../pipeline-editor/workflow-chat-registry': {
      retireDeletedWorkflowChatScopesInBackground: jest.fn(),
    },
  };
  try {
    await jest.isolateModulesAsync(async () => {
      for (const [path, mock] of Object.entries(modules))
        jest.doMock(path, () => mock);
      const platform = await import('@canopy/core-platform');
      jest
        .mocked(platform.hostPlatformOperatingSystem)
        .mockReturnValue('win32');
      jest.doMock('../electron-daemon-access', () => ({
        getElectronDaemonFilesContext: jest.fn().mockResolvedValue({
          canonicalDataRoot: '/data',
          authorityId: 'local',
        }),
        getElectronDaemonConnections: jest.fn().mockReturnValue({
          get: jest.fn().mockResolvedValue({
            signal: new AbortController().signal,
            client: {
              instruction: send,
              manifest: { schemaRevisions },
              query: jest.fn(
                async (op: string, params: { endpointAuthority?: string }) => {
                  if (
                    dropCustody &&
                    op === 'core.integration.cloudAccount.custody.get'
                  ) {
                    dropCustody = false;
                    throw new Error('Connection closed.');
                  }
                  return op === 'core.integration.cloudAccount.custody.get'
                    ? {
                        credentialGeneration: generation,
                        state: unavailable ? 'unavailable' : 'active',
                        sessionExpired: expired,
                        credentialDigest: credentialDigest(account.apiKey),
                        endpointAuthority: params.endpointAuthority,
                      }
                    : send(op, params);
                },
              ),
            },
          }),
        }),
      }));
      const client = await import('../../pipelines/canopy-server-client');
      await client.listSharedPipelines({});
      await client.getSharedPipeline('w');
      await client.createSharedPipeline({ rawPipeline: 'name: Workflow' });
      await client.updateSharedPipeline('w', 'name: New');
      await client.publishPipelinePublicShare('w');
      await client.revokePipelinePublicShare('w');
      await client.deleteSharedPipeline('w');
      expect(send.mock.calls.map(([op]) => op)).toEqual(
        [
          'list',
          'get',
          'create',
          'update',
          'publishToPublic',
          'revokePublic',
          'delete',
        ].map((name) => 'core.pipeline.shared.' + name),
      );
      for (const [, params] of send.mock.calls) {
        expect(params).toMatchObject({
          credentialGeneration: 9,
          _meta: { expectedCloudAccountId: 'account-1' },
        });
        expect(JSON.stringify(params)).not.toContain(account.apiKey);
      }
      generation = 10;
      send.mockRejectedValueOnce(new Error('closed'));
      const { trackCloudWrites } =
        await import('../../canopy-cloud/cloud-write-tracking');
      const tracked = trackCloudWrites(() => client.deleteSharedPipeline('w'));
      await expect(tracked.result).rejects.toMatchObject({
        code: 'network-error',
      });
      expect(tracked.writeSent()).toBe(true);
      expect(send.mock.calls.at(-1)?.[1]).toMatchObject({
        credentialGeneration: 10,
      });
      unavailable = true;
      await expect(client.getSharedPipeline('w')).rejects.toMatchObject({
        code: 'network-error',
        failedRead: true,
      });
      unavailable = false;
      const oversized = trackCloudWrites(() =>
        client.createSharedPipeline({
          rawPipeline: 'x'.repeat(10 * 1024 * 1024 + 1),
        }),
      );
      await expect(oversized.result).rejects.toMatchObject({
        kind: 'unavailable',
      });
      await expect(oversized.result).rejects.toThrow('10MB');
      expect(oversized.writeSent()).toBe(false);
      expired = true;
      // Provisioning leaves the admission identity unset for an expired
      // credential; custody still reports the expiry, not an outage.
      const provisioning =
        await import('../../canopy-cloud/daemon-account-provisioning');
      jest
        .mocked(provisioning.daemonCloudAccountAdmissionIdentity)
        .mockResolvedValueOnce(undefined);
      const refused = trackCloudWrites(() =>
        client.publishPipelinePublicShare('w'),
      );
      // An expired session reads as the direct client's validated 401, never
      // as access removed (which would turn off background schedules).
      await expect(refused.result).rejects.toMatchObject({
        code: 'http-error',
        status: 401,
        isValidatedServerError: true,
      });
      expect(refused.writeSent()).toBe(false);
      expect(send).toHaveBeenCalledTimes(8);
      // Locked or unreadable daemon storage is an outage, even with an
      // expired session recorded: never access-removed.
      unavailable = true;
      await expect(client.getSharedPipeline('w')).rejects.toMatchObject({
        code: 'network-error',
      });
      unavailable = false;
      expired = false;
      const { CanopyClientError: DaemonError } =
        await import('@canopy/core-client');
      // A definition the transport refuses for size before sending reports
      // the hosted limit; any other refusal before dispatch is not a size
      // problem. Neither sent a write.
      send.mockRejectedValueOnce(
        new DaemonError({
          kind: 'resource_exhausted',
          message: 'Message of 40000000 bytes exceeds the 8388608-byte cap.',
          retry: { kind: 'never' },
        }),
      );
      const refusedBeforeSend = trackCloudWrites(() =>
        client.updateSharedPipeline('w', 'name: Big'),
      );
      await expect(refusedBeforeSend.result).rejects.toMatchObject({
        kind: 'unavailable',
      });
      await expect(refusedBeforeSend.result).rejects.toThrow('10MB');
      expect(refusedBeforeSend.writeSent()).toBe(false);
      send.mockRejectedValueOnce(
        new DaemonError({
          kind: 'invalid_argument',
          message: 'Invalid operation parameters.',
          retry: { kind: 'never' },
        }),
      );
      const invalid = trackCloudWrites(() =>
        client.updateSharedPipeline('w', 'name: Small'),
      );
      await expect(invalid.result).rejects.toMatchObject({
        code: 'unsupported-capability',
      });
      expect(invalid.writeSent()).toBe(false);
      // The daemon's account lagging the desktop's is transient; only a
      // desktop sign-in change removes access.
      send.mockRejectedValueOnce(
        new DaemonError({
          kind: 'failed_precondition',
          code: 'core.pipeline.shared.accountMismatch',
          message: 'The signed-in account changed.',
          retry: { kind: 'never' },
        }),
      );
      await expect(client.getSharedPipeline('w')).rejects.toMatchObject({
        code: 'network-error',
      });
      // A same-account credential renewal during the call is a lag, never
      // access removed.
      const store = await import('../../lib/canopy-cloud-account-store');
      const entry: cloudAccountStore.CanopyCloudAccountEntry = {
        apiKey: account.apiKey,
        authMode: 'api_key',
        credentialSource: 'manual',
        capabilities: [],
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        account: {
          id: account.account.id,
          name: 'Workflow account',
          email: 'workflow@example.test',
          role: 'DEVELOPER',
        },
      };
      jest.mocked(store.peekCanopyCloudAccount).mockReturnValueOnce(entry);
      jest
        .mocked(store.peekCanopyCloudAccount)
        .mockReturnValueOnce({ ...entry, apiKey: 'renewed-workflow-key' });
      send.mockRejectedValueOnce(
        new DaemonError({
          kind: 'failed_precondition',
          code: 'core.pipeline.shared.accountMismatch',
          message: 'The signed-in account changed.',
          retry: { kind: 'never' },
          details: { authorizationRefusal: 'stale-lease' },
        }),
      );
      await expect(client.getSharedPipeline('w')).rejects.toMatchObject({
        code: 'network-error',
      });
      // A read the daemon hop dropped is retried; a write never is.
      const dropped = (): Error =>
        new DaemonError({
          kind: 'unavailable',
          message: 'Connection closed.',
          retry: { kind: 'never' },
        });
      const before = send.mock.calls.length;
      send.mockRejectedValueOnce(dropped());
      await client.getSharedPipeline('w');
      expect(send.mock.calls.length - before).toBe(2);
      send.mockRejectedValueOnce(dropped());
      await expect(client.revokePipelinePublicShare('w')).rejects.toMatchObject(
        { code: 'network-error' },
      );
      expect(send.mock.calls.length - before).toBe(3);
      // A custody read the hop dropped is retried for a read too.
      dropCustody = true;
      await client.getSharedPipeline('w');
      expect(send.mock.calls.length - before).toBe(4);
      // A lease fenced after dispatch answers a bare refusal: the write's
      // outcome is unknown, so it counts as sent.
      send.mockRejectedValueOnce(
        new DaemonError({
          kind: 'not_found',
          message: 'The client lease expired.',
          retry: { kind: 'never' },
        }),
      );
      const fenced = trackCloudWrites(() =>
        client.publishPipelinePublicShare('w'),
      );
      await expect(fenced.result).rejects.toMatchObject({
        code: 'network-error',
      });
      expect(fenced.writeSent()).toBe(true);
      const link = { definitionId: 'user-id' };
      const previous = send.mock.calls.length;
      await expect(
        client.createSharedPipeline({ rawPipeline: 'name: Workflow', link }),
      ).rejects.toMatchObject({ code: 'unsupported-capability' });
      await expect(
        client.deleteSharedPipeline('w', { clearLinks: true }),
      ).rejects.toMatchObject({ code: 'unsupported-capability' });
      expect(send.mock.calls).toHaveLength(previous);
      schemaRevisions.set('core.pipeline.shared.create', 2);
      schemaRevisions.set('core.pipeline.shared.delete', 2);
      await client.createSharedPipeline({
        rawPipeline: 'name: Workflow',
        link,
      });
      expect(send.mock.calls.at(-1)?.slice(0, 2)).toEqual([
        'core.pipeline.shared.create',
        expect.objectContaining({ link }),
      ]);
      await client.deleteSharedPipeline('w', { clearLinks: true });
      expect(send.mock.calls.at(-1)?.slice(0, 2)).toEqual([
        'core.pipeline.shared.delete',
        expect.objectContaining({ remoteId: 'w', clearLinks: 'afterDelete' }),
      ]);
      expect(
        modules['../../pipelines/daemon-pipeline-owner']
          .ensureDaemonPipelineOwnerSettlement,
      ).toHaveBeenCalledTimes(2);
      expect(direct).not.toHaveBeenCalled();
    });
  } finally {
    releaseMocks([...Object.keys(modules), '../electron-daemon-access']);
  }
  // Real read-retry waits (400 ms + 1.5 s) run several times here.
}, 30000);

// A curated catalog row as main validates it (CAN-9910).
const curatedSummary = {
  key: 'nightly-review',
  name: 'Nightly review',
  shortDescription: '',
  icon: 'moon',
  triggerKind: 'cron',
  cronExpression: '0 1 * * *',
  actionType: 'app_advisor_prompt',
  pipelineSource: null,
  referencedCuratedPipelineKey: null,
  pluginCount: 0,
  categories: [],
  popular: false,
  sortOrder: 0,
  revision: 1,
  authorName: null,
  authorUrl: null,
  docsUrl: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

// CAN-9910: parity golden for the shared automation list and public links.
// The direct client is never called for them; the daemon gets the same
// filters the direct client put on the URL, under the verified generation.
it('routes shared automation lists and public links to core-daemon, failing closed', async () => {
  const account = { account: { id: 'account-1' }, apiKey: 'test-auto-key' };
  const hash = 'c'.repeat(64);
  const publicShare = { externalId: 'link', sharePath: '/a/link' };
  const row = { id: 'a1', owner: { type: 'user', id: 'u', name: null } };
  const direct = jest.fn().mockResolvedValue({ id: 'a1', owner: row.owner });
  // Shared and curated replies share this fake, so it answers unknown.
  const send = jest.fn((op: string, params: unknown): Promise<unknown> => {
    expect(JSON.stringify(params)).not.toContain(account.apiKey);
    return Promise.resolve(
      op.endsWith('publishToPublic')
        ? { publicShare }
        : op.endsWith('.list')
          ? {
              status: 'fresh',
              automations: [row],
              nextCursor: 'n',
              etag: '"e"',
            }
          : op.endsWith('.get')
            ? row
            : null,
    );
  });
  const curatedCache = join(tmpdir(), `curated-${process.pid}.json`);
  const fixtureCredentials = {
    baseUrl: 'https://cloud.example',
    apiKey: account.apiKey,
  };
  const credentials = jest.fn().mockResolvedValue(fixtureCredentials);
  let contextEnabled = false;
  let signedIn = true;
  // The account main's store holds when the daemon route admits a read.
  let admitted: { account?: { id: string }; apiKey: string } = account;
  // A refusal the daemon answers to the custody read itself.
  let custodyRefusal: Error | undefined;
  // The credential the daemon's custody holds, when it lags the desktop's.
  let custodyKey = account.apiKey;
  // Per-attempt custody answers: a lag, or a hop that drops.
  const custodySteps: Array<'lag' | 'drop'> = [];
  const fetched: unknown[] = [];
  const modules = {
    '@canopy/core-runtime/node/cloud-account/activation': {
      CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED: true,
    },
    '../../lib/paths': {
      getDataDir: jest.fn().mockReturnValue('/data'),
      isSameDataRoot: jest.fn().mockResolvedValue(true),
      getCuratedAutomationsCatalogFilePath: (): string => curatedCache,
    },
    '../../canopy-cloud/config': {
      ...jest.requireActual<object>('../../canopy-cloud/config'),
      getCanopyCloudBaseUrl: jest.fn().mockReturnValue('https://cloud.example'),
    },
    '../../lib/canopy-cloud-account-store': {
      readCanopyCloudAccountWithStatus: jest.fn(() =>
        Promise.resolve({
          status: 'ok',
          entry: signedIn ? admitted : { apiKey: '' },
        }),
      ),
      peekCanopyCloudAccount: jest.fn().mockReturnValue(account),
    },
    '../../lib/resource-context': {
      resourceContextEnabled: jest.fn(() => contextEnabled),
      resourceContextSnapshot: jest.fn().mockResolvedValue('s'),
      assertResourceContextSnapshot: jest.fn().mockResolvedValue(undefined),
      assertResourceContext: jest.fn().mockResolvedValue(undefined),
    },
    // One personal and one organization lane page, each revalidated.
    '../../lib/resource-inventory': {
      createResourceLaneInventory:
        () =>
        async (
          _query: unknown,
          fetch: (
            lane: object,
            cursor: string | undefined,
            etag: string | null,
          ) => Promise<unknown>,
        ): Promise<{ data: unknown[]; nextCursor: null }> => {
          fetched.push(
            await fetch({ kind: 'personal' }, undefined, null),
            await fetch(
              { kind: 'organization', organizationId: 'o1' },
              'c',
              '"e"',
            ),
          );
          return { data: [row], nextCursor: null };
        },
    },
    '../../canopy-cloud/client': {
      ...jest.requireActual<object>('../../canopy-cloud/client'),
      requestCanopyCloudJson: direct,
      requestCanopyCloudJsonConditional: direct,
      requestCanopyCloudNoContent: direct,
      // The curated cache keys pages by this identity: the fixture account,
      // never a real Cloud sign-in.
      resolveCanopyCloudCredentialContext: credentials,
    },
    // Shared-agent checks belong to create/update, not these ops.
    '../../agents/canopy-server-client': {},
    '../../agents/agent-model-store': {},
    '../../lib/resource-share-context': {},
    '../../pipelines/resource-lanes': {},
  };
  try {
    await jest.isolateModulesAsync(async () => {
      for (const [path, mock] of Object.entries(modules))
        jest.doMock(path, () => mock);
      const platform = await import('@canopy/core-platform');
      jest
        .mocked(platform.hostPlatformOperatingSystem)
        .mockReturnValue('win32');
      jest.doMock('../electron-daemon-access', () => ({
        getElectronDaemonFilesContext: jest.fn().mockResolvedValue({
          canonicalDataRoot: '/data',
          authorityId: 'local',
        }),
        getElectronDaemonConnections: jest.fn().mockReturnValue({
          get: jest.fn().mockResolvedValue({
            signal: new AbortController().signal,
            client: {
              instruction: send,
              query: jest.fn(
                async (op: string, params: { endpointAuthority?: string }) => {
                  if (
                    op === 'core.integration.cloudAccount.custody.get' &&
                    custodyRefusal
                  )
                    throw custodyRefusal;
                  const step =
                    op === 'core.integration.cloudAccount.custody.get'
                      ? custodySteps.shift()
                      : undefined;
                  if (step === 'drop')
                    throw new DaemonError({
                      kind: 'unavailable',
                      message: 'dropped',
                      retry: { kind: 'never' },
                    });
                  return op === 'core.integration.cloudAccount.custody.get'
                    ? {
                        credentialGeneration: 4,
                        state: 'active',
                        sessionExpired: false,
                        credentialDigest: credentialDigest(
                          step === 'lag' ? 'rotated-key' : custodyKey,
                        ),
                        endpointAuthority: params.endpointAuthority,
                      }
                    : send(op, params);
                },
              ),
            },
          }),
        }),
      }));
      const client = await import('../../automations/canopy-server-client');
      expect(
        await client.listSharedAutomations({
          limit: 5,
          cursor: 'c0',
          query: 'night',
          createdBy: 'me',
        }),
      ).toEqual({ automations: [row], nextCursor: 'n' });
      expect(await client.publishAutomationPublicShare('a1', hash)).toEqual(
        publicShare,
      );
      await client.revokeAutomationPublicShare('a1');
      const binding = {
        credentialGeneration: 4,
        _meta: { expectedCloudAccountId: 'account-1' },
      };
      expect(send.mock.calls.map(([op, params]) => [op, params])).toEqual([
        [
          'core.automation.shared.list',
          { limit: 5, cursor: 'c0', q: 'night', createdBy: 'me', ...binding },
        ],
        [
          'core.automation.shared.publishToPublic',
          { remoteId: 'a1', expectedContentHash: hash, ...binding },
        ],
        ['core.automation.shared.revokePublic', { remoteId: 'a1', ...binding }],
      ]);
      // Organization lanes: each page revalidates on the daemon.
      contextEnabled = true;
      send.mockClear();
      await client.listSharedAutomations({ limit: 5, createdBy: 'anyone' });
      expect(send.mock.calls.map(([, params]) => params)).toEqual([
        { limit: 5, createdBy: 'anyone', shareScope: 'private', ...binding },
        {
          limit: 5,
          createdBy: 'anyone',
          cursor: 'c',
          shareScope: 'organization',
          organizationId: 'o1',
          ifNoneMatch: '"e"',
          ...binding,
        },
      ]);
      expect(fetched).toEqual([
        {
          status: 'fresh',
          body: { data: [row], nextCursor: 'n' },
          etag: '"e"',
        },
        {
          status: 'fresh',
          body: { data: [row], nextCursor: 'n' },
          etag: '"e"',
        },
      ]);
      // Main authorizes the owner read through the daemon before publishing.
      send.mockClear();
      await client.publishAutomationPublicShare('a1');
      expect(direct).not.toHaveBeenCalled();
      expect(send.mock.calls.map(([op, params]) => [op, params])).toEqual([
        ['core.automation.shared.get', { remoteId: 'a1', ...binding }],
        [
          'core.automation.shared.publishToPublic',
          { remoteId: 'a1', ...binding },
        ],
      ]);
      contextEnabled = false;
      // Signed out: the direct client's missing key, never a removed
      // workflow (which would turn off background schedules).
      signedIn = false;
      await expect(
        client.revokeAutomationPublicShare('a1'),
      ).rejects.toMatchObject({ code: 'missing-api-key' });
      await expect(client.listSharedAutomations({})).rejects.toMatchObject({
        code: 'missing-api-key',
      });
      signedIn = true;
      // A write the daemon may have sent is never replayed in process.
      const { CanopyClientError: DaemonError } =
        await import('@canopy/core-client');
      send.mockClear();
      send.mockRejectedValueOnce(
        new DaemonError({
          kind: 'unavailable',
          message: 'Connection closed.',
          retry: { kind: 'never' },
        }),
      );
      const { trackCloudWrites } =
        await import('../../canopy-cloud/cloud-write-tracking');
      const lost = trackCloudWrites(() =>
        client.publishAutomationPublicShare('a1'),
      );
      await expect(lost.result).rejects.toMatchObject({
        code: 'network-error',
      });
      expect(lost.writeSent()).toBe(true);
      expect(send).toHaveBeenCalledTimes(1);
      expect(direct).not.toHaveBeenCalled();
      // CAN-9910: the curated catalog page and entry the
      // IPC_CHANNELS.automationsCuratedList (automations:curated:list) and
      // IPC_CHANNELS.automationsCuratedGet (automations:curated:get) handlers
      // return, each through the function called below under
      // curatedCatalogContext(), come from the daemon in main's query order;
      // main still verifies the entry's content, serves its cached page on
      // an outage and never for an invalid page.
      const doc = {
        version: 1,
        name: 'Nightly',
        description: '',
        trigger: { kind: 'cron', expression: '0 1 * * *', timezone: 'local' },
        action: { type: 'app_advisor_prompt', prompt: 'Review', plugins: [] },
        hasRunCondition: false,
      } satisfies SharedAutomationDocument;
      const json = JSON.stringify(doc);
      const curated = {
        ...curatedSummary,
        contentHash: createHash('sha256').update(json).digest('hex'),
        contentSizeBytes: Buffer.byteLength(json),
      };
      const catalog =
        await import('../../automations/curated-automation-catalog');
      // The daemon checks the catalog capability: the handlers' context is
      // the stored account, with no capability read from Cloud in main.
      credentials.mockClear();
      await expect(catalog.curatedCatalogContext()).resolves.toBe(
        fixtureCredentials,
      );
      expect(credentials.mock.calls).toEqual([
        [{ preserveAccountReadErrors: true }],
      ]);
      expect(direct).not.toHaveBeenCalled();
      send.mockClear();
      send
        .mockResolvedValueOnce({
          version: 1,
          data: [curated],
          nextCursor: null,
        })
        .mockResolvedValueOnce({ ...curated, automation: doc });
      const query = { q: 'night', actionType: 'app_advisor_prompt' } as const;
      expect(await catalog.listCuratedAutomations(query)).toEqual({
        version: 1,
        data: [curated],
        nextCursor: null,
        stale: false,
      });
      expect(await catalog.getCuratedAutomation(curated.key)).toEqual({
        ...curated,
        automation: doc,
      });
      expect(send.mock.calls.map(([op, params]) => [op, params])).toEqual([
        ['core.automation.curated.list', { limit: 25, ...query, ...binding }],
        ['core.automation.curated.get', { key: curated.key, ...binding }],
      ]);
      // A fresh cached page answers only while the stored account lists the
      // catalog capability; without it the daemon checks it on a new read.
      send.mockClear();
      send.mockResolvedValueOnce({
        version: 1,
        data: [curated],
        nextCursor: null,
      });
      await expect(catalog.listCuratedAutomations(query)).resolves.toEqual(
        expect.objectContaining({ stale: false }),
      );
      expect(send).toHaveBeenCalledTimes(1);
      credentials.mockResolvedValueOnce({
        ...fixtureCredentials,
        capabilities: ['automation-catalog-v1'],
      });
      await expect(catalog.listCuratedAutomations(query)).resolves.toEqual(
        expect.objectContaining({ data: [curated], stale: false }),
      );
      expect(send).toHaveBeenCalledTimes(1);
      // Main still refuses an entry whose content fails its hash, and one
      // that answers for another key.
      send.mockResolvedValueOnce({
        ...curated,
        automation: doc,
        contentHash: 'f'.repeat(64),
      });
      await expect(catalog.getCuratedAutomation(curated.key)).rejects.toThrow(
        'Curated workflow content failed verification',
      );
      send.mockResolvedValueOnce({ ...curated, automation: doc });
      await expect(catalog.getCuratedAutomation('other-key')).rejects.toThrow(
        'Invalid curated workflow content.',
      );
      const refused = (
        kind: CanopyErrorKind,
        details?: { [key: string]: CanopyJsonValue },
      ): Error =>
        new DaemonError({
          kind,
          message: 'refused',
          retry: { kind: 'never' },
          ...(details && { details }),
        });
      const refresh = { ...query, forceRefresh: true };
      // An outage (the daemon unreachable, a 5xx) serves the cached page.
      for (const outage of [
        refused('unavailable'),
        refused('internal', { httpStatus: 503 }),
      ]) {
        send.mockRejectedValue(outage);
        expect(await catalog.listCuratedAutomations(refresh)).toMatchObject({
          data: [curated],
          stale: true,
        });
      }
      // A refusal never does: an older daemon without the operation, a
      // grant refusal, a 4xx, or an invalid page.
      for (const [refusal, message] of [
        [refused('capability_unavailable'), 'Automation request unavailable.'],
        [refused('permission_denied'), 'Automation request unavailable.'],
        [
          refused('internal', { httpStatus: 403 }),
          'The automation service declined the request.',
        ],
        [
          refused('internal', { invalidCloudResult: true }),
          'Invalid curated workflow catalog response.',
        ],
      ] as const) {
        send.mockRejectedValue(refusal);
        await expect(catalog.listCuratedAutomations(refresh)).rejects.toThrow(
          message,
        );
      }
      // A custody read the daemon refuses is a refusal too, never an outage
      // its cached page answers.
      custodyRefusal = refused('permission_denied');
      await expect(catalog.listCuratedAutomations(refresh)).rejects.toThrow(
        'Automation request unavailable.',
      );
      custodyRefusal = undefined;
      // A daemon still on another credential after the retries refuses the
      // read too: its cached page never answers for the lag.
      custodyKey = 'rotated-key';
      await expect(catalog.listCuratedAutomations(refresh)).rejects.toThrow(
        'Automation request unavailable.',
      );
      custodyKey = account.apiKey;
      // A hop dropped on the last attempt keeps the lag seen before it.
      custodySteps.push('lag', 'lag', 'drop');
      await expect(catalog.listCuratedAutomations(refresh)).rejects.toThrow(
        'Automation request unavailable.',
      );
      expect(custodySteps).toEqual([]);
      // The daemon answering that the credential moved under the read (a
      // rotated generation) on the same account retries as a lag and ends as
      // a refusal, never the cached page.
      send.mockRejectedValue(
        new DaemonError({
          kind: 'failed_precondition',
          code: 'core.automation.shared.accountMismatch',
          message: 'The signed-in account changed.',
          retry: { kind: 'never' },
        }),
      );
      await expect(catalog.listCuratedAutomations(refresh)).rejects.toThrow(
        'Automation request unavailable.',
      );
      // An account switch after the read started refuses it before dispatch.
      const other = { account: { id: 'account-2' }, apiKey: 'other-key' };
      send.mockClear();
      admitted = other;
      credentials
        .mockResolvedValueOnce(fixtureCredentials)
        .mockResolvedValue({ ...fixtureCredentials, apiKey: other.apiKey });
      await expect(catalog.listCuratedAutomations(refresh)).rejects.toThrow(
        'Cloud account changed',
      );
      // Switched back before main's last check: still a refusal, never the
      // first account's cached page, and nothing sent under the other one.
      credentials.mockResolvedValue(fixtureCredentials);
      await expect(catalog.listCuratedAutomations(refresh)).rejects.toThrow(
        'Cloud API key is required',
      );
      await expect(catalog.getCuratedAutomation(curated.key)).rejects.toThrow(
        'Cloud API key is required',
      );
      expect(send).not.toHaveBeenCalled();
      admitted = account;
      credentials.mockResolvedValue(fixtureCredentials);
      // CAN-9910: automations:capability-package:readiness routes shared,
      // curated, and unauthenticated public package readiness through
      // core.automation.shared.packageReadiness.get on core-daemon.
      const { sharedAutomationDaemon } =
        await import('../../automations/daemon-shared-route');
      const sampleDigest = `pp:v1:${'A'.repeat(43)}`;
      const sampleReadiness = {
        status: 'ready' as const,
        requirements: [],
        includedResources: [
          {
            id: 'skill-1',
            displayName: 'Deploy helper',
            kind: 'standalone_skill' as const,
            executableFiles: ['bin/run.sh'],
          },
        ],
      };
      send.mockClear();
      send
        .mockResolvedValueOnce(sampleReadiness)
        .mockResolvedValueOnce(sampleReadiness)
        .mockResolvedValueOnce(sampleReadiness);
      await expect(
        sharedAutomationDaemon.packageReadiness({
          source: 'shared',
          remoteId: 'a1',
          expectedPackageDigest: sampleDigest,
        }),
      ).resolves.toEqual(sampleReadiness);
      await expect(
        sharedAutomationDaemon.packageReadiness({
          source: 'curated',
          remoteId: 'daily-digest',
          expectedPackageDigest: sampleDigest,
        }),
      ).resolves.toEqual(sampleReadiness);
      // Public share readiness works even while signed out and sends no account binding.
      signedIn = false;
      await expect(
        sharedAutomationDaemon.packageReadiness({
          source: 'public',
          remoteId: 'pub-1',
          expectedPackageDigest: sampleDigest,
        }),
      ).resolves.toEqual(sampleReadiness);
      signedIn = true;
      expect(send.mock.calls.map(([op, params]) => [op, params])).toEqual([
        [
          'core.automation.shared.packageReadiness.get',
          {
            source: 'shared',
            remoteId: 'a1',
            expectedPackageDigest: sampleDigest,
            ...binding,
          },
        ],
        [
          'core.automation.shared.packageReadiness.get',
          {
            source: 'curated',
            remoteId: 'daily-digest',
            expectedPackageDigest: sampleDigest,
            ...binding,
          },
        ],
        [
          'core.automation.shared.packageReadiness.get',
          {
            source: 'public',
            remoteId: 'pub-1',
            expectedPackageDigest: sampleDigest,
          },
        ],
      ]);
      expect(direct).not.toHaveBeenCalled();
    });
  } finally {
    rmSync(curatedCache, { force: true });
    releaseMocks([...Object.keys(modules), '../electron-daemon-access']);
  }
}, 30000);

describe('shared automation links on core-daemon (CAN-9910)', () => {
  const account = { account: { id: 'account-1' }, apiKey: 'test-auto-key' };
  const binding = {
    credentialGeneration: 4,
    _meta: { expectedCloudAccountId: 'account-1' },
  };
  const caller = { kind: 'organization', organizationId: 'o1' } as const;
  const owner = { type: 'organization', id: 'o1', name: 'Team' };
  const automation = {
    version: 1,
    name: 'Nightly',
    description: '',
    trigger: { kind: 'cron', expression: '0 1 * * *', timezone: 'local' },
    action: { type: 'app_advisor_prompt', prompt: 'Review', plugins: [] },
    hasRunCondition: false,
  } satisfies SharedAutomationDocument;
  const hash = 'a'.repeat(64);
  const remote = { remoteId: 'a1', contentHash: hash };
  const detail = {
    id: 'a1',
    owner,
    automation,
    contentHash: hash,
    shareScope: 'organization',
    createdBy: { id: 'account-1' },
    updatedAt: 'today',
  };
  const keep = {
    activityId: 'local',
    automationId: 'a1',
    keepsPublishedContent: true,
    expectedContentHash: hash,
    automation: { ...automation, name: 'Unpublished' },
    committedPackageUploadId: 'local-upload',
  } as const;

  type Send = jest.Mock<Promise<unknown>, [string, unknown]>;
  async function check(
    run: (fixture: {
      client: typeof SharedAutomationClient;
      send: Send;
      foreground: jest.Mock;
      background: jest.Mock;
      assertAccount: jest.Mock;
      linked: jest.Mock;
      commit: jest.Mock;
      current: jest.Mock;
    }) => Promise<void>,
  ): Promise<void> {
    const direct = jest.fn().mockResolvedValue(detail);
    const send: Send = jest.fn().mockResolvedValue(detail);
    const foreground = jest.fn();
    const background = jest.fn();
    const assertAccount = jest.fn();
    const linked = jest.fn().mockResolvedValue(remote);
    const commit = jest.fn();
    const current = jest.fn((): typeof account | null => account);
    const modules = {
      '@canopy/core-runtime/node/cloud-account/activation': {
        CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED: true,
      },
      '../../lib/paths': {
        getDataDir: jest.fn().mockReturnValue('/data'),
        isSameDataRoot: jest.fn().mockResolvedValue(true),
      },
      '../../canopy-cloud/config': {
        ...jest.requireActual<object>('../../canopy-cloud/config'),
        getCanopyCloudBaseUrl: jest
          .fn()
          .mockReturnValue('https://cloud.example'),
      },
      '../../lib/canopy-cloud-account-store': {
        readCanopyCloudAccountWithStatus: jest.fn(() =>
          Promise.resolve({
            status: 'ok',
            entry: current(),
          }),
        ),
        peekCanopyCloudAccount: current,
      },
      '../../lib/resource-context': {
        resourceContextEnabled: jest.fn().mockReturnValue(true),
        resourceContextSnapshot: jest.fn().mockResolvedValue('sidebar'),
        assertResourceContextSnapshot: jest.fn(),
        resourceAccountSnapshot: jest.fn().mockResolvedValue(42),
        assertResourceAccountSnapshot: assertAccount,
        assertResourceContext: foreground,
        assertResourceContextForContext: background,
      },
      '../../lib/resource-share-context': {
        assertResourceShareDestination: jest.fn().mockResolvedValue(caller),
      },
      '../../lib/resource-inventory': {
        createResourceLaneInventory: jest.fn(),
      },
      '../../canopy-cloud/client': {
        ...jest.requireActual<object>('../../canopy-cloud/client'),
        requestCanopyCloudJson: direct,
        requestCanopyCloudNoContent: direct,
        assertCanopyCloudCapability: jest.fn(),
      },
      '../../automations/service': {
        getAutomationsService: jest.fn().mockReturnValue({
          getActivityRemoteMetadata: linked,
          setActivityRemoteMetadata: commit,
        }),
      },
      '../../plugins/workspace-template-authoring': {
        withReviewedPluginPins: jest.fn().mockResolvedValue([]),
      },
      // Import the real IPC link check in isolation from the other handlers.
      '../../lib/main-process-logging': { logMainProcessWarn: jest.fn() },
      '../../lib/preferences-store': {},
      '../../ipc/cloud-chats': {},
      '../../ipc/register': {},
      '../../automations/shared-automation-install': {},
      '../../automations/owned-chat-projection': {},
      '../../automations/chat-automation-save': {},
      '../../automations/cloud-schedule-host': {},
      '../../automations/cron-generator': {},
      '../../automations/if-command-generator': {},
      '../../services/background-execution-context': {},
      '../../pipelines/pipeline-package-service': {},
      '../../pipelines/automation-pipeline-install': {},
      '../../lib/auto-archive': {},
      '../../agents/canopy-server-client': {},
      '../../agents/agent-model-store': {},
      '../../pipelines/resource-lanes': {},
    };
    try {
      await jest.isolateModulesAsync(async () => {
        for (const [path, mock] of Object.entries(modules))
          jest.doMock(path, () => mock);
        jest.doMock('../electron-daemon-access', () => ({
          getElectronDaemonFilesContext: jest.fn().mockResolvedValue({
            canonicalDataRoot: '/data',
            authorityId: 'local',
          }),
          getElectronDaemonConnections: jest.fn().mockReturnValue({
            get: jest.fn().mockResolvedValue({
              signal: new AbortController().signal,
              client: {
                instruction: send,
                query: (
                  op: string,
                  params: { endpointAuthority?: string },
                ): Promise<unknown> =>
                  op === 'core.integration.cloudAccount.custody.get'
                    ? Promise.resolve({
                        state: 'active',
                        credentialGeneration: 4,
                        sessionExpired: false,
                        credentialDigest: credentialDigest(account.apiKey),
                        endpointAuthority: params.endpointAuthority,
                      })
                    : send(op, params),
              },
            }),
          }),
        }));
        const client = await import('../../automations/canopy-server-client');
        await run({
          client,
          send,
          foreground,
          background,
          assertAccount,
          linked,
          commit,
          current,
        });
        expect(direct).not.toHaveBeenCalled();
      });
    } finally {
      releaseMocks([...Object.keys(modules), '../electron-daemon-access']);
    }
  }

  it('uses the trusted caller context and account epoch independently of the sidebar', () =>
    check(async ({ client, send, background, foreground, assertAccount }) => {
      expect(await client.getSharedAutomation('a1', caller)).toEqual(detail);
      expect(send.mock.calls).toEqual([
        ['core.automation.shared.get', { remoteId: 'a1', ...binding }],
      ]);
      expect(background).toHaveBeenCalledWith({ owner }, caller);
      expect(foreground).not.toHaveBeenCalled();
      expect(assertAccount).toHaveBeenCalledWith(42);
      background.mockRejectedValueOnce(new Error('context-mismatch'));
      await expect(client.getSharedAutomation('a1', caller)).rejects.toThrow(
        'context-mismatch',
      );
    }));

  it('checks the saved source and destination, then posts only reviewed content', () =>
    check(async ({ client, send, foreground }) => {
      await client.createSharedAutomation({
        automation,
        savedFrom: remote,
        shareScope: 'organization',
        organizationId: 'o1',
        packagedWorkflowYaml: 'local only',
      });
      expect(foreground).toHaveBeenCalledWith(
        { owner },
        { workspaceOwner: caller },
      );
      expect(send.mock.calls.map(([op, params]) => [op, params])).toEqual([
        ['core.automation.shared.get', { remoteId: 'a1', ...binding }],
        [
          'core.automation.shared.create',
          {
            automationJson: JSON.stringify(automation),
            savedFrom: remote,
            shareScope: 'organization',
            organizationId: 'o1',
            ...binding,
          },
        ],
      ]);
    }));

  it('keeps the linked revision, rejects stale content and commits metadata against that link', () =>
    check(async ({ send, linked, commit }) => {
      const { updateSharedAutomationForCaller } =
        await import('../../ipc/automations');
      linked.mockResolvedValueOnce({ ...remote, remoteId: 'another' });
      await expect(
        updateSharedAutomationForCaller(keep),
      ).resolves.toMatchObject({
        ok: false,
        failure: { kind: 'unavailable', stage: 'access' },
      });
      expect(send).not.toHaveBeenCalled();
      send.mockResolvedValueOnce({ ...detail, contentHash: 'b'.repeat(64) });
      await expect(
        updateSharedAutomationForCaller(keep),
      ).resolves.toMatchObject({
        ok: false,
        failure: { kind: 'conflict', stage: 'access' },
      });
      expect(commit).not.toHaveBeenCalled();
      await expect(
        updateSharedAutomationForCaller(keep),
      ).resolves.toMatchObject({ ok: true });
      const get = [
        'core.automation.shared.get',
        { remoteId: 'a1', ...binding },
      ];
      expect(send.mock.calls.map(([op, params]) => [op, params])).toEqual([
        get,
        get,
        [
          'core.automation.shared.update',
          {
            automationJson: JSON.stringify(automation),
            remoteId: 'a1',
            expectedContentHash: hash,
            ...binding,
          },
        ],
      ]);
      expect(commit).toHaveBeenCalledWith(
        'local',
        expect.objectContaining(remote),
        remote,
      );
    }));

  it('refuses signed-out and wrong-owner deletes before writing, and never replays a lost delete', () =>
    check(async ({ client, current, foreground, send }) => {
      const remove = (): Promise<void> =>
        client.deleteSharedAutomation({ automationId: 'a1' });
      current.mockReturnValueOnce(null);
      await expect(remove()).rejects.toMatchObject({ code: 'missing-api-key' });
      expect(send).not.toHaveBeenCalled();
      foreground.mockRejectedValueOnce(new Error('context-mismatch'));
      await expect(remove()).rejects.toThrow('context-mismatch');
      send
        .mockResolvedValueOnce(detail)
        .mockRejectedValueOnce(new Error('disconnected'));
      await expect(remove()).rejects.toMatchObject({ code: 'network-error' });
      expect(send.mock.calls.map(([op]) => op)).toEqual([
        'core.automation.shared.get',
        'core.automation.shared.get',
        'core.automation.shared.delete',
      ]);
    }));

  it('discards a read when the account switches in flight, and fails closed on a daemon outage', () =>
    check(async ({ client, current, send }) => {
      send.mockImplementationOnce(() => {
        current.mockReturnValueOnce(null);
        return Promise.resolve(detail);
      });
      await expect(client.getSharedAutomation('a1')).rejects.toMatchObject({
        code: 'network-error',
      });
      send.mockRejectedValueOnce(new Error('daemon down'));
      await expect(client.getSharedAutomation('a1')).rejects.toMatchObject({
        code: 'network-error',
        failedRead: true,
      });
    }));

  it('refines automation package readiness without Cloud credentials or MCP cloud lookups on public shares, loads cold account caches, and fences mid-probe switches', async () => {
    const sampleDigest = `pp:v1:${'B'.repeat(43)}`;
    const packageReadinessMock = jest.fn();
    const getSharedAutomationMock = jest.fn(() => Promise.resolve(detail));
    // Simulate a cold account cache: peek returns null while read loads the account.
    let currentAccount: typeof account | null = account;
    let accountReadStatus: 'ok' | 'unavailable' = 'ok';
    const peekCloudAccountMock = jest.fn(() => null);
    const readCloudAccountMock = jest.fn(() =>
      accountReadStatus === 'ok'
        ? Promise.resolve({ status: 'ok' as const, entry: currentAccount })
        : Promise.resolve({
            status: 'unavailable' as const,
            error: new Error('keychain locked'),
          }),
    );
    const loadCloudAccountMock = jest.fn(() => Promise.resolve(currentAccount));
    const aiCreditsMock = jest.fn(() =>
      Promise.resolve({ context: { creditsEligible: true }, degraded: false }),
    );
    const workOwnerMock = jest.fn(() =>
      Promise.resolve({ type: 'personal' as const }),
    );
    const claudeAuthMock = jest.fn(() =>
      Promise.resolve({ authenticated: false, probeFailed: false }),
    );
    const mcpByCatalogMock = jest.fn();
    const mcpByNameMock = jest.fn(() => Promise.resolve(null));
    let currentSnapshot = JSON.stringify(['epoch-1', 1, caller]);
    const modules = {
      '../../automations/daemon-shared-route': {
        sharedAutomationDaemon: {
          packageReadiness: packageReadinessMock,
        },
      },
      '../../automations/canopy-server-client': {
        getSharedAutomation: getSharedAutomationMock,
      },
      '../../lib/canopy-cloud-account-store': {
        peekCanopyCloudAccount: peekCloudAccountMock,
        readCanopyCloudAccountWithStatus: readCloudAccountMock,
        loadCanopyCloudAccount: loadCloudAccountMock,
      },
      '../../agents/ai-credits-routing': {
        getAiCreditsRoutingContextWithStatus: aiCreditsMock,
      },
      '../../agents/work-owner': {
        resolveNavigationWorkOwner: workOwnerMock,
      },
      '../../auth/provider-auth-state': {
        getCachedClaudeAuthStatusObserved: claudeAuthMock,
        getCachedCodexAuthStatusObserved: jest.fn(() =>
          Promise.resolve({ authenticated: false, probeFailed: false }),
        ),
      },
      '../../mcp/connection-status': {
        getMcpServerStatusByCatalogId: mcpByCatalogMock,
        getMcpServerStatusByName: mcpByNameMock,
      },
      '@canopy/execution-engine/lib/gateway-model-availability': {
        resolveGatewayModelEntry: (): {
          modelId: string;
          gatewayId: string;
          harness: 'claude';
          gatewayOnly: boolean;
        } => ({
          modelId: 'claude-sonnet-4-6',
          gatewayId: 'anthropic/claude-sonnet-4.6',
          harness: 'claude',
          gatewayOnly: false,
        }),
      },
      '../../pipelines/config-paths': {
        getEnhancedEnv: (): { PATH: string } => ({ PATH: '' }),
        getProjectActionsDirCandidates: (): string[] => [],
        getProjectPipelinesDirCandidates: (): string[] => [],
      },
      '../../pipelines/resource-lanes': {
        pipelineResourceContextEnabled: (): boolean => true,
        pipelineContextSnapshot: (): Promise<string> =>
          Promise.resolve(currentSnapshot),
        assertPipelineContextSnapshot: (expected: string): Promise<void> =>
          expected === currentSnapshot
            ? Promise.resolve()
            : Promise.reject(
                new Error('Workflow unavailable (context-mismatch)'),
              ),
      },
    };
    try {
      await jest.isolateModulesAsync(async () => {
        for (const [id, factory] of Object.entries(modules)) {
          jest.doMock(id, () => factory);
        }
        const { initClaudeModels } =
          await import('@canopy/desktop-shared/types');
        initClaudeModels([{ id: 'claude-sonnet-4-6', label: 'Sonnet' }]);
        const { getAutomationCapabilityPackageReadiness } =
          await import('../../pipelines/pipeline-package-service');

        // 1. Public share readiness: daemon returns an unknown gateway model,
        // an unknown MCP requirement, and a command that appeared available on
        // daemon PATH while main's enhanced PATH lacks it. Refinement must
        // produce setup_required without reading Cloud credentials, calling AI
        // Credits billing, or reaching MCP connection status lookups.
        packageReadinessMock.mockResolvedValueOnce({
          status: 'ready',
          requirements: [
            {
              id: 'req-model',
              kind: 'model',
              displayName: 'claude-sonnet-4-6',
              required: true,
              affectedSteps: [],
              status: 'unknown',
              detail: 'Availability could not be verified automatically.',
            },
            {
              id: 'req-mcp-public',
              kind: 'mcp',
              displayName: 'linear',
              required: true,
              affectedSteps: [],
              status: 'unknown',
              detail: 'Availability could not be verified automatically.',
            },
            {
              id: 'req-cmd',
              kind: 'command',
              displayName: 'definitely-missing-enhanced-path-cmd-9910',
              required: true,
              affectedSteps: [],
              status: 'available',
              detail: 'Executable is installed.',
            },
          ],
          includedResources: [],
        });

        const publicResult = await getAutomationCapabilityPackageReadiness({
          source: 'public',
          remoteId: 'pub-refine',
          packageRef: { version: 1, digest: sampleDigest },
        });
        expect(publicResult.status).toBe('setup_required');
        expect(publicResult.requirements).toEqual([
          expect.objectContaining({
            id: 'req-model',
            status: 'unknown',
          }),
          expect.objectContaining({
            id: 'req-mcp-public',
            status: 'unknown',
          }),
          expect.objectContaining({
            id: 'req-cmd',
            status: 'missing',
          }),
        ]);
        expect(readCloudAccountMock).not.toHaveBeenCalled();
        expect(peekCloudAccountMock).not.toHaveBeenCalled();
        expect(loadCloudAccountMock).not.toHaveBeenCalled();
        expect(aiCreditsMock).not.toHaveBeenCalled();
        expect(workOwnerMock).not.toHaveBeenCalled();
        expect(mcpByCatalogMock).not.toHaveBeenCalled();
        expect(mcpByNameMock).not.toHaveBeenCalled();

        // 2. Authenticated readiness on a cold account cache: must load the
        // account, pass the captured credential to packageReadiness, and fail
        // closed when the account changes mid-refinement (even when peek is null).
        packageReadinessMock.mockResolvedValueOnce({
          status: 'ready',
          requirements: [
            {
              id: 'req-mcp-curated',
              kind: 'mcp',
              displayName: 'pending-mcp',
              required: true,
              affectedSteps: [],
              status: 'unknown',
              detail: 'Availability could not be verified automatically.',
            },
          ],
          includedResources: [],
        });
        mcpByCatalogMock.mockImplementationOnce(async () => {
          await Promise.resolve();
          currentAccount = {
            account: { id: 'account-2' },
            apiKey: 'other-auto-key',
          };
          return { connectionStatus: 'connected' };
        });

        await expect(
          getAutomationCapabilityPackageReadiness({
            source: 'curated',
            remoteId: 'daily-digest',
            packageRef: { version: 1, digest: sampleDigest },
          }),
        ).rejects.toMatchObject({ code: 'missing-api-key' });
        const { cloudAccountCredentialDigest } =
          await import('../../canopy-cloud/daemon-account-route');
        expect(packageReadinessMock).toHaveBeenLastCalledWith(
          {
            source: 'curated',
            remoteId: 'daily-digest',
            expectedPackageDigest: sampleDigest,
          },
          {
            credential: {
              accountId: 'account-1',
              digest: cloudAccountCredentialDigest(account.apiKey),
            },
          },
        );

        // Signed-out and unreadable account states fail closed before calling daemon.
        const callsBeforeFailClosed = packageReadinessMock.mock.calls.length;
        currentAccount = null;
        await expect(
          getAutomationCapabilityPackageReadiness({
            source: 'curated',
            remoteId: 'daily-digest',
            packageRef: { version: 1, digest: sampleDigest },
          }),
        ).rejects.toMatchObject({ code: 'missing-api-key' });
        accountReadStatus = 'unavailable';
        await expect(
          getAutomationCapabilityPackageReadiness({
            source: 'curated',
            remoteId: 'daily-digest',
            packageRef: { version: 1, digest: sampleDigest },
          }),
        ).rejects.toMatchObject({ code: 'network-error' });
        expect(packageReadinessMock).toHaveBeenCalledTimes(
          callsBeforeFailClosed,
        );
        accountReadStatus = 'ok';
        currentAccount = account;

        // 3. Shared readiness: switching workspace context while an async
        // refinement probe is pending must reject before returning.
        packageReadinessMock.mockResolvedValueOnce({
          status: 'ready',
          requirements: [
            {
              id: 'req-mcp',
              kind: 'mcp',
              displayName: 'pending-mcp',
              required: true,
              affectedSteps: [],
              status: 'unknown',
              detail: 'Availability could not be verified automatically.',
            },
          ],
          includedResources: [],
        });
        mcpByCatalogMock.mockImplementationOnce(async () => {
          await Promise.resolve();
          currentSnapshot = JSON.stringify([
            'epoch-1',
            2,
            { kind: 'organization', organizationId: 'o2' },
          ]);
          return { connectionStatus: 'connected' };
        });

        await expect(
          getAutomationCapabilityPackageReadiness({
            source: 'shared',
            remoteId: 'a1',
            packageRef: { version: 1, digest: sampleDigest },
          }),
        ).rejects.toThrow('Workflow unavailable (context-mismatch)');
      });
    } finally {
      releaseMocks(Object.keys(modules));
    }
  });
});

describe('shared workflow background reads on the daemon route (CAN-9910)', () => {
  type Entry = { account: { id: string }; apiKey: string };
  const old: Entry = { account: { id: 'account-1' }, apiKey: 'old-key' };
  const renewed: Entry = { account: { id: 'account-1' }, apiKey: 'new-key' };
  const moved: Entry = { account: { id: 'account-2' }, apiKey: 'other-key' };

  /**
   * Runs `body` against the selected daemon route. `reads` are the successive
   * desktop account reads (the last one repeats); custody reports `custody`
   * keys in turn (the last one repeats), so a lag shows as a stale digest.
   */
  async function withDaemonRoute(
    setup: { reads: Entry[]; peek: Entry; custody: Entry[] },
    body: (env: {
      client: typeof SharedPipelineClientModule;
      resolve: (remoteId: string) => Promise<unknown>;
      get: jest.Mock;
      DaemonError: typeof CanopyClientErrorClass;
    }) => Promise<void>,
  ): Promise<void> {
    const reads = [...setup.reads];
    const custody = [...setup.custody];
    // The shared workflow read itself (custody is answered separately).
    const get = jest.fn(() =>
      Promise.resolve({ owner: { shareScope: 'private' } }),
    );
    const modules = {
      '@canopy/core-runtime/node/cloud-account/activation': {
        CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED: true,
      },
      '../../lib/paths': {
        getDataDir: jest.fn().mockReturnValue('/data'),
        isSameDataRoot: jest.fn().mockResolvedValue(true),
      },
      '../../canopy-cloud/config': {
        ...jest.requireActual<object>('../../canopy-cloud/config'),
        getCanopyCloudBaseUrl: jest
          .fn()
          .mockReturnValue('https://cloud.example'),
      },
      '../../lib/canopy-cloud-account-store': {
        readCanopyCloudAccountWithStatus: jest.fn(() =>
          Promise.resolve({
            status: 'ok',
            entry: reads.length > 1 ? reads.shift() : reads[0],
          }),
        ),
        peekCanopyCloudAccount: jest.fn().mockReturnValue(setup.peek),
      },
      '../../pipelines/resource-lanes': {
        pipelineResourceContextEnabled: jest.fn().mockReturnValue(false),
      },
    };
    try {
      await jest.isolateModulesAsync(async () => {
        for (const [path, mock] of Object.entries(modules))
          jest.doMock(path, () => mock);
        const platform = await import('@canopy/core-platform');
        jest
          .mocked(platform.hostPlatformOperatingSystem)
          .mockReturnValue('linux');
        jest.doMock('../electron-daemon-access', () => ({
          getElectronDaemonFilesContext: jest.fn().mockResolvedValue({
            canonicalDataRoot: '/data',
            authorityId: 'local',
          }),
          getElectronDaemonConnections: jest.fn().mockReturnValue({
            get: jest.fn().mockResolvedValue({
              signal: new AbortController().signal,
              client: {
                instruction: jest.fn(),
                query: jest.fn(
                  async (
                    op: string,
                    params: { endpointAuthority?: string },
                  ) => {
                    if (op !== 'core.integration.cloudAccount.custody.get')
                      return get();
                    const key =
                      custody.length > 1 ? custody.shift() : custody[0];
                    return {
                      credentialGeneration: 3,
                      state: 'active',
                      sessionExpired: false,
                      credentialDigest: credentialDigest(key?.apiKey ?? ''),
                      endpointAuthority: params.endpointAuthority,
                    };
                  },
                ),
              },
            }),
          }),
        }));
        const client = await import('../../pipelines/canopy-server-client');
        const { createBackgroundCapabilityResolver } =
          await import('../../services/background-capability-context');
        const resolver = createBackgroundCapabilityResolver(() =>
          Promise.resolve({ allow: true }),
        );
        const { CanopyClientError: DaemonError } =
          await import('@canopy/core-client');
        await body({
          client,
          resolve: (remoteId) => resolver({ sharedPipeline: { remoteId } }),
          get,
          DaemonError,
        });
      });
    } finally {
      releaseMocks([...Object.keys(modules), '../electron-daemon-access']);
    }
  }

  it('reads through a same-account credential renewal that the daemon lagged behind', async () => {
    // before: old key; admission: renewed key while custody still holds the
    // old digest (retried), then custody catches up; after: renewed key.
    await withDaemonRoute(
      { reads: [old, renewed], peek: renewed, custody: [old, renewed] },
      async ({ client, get }) => {
        await expect(
          client.getSharedPipelineForExecutionContext('w'),
        ).resolves.toMatchObject({ owner: { shareScope: 'private' } });
        expect(get).toHaveBeenCalledTimes(1);
      },
    );
    await withDaemonRoute(
      { reads: [old, renewed], peek: renewed, custody: [old, renewed] },
      async ({ resolve, get }) => {
        // Never access-removed, which would turn the schedule off.
        await expect(resolve('w')).resolves.toEqual({ allow: true });
        expect(get).toHaveBeenCalledTimes(1);
      },
    );
  }, 15000);

  it('still reports access removed when the desktop account itself changed', async () => {
    // before + admission: account-1; after: account-2.
    await withDaemonRoute(
      { reads: [old, old, moved], peek: old, custody: [old] },
      async ({ client }) => {
        await expect(
          client.getSharedPipelineForExecutionContext('w'),
        ).rejects.toThrow('Workflow unavailable (access-removed)');
      },
    );
    await withDaemonRoute(
      { reads: [old, old, moved], peek: old, custody: [old] },
      async ({ resolve }) => {
        await expect(resolve('w')).resolves.toEqual({
          allow: false,
          reason: 'access-removed',
        });
      },
    );
  });

  it('retries a read refused before admission on a fresh lease, never as a missing capability', async () => {
    await withDaemonRoute(
      { reads: [old], peek: old, custody: [old] },
      async ({ client, get, DaemonError }) => {
        get.mockRejectedValueOnce(
          new DaemonError({
            kind: 'not_found',
            code: 'core.runtime.notAdmitted',
            message: 'The client lease expired.',
            retry: { kind: 'never' },
          }),
        );
        await expect(client.getSharedPipeline('w')).resolves.toMatchObject({
          owner: { shareScope: 'private' },
        });
        expect(get).toHaveBeenCalledTimes(2);
      },
    );
  }, 15000);
});

describe('provider platform support for local windows (CAN-9913 PR 7.11ay)', () => {
  const local: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:42',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: [],
  };
  const get = jest.fn();
  const query = jest.fn();
  const inProcess = jest.fn();
  const noteFallback = jest.fn();
  const isLatched = jest.fn();
  const answer = {
    authorityId: local.authorityId,
    targetId: 'in_process_worker',
    providerIds: ['antigravity'],
  };

  function read(caller = local): Promise<boolean> {
    return isProviderPlatformSupportedThroughWorker(
      { query: inProcess },
      caller,
      'antigravity',
    );
  }

  beforeEach(() => {
    isLatched.mockReset().mockReturnValue(false);
    noteFallback.mockClear();
    inProcess.mockReset().mockResolvedValue(answer);
    query.mockReset().mockResolvedValue(answer);
    get.mockReset().mockResolvedValue({
      client: { query, signal: new AbortController().signal },
    });
    jest
      .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
      .mockReturnValue({
        ...electronDaemonHealth.createElectronDaemonHealth({
          info: jest.fn(),
          warn: jest.fn(),
        }),
        isLatched,
        noteFallback,
      });
    jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
      .mockResolvedValue({
        authorityId: local.authorityId,
        canonicalDataRoot: '/data',
      });
    jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
      .mockReturnValue({ get, acquire: jest.fn(), dispose: jest.fn() });
  });

  /**
   * The picker harness, loaded once. Its cold imports once took the first
   * refresh case past Jest's budget, and that case's still-mounted hooks then
   * read the next case's window.
   */
  let harness: {
    dom: JsdomModule.JSDOM;
    act: typeof ReactModule.act;
    createElement: typeof ReactModule.createElement;
    createRoot: typeof ReactDomClientModule.createRoot;
    toIpcRejection: typeof AppErrorRejectionModule.toIpcRejection;
    preload: typeof PreloadIpcAppErrorsModule;
    settings: typeof AntigravitySettingsModule;
    antigravityPickerEntry: typeof UnsupportedManagedHarnessesModule.antigravityPickerEntry;
  };
  /** Unmounts a refresh case's picker and restores globals, even after a timeout. */
  let releasePicker: (() => Promise<void>) | undefined;

  function installPickerGlobals(
    window: JsdomModule.JSDOM['window'],
  ): () => void {
    const globals = globalThis as Record<string, unknown>;
    const saved = ['window', 'document', 'IS_REACT_ACT_ENVIRONMENT'].map(
      (key) => [key, globals[key]] as const,
    );
    Object.assign(globalThis, {
      window,
      document: window.document,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    return () => {
      for (const [key, value] of saved) {
        if (value === undefined) delete globals[key];
        else globals[key] = value;
      }
    };
  }

  // Cold transforms of jsdom, react-dom and the renderer modules on a loaded
  // CI runner, paid once here instead of inside the first case's 5 s budget.
  beforeAll(async () => {
    const { JSDOM } = await import('jsdom');
    const { act, createElement } = await import('react');
    const { toIpcRejection } = await import('../../ipc/app-error-rejection');
    const preload = await import('../../../preload/ipc-app-errors');
    const settings =
      await import('../../../renderer/src/lib/antigravity-settings');
    const { antigravityPickerEntry } =
      await import('../../../renderer/src/hooks/useUnsupportedManagedHarnesses');
    const dom = new JSDOM('<!doctype html><main></main>');
    // react-dom reads the DOM globals when it loads.
    const restoreGlobals = installPickerGlobals(dom.window);
    try {
      const { createRoot } = await import('react-dom/client');
      harness = {
        dom,
        act,
        createElement,
        createRoot,
        toIpcRejection,
        preload,
        settings,
        antigravityPickerEntry,
      };
    } finally {
      restoreGlobals();
    }
  }, 30_000);

  afterAll(() => {
    harness?.dom.window.close();
  });

  afterEach(async () => {
    await releasePicker?.();
    releasePicker = undefined;
    jest.restoreAllMocks();
  });

  async function expectOutage(): Promise<void> {
    const result = read();
    await expect(result).rejects.toBeInstanceOf(CanopyOperationError);
    await expect(result).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });
    await expect(result).rejects.not.toHaveProperty('payload.code');
    expect(inProcess).not.toHaveBeenCalled();
  }

  it.each(['darwin', 'linux', 'win32'] as const)(
    'refuses a latched daemon before dialing on %s',
    async (os) => {
      mockHostPlatform.mockReturnValue(os);
      isLatched.mockReturnValue(true);
      await expectOutage();
      expect(get).not.toHaveBeenCalled();
      expect(noteFallback).not.toHaveBeenCalled();
    },
  );

  it('refuses a missing daemon host', async () => {
    jest
      .mocked(electronDaemonAccess.getElectronDaemonFilesContext)
      .mockRejectedValue(new Error('no host'));
    await expectOutage();
    expect(get).not.toHaveBeenCalled();
    expect(noteFallback).toHaveBeenCalledWith(
      'model_harness_overrides',
      'host_unavailable',
    );
  });

  it('refuses a failed dial', async () => {
    get.mockRejectedValue(
      markUnreachable(new Error('dial'), 'connect_timeout'),
    );
    await expectOutage();
    expect(noteFallback).toHaveBeenCalledWith(
      'model_harness_overrides',
      'connect_timeout',
    );
  });

  it('refuses a session lost during the query', async () => {
    const session = new AbortController();
    get.mockResolvedValue({ client: { query, signal: session.signal } });
    query.mockImplementation(() => {
      session.abort();
      throw new Error('closed');
    });
    await expectOutage();
    expect(noteFallback).toHaveBeenCalledWith(
      'model_harness_overrides',
      'connection_lost',
    );
  });

  it('refuses a lapsed lease without retrying', async () => {
    query.mockRejectedValue(
      new CanopyClientError({
        kind: 'not_found',
        message: DAEMON_LEASE_REQUIRED_MESSAGE,
        retry: { kind: 'never' },
      }),
    );
    await expectOutage();
    expect(query).toHaveBeenCalledTimes(1);
    expect(noteFallback).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'refreshes mounted picker and settings after an outage (supported: %s)',
    async (supported) => {
      const {
        dom,
        act,
        createElement,
        createRoot,
        toIpcRejection,
        preload,
        settings: { useAntigravityHostSupport, readAntigravityHostSupport },
        antigravityPickerEntry,
      } = harness;
      const listeners = new Set<(status: { state: string }) => void>();
      // The hooks subscribe after an unavailable read and unsubscribe once an
      // answer lands, so the listener count is the refresh signal.
      let onListeners = (): void => {};
      let abandonWait = (): void => {};
      let waiting: Promise<void> | undefined;
      /** Runs trigger in act and holds act open until `size` listeners remain. */
      function actUntilListeners(
        size: number,
        trigger: () => void = () => {},
      ): Promise<void> {
        const signal = new Promise<void>((resolve, reject) => {
          abandonWait = (): void => reject(new Error('picker released'));
          onListeners = (): void => {
            if (listeners.size === size) resolve();
          };
        });
        waiting = Promise.resolve(
          act(async () => {
            trigger();
            onListeners();
            await signal;
            await jest.advanceTimersByTimeAsync(0);
          }),
        );
        return waiting;
      }
      const channel = 'antigravity-runtime:host-support';
      const hostSupported = jest.fn(() =>
        read().catch((error: unknown) =>
          preload.restoreIpcAppError(
            new Error(
              `Error invoking remote method '${channel}': ${String(toIpcRejection(channel, error))}`,
            ),
          ),
        ),
      );
      Object.assign(dom.window, {
        platform: 'darwin',
        appErrors: {
          resolveOperationFailure: preload.resolveIpcOperationFailure,
        },
        api: {
          antigravityRuntime: { hostSupported },
          remoteControl: { getContext: () => ({ mode: 'local' }) },
          backgroundService: {
            onStatusChanged(listener: (status: { state: string }) => void) {
              listeners.add(listener);
              onListeners();
              return (): void => {
                listeners.delete(listener);
                onListeners();
              };
            },
          },
        },
      });
      function Consumer(): string {
        const picker = antigravityPickerEntry({
          hostSupport: useAntigravityHostSupport(true),
          released: true,
          available: false,
        });
        const offered = useAntigravityHostSupport(true) === true;
        return JSON.stringify({ ...picker, offered });
      }
      const restoreGlobals = installPickerGlobals(dom.window);
      const host = dom.window.document.body;
      const root = createRoot(host);
      jest.useFakeTimers({
        doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
      });
      releasePicker = async (): Promise<void> => {
        // A timed-out case must close its act scope, or React nests the next
        // case's render inside it and never flushes it.
        abandonWait();
        await waiting?.catch(() => undefined);
        try {
          act(() => root.unmount());
        } finally {
          jest.useRealTimers();
          listeners.clear();
          restoreGlobals();
        }
      };
      isLatched.mockReturnValue(true);
      // act runs the render and its effects (the first read) only as it
      // exits, so wait for the subscriptions in a second act.
      act(() => root.render(createElement(Consumer)));
      await actUntilListeners(2);
      expect(hostSupported).toHaveBeenCalledTimes(1);
      expect(JSON.parse(host.textContent)).toEqual({
        listed: false,
        unsupported: false,
        offered: false,
      });
      expect(get).not.toHaveBeenCalled();
      isLatched.mockReturnValue(false);
      if (!supported) query.mockResolvedValue({ ...answer, providerIds: [] });
      await actUntilListeners(0, () => {
        for (const listener of [...listeners]) listener({ state: 'ok' });
      });
      expect(JSON.parse(host.textContent)).toEqual({
        listed: true,
        unsupported: !supported,
        offered: supported,
      });
      await expect(readAntigravityHostSupport()).resolves.toBe(supported);
      expect(hostSupported).toHaveBeenCalledTimes(2);
      expect(inProcess).not.toHaveBeenCalled();
      expect(listeners.size).toBe(0);
    },
  );

  it('projects a supported platform from the daemon without reading in process', async () => {
    await expect(read()).resolves.toBe(true);
    expect(query).toHaveBeenCalledWith('worker.agent.provider.platform.get', {
      scope: {},
    });
    expect(inProcess).not.toHaveBeenCalled();
  });

  it('preserves a not_found refusal unrelated to the lease', async () => {
    const payload = {
      kind: 'not_found',
      message: 'Unknown scope',
      retry: { kind: 'never' },
    } as const;
    query.mockRejectedValue(new CanopyClientError(payload));
    await expect(read()).rejects.toMatchObject({ payload });
    expect(inProcess).not.toHaveBeenCalled();
  });

  it('keeps the in-process read when the daemon lacks this capability', async () => {
    query.mockRejectedValue(
      new CanopyClientError({
        kind: 'capability_unavailable',
        message: 'not served',
        retry: { kind: 'never' },
      }),
    );
    await expect(read()).resolves.toBe(true);
    expect(inProcess).toHaveBeenCalledWith(
      'worker.agent.provider.platform.get',
      { scope: {} },
      { caller: { ...local, grants: ['worker.agent.read'] } },
    );
  });

  // CAN-9913 L7 S5: a bridge reads through the daemon too, and an outage
  // refuses it typed with no in-process read.
  it('refuses a bridge typed on an outage, with no in-process read', async () => {
    const bridge = remoteBridgeCaller(
      { controllerDeviceId: 'paired', bridgeId: 7 },
      [],
    );
    get.mockRejectedValue(
      markUnreachable(new Error('dial'), 'connect_timeout'),
    );
    await expect(read(bridge)).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });
    expect(inProcess).not.toHaveBeenCalled();
  });

  it('keeps an unselected host in process even with a latched daemon', async () => {
    mockHostPlatform.mockImplementation(() => {
      throw new Error('unsupported OS');
    });
    isLatched.mockReturnValue(true);
    await expect(read()).resolves.toBe(true);
    expect(inProcess).toHaveBeenCalledTimes(1);
    expect(get).not.toHaveBeenCalled();
  });
});

/**
 * CAN-10106: Electron main must hold O(1) daemon sockets however many
 * migrated routes, windows and chats call in. The daemon closes a client
 * past its control endpoint's live-client cap before the handshake (32 on
 * Internal .622, 96 now), so one socket and lease per trusted
 * `electron-main:*` caller exhausted it.
 */
describe('CAN-10106 desktop daemon socket budget', () => {
  const AUTHORITY = 'authority-1';

  interface FakeClient {
    readonly identity: { authorityId: string; profile: 'core' };
    readonly signal: AbortSignal;
    instruction(
      name: string,
      params: Record<string, unknown>,
    ): Promise<unknown>;
    query(name: string, params: unknown): Promise<unknown>;
    openStream(name: string, params: unknown): Promise<{ close(): void }>;
    readonly connection: {
      readonly transportClosed: Promise<void>;
      readonly signal: AbortSignal;
    };
    close(): Promise<void>;
    /** Drops the socket as the daemon would, without a release. */
    drop(): void;
  }

  function fakeDaemon(): {
    attach: (
      signal: AbortSignal,
      connected?: (client: FakeClient) => void,
      opened?: (connection: FakeClient['connection']) => void,
      beforeDial?: (signal: AbortSignal) => Promise<void>,
    ) => Promise<FakeClient>;
    /** The next attach's first dial fails as unavailable; the launcher retries. */
    retryNextDial: () => void;
    /** The next attach opens a socket, then fails to initialize and closes it. */
    failNextInitialize: () => void;
    /** The next attach connects, then fails its own checks and closes. */
    failNextVerify: () => void;
    /** Attaches after the stall gate opens fail to start. */
    failAttaches: () => void;
    /** Sockets open now. */
    live: () => number;
    /** Each lease acquire's client instance id, in order. */
    leases: string[];
    sockets: Set<FakeClient>;
    attaches: () => number;
    /** Lease releases wait on this until it is opened. */
    stallReleases: () => { open: () => void };
    /** The next attaches wait on this until it is opened. */
    stallAttaches: () => { open: () => void };
    /** `slow` queries answer when this is called. */
    answerSlow: () => void;
    /** Sockets stay physically open after their close until this opens. */
    stallTransports: () => { open: () => void };
    /** Streams opened and not closed. */
    openStreams: () => number;
  } {
    const sockets = new Set<FakeClient>();
    const leases: string[] = [];
    let attaches = 0;
    let leaseSeq = 0;
    let releaseGate: Promise<void> | undefined;
    let attachGate: Promise<void> | undefined;
    let slow: { promise: Promise<void>; answer: () => void } | undefined;
    let streams = 0;
    let transportGate: Promise<void> | undefined;
    let verifyFails = false;
    let initializeFails = false;
    let retryDial = false;
    let startFails = false;
    const make = (): FakeClient => {
      const controller = new AbortController();
      // The framed connection ends only when its socket really closes; the
      // client's own signal ends first, as ClientSession.close() does.
      const transport = new AbortController();
      let physical = (): void => undefined;
      const transportClosed = new Promise<void>((resolve) => {
        physical = resolve;
      });
      // The socket counts as open until its transport really closes.
      const hangUp = (): void => {
        controller.abort();
        const gate = transportGate;
        const done = (): void => {
          sockets.delete(client);
          transport.abort();
          physical();
        };
        if (gate) void gate.then(done);
        else done();
      };
      const client: FakeClient = {
        identity: { authorityId: AUTHORITY, profile: 'core' },
        signal: controller.signal,
        instruction: (name, params) => {
          if (controller.signal.aborted)
            return Promise.reject(new Error('socket closed'));
          if (name === 'core.client.lease.acquire') {
            const args: Record<string, unknown> = { ...params };
            delete args._meta;
            delete args.previousLeaseId;
            leases.push(String(params.clientInstanceId));
            leaseSeq += 1;
            return Promise.resolve({
              ...args,
              leaseId: `lease-${leaseSeq}`,
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
              renewAfterMs: 15_000,
              revision: 0,
            });
          }
          if (name === 'core.client.lease.release' && releaseGate)
            return releaseGate.then(() => ({}));
          return Promise.resolve({});
        },
        query: (name) => {
          if (controller.signal.aborted)
            return Promise.reject(new Error('socket closed'));
          if (name !== 'slow') return Promise.resolve({ ok: true });
          if (!slow) {
            let answer = (): void => undefined;
            const promise = new Promise<void>((resolve) => (answer = resolve));
            slow = { promise, answer };
          }
          return slow.promise.then(() => ({ ok: true }));
        },
        openStream: () => {
          streams += 1;
          let open = true;
          return Promise.resolve({
            close: (): void => {
              if (open) streams -= 1;
              open = false;
            },
          });
        },
        connection: { transportClosed, signal: transport.signal },
        close: () => {
          hangUp();
          return Promise.resolve();
        },
        drop: () => {
          hangUp();
        },
      };
      return client;
    };
    return {
      attach: async (signal, connected, opened, beforeDial) => {
        signal.throwIfAborted();
        attaches += 1;
        if (attachGate) await attachGate;
        if (startFails) throw new Error('The background service exited.');
        // Every dial, a launcher retry included, passes the dial gate first.
        const dial = async (): Promise<FakeClient> => {
          await beforeDial?.(signal);
          const dialed = make();
          sockets.add(dialed);
          opened?.(dialed.connection);
          return dialed;
        };
        let client = await dial();
        if (retryDial) {
          retryDial = false;
          // An authenticated socket refused as unavailable: the launcher
          // closes it and dials again within the same attach.
          await client.close();
          client = await dial();
        }
        if (initializeFails) {
          initializeFails = false;
          // As core.runtime.initialize timing out: a graceful close, before
          // any client is handed back.
          await client.close();
          throw new Error('Connection setup timed out.');
        }
        connected?.(client);
        if (verifyFails) {
          verifyFails = false;
          // As a build or W5 check that fails after the handshake.
          await client.close();
          throw new Error('The background service cannot serve this app.');
        }
        return client;
      },
      failNextVerify: () => {
        verifyFails = true;
      },
      failNextInitialize: () => {
        initializeFails = true;
      },
      retryNextDial: () => {
        retryDial = true;
      },
      failAttaches: () => {
        startFails = true;
      },
      live: () => sockets.size,
      leases,
      sockets,
      attaches: () => attaches,
      stallReleases: () => {
        let open = (): void => undefined;
        releaseGate = new Promise<void>((resolve) => {
          open = (): void => {
            releaseGate = undefined;
            resolve();
          };
        });
        return { open };
      },
      stallAttaches: () => {
        let open = (): void => undefined;
        attachGate = new Promise<void>((resolve) => {
          open = (): void => {
            attachGate = undefined;
            resolve();
          };
        });
        return { open };
      },
      answerSlow: () => slow?.answer(),
      stallTransports: () => {
        let open = (): void => undefined;
        transportGate = new Promise<void>((resolve) => {
          open = (): void => {
            transportGate = undefined;
            resolve();
          };
        });
        return { open };
      },
      openStreams: () => streams,
    };
  }

  const caller = (
    clientInstanceId: string,
    grants: BudgetCaller['grants'] = ['core.runtime.read'],
  ): BudgetCaller => ({
    principalId: 'local-desktop-user',
    clientInstanceId,
    authorityId: AUTHORITY,
    interfaceKind: 'desktop',
    grants,
  });

  /** Every reviewed route that rides the shared sessions. */
  const POOLED_IDS = [
    ...Object.keys(ELECTRON_MAIN_CLIENT_IDS).filter((id) => {
      const lane = electronMainClientLane(id);
      return lane === 'shared' || lane === 'shared-events';
    }),
  ];

  const PEER = /^electron-main:peer:[0-9a-f-]{36}$/;

  const GRANT_SETS: BudgetCaller['grants'][] = [
    ['core.runtime.read'],
    ['core.chat.read'],
    ['core.chat.write'],
    ['core.chat.read', 'core.chat.write'],
  ];

  function service(
    daemon: ReturnType<typeof fakeDaemon>,
    extra: { idleSessionMs?: number } = {},
  ): ElectronDaemonConnectionService<never> {
    return createElectronDaemonConnectionService<never>({
      enabled: true,
      authorityId: AUTHORITY,
      attach: daemon.attach as never,
      cleanupTimeoutMs: 1_000,
      ...extra,
    });
  }

  describe('Home discovery (CAN-9912)', () => {
    const discovery = {
      discovery: {
        slashCommands: [],
        mcpServers: [],
        discoveredAt: '2026-12-21T12:00:00Z',
      },
    };

    function discover(
      home: typeof HomeRoutes,
    ): ReturnType<typeof HomeRoutes.discoverHomeEnvironmentInDaemon> {
      return home.discoverHomeEnvironmentInDaemon(
        { workspaceId: 'ws-1', target: { kind: 'baseline' } },
        new AbortController().signal,
      );
    }

    async function withHome(
      query: FakeClient['query'],
      run: (home: typeof HomeRoutes) => Promise<void>,
      owner: Pick<
        typeof PipelineOwner,
        | 'setDaemonPipelineOwnerScopeHandler'
        | 'ensureDaemonPipelineOwnerSettlement'
      > = {
        setDaemonPipelineOwnerScopeHandler: () => undefined,
        ensureDaemonPipelineOwnerSettlement: () => Promise.resolve(),
      },
    ): Promise<void> {
      const daemon = fakeDaemon();
      const connections = service({
        ...daemon,
        attach: async (...args) =>
          Object.assign(await daemon.attach(...args), {
            manifest: { has: () => true },
            query,
          }),
      });
      const modules = {
        '../electron-daemon-access': {
          getElectronDaemonConnections: (): typeof connections => connections,
          getElectronDaemonFilesContext: jest.fn().mockResolvedValue({
            authorityId: AUTHORITY,
          }),
        },
        '../electron-daemon-health': {
          getElectronDaemonHealth: jest.fn().mockReturnValue({
            isLatched: (): boolean => false,
            setConsumerEnabled: jest.fn(),
            noteFallback: jest.fn(),
          }),
        },
        '../../pipelines/daemon-pipeline-owner': owner,
      };
      // The catalog route remembers registration for the lifetime of main.
      try {
        await jest.isolateModulesAsync(async () => {
          for (const [path, mock] of Object.entries(modules))
            jest.doMock(path, () => mock);
          await run(await import('../../lib/workspace-reference-repo'));
        });
      } finally {
        releaseMocks(Object.keys(modules));
        await connections.dispose();
      }
    }

    async function expectDiscoveryAlongside(
      start: (home: typeof HomeRoutes) => Promise<unknown>,
      firstReply: unknown,
      expected = firstReply,
    ): Promise<void> {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const query = jest
        .fn<Promise<unknown>, [string, unknown]>()
        .mockImplementationOnce(async () => {
          started.resolve();
          await release.promise;
          return firstReply;
        })
        .mockResolvedValue(discovery);
      await withHome(query, async (home) => {
        const first = start(home);
        await Promise.race([started.promise, first]);
        // Keep the first query outstanding until the second answers. The
        // real pool rejects a late reply if its session was replaced.
        const second = discover(home).finally(release.resolve);
        await expect(Promise.all([first, second])).resolves.toEqual([
          expected,
          discovery,
        ]);
      });
    }

    it('lets an in-flight Home file index read finish', async () => {
      const repos = [
        {
          repoId: 'repo-1',
          repoName: 'project',
          absolutePath: '/project',
          rootKind: 'git-repo',
          files: [],
        },
      ];
      await expectDiscoveryAlongside(
        (home) => home.readBaselineFileIndexInDaemon('ws-1', undefined, false),
        { repos, nextCursor: null },
        { repos },
      );
    });

    it('answers both overlapping Home discoveries', async () => {
      await expectDiscoveryAlongside(discover, { discovery: null });
    });

    it('answers the first discovery before any catalog route has run', async () => {
      const opening = Promise.withResolvers<void>();
      const open = Promise.withResolvers<void>();
      let registered = false;
      let subscribed = false;
      await withHome(
        () => {
          // Like raiseMainFacts, refuse a selection read without a way to ask main.
          if (!registered || !subscribed)
            return Promise.reject(
              new CanopyClientError({
                kind: 'unavailable',
                message: 'Catalog selections are unavailable.',
                retry: { kind: 'same_request' },
              }),
            );
          return Promise.resolve(discovery);
        },
        async (home) => {
          const first = discover(home);
          await Promise.race([opening.promise, first]);
          open.resolve();
          await expect(first).resolves.toEqual(discovery);
        },
        {
          setDaemonPipelineOwnerScopeHandler(scope, handler) {
            if (scope === 'core:catalog')
              registered = typeof handler === 'function';
          },
          async ensureDaemonPipelineOwnerSettlement() {
            opening.resolve();
            await open.promise;
            subscribed = true;
          },
        },
      );
    });
  });

  const tick = (ms = 0): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms));

  describe('CAN-10106 O(1) desktop daemon sockets', () => {
    it('serves 100+ electron-main route, owner, grant and chat calls on two sockets under one peer lease id', async () => {
      const daemon = fakeDaemon();
      const connections = service(daemon);
      expect(POOLED_IDS.length).toBeGreaterThan(80);
      const calls = [
        ...POOLED_IDS.flatMap((id, i) =>
          [0, 1].map((n) => ({
            id,
            grants: GRANT_SETS[(i + n) % GRANT_SETS.length],
          })),
        ),
        // Many chats and windows calling the same chat routes.
        ...Array.from({ length: 60 }, (_, i) => ({
          id: ['electron-main:chat-reads', 'electron-main:chat-live-turns'][
            i % 2
          ],
          grants: GRANT_SETS[i % GRANT_SETS.length],
        })),
      ];
      expect(calls.length).toBeGreaterThan(200);
      // Module-level owners: one per call site, none ever aborted.
      const sessions = await Promise.all(
        calls.map(({ id, grants }) =>
          connections.get(caller(id, grants), new AbortController().signal),
        ),
      );
      for (const session of sessions)
        await expect(
          (session.client as unknown as { query: FakeClient['query'] }).query(
            'core.runtime.read',
            {},
          ),
        ).resolves.toEqual({ ok: true });
      expect(daemon.live()).toBe(2);
      expect(daemon.leases).toHaveLength(2);
      expect(daemon.leases[0]).toMatch(PEER);
      expect(new Set(daemon.leases).size).toBe(1);
      await connections.dispose();
      expect(daemon.live()).toBe(0);
    });

    describe('cloud-account admission through the route fence (CAN-9913 L7)', () => {
      /*
       * Shared-lane routes get a fenced Proxy of the shared client; the
       * account route observed the raw one. Admission must match the client
       * the Proxy wraps (never the session's current client), so a handle
       * from a replaced connection stays unsettled: the retryable outage.
       */
      const endpointAuthority = cloudAccountEndpointAuthority({
        baseUrl: 'https://cloud.example.test',
        wellKnownNamespace: 'canopy',
        apiNamespace: 'desktop-app',
      });
      const SAVED = '2026-11-01T00:00:00.000Z';
      const mine = {
        apiKey: 'csk-mine',
        serverApiKeyId: 'key-mine',
        createdAt: SAVED,
        updatedAt: SAVED,
      };
      const other = {
        ...mine,
        apiKey: 'csk-other',
        serverApiKeyId: 'key-other',
      };
      const view = (
        over: Partial<CloudAccountCustodyView> = {},
      ): CloudAccountCustodyView => ({
        endpointAuthority,
        state: 'inactive',
        credentialGeneration: 0,
        credentialDigest: null,
        sessionExpired: false,
        entry: null,
        ...over,
      });
      const holding = (entry: typeof mine): CloudAccountCustodyView => {
        const { apiKey, ...redacted } = entry;
        return view({
          state: 'active',
          credentialGeneration: 1,
          credentialDigest: createHash('sha256')
            .update(apiKey, 'utf8')
            .digest('hex'),
          entry: redacted,
        });
      };
      type Custody = () => Promise<CloudAccountCustodyView>;

      /** The real connection service, its shared sessions observed by a real account route. */
      function harness(script: {
        custody: Custody;
        provision?: () => Promise<unknown>;
      }): {
        daemon: ReturnType<typeof fakeDaemon>;
        connections: ElectronDaemonConnectionService<never>;
        route: ReturnType<typeof createDaemonCloudAccountRoute>;
      } {
        const daemon = fakeDaemon();
        const route = createDaemonCloudAccountRoute({
          endpointAuthority: () => endpointAuthority,
          selected: true,
          current: () => Promise.resolve(mine),
        });
        const serve = (client: FakeClient): FakeClient => {
          const instruction = client.instruction.bind(client);
          const query = client.query.bind(client);
          return Object.assign(client, {
            query: (name: string, params: unknown) =>
              name === 'core.integration.cloudAccount.custody.get'
                ? script.custody()
                : query(name, params),
            instruction: (name: string, params: Record<string, unknown>) =>
              name === 'core.integration.cloudAccount.provision'
                ? (script.provision?.() ??
                  // A daemon that holds the sign-in confirms it unchanged.
                  Promise.resolve({
                    status: 'unchanged',
                    custody: holding(mine),
                  }))
                : instruction(name, params),
          });
        };
        const connections = createElectronDaemonConnectionService<never>({
          enabled: true,
          authorityId: AUTHORITY,
          attach: ((...args: Parameters<typeof daemon.attach>) =>
            daemon.attach(...args).then(serve)) as never,
          cleanupTimeoutMs: 1_000,
          onSession: (session) => route.observe(session),
        });
        return { daemon, connections, route };
      }
      const admitted = (client: unknown): DaemonCloudAccountClient =>
        client as DaemonCloudAccountClient;

      it('admits the MCP account route on the shared lane, then serves its op', async () => {
        const { connections, route } = harness({
          custody: () => Promise.resolve(holding(mine)),
        });
        const handle = await connections.get(
          caller('electron-main:mcp-account'),
          new AbortController().signal,
        );
        await expect(
          route.admissionIdentity(admitted(handle.client)),
        ).resolves.toBe('key-mine');
        expect(route.admissionRefused(admitted(handle.client))).toBe(false);
        expect(route.provisioned(admitted(handle.client))).toBe(true);
        await expect(
          (handle.client as unknown as FakeClient).query(
            'core.runtime.read',
            {},
          ),
        ).resolves.toEqual({ ok: true });
        await connections.dispose();
      });

      it("fences an admitted answer to the daemon's custody generation, never another sign-in (CAN-9909)", async () => {
        let custody = holding(mine);
        const { connections, route } = harness({
          custody: () => Promise.resolve(custody),
        });
        const handle = await connections.get(
          caller('electron-main:speech-models'),
          new AbortController().signal,
        );
        const client = admitted(handle.client);
        await expect(route.admissionIdentity(client)).resolves.toBe('key-mine');
        const first = await route.custodyFence(client, 'key-mine');
        expect(first).toEqual(expect.any(String));
        await expect(route.custodyFence(client, 'key-mine')).resolves.toBe(
          first,
        );
        // Signed out and back in with the same key: a new generation.
        custody = { ...holding(mine), credentialGeneration: 3 };
        const again = await route.custodyFence(client, 'key-mine');
        expect(again).toEqual(expect.any(String));
        expect(again).not.toBe(first);
        // Another client's sign-in, or a fence for another identity: none.
        custody = holding(other);
        await expect(
          route.custodyFence(client, 'key-mine'),
        ).resolves.toBeUndefined();
        custody = holding(mine);
        await expect(
          route.custodyFence(client, 'key-other'),
        ).resolves.toBeUndefined();
        await connections.dispose();
      });

      it("a shared-lane daemon reconciled to another client's sign-in is a definite refusal", async () => {
        const { connections, route } = harness({
          custody: () => Promise.resolve(view()),
          provision: () =>
            Promise.resolve({ status: 'superseded', custody: holding(other) }),
        });
        const handle = await connections.get(
          caller('electron-main:mcp-account'),
          new AbortController().signal,
        );
        await expect(
          route.admissionIdentity(admitted(handle.client)),
        ).resolves.toBeUndefined();
        expect(route.admissionRefused(admitted(handle.client))).toBe(true);
        await connections.dispose();
      });

      it('a shared plugin call waits for reconciliation in flight', async () => {
        let answer = (): void => undefined;
        const gate = new Promise<void>((resolve) => (answer = resolve));
        const { connections, route } = harness({
          custody: () => gate.then(() => holding(mine)),
        });
        const handle = await connections.get(
          caller('electron-main:plugin-shared-write'),
          new AbortController().signal,
        );
        let settled = false;
        const identity = route
          .admissionIdentity(admitted(handle.client))
          .finally(() => (settled = true));
        await tick(20);
        expect(settled).toBe(false);
        answer();
        await expect(identity).resolves.toBe('key-mine');
        await connections.dispose();
      });

      it('a handle from a replaced connection is unsettled (retry), never admitted or refused', async () => {
        const { daemon, connections, route } = harness({
          custody: () => Promise.resolve(holding(mine)),
        });
        const owner = new AbortController().signal;
        const first = await connections.get(
          caller('electron-main:mcp-account'),
          owner,
        );
        const stale = admitted(first.client);
        await expect(route.admissionIdentity(stale)).resolves.toBe('key-mine');
        for (const socket of Array.from(daemon.sockets)) socket.drop();
        await tick(50);
        const fresh = await connections.get(
          caller('electron-main:mcp-account'),
          owner,
        );
        await expect(
          route.admissionIdentity(admitted(fresh.client)),
        ).resolves.toBe('key-mine');
        await expect(route.admissionIdentity(stale)).resolves.toBeUndefined();
        expect(route.admissionRefused(stale)).toBe(false);
        expect(route.provisioned(stale)).toBe(false);
        await connections.dispose();
      });
    });

    it('keeps window, relay and daemon-keyed callers off the shared session', async () => {
      const daemon = fakeDaemon();
      const connections = service(daemon);
      const owner = new AbortController().signal;
      await connections.get(caller('electron-main:chat-reads'), owner);
      const apart = [
        'electron-web-contents:7',
        'renderer-relay:4b8c',
        'electron-main:feature-flags-relay',
        'electron-main:workspace-preflight',
        'electron-main:approval-host',
        'electron-main:chat-scope',
        'electron-main:terminals',
        'electron-main:pipeline-definitions',
        'electron-main:worktree-reads:0123456789abcdef',
        'electron-main:preferences:3f1d',
        // An id nobody reviewed stays isolated.
        'electron-main:not-reviewed',
      ];
      for (const id of apart) await connections.get(caller(id), owner);
      expect(daemon.leases).toEqual([expect.stringMatching(PEER), ...apart]);
      await connections.dispose();
    });

    it('bounds every session at once, windows and chats included', async () => {
      const daemon = fakeDaemon();
      const connections = service(daemon);
      for (let i = 1; i <= 80; i += 1) {
        const window = new AbortController().signal;
        for (const grants of GRANT_SETS)
          await connections.get(
            caller(`electron-web-contents:${i}`, grants),
            window,
          );
        await connections.get(
          caller(`electron-main:worktree-reads:${String(i).padStart(16, '0')}`),
          window,
        );
        await connections.get(caller(`renderer-relay:${i}`), window);
        await connections.get(caller(`electron-main:unreviewed-${i}`), window);
        await connections.get(caller('electron-main:chat-reads'), window);
        expect(daemon.live()).toBeLessThanOrEqual(ELECTRON_DAEMON_MAX_SESSIONS);
      }
      // A third of the daemon's live-client cap (96), with room for the owner
      // session, recovery probes, CLI and workers.
      expect(ELECTRON_DAEMON_MAX_SESSIONS).toBeLessThanOrEqual(32);
      await connections.dispose();
    });

    it('evicts an idle window or relay session, never the shared one', async () => {
      const daemon = fakeDaemon();
      const connections = service(daemon, { idleSessionMs: 40 });
      const owner = new AbortController().signal;
      const shared = await connections.get(
        caller('electron-main:chat-reads'),
        owner,
      );
      const relay = await connections.get(caller('renderer-relay:1'), owner);
      expect(daemon.live()).toBe(2);
      await tick(200);
      expect(relay.signal.aborted).toBe(true);
      expect(shared.signal.aborted).toBe(false);
      expect(daemon.live()).toBe(1);
      // The next call reattaches.
      const again = await connections.get(caller('renderer-relay:1'), owner);
      expect(again.signal.aborted).toBe(false);
      await connections.dispose();
    });

    it("one route's owner closing leaves the shared socket to every other route", async () => {
      const daemon = fakeDaemon();
      const connections = service(daemon);
      const a = new AbortController();
      const b = new AbortController();
      const first = await connections.get(
        caller('electron-main:chat-reads'),
        a.signal,
      );
      const second = await connections.get(
        caller('electron-main:config-reads'),
        b.signal,
      );
      a.abort();
      await tick();
      expect(first.signal.aborted).toBe(true);
      expect(() => first.client).toThrow();
      expect(second.signal.aborted).toBe(false);
      await first.close();
      expect(second.signal.aborted).toBe(false);
      expect(daemon.live()).toBe(1);
      await connections.dispose();
    });

    it('a lost shared lease aborts every route, which reattach on one socket', async () => {
      const daemon = fakeDaemon();
      const connections = service(daemon);
      const owner = new AbortController().signal;
      const views = await Promise.all(
        POOLED_IDS.slice(0, 20).map((id) => connections.get(caller(id), owner)),
      );
      expect(daemon.live()).toBeLessThanOrEqual(2);
      // A route's close is a release: the socket stays for the others.
      const before = daemon.live();
      await views[0].close();
      expect(views[1].signal.aborted).toBe(false);
      expect(daemon.live()).toBe(before);
      // The daemon drops the socket: every route rides one replacement.
      for (const socket of Array.from(daemon.sockets)) socket.drop();
      await tick(50);
      const again = await Promise.all(
        POOLED_IDS.slice(0, 20).map((id) => connections.get(caller(id), owner)),
      );
      for (const view of again) {
        expect(view.signal.aborted).toBe(false);
        await expect(
          (view.client as unknown as { query: FakeClient['query'] }).query(
            'core.runtime.read',
            {},
          ),
        ).resolves.toEqual({ ok: true });
      }
      expect(daemon.live()).toBe(before);
      await connections.dispose();
    });

    it('counts a closing session until its socket is really gone', async () => {
      const daemon = fakeDaemon();
      const connections = createElectronDaemonConnectionService<never>({
        enabled: true,
        authorityId: AUTHORITY,
        attach: daemon.attach as never,
        // Cleanup gives up waiting long before the stalled release ends.
        cleanupTimeoutMs: 20,
        maxSessions: 2,
      });
      const owner = new AbortController().signal;
      await connections.get(caller('electron-web-contents:1'), owner);
      await connections.get(caller('electron-web-contents:2'), owner);
      const releases = daemon.stallReleases();
      let opened = false;
      const third = connections
        .get(caller('electron-web-contents:3'), owner)
        .then((session) => {
          opened = true;
          return session;
        });
      await tick(150);
      // The evicted session's socket is still open: no replacement yet.
      expect(daemon.live()).toBeLessThanOrEqual(2);
      expect(opened).toBe(false);
      releases.open();
      const session = await third;
      expect(session.signal.aborted).toBe(false);
      expect(daemon.live()).toBeLessThanOrEqual(2);
      await connections.dispose();
    });

    it('counts a closed session until its socket physically closes', async () => {
      const daemon = fakeDaemon();
      const connections = createElectronDaemonConnectionService<never>({
        enabled: true,
        authorityId: AUTHORITY,
        attach: daemon.attach as never,
        cleanupTimeoutMs: 20,
        maxSessions: 2,
      });
      const owner = new AbortController().signal;
      await connections.get(caller('electron-web-contents:1'), owner);
      const ended = new AbortController();
      await connections.get(caller('electron-web-contents:2'), ended.signal);
      const transports = daemon.stallTransports();
      // Its owner ends: the session's cleanup finishes, its socket lingers.
      ended.abort();
      await tick(50);
      let opened = false;
      const third = connections
        .get(caller('electron-web-contents:3'), owner)
        .then((session) => {
          opened = true;
          return session;
        });
      await tick(150);
      expect(daemon.live()).toBeLessThanOrEqual(2);
      expect(opened).toBe(false);
      transports.open();
      await third;
      expect(daemon.live()).toBeLessThanOrEqual(2);
      await connections.dispose();
    });

    it('counts a socket whose attach failed its checks until it closes', async () => {
      const daemon = fakeDaemon();
      const connections = createElectronDaemonConnectionService<never>({
        enabled: true,
        authorityId: AUTHORITY,
        attach: daemon.attach as never,
        cleanupTimeoutMs: 20,
        maxSessions: 1,
      });
      const owner = new AbortController().signal;
      const transports = daemon.stallTransports();
      daemon.failNextVerify();
      await expect(
        connections.get(caller('electron-web-contents:1'), owner),
      ).rejects.toBeDefined();
      let opened = false;
      const next = connections
        .get(caller('electron-web-contents:2'), owner)
        .then((session) => {
          opened = true;
          return session;
        });
      await tick(150);
      expect(daemon.live()).toBeLessThanOrEqual(1);
      expect(opened).toBe(false);
      transports.open();
      await next;
      expect(daemon.live()).toBeLessThanOrEqual(1);
      await connections.dispose();
    });

    it('counts a socket that failed to initialize until it closes', async () => {
      const daemon = fakeDaemon();
      const connections = createElectronDaemonConnectionService<never>({
        enabled: true,
        authorityId: AUTHORITY,
        attach: daemon.attach as never,
        cleanupTimeoutMs: 20,
        maxSessions: 1,
      });
      const owner = new AbortController().signal;
      const transports = daemon.stallTransports();
      daemon.failNextInitialize();
      await expect(
        connections.get(caller('electron-web-contents:1'), owner),
      ).rejects.toBeDefined();
      let opened = false;
      const next = connections
        .get(caller('electron-web-contents:2'), owner)
        .then((session) => {
          opened = true;
          return session;
        });
      await tick(150);
      expect(daemon.live()).toBeLessThanOrEqual(1);
      expect(opened).toBe(false);
      transports.open();
      await next;
      expect(daemon.live()).toBeLessThanOrEqual(1);
      await connections.dispose();
    });

    it('a lease reconnect dials only once the lost socket has closed', async () => {
      const daemon = fakeDaemon();
      const connections = service(daemon);
      const owner = new AbortController().signal;
      await connections.get(caller('electron-main:chat-reads'), owner);
      expect(daemon.live()).toBe(1);
      const attachesBefore = daemon.attaches();
      const transports = daemon.stallTransports();
      for (const socket of Array.from(daemon.sockets)) socket.drop();
      await tick(150);
      // The lost socket still holds its daemon slot: no second dial yet.
      expect(daemon.live()).toBeLessThanOrEqual(1);
      expect(daemon.attaches()).toBe(attachesBefore);
      transports.open();
      await tick(100);
      const again = await connections.get(
        caller('electron-main:chat-reads'),
        owner,
      );
      expect(again.signal.aborted).toBe(false);
      expect(daemon.live()).toBe(1);
      await connections.dispose();
    });

    it("a launcher retry dials only once the attach's refused socket has closed", async () => {
      const daemon = fakeDaemon();
      const connections = createElectronDaemonConnectionService<never>({
        enabled: true,
        authorityId: AUTHORITY,
        attach: daemon.attach as never,
        maxSessions: 1,
      });
      const owner = new AbortController().signal;
      const transports = daemon.stallTransports();
      daemon.retryNextDial();
      let opened = false;
      const pending = connections
        .get(caller('electron-web-contents:1'), owner)
        .then((session) => {
          opened = true;
          return session;
        });
      await tick(150);
      expect(daemon.live()).toBeLessThanOrEqual(1);
      expect(opened).toBe(false);
      transports.open();
      await pending;
      expect(daemon.live()).toBe(1);
      await connections.dispose();
    });

    it('a dial gate settled by physical closure leaves no abort listener behind', async () => {
      // Pass-through spies: abort listeners still registered on the signals
      // the session hands its attaches and dial gates (its own lifetime).
      const watched = new Set<AbortSignal>();
      const addSpy = jest.spyOn(AbortSignal.prototype, 'addEventListener');
      const removeSpy = jest.spyOn(
        AbortSignal.prototype,
        'removeEventListener',
      );
      const live = (): number => {
        const listeners = new Map<AbortSignal, Set<unknown>>();
        addSpy.mock.calls.forEach(([type, listener], i) => {
          const signal = addSpy.mock.contexts[i] as AbortSignal;
          if (type !== 'abort' || !listener) return;
          const set = listeners.get(signal) ?? new Set();
          set.add(listener);
          listeners.set(signal, set);
        });
        removeSpy.mock.calls.forEach(([type, listener], i) => {
          const signal = removeSpy.mock.contexts[i] as AbortSignal;
          if (type === 'abort') listeners.get(signal)?.delete(listener);
        });
        return Array.from(listeners).reduce(
          (sum, [signal, set]) =>
            signal.aborted || !watched.has(signal) ? sum : sum + set.size,
          0,
        );
      };
      // Each dial gate gets its own attempt signal, as production's attach
      // setup does, so the cleanup must reach both it and the lifetime.
      const gates = new Set<AbortSignal>();
      const gateWaits = (): number =>
        addSpy.mock.calls.filter(
          ([type], i) =>
            type === 'abort' &&
            gates.has(addSpy.mock.contexts[i] as AbortSignal),
        ).length;
      const daemon = fakeDaemon();
      const attach: typeof daemon.attach = (
        signal,
        connected,
        opened,
        beforeDial,
      ) => {
        watched.add(signal);
        return daemon.attach(
          signal,
          connected,
          opened,
          beforeDial &&
            (() => {
              const attempt = new AbortController().signal;
              watched.add(attempt);
              gates.add(attempt);
              return beforeDial(attempt);
            }),
        );
      };
      const connections = createElectronDaemonConnectionService<never>({
        enabled: true,
        authorityId: AUTHORITY,
        attach: attach as never,
        maxSessions: 1,
      });
      try {
        const owner = new AbortController().signal;
        const recover = async (): Promise<void> => {
          const transports = daemon.stallTransports();
          // The reconnect's attach also retries its dial once, so both the
          // attach's own wait and the launcher's dial gate run each time.
          daemon.retryNextDial();
          for (const socket of Array.from(daemon.sockets)) socket.drop();
          await tick(20);
          transports.open();
          await tick(20);
          await connections.get(caller('electron-main:chat-reads'), owner);
        };
        await connections.get(caller('electron-main:chat-reads'), owner);
        await recover();
        const afterOne = live();
        const waitsBefore = gateWaits();
        for (let i = 0; i < 5; i += 1) await recover();
        // Every recovery's dial really waited on its closing socket...
        expect(gateWaits()).toBeGreaterThanOrEqual(waitsBefore + 5);
        // ...and none keeps its waiter on the lifetime or attempt signal.
        expect(live()).toBe(afterOne);
      } finally {
        await connections.dispose();
        addSpy.mockRestore();
        removeSpy.mockRestore();
      }
    });

    it('a budget wait leaves no reaction behind on any promise that outlives it', async () => {
      // Pass-through spy: every `then` (Promise.race subscribes through it)
      // with the promise it was called on. A reaction on a promise that is
      // still pending stays retained until that promise settles.
      const thenSpy = jest.spyOn(Promise.prototype, 'then');
      /** The most reactions any one still-pending promise gained since `from`. */
      const retained = (from: number): number => {
        const counts = new Map<Promise<unknown>, number>();
        for (const context of thenSpy.mock.contexts.slice(from)) {
          const promise = context as Promise<unknown>;
          counts.set(promise, (counts.get(promise) ?? 0) + 1);
        }
        let most = 0;
        for (const [promise, count] of counts)
          if (inspect(promise).includes('<pending>'))
            most = Math.max(most, count);
        return most;
      };
      const daemon = fakeDaemon();
      const connections = createElectronDaemonConnectionService<never>({
        enabled: true,
        authorityId: AUTHORITY,
        attach: daemon.attach as never,
        maxSessions: 1,
      });
      try {
        const owner = new AbortController().signal;
        await connections.get(caller('electron-web-contents:1'), owner);
        const from = thenSpy.mock.calls.length;
        // Each get waits for the other window's evicted session to drain.
        await connections.get(caller('electron-web-contents:2'), owner);
        const afterOne = retained(from);
        for (let i = 0; i < 6; i += 1)
          await connections.get(
            caller(`electron-web-contents:${i % 2 === 0 ? 1 : 2}`),
            owner,
          );
        // Every get really opened a new session past the budget...
        expect(daemon.attaches()).toBe(8);
        expect(daemon.live()).toBe(1);
        // ...and no wait left its reaction on a promise that lives on.
        expect(retained(from)).toBe(afterOne);
      } finally {
        thenSpy.mockRestore();
        await connections.dispose();
      }
    });

    it('budget waiters behind a stalled drain add no listener or reaction each', async () => {
      const addSpy = jest.spyOn(AbortSignal.prototype, 'addEventListener');
      const removeSpy = jest.spyOn(
        AbortSignal.prototype,
        'removeEventListener',
      );
      /** Abort listeners added since `from` and still on a live signal. */
      const listening = (from: number): number => {
        const live = new Map<AbortSignal, Set<unknown>>();
        addSpy.mock.calls.forEach(([type, listener], i) => {
          const signal = addSpy.mock.contexts[i] as AbortSignal;
          if (i < from || type !== 'abort' || !listener) return;
          live.set(signal, (live.get(signal) ?? new Set()).add(listener));
        });
        removeSpy.mock.calls.forEach(([type, listener], i) => {
          const signal = removeSpy.mock.contexts[i] as AbortSignal;
          if (type === 'abort') live.get(signal)?.delete(listener);
        });
        let count = 0;
        for (const [signal, set] of live)
          if (!signal.aborted) count += set.size;
        return count;
      };
      const thenSpy = jest.spyOn(Promise.prototype, 'then');
      /** The most reactions any one still-pending promise gained since `from`. */
      const retained = (from: number): number => {
        const counts = new Map<Promise<unknown>, number>();
        for (const context of thenSpy.mock.contexts.slice(from)) {
          const promise = context as Promise<unknown>;
          counts.set(promise, (counts.get(promise) ?? 0) + 1);
        }
        let most = 0;
        for (const [promise, count] of counts)
          if (inspect(promise).includes('<pending>'))
            most = Math.max(most, count);
        return most;
      };
      const daemon = fakeDaemon();
      const connections = createElectronDaemonConnectionService<never>({
        enabled: true,
        authorityId: AUTHORITY,
        attach: daemon.attach as never,
        maxSessions: 1,
      });
      const transports = daemon.stallTransports();
      try {
        const owner = new AbortController().signal;
        await connections.get(caller('electron-web-contents:1'), owner);
        const from = thenSpy.mock.calls.length;
        const fromListeners = addSpy.mock.calls.length;
        // The first waiter evicts window 1, whose socket then stays open.
        const waiters = [
          connections
            .get(caller('electron-web-contents:2'), owner)
            .catch((error: unknown) => error),
        ];
        await tick(20);
        const afterOne = retained(from);
        const listenersAfterOne = listening(fromListeners);
        // Eleven more windows wait on that same drain.
        for (let i = 3; i <= 13; i += 1)
          waiters.push(
            connections
              .get(caller(`electron-web-contents:${i}`), owner)
              .catch((error: unknown) => error),
          );
        await tick(20);
        expect(daemon.live()).toBe(1);
        expect(daemon.attaches()).toBe(1);
        // More waiters add no abort listener to any signal...
        expect(listening(fromListeners)).toBe(listenersAfterOne);
        // ...and retain nothing more on the drain.
        expect(retained(from)).toBe(afterOne);
        transports.open();
        await Promise.all(waiters);
        // The drain woke every waiter; still one socket at a time.
        expect(daemon.attaches()).toBe(2);
        expect(daemon.live()).toBe(1);
      } finally {
        thenSpy.mockRestore();
        addSpy.mockRestore();
        removeSpy.mockRestore();
        transports.open();
        await connections.dispose();
      }
    });

    it("another session's drain never makes a waiter close more than its one victim", async () => {
      const daemon = fakeDaemon();
      const connections = createElectronDaemonConnectionService<never>({
        enabled: true,
        authorityId: AUTHORITY,
        attach: daemon.attach as never,
        maxSessions: 3,
      });
      const first = daemon.stallTransports();
      let second: { open: () => void } | undefined;
      try {
        const owner = new AbortController().signal;
        const sessions = [];
        for (let i = 1; i <= 3; i += 1) {
          sessions.push(
            await connections.get(caller(`electron-web-contents:${i}`), owner),
          );
          await tick(5);
        }
        await tick(1_100);
        // Window 4 evicts window 1, whose socket waits on the first gate.
        const fourth = connections.get(
          caller('electron-web-contents:4'),
          owner,
        );
        await tick(20);
        // Window 5 evicts window 2, whose socket waits on its own gate.
        second = daemon.stallTransports();
        const fifth = connections.get(caller('electron-web-contents:5'), owner);
        await tick(20);
        expect(sessions.map((s) => s.signal.aborted)).toEqual([
          true,
          true,
          false,
        ]);
        // Only window 1 closes: window 4 takes its slot, and window 5 keeps
        // waiting for its own victim instead of closing window 3 too.
        first.open();
        await fourth;
        await tick(20);
        expect(sessions[2].signal.aborted).toBe(false);
        expect(daemon.live()).toBe(3);
        second.open();
        await fifth;
        expect(sessions[2].signal.aborted).toBe(false);
        expect(daemon.attaches()).toBe(5);
        expect(daemon.live()).toBe(3);
      } finally {
        first.open();
        second?.open();
        await connections.dispose();
      }
    });

    it.each([
      ['while it waits', false],
      ["from the evicted session's own close", true],
    ])(
      'disposal %s ends a budget wait as cancelled and still waits for its socket',
      async (_when, fromClose) => {
        const daemon = fakeDaemon();
        const connections = createElectronDaemonConnectionService<never>({
          enabled: true,
          authorityId: AUTHORITY,
          attach: daemon.attach as never,
          maxSessions: 1,
        });
        const owner = new AbortController().signal;
        const first = await connections.get(
          caller('electron-web-contents:1'),
          owner,
        );
        const transports = daemon.stallTransports();
        // A close handler may dispose before the waiter starts listening.
        let disposing: Promise<void> | undefined;
        if (fromClose)
          first.signal.addEventListener(
            'abort',
            () => {
              disposing = connections.dispose();
            },
            { once: true },
          );
        try {
          const waiting = connections
            .get(caller('electron-web-contents:2'), owner)
            .catch((error: unknown) => error);
          await tick(20);
          // The re-entrant case really disposed from inside the eviction.
          expect(disposing !== undefined).toBe(fromClose);
          disposing ??= connections.dispose();
          let disposed = false;
          void disposing.then(() => {
            disposed = true;
          });
          // The waiter is refused as cancelled while the socket lingers...
          expect(await waiting).toMatchObject({
            payload: { kind: 'cancelled' },
          });
          expect(daemon.live()).toBe(1);
          await tick(20);
          expect(disposed).toBe(false);
          // ...and disposal ends only once it physically closes.
          transports.open();
          await disposing;
          expect(daemon.live()).toBe(0);
          expect(daemon.attaches()).toBe(1);
        } finally {
          transports.open();
          await connections.dispose();
        }
      },
    );

    it('a caller whose owner aborted is refused as cancelled without closing an idle session', async () => {
      const daemon = fakeDaemon();
      const connections = createElectronDaemonConnectionService<never>({
        enabled: true,
        authorityId: AUTHORITY,
        attach: daemon.attach as never,
        maxSessions: 2,
      });
      const owner = new AbortController().signal;
      const replaced = await connections.get(
        caller('electron-web-contents:1'),
        owner,
      );
      await tick(5);
      const idleWindow = await connections.get(
        caller('electron-web-contents:2'),
        owner,
      );
      await tick(1_100);
      const transports = daemon.stallTransports();
      try {
        // A new owner replaces window 1, whose socket lingers on the gate,
        // so the budget is still full once its close resolves...
        const replacing = new AbortController();
        // ...by when the new owner has already gone.
        replaced.signal.addEventListener('abort', () => replacing.abort(), {
          once: true,
        });
        const refused = connections
          .get(caller('electron-web-contents:1'), replacing.signal)
          .catch((error: unknown) => error);
        await tick(20);
        expect(replaced.signal.aborted).toBe(true);
        expect(idleWindow.signal.aborted).toBe(false);
        transports.open();
        expect(await refused).toMatchObject({
          payload: { kind: 'cancelled' },
        });
        expect(idleWindow.signal.aborted).toBe(false);
        expect(daemon.attaches()).toBe(2);
      } finally {
        transports.open();
        await connections.dispose();
      }
    });

    it('a replaced session is counted once while it closes', async () => {
      const daemon = fakeDaemon();
      const connections = createElectronDaemonConnectionService<never>({
        enabled: true,
        authorityId: AUTHORITY,
        attach: daemon.attach as never,
        maxSessions: 3,
      });
      const owner = new AbortController().signal;
      const first = await connections.get(
        caller('electron-web-contents:1'),
        owner,
      );
      await connections.get(
        caller('electron-web-contents:2'),
        new AbortController().signal,
      );
      await tick(1_100);
      const releases = daemon.stallReleases();
      // The same caller under a new owner replaces its session.
      const replaced = connections.get(
        caller('electron-web-contents:2'),
        new AbortController().signal,
      );
      await tick(20);
      // Two sockets are open; a third fits without closing the idle one.
      await connections.get(caller('electron-web-contents:3'), owner);
      expect(first.signal.aborted).toBe(false);
      releases.open();
      await replaced;
      await connections.dispose();
    });

    it("an owner's cancellation wins over a failed shared setup", async () => {
      const daemon = fakeDaemon();
      const connections = service(daemon);
      const gate = daemon.stallAttaches();
      const route = new AbortController();
      const pending = connections.get(
        caller('electron-main:chat-reads'),
        route.signal,
      );
      const other = connections
        .get(caller('electron-main:config-reads'), new AbortController().signal)
        .catch((error: unknown) => error);
      await tick(10);
      route.abort();
      daemon.failAttaches();
      gate.open();
      // No fallback for a route that already ended.
      await expect(pending).rejects.toMatchObject({
        payload: { kind: 'cancelled' },
      });
      // A live route still sees the setup failure itself.
      expect(await other).not.toMatchObject({
        payload: { kind: 'cancelled' },
      });
      await connections.dispose();
    });

    it('a released stream or registration lets an idle session close again', async () => {
      const daemon = fakeDaemon();
      const connections = service(daemon, { idleSessionMs: 40 });
      const owner = new AbortController().signal;
      const relay = await connections.get(caller('renderer-relay:9'), owner);
      const remove = relay.lease.register('watch', () => Promise.resolve());
      await tick(150);
      expect(relay.signal.aborted).toBe(false);
      remove();
      await tick(150);
      expect(relay.signal.aborted).toBe(true);
      await connections.dispose();
    });

    it("a route's ended owner fences its answers and closes its streams, never the shared socket", async () => {
      const daemon = fakeDaemon();
      const connections = service(daemon);
      const route = new AbortController();
      const other = await connections.get(
        caller('electron-main:config-reads'),
        new AbortController().signal,
      );
      const mine = await connections.get(
        caller('electron-main:chat-reads'),
        route.signal,
      );
      const client = mine.client as unknown as FakeClient;
      const answer = client.query('slow', {});
      await client.openStream('core.events.subscribe', {});
      expect(daemon.openStreams()).toBe(1);
      route.abort();
      daemon.answerSlow();
      await expect(answer).rejects.toMatchObject({
        payload: { kind: 'cancelled' },
      });
      expect(daemon.openStreams()).toBe(0);
      await expect(
        (other.client as unknown as FakeClient).query('core.runtime.read', {}),
      ).resolves.toEqual({ ok: true });
      await connections.dispose();
    });

    it('a stalled events session never holds up calls on the other', async () => {
      const daemon = fakeDaemon();
      const connections = service(daemon);
      const owner = new AbortController().signal;
      await connections.get(caller('electron-main:chat-reads'), owner);
      const gate = daemon.stallAttaches();
      void connections
        .get(caller('electron-main:operation-reads'), owner)
        .catch(() => undefined);
      await tick(10);
      const calls = connections.get(
        caller('electron-main:config-reads'),
        owner,
      );
      const outcome = await Promise.race([
        calls.then(() => 'served'),
        tick(200).then(() => 'blocked'),
      ]);
      expect(outcome).toBe('served');
      gate.open();
      await connections.dispose();
    });

    it('a closed stream lets an idle session close again', async () => {
      const daemon = fakeDaemon();
      const connections = service(daemon, { idleSessionMs: 40 });
      const owner = new AbortController().signal;
      const relay = await connections.get(caller('renderer-relay:8'), owner);
      const stream = await (relay.client as unknown as FakeClient).openStream(
        'core.events.subscribe',
        {},
      );
      await tick(150);
      expect(relay.signal.aborted).toBe(false);
      stream.close();
      await tick(150);
      expect(relay.signal.aborted).toBe(true);
      await connections.dispose();
    });

    it('an owner that ends while the shared session is set up gets no handle', async () => {
      const daemon = fakeDaemon();
      const connections = service(daemon);
      const gate = daemon.stallAttaches();
      const route = new AbortController();
      const pending = connections.get(
        caller('electron-main:chat-reads'),
        route.signal,
      );
      await tick(10);
      route.abort();
      gate.open();
      await expect(pending).rejects.toMatchObject({
        payload: { kind: 'cancelled' },
      });
      // The shared session itself stays for other routes.
      const other = await connections.get(
        caller('electron-main:config-reads'),
        new AbortController().signal,
      );
      expect(other.signal.aborted).toBe(false);
      expect(daemon.live()).toBe(1);
      await connections.dispose();
    });

    it('never closes a busy, pinned or shared session to make room', async () => {
      const daemon = fakeDaemon();
      const connections = createElectronDaemonConnectionService<never>({
        enabled: true,
        authorityId: AUTHORITY,
        attach: daemon.attach as never,
        cleanupTimeoutMs: 1_000,
        maxSessions: 4,
      });
      const owner = new AbortController().signal;
      const shared = await connections.get(
        caller('electron-main:chat-reads'),
        owner,
      );
      const pinned = await connections.get(
        caller('electron-main:chat-scope'),
        owner,
      );
      const busy = await connections.get(
        caller('electron-web-contents:1'),
        owner,
      );
      // A window holding a lease registration (a watch) is busy.
      busy.lease.register('watch', () => Promise.resolve());
      const idleWindow = await connections.get(
        caller('electron-web-contents:2'),
        owner,
      );
      // Full: the idle window makes room.
      await connections.get(caller('electron-web-contents:3'), owner);
      expect(idleWindow.signal.aborted).toBe(true);
      for (const kept of [shared, pinned, busy])
        expect(kept.signal.aborted).toBe(false);
      // Full of sessions that may not close: refused, never past the budget.
      const three = await connections.get(
        caller('electron-web-contents:3'),
        owner,
      );
      three.lease.register('watch', () => Promise.resolve());
      await expect(
        connections.get(caller('electron-web-contents:4'), owner),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      expect(daemon.live()).toBeLessThanOrEqual(4);
      await connections.dispose();
    });
  });

  /**
   * #13219: panel layout rides the shared session, whose route close only
   * detaches. After owner credential adoption the route's reprobe must get a
   * fresh handshake (peer proof is checked at initialize), not the cached
   * pre-adoption socket, on that same shared lane.
   */
  describe('CAN-10106 shared-session owner handover (panel layout)', () => {
    const OP = 'core.panelLayout.mode.get';

    function harness(
      adoptOwner: () => Promise<unknown>,
      {
        older = false,
        wrap = (service) => service,
      }: {
        older?: boolean;
        /** What the routes see as their connection service. */
        wrap?: (
          service: ElectronDaemonConnectionService<never>,
        ) => ElectronDaemonConnectionService<never>;
      } = {},
    ): {
      daemon: ReturnType<typeof fakeDaemon>;
      connections: ElectronDaemonConnectionService<never>;
      routes: ReturnType<typeof createElectronDaemonRouteSessions<never>>;
      activate: () => void;
      adopt: () => void;
    } {
      const daemon = fakeDaemon();
      let activate = (): void => undefined;
      let adopted = false;
      // The handshake's manifest offers the op only to a proven peer, as of
      // the moment the socket initialized.
      const attach: typeof daemon.attach = async (...args) => {
        const proven = adopted;
        const client = await daemon.attach(...args);
        return Object.assign(client, {
          manifest: {
            has: (_kind: string, name: string): boolean =>
              !older && proven && name.startsWith('core.panelLayout.'),
          },
        });
      };
      const connections = createElectronDaemonConnectionService<never>({
        enabled: true,
        authorityId: AUTHORITY,
        attach: attach as never,
        cleanupTimeoutMs: 1_000,
      });
      const routed = wrap(connections);
      const routes = createElectronDaemonRouteSessions<never>({
        operations: [OP],
        clientInstanceId: 'electron-main:panel-layout',
        grants: ['core.panelLayout.read'] as never,
        selected: () => true,
        unavailable: () =>
          new CanopyOperationError({
            kind: 'unavailable',
            message: 'unavailable',
            retry: { kind: 'same_request' },
          }),
        notOffered: () =>
          new CanopyOperationError({
            kind: 'capability_unavailable',
            message: 'not offered',
            retry: { kind: 'never' },
          }),
        connections: () => routed,
        filesContext: () =>
          Promise.resolve({ authorityId: AUTHORITY, canonicalDataRoot: '/d' }),
        sameDataRoot: () => Promise.resolve(true),
        health: {
          isLatched: () => false,
          enableConsumer: () => undefined,
          noteFallback: () => undefined,
        },
        onLeaseActive: (listener) => {
          activate = listener;
          return (): void => undefined;
        },
        adoptOwner,
        isAnotherBuild: () => older,
      });
      return {
        daemon,
        connections,
        routes,
        activate: () => activate(),
        adopt: () => {
          adopted = true;
        },
      };
    }

    const query = (
      routes: ReturnType<typeof createElectronDaemonRouteSessions<never>>,
    ): Promise<unknown> =>
      routes.run(OP, (session) =>
        (session as unknown as { query: FakeClient['query'] }).query(OP, {}),
      );

    it('immediate adoption: the reprobe replaces the pre-adoption shared handshake', async () => {
      let adopt = (): void => undefined;
      const h = harness(() => {
        adopt();
        return Promise.resolve({});
      });
      adopt = h.adopt;
      // Two concurrent calls share one handover and one replacement.
      await expect(
        Promise.all([query(h.routes), query(h.routes)]),
      ).resolves.toEqual([{ ok: true }, { ok: true }]);
      // One shared socket: the stale one was replaced, not joined by another.
      expect(h.daemon.attaches()).toBe(2);
      expect(h.daemon.live()).toBe(1);
      expect(new Set(h.daemon.leases).size).toBe(1);
      expect(h.daemon.leases[0]).toMatch(PEER);
      // The fresh shared session is reused, never replaced again.
      await expect(query(h.routes)).resolves.toEqual({ ok: true });
      expect(h.daemon.attaches()).toBe(2);
      h.routes.resetForTests();
      await h.connections.dispose();
      expect(h.daemon.live()).toBe(0);
    });

    it('delayed adoption: the late reprobe refreshes the shared handshake and notifies recovery', async () => {
      let finishAdoption = (): void => undefined;
      let adopt = (): void => undefined;
      const h = harness(
        () =>
          new Promise((resolve) => {
            finishAdoption = (): void => {
              adopt();
              resolve({});
            };
          }),
      );
      adopt = h.adopt;
      h.routes.setHandoverBoundMsForTests(20);
      const recovered = jest.fn();
      h.routes.onOwnerAdopted(recovered);
      // The bounded handover times out: retryable, never capability_unavailable.
      await expect(query(h.routes)).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      finishAdoption();
      await tick(50);
      expect(recovered).toHaveBeenCalledTimes(1);
      expect(h.routes.ownerAdoptedGeneration()).toBe(1);
      await expect(query(h.routes)).resolves.toEqual({ ok: true });
      expect(h.daemon.attaches()).toBe(2);
      expect(h.daemon.live()).toBe(1);
      h.routes.resetForTests();
      await h.connections.dispose();
      expect(h.daemon.live()).toBe(0);
    });

    /** Another shared route's read, in flight on the shared socket. */
    async function otherRead(
      h: ReturnType<typeof harness>,
    ): Promise<{ read: Promise<unknown>; signal: AbortSignal }> {
      const other = await h.connections.get(
        caller('electron-main:config-reads'),
        new AbortController().signal,
      );
      const read = (other.client as unknown as FakeClient).query('slow', {});
      void read.catch(() => undefined);
      return { read, signal: other.signal };
    }

    it('failed adoption: retries stay retryable and never replace the shared session another route reads on', async () => {
      const h = harness(() => Promise.reject(new Error('claim failed')));
      const other = await otherRead(h);
      for (let i = 0; i < 3; i += 1)
        await expect(query(h.routes)).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
      // No credential changed, so the cached handshake is not stale.
      expect(h.daemon.attaches()).toBe(1);
      expect(other.signal.aborted).toBe(false);
      h.daemon.answerSlow();
      await expect(other.read).resolves.toEqual({ ok: true });
      h.routes.resetForTests();
      await h.connections.dispose();
      expect(h.daemon.live()).toBe(0);
    });

    it('older daemon: adoption replaces the pre-adoption session once; retries reuse the fresh one and keep another route reading', async () => {
      const h = harness(() => Promise.resolve({}), { older: true });
      await expect(query(h.routes)).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      expect(h.daemon.attaches()).toBe(2);
      const other = await otherRead(h);
      for (let i = 0; i < 3; i += 1)
        await expect(query(h.routes)).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
      // The post-replacement handshake is never named stale again.
      expect(h.daemon.attaches()).toBe(2);
      expect(other.signal.aborted).toBe(false);
      h.daemon.answerSlow();
      await expect(other.read).resolves.toEqual({ ok: true });
      h.routes.resetForTests();
      await h.connections.dispose();
      expect(h.daemon.live()).toBe(0);
    });

    it('adoption while another route reads: the handover stays retryable, then refreshes once the shared session is idle', async () => {
      let adopt = (): void => undefined;
      const h = harness(() => {
        adopt();
        return Promise.resolve({});
      });
      adopt = h.adopt;
      const other = await otherRead(h);
      await expect(query(h.routes)).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      expect(h.daemon.attaches()).toBe(1);
      expect(other.signal.aborted).toBe(false);
      h.daemon.answerSlow();
      await expect(other.read).resolves.toEqual({ ok: true });
      // Idle now: the one stale handshake is replaced and the route served.
      await expect(query(h.routes)).resolves.toEqual({ ok: true });
      expect(h.daemon.attaches()).toBe(2);
      expect(h.daemon.live()).toBe(1);
      h.routes.resetForTests();
      await h.connections.dispose();
      expect(h.daemon.live()).toBe(0);
    });

    it('delayed adoption while another route reads: the refresh waits for the read, then notifies recovery without another request', async () => {
      let finishAdoption = (): void => undefined;
      let adopt = (): void => undefined;
      const h = harness(
        () =>
          new Promise((resolve) => {
            finishAdoption = (): void => {
              adopt();
              resolve({});
            };
          }),
      );
      adopt = h.adopt;
      h.routes.setHandoverBoundMsForTests(20);
      const recovered = jest.fn();
      h.routes.onOwnerAdopted(recovered);
      const other = await otherRead(h);
      await expect(query(h.routes)).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      // Adoption lands while the other route's read is still in flight: the
      // shared socket is not replaced under it.
      finishAdoption();
      await tick(50);
      expect(h.daemon.attaches()).toBe(1);
      expect(other.signal.aborted).toBe(false);
      expect(recovered).not.toHaveBeenCalled();
      h.daemon.answerSlow();
      await expect(other.read).resolves.toEqual({ ok: true });
      await tick(50);
      // Idle now: the deferred refresh ran once and queued callers recover
      // with no further panel-layout request.
      expect(h.daemon.attaches()).toBe(2);
      expect(h.daemon.live()).toBe(1);
      expect(recovered).toHaveBeenCalledTimes(1);
      expect(h.routes.ownerAdoptedGeneration()).toBe(1);
      await expect(query(h.routes)).resolves.toEqual({ ok: true });
      expect(h.daemon.attaches()).toBe(2);
      h.routes.resetForTests();
      await h.connections.dispose();
      expect(h.daemon.live()).toBe(0);
    });

    it('delayed adoption: a read that settles between the busy refusal and the idle wait still refreshes once and notifies recovery', async () => {
      let finishAdoption = (): void => undefined;
      let adopt = (): void => undefined;
      const reading: { other?: Awaited<ReturnType<typeof otherRead>> } = {};
      let windows = 0;
      const h = harness(
        () =>
          new Promise((resolve) => {
            finishAdoption = (): void => {
              adopt();
              resolve({});
            };
          }),
        {
          // The other route's read settles after the shared session refused
          // the replacement as busy, before the refusal reaches the refresh.
          wrap: (service) =>
            new Proxy(service, {
              get(target, key): unknown {
                if (key !== 'get') return Reflect.get(target, key, target);
                return (
                  ...args: Parameters<typeof target.get>
                ): ReturnType<typeof target.get> =>
                  target.get(...args).catch(async (error: unknown) => {
                    const busy =
                      (error as { payload?: { kind?: string } }).payload
                        ?.kind === 'cancelled' &&
                      /in use/.test(String((error as Error).message));
                    if (busy && reading.other) {
                      windows += 1;
                      h.daemon.answerSlow();
                      await reading.other.read;
                    }
                    throw error;
                  });
              },
            }),
        },
      );
      adopt = h.adopt;
      h.routes.setHandoverBoundMsForTests(20);
      const recovered = jest.fn();
      h.routes.onOwnerAdopted(recovered);
      const other = await otherRead(h);
      reading.other = other;
      await expect(query(h.routes)).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      expect(h.daemon.attaches()).toBe(1);
      expect(other.signal.aborted).toBe(false);
      finishAdoption();
      await tick(50);
      // The window was driven once: the refusal came while the read was in
      // flight, and the read settled before the refresh could wait on it.
      expect(windows).toBe(1);
      // The other route's read was answered, never cancelled.
      await expect(other.read).resolves.toEqual({ ok: true });
      // Recovery without another panel-layout request: one replacement, one
      // notification.
      expect(h.daemon.attaches()).toBe(2);
      expect(h.daemon.live()).toBe(1);
      expect(recovered).toHaveBeenCalledTimes(1);
      expect(h.routes.ownerAdoptedGeneration()).toBe(1);
      await expect(query(h.routes)).resolves.toEqual({ ok: true });
      expect(h.daemon.attaches()).toBe(2);
      expect(recovered).toHaveBeenCalledTimes(1);
      h.routes.resetForTests();
      await h.connections.dispose();
      expect(h.daemon.live()).toBe(0);
    });

    /** Another shared route's handle with a read in flight it can end. */
    async function otherRoute(
      h: ReturnType<typeof harness>,
      id: string,
    ): Promise<{ read: Promise<unknown>; close: () => Promise<void> }> {
      const other = await h.connections.get(
        caller(id),
        new AbortController().signal,
      );
      const read = (other.client as unknown as FakeClient).query('slow', {});
      void read.catch(() => undefined);
      return { read, close: () => other.close() };
    }

    it('delayed adoption: a route that ends mid-read wakes the deferred refresh, which replaces once and notifies recovery', async () => {
      let finishAdoption = (): void => undefined;
      let adopt = (): void => undefined;
      const h = harness(
        () =>
          new Promise((resolve) => {
            finishAdoption = (): void => {
              adopt();
              resolve({});
            };
          }),
      );
      adopt = h.adopt;
      h.routes.setHandoverBoundMsForTests(20);
      const recovered = jest.fn();
      h.routes.onOwnerAdopted(recovered);
      const other = await otherRoute(h, 'electron-main:config-reads');
      await expect(query(h.routes)).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      finishAdoption();
      await tick(50);
      // Busy: the refresh waits on the shared session, nothing replaced.
      expect(h.daemon.attaches()).toBe(1);
      expect(recovered).not.toHaveBeenCalled();
      // The other route ends while its read is still unanswered: it no
      // longer counts as busy, so the waiting refresh must run now, not
      // when the panel-layout owner ends.
      await other.close();
      await tick(50);
      expect(h.daemon.attaches()).toBe(2);
      expect(h.daemon.live()).toBe(1);
      expect(recovered).toHaveBeenCalledTimes(1);
      expect(h.routes.ownerAdoptedGeneration()).toBe(1);
      await expect(query(h.routes)).resolves.toEqual({ ok: true });
      expect(h.daemon.attaches()).toBe(2);
      expect(recovered).toHaveBeenCalledTimes(1);
      h.daemon.answerSlow();
      h.routes.resetForTests();
      await h.connections.dispose();
      expect(h.daemon.live()).toBe(0);
    });

    it('delayed adoption: a route that ends mid-read never wakes the refresh while another route still reads', async () => {
      let finishAdoption = (): void => undefined;
      let adopt = (): void => undefined;
      const h = harness(
        () =>
          new Promise((resolve) => {
            finishAdoption = (): void => {
              adopt();
              resolve({});
            };
          }),
      );
      adopt = h.adopt;
      h.routes.setHandoverBoundMsForTests(20);
      const recovered = jest.fn();
      h.routes.onOwnerAdopted(recovered);
      const ending = await otherRoute(h, 'electron-main:config-reads');
      const reading = await otherRoute(h, 'electron-main:chat-reads');
      await expect(query(h.routes)).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      finishAdoption();
      await tick(50);
      await ending.close();
      await tick(50);
      // Still busy with the other read: the shared socket is not replaced.
      expect(h.daemon.attaches()).toBe(1);
      expect(recovered).not.toHaveBeenCalled();
      h.daemon.answerSlow();
      await expect(reading.read).resolves.toEqual({ ok: true });
      await tick(50);
      expect(h.daemon.attaches()).toBe(2);
      expect(recovered).toHaveBeenCalledTimes(1);
      h.routes.resetForTests();
      await h.connections.dispose();
      expect(h.daemon.live()).toBe(0);
    });

    it('immediate adoption while another route reads: recovery is notified once the read settles', async () => {
      let adopt = (): void => undefined;
      const h = harness(() => {
        adopt();
        return Promise.resolve({});
      });
      adopt = h.adopt;
      const recovered = jest.fn();
      h.routes.onOwnerAdopted(recovered);
      const other = await otherRead(h);
      await expect(query(h.routes)).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      expect(h.daemon.attaches()).toBe(1);
      expect(recovered).not.toHaveBeenCalled();
      h.daemon.answerSlow();
      await expect(other.read).resolves.toEqual({ ok: true });
      await tick(50);
      expect(h.daemon.attaches()).toBe(2);
      expect(h.daemon.live()).toBe(1);
      expect(recovered).toHaveBeenCalledTimes(1);
      h.routes.resetForTests();
      await h.connections.dispose();
      expect(h.daemon.live()).toBe(0);
    });

    const slowQuery = (
      routes: ReturnType<typeof createElectronDaemonRouteSessions<never>>,
    ): Promise<unknown> =>
      routes.run(OP, (session) =>
        (session as unknown as { query: FakeClient['query'] }).query(
          'slow',
          {},
        ),
      );

    it('a replacement session after a lost connection notifies recovery once, even with no later lease event (CAN-9910)', async () => {
      const h = harness(() => Promise.resolve({}));
      h.adopt();
      const recovered = jest.fn();
      h.routes.onOwnerAdopted(recovered);
      await expect(query(h.routes)).resolves.toEqual({ ok: true });
      // The first session is no recovery.
      expect(recovered).not.toHaveBeenCalled();
      // The socket drops under an in-flight call, which ends at its
      // deadline: a retryable failure.
      h.routes.setRpcTimeoutMsForTests(100);
      const reading = slowQuery(h.routes);
      for (const socket of [...h.daemon.sockets]) socket.drop();
      await expect(reading).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      expect(recovered).not.toHaveBeenCalled();
      // The next call opens a fresh session whose lease is already active:
      // that is the route recovering, told once.
      await expect(query(h.routes)).resolves.toEqual({ ok: true });
      expect(h.daemon.attaches()).toBe(2);
      expect(recovered).toHaveBeenCalledTimes(1);
      // Reusing it is no further recovery.
      await expect(query(h.routes)).resolves.toEqual({ ok: true });
      expect(recovered).toHaveBeenCalledTimes(1);
      h.routes.resetForTests();
      await h.connections.dispose();
      expect(h.daemon.live()).toBe(0);
    });

    it('a call that times out on a live session is no recovery when the next call reuses it (CAN-9910)', async () => {
      const h = harness(() => Promise.resolve({}));
      h.adopt();
      const recovered = jest.fn();
      h.routes.onOwnerAdopted(recovered);
      await expect(query(h.routes)).resolves.toEqual({ ok: true });
      h.routes.setRpcTimeoutMsForTests(100);
      // Several timeouts, the socket and its lease never replaced.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await expect(slowQuery(h.routes)).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
        await expect(query(h.routes)).resolves.toEqual({ ok: true });
      }
      expect(h.daemon.attaches()).toBe(1);
      expect(recovered).not.toHaveBeenCalled();
      h.daemon.answerSlow();
      h.routes.resetForTests();
      await h.connections.dispose();
      expect(h.daemon.live()).toBe(0);
    });

    it('an unrelated activation after renewal does not announce route recovery (CAN-9910)', async () => {
      const h = harness(() => Promise.resolve({}));
      h.adopt();
      const recovered = jest.fn();
      h.routes.onOwnerAdopted(recovered);
      const get = jest.spyOn(h.connections, 'get');
      try {
        await query(h.routes);
        const result = get.mock.results[0];
        if (result?.type !== 'return')
          throw new Error('expected a route session');
        const session = await result.value;
        const lease = session.lease.lease;
        if (!lease) throw new Error('expected an active lease');
        const current = jest.spyOn(session.lease, 'lease', 'get');
        current.mockReturnValue({ ...lease, revision: lease.revision + 1 });
        h.activate();
        expect(recovered).not.toHaveBeenCalled();
        h.routes.setRpcTimeoutMsForTests(100);
        await expect(slowQuery(h.routes)).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
        h.activate();
        expect(recovered).not.toHaveBeenCalled();
        current.mockReturnValue({ ...lease, leaseId: 'replacement' });
        h.activate();
        h.activate();
        await query(h.routes);
        expect(recovered).toHaveBeenCalledTimes(1);
      } finally {
        h.daemon.answerSlow();
        h.routes.resetForTests();
        await h.connections.dispose();
      }
    });

    it('route reset cancels a refresh deferred behind another route read', async () => {
      let adopt = (): void => undefined;
      const h = harness(() => {
        adopt();
        return Promise.resolve({});
      });
      adopt = h.adopt;
      const recovered = jest.fn();
      h.routes.onOwnerAdopted(recovered);
      const other = await otherRead(h);
      await expect(query(h.routes)).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      h.routes.resetForTests();
      h.daemon.answerSlow();
      await expect(other.read).resolves.toEqual({ ok: true });
      await tick(50);
      expect(h.daemon.attaches()).toBe(1);
      expect(recovered).not.toHaveBeenCalled();
      await h.connections.dispose();
      expect(h.daemon.live()).toBe(0);
    });
  });

  /**
   * CAN-9909 P4a: main's Codex seed publish on the real shared lane
   * (`electron-main:codex-seeds`). A reopened desktop's shared socket was
   * opened before it took the surviving daemon over, so its handshake lacks
   * the seed grant; only the host seams are stand-ins.
   */
  describe('CAN-9909 Codex seed publish on the shared lane after owner handover', () => {
    const SEED_OP = 'core.agent.codexReconstructionSeed.publish';
    const SEED_ID = 'd'.repeat(64);
    const ITEMS = [{ type: 'message', role: 'user', content: [] }];

    function seeds(): {
      daemon: ReturnType<typeof fakeDaemon>;
      connections: ElectronDaemonConnectionService<never>;
      publish: (items: readonly unknown[]) => Promise<string>;
    } {
      const daemon = fakeDaemon();
      let adopted = false;
      // The handshake offers the publish only to a proven peer, as of the
      // moment the socket initialized, and the daemon refuses it otherwise.
      const attach: typeof daemon.attach = async (...args) => {
        const proven = adopted;
        const client = await daemon.attach(...args);
        const instruction = client.instruction.bind(client);
        return Object.assign(client, {
          manifest: {
            has: (_kind: string, name: string): boolean =>
              proven && name === SEED_OP,
          },
          instruction: (
            name: string,
            params: Record<string, unknown>,
          ): Promise<unknown> =>
            name !== SEED_OP
              ? instruction(name, params)
              : proven
                ? Promise.resolve({ seedId: SEED_ID })
                : Promise.reject(
                    new CanopyClientError({
                      kind: 'capability_unavailable',
                      message: 'missing grant',
                      retry: { kind: 'never' },
                    }),
                  ),
        });
      };
      let connections = {} as ElectronDaemonConnectionService<never>;
      let publish: (items: readonly unknown[]) => Promise<string> = () =>
        Promise.reject(new Error('not loaded'));
      jest.isolateModules(() => {
        // The route's own module instance, so its busy refusal is the one
        // the route's sessions recognise.
        connections = jest
          .requireActual<
            typeof ConnectionModule
          >('../electron-daemon-connection')
          .createElectronDaemonConnectionService<never>({
            enabled: true,
            authorityId: AUTHORITY,
            attach: attach as never,
            cleanupTimeoutMs: 1_000,
          });
        jest.doMock('../electron-daemon-access', () => ({
          getElectronDaemonConnections: (): typeof connections => connections,
          getElectronDaemonFilesContext: (): Promise<object> =>
            Promise.resolve({
              authorityId: AUTHORITY,
              canonicalDataRoot: '/d',
            }),
          isAdmittedAnotherBuildDaemon: (): boolean => false,
          onElectronDaemonLeaseActive: (): (() => void) => (): void =>
            undefined,
        }));
        jest.doMock('../electron-daemon-health', () => ({
          getElectronDaemonHealth: (): object => ({
            isLatched: (): boolean => false,
          }),
        }));
        jest.doMock('../../lib/paths', () => ({
          getDataDir: (): string => '/d',
          isSameDataRoot: (a: string, b: string): Promise<boolean> =>
            Promise.resolve(a === b),
        }));
        // The file mocks the owner module; adoption proves the next socket.
        Object.assign(jest.requireMock<object>('../electron-daemon-owner'), {
          getDaemonOwnerSession: (): Promise<object> => {
            adopted = true;
            return Promise.resolve({});
          },
        });
        ({ publishCodexReconstructionSeedInDaemon: publish } =
          jest.requireActual<typeof SeedRouteModule>(
            '../daemon-codex-seed-route',
          ));
      });
      return { daemon, connections, publish };
    }

    afterEach(() => {
      releaseMocks([
        '../electron-daemon-access',
        '../electron-daemon-health',
        '../../lib/paths',
      ]);
    });

    it('replaces the pre-takeover shared handshake once after a verified adoption, then publishes on the fresh one', async () => {
      expect(electronMainClientLane('electron-main:codex-seeds')).toBe(
        'shared',
      );
      const s = seeds();
      await expect(s.publish(ITEMS)).resolves.toBe(SEED_ID);
      expect(s.daemon.attaches()).toBe(2);
      expect(s.daemon.live()).toBe(1);
      expect(s.daemon.leases.every((id) => PEER.test(id))).toBe(true);
      // The fresh handshake is reused, never replaced again.
      await expect(s.publish(ITEMS)).resolves.toBe(SEED_ID);
      expect(s.daemon.attaches()).toBe(2);
      await s.connections.dispose();
      expect(s.daemon.live()).toBe(0);
    });

    it('keeps another route reading: waits while the shared socket is busy, then publishes once it is idle', async () => {
      const s = seeds();
      const other = await s.connections.get(
        caller('electron-main:config-reads'),
        new AbortController().signal,
      );
      const read = (other.client as unknown as FakeClient).query('slow', {});
      void read.catch(() => undefined);
      let settled = false;
      const published = s.publish(ITEMS).finally(() => (settled = true));
      void published.catch(() => undefined);
      await tick(50);
      // Never refused on the busy socket, and the read is never cancelled.
      expect(settled).toBe(false);
      expect(other.signal.aborted).toBe(false);
      expect(s.daemon.attaches()).toBe(1);
      s.daemon.answerSlow();
      await expect(read).resolves.toEqual({ ok: true });
      await expect(published).resolves.toBe(SEED_ID);
      expect(s.daemon.attaches()).toBe(2);
      expect(s.daemon.live()).toBe(1);
      await s.connections.dispose();
      expect(s.daemon.live()).toBe(0);
    });
  });
});

/*
 * CAN-9910: the IPC_CHANNELS.automationsGenerateCron (automations:generate-cron)
 * and IPC_CHANNELS.automationsGenerateIfCommand (automations:generate-if-command)
 * handlers call these generators. Each sends one plain-data
 * worker.agent.helper.request on main's owner connection, through the real
 * portable helper route, on macOS, Linux and Windows; main checks the answer
 * and runs nothing itself, including on leased proxy routes.
 */
describe('automation generators on worker.agent.helper.request (CAN-9910)', () => {
  const instruction = jest.fn<
    Promise<unknown>,
    [string, Record<string, unknown>, unknown?]
  >();
  const inMain = jest.fn<Promise<unknown>, [Record<string, unknown>]>();
  const finalize = jest.fn<void, [string, string, string?, unknown?]>();
  const markRouted = jest.fn<void, [string, boolean, boolean]>();
  const routed = { aiCreditsRouted: false };
  const MOCKED_MODULES = [
    '../../ollama/helper-invocation',
    '../../helper-runs/helper-runs',
    '../../helper-runs/structured-helper-ports',
    '../../lib/preferences-store',
    '../../lib/helper-observed-task',
    '../../lib/main-process-logging',
    '../../lib/paths',
  ] as const;

  async function load(): Promise<{
    cron: typeof CronGeneratorModule;
    ifCommand: typeof IfCommandGeneratorModule;
  }> {
    let loaded:
      | {
          cron: typeof CronGeneratorModule;
          ifCommand: typeof IfCommandGeneratorModule;
        }
      | undefined;
    await jest.isolateModulesAsync(async () => {
      // The file mocks the owner module; the helper route asks it for main's
      // owner connection.
      Object.assign(jest.requireMock<object>('../electron-daemon-owner'), {
        ensureDaemonAgentOwnerSettlement: (): Promise<void> =>
          Promise.resolve(),
        getDaemonPipelineOwnerClient: (): Promise<object> =>
          Promise.resolve({ instruction }),
      });
      jest.doMock('../../ollama/helper-invocation', () => ({
        resolveHelperInvocation: jest.fn(() =>
          Promise.resolve({ dispose: (): void => undefined, ...routed }),
        ),
      }));
      jest.doMock('../../helper-runs/helper-runs', () => ({
        runStructuredHelperThroughWorker: inMain,
        runHelperThroughWorker: jest.fn(() => {
          throw new Error('no staged helper launch in main');
        }),
      }));
      jest.doMock('../../helper-runs/structured-helper-ports', () => ({
        helperRouteInvocationOptions: (): object => ({}),
      }));
      jest.doMock('../../lib/preferences-store', () => ({
        readLocalMemoryEnabledPreference: jest.fn(() => Promise.resolve(false)),
      }));
      jest.doMock('../../lib/helper-observed-task', () => ({
        startObservedHelperTask: jest.fn(),
        finalizeObservedHelperTask: finalize,
        markObservedHelperTaskAiCreditsRouted: markRouted,
      }));
      jest.doMock('../../lib/main-process-logging', () => ({
        logMainProcessWarn: jest.fn(),
      }));
      jest.doMock('../../lib/paths', () => ({
        getDataDir: (): string => '/data',
      }));
      loaded = {
        cron: await import('../../automations/cron-generator'),
        ifCommand: await import('../../automations/if-command-generator'),
      };
    });
    // The owner functions and factories above share this scope; drop the
    // graph from it so only the caller holds it.
    const generators = loaded;
    loaded = undefined;
    if (!generators) throw new Error('generators did not load');
    return generators;
  }

  beforeEach(() => {
    instruction.mockReset();
    inMain.mockReset();
    finalize.mockReset();
    markRouted.mockReset();
    routed.aiCreditsRouted = false;
  });

  afterAll(() => {
    releaseMocks(MOCKED_MODULES);
    const owner = jest.requireMock<Record<string, unknown>>(
      '../electron-daemon-owner',
    );
    delete owner.ensureDaemonAgentOwnerSettlement;
    owner.getDaemonPipelineOwnerClient = jest.fn();
  });

  it.each(['darwin', 'linux', 'win32'] as const)(
    'sends each generator to core-daemon as one portable request on %s and checks the answer in main',
    async (platform) => {
      mockHostPlatform.mockReturnValue(platform);
      const { cron, ifCommand } = await load();
      instruction
        .mockResolvedValueOnce({
          kind: 'cron_generation',
          candidates: [{ wrong: true }, { expression: ' 0 9 * * 1-5 ' }],
          usage: { inputTokens: 12, outputTokens: 3 },
        })
        .mockResolvedValueOnce({
          kind: 'automation_if_command_generation',
          candidates: [{ command: 'git diff --quiet || exit 0' }],
          usage: {},
        });
      await expect(
        cron.generateCronExpression({
          description: 'weekdays at nine',
          model: 'claude-haiku',
          thinkingLevel: 'low',
        }),
      ).resolves.toEqual({ expression: '0 9 * * 1-5' });
      await expect(
        ifCommand.generateAutomationIfCommand({
          description: 'only when there are changes',
          currentCommand: 'git status',
          model: 'gpt-5',
          thinkingLevel: 'medium',
        }),
      ).resolves.toEqual({ command: 'git diff --quiet || exit 0' });
      expect(instruction.mock.calls.map(([op]) => op)).toEqual([
        'worker.agent.helper.request',
        'worker.agent.helper.request',
      ]);
      const [cronRequest, ifRequest] = instruction.mock.calls.map(
        ([, request]) => request,
      );
      // The wire schema admits both: no cwd, env or route crosses.
      const { WorkerAgentHelperRequestParamsSchema } = jest.requireActual<
        typeof ProtocolCanopyCoreModule
      >('@canopy/protocol/canopy-core');
      for (const request of [cronRequest, ifRequest])
        expect(
          WorkerAgentHelperRequestParamsSchema.safeParse(request).success,
        ).toBe(true);
      expect(cronRequest).toMatchObject({
        version: 1,
        kind: 'cron_generation',
        model: 'claude-haiku',
        thinkingLevel: 'low',
        maxTurns: 1,
        localMemoryEnabled: false,
      });
      expect(String(cronRequest?.userMessage)).toContain('weekdays at nine');
      expect(ifRequest).toMatchObject({
        kind: 'automation_if_command_generation',
        model: 'gpt-5',
      });
      expect(String(ifRequest?.userMessage)).toContain('git status');
      expect(inMain).not.toHaveBeenCalled();
      // The Audit Trail row keeps the daemon's usage and its (daemon) route.
      expect(finalize.mock.calls[0]).toEqual([
        expect.stringMatching(/^helper:cron-generation:/),
        'success',
        undefined,
        { inputTokens: 12, outputTokens: 3 },
      ]);
      expect(
        markRouted.mock.calls.map(([, credits, proxy]) => [credits, proxy]),
      ).toEqual([
        [false, false],
        [false, false],
      ]);
    },
  );

  it('says why a schedule cannot be generated on a daemon in daemon custody, and sends nothing (CAN-10760)', async () => {
    const { cron } = await load();
    const { DaemonSelfCustodyHelperError } =
      await import('../daemon-agent-custody');
    const settle = jest.fn(() =>
      Promise.reject(new DaemonSelfCustodyHelperError()),
    );
    Object.assign(jest.requireMock<object>('../electron-daemon-owner'), {
      ensureDaemonAgentOwnerSettlement: settle,
    });
    await expect(
      cron.generateCronExpression({
        description: 'daily',
        model: 'claude-haiku',
        thinkingLevel: 'medium',
      }),
    ).rejects.toThrow('while the background service runs on its own');
    expect(settle).toHaveBeenCalledWith(expect.any(Function), {
      forHelper: true,
    });
    expect(instruction).not.toHaveBeenCalled();
    expect(inMain).not.toHaveBeenCalled();
  });

  it('fails a generation typed when the daemon is unreachable, and refuses an invalid answer, with nothing run in main', async () => {
    const { cron } = await load();
    instruction.mockRejectedValueOnce(new Error('socket closed'));
    await expect(
      cron.generateCronExpression({
        description: 'daily',
        model: 'claude-haiku',
        thinkingLevel: 'medium',
      }),
    ).rejects.toMatchObject({
      payload: { code: 'worker.agent.helperUnavailable' },
    });
    instruction.mockResolvedValueOnce({
      kind: 'cron_generation',
      candidates: [{ expression: 'every day' }],
      usage: {},
    });
    await expect(
      cron.generateCronExpression({
        description: 'daily',
        model: 'claude-haiku',
        thinkingLevel: 'medium',
      }),
    ).rejects.toThrow('Generated cron expression is invalid');
    expect(inMain).not.toHaveBeenCalled();
  });

  it('redeems a ticket only once in the bound scope and revokes an abandoned invocation', async () => {
    const { withHelperProxyTicket, takeHelperProxyTicket } =
      await import('../../lib/helper-proxy-ticket');
    const dispose = jest.fn();
    const request = {
      model: 'haiku',
      workspaceId: 'one',
      workOwner: null,
      routing: { onDeviceOnly: false },
    };
    const invocation = {
      harness: 'claude',
      providerType: 'claude',
      source: 'claude-managed',
      aiCreditsRouted: true,
      dispose,
      envOverride: {
        ANTHROPIC_BASE_URL: `http://127.0.0.1:8000/codex-gateway/${'a'.repeat(48)}`,
        ANTHROPIC_AUTH_TOKEN: 'canopy-loopback-broker',
        ANTHROPIC_API_KEY: '',
      },
    } as const;
    await withHelperProxyTicket(request, invocation, (proxyTicket) => {
      const claim = {
        ...request,
        routing: { ...request.routing, proxyTicket },
      };
      expect(() =>
        takeHelperProxyTicket({ ...claim, workspaceId: 'two' }),
      ).toThrow();
      expect(takeHelperProxyTicket(claim).route.leaseId).toBe(proxyTicket);
      expect(() => takeHelperProxyTicket(claim)).toThrow();
      return Promise.resolve();
    });
    expect(dispose).toHaveBeenCalledTimes(1);
    await expect(
      withHelperProxyTicket(request, invocation, () =>
        Promise.reject(new Error('lost')),
      ),
    ).rejects.toThrow('lost');
    expect(dispose).toHaveBeenCalledTimes(2);
  });

  it('leases a proxy to the daemon and records its route and usage for both generators', async () => {
    routed.aiCreditsRouted = true;
    const { ifCommand, cron } = await load();
    instruction
      .mockResolvedValueOnce({
        candidates: [{ command: 'exit 0' }],
        usage: { outputTokens: 5, totalCostUsd: 0.01 },
      })
      .mockResolvedValueOnce({
        candidates: [{ expression: '0 0 * * *' }],
        usage: {},
      });
    await expect(
      ifCommand.generateAutomationIfCommand({
        description: 'always',
        model: 'claude-haiku',
        thinkingLevel: 'medium',
      }),
    ).resolves.toEqual({ command: 'exit 0' });
    await expect(
      cron.generateCronExpression({
        description: 'daily',
        model: 'claude-haiku',
        thinkingLevel: 'medium',
      }),
    ).resolves.toEqual({ expression: '0 0 * * *' });
    expect(inMain).not.toHaveBeenCalled();
    expect(instruction).toHaveBeenCalledTimes(2);
    for (const [operation, request] of instruction.mock.calls) {
      expect(operation).toEqual('worker.agent.helper.request');
      expect(request.routing).toMatchObject({ onDeviceOnly: false });
      expect(request.routing).toHaveProperty('proxyTicket', expect.any(String));
      expect(request).not.toHaveProperty('envOverride');
    }
    // The AI Credits route and the daemon's usage reach the Audit Trail row.
    const [taskKey] = finalize.mock.calls[0] ?? [];
    expect(markRouted).toHaveBeenCalledWith(taskKey, true, false);
    expect(finalize).toHaveBeenCalledWith(taskKey, 'success', undefined, {
      outputTokens: 5,
      totalCostUsd: 0.01,
    });
  });
});

import { registerWorkerCatalogAdapterSuite } from './worker-catalog-adapter-suite';
registerWorkerCatalogAdapterSuite();

import { registerSharedMultiRepoPrepareRouteSuite } from './shared-multi-repo-prepare-route-suite';
registerSharedMultiRepoPrepareRouteSuite();

import { registerPrSplitPlannerDaemonHelperSuite } from './pr-split-planner-daemon-helper-suite';
registerPrSplitPlannerDaemonHelperSuite();

import { registerGmailTriggerPollDaemonHelperSuite } from './gmail-trigger-poll-daemon-helper-suite';
registerGmailTriggerPollDaemonHelperSuite();

import { registerDaemonDocumentBytesRouteSuite } from './daemon-document-bytes-route-suite';
registerDaemonDocumentBytesRouteSuite();

import { registerElectronDaemonHostPrepareRuntimeSuite } from './electron-daemon-host-prepare-runtime-suite';
registerElectronDaemonHostPrepareRuntimeSuite();
