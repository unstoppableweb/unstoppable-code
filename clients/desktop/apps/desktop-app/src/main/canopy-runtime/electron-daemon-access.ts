import { daemonCredentialRoute } from './daemon-credential-route';
import { triggerCopilotSeedHandoff } from '../copilot/seed-handoff';
import {
  DAEMON_DOMAIN_IDS,
  requireDaemonDomainRoute,
} from './electron-daemon-runtime-client';
import type { CloudAccountDaemonRoute } from './daemon-cloud-account-cutover';
import { CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED } from '@canopy/core-runtime/node/cloud-account/activation';
import {
  logMainProcessError,
  logMainProcessInfo,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import {
  createCloudAccountOwnerClaim,
  ensureCloudAccountPeerSession,
} from '../canopy-cloud/daemon-account-route';
import { app } from 'electron';
import { resolve } from 'node:path';
import { BRAND } from '@canopy/brand/current';
import { daemonName } from '@canopy/protocol/brand';
import { CanopyClientError, toCanopyClientError } from '@canopy/core-client';
import {
  attachOrStartCanopyDaemon,
  CanopyDaemonDeadline,
  canopyDaemonRefusal,
  canopyDaemonRefusalError,
  classifyCanopyDaemonCapability,
  isAnotherCanopyBuild,
  parseCanopyRuntimeDescriptor,
  probeCanopyDaemon,
  waitForCanopyDaemonRelease,
  type CanopyDaemonBeforeSpawn,
  type CanopyDaemonCapability,
  type CanopyDaemonCapabilityInput,
  type CanopyDaemonProbe,
  type CanopyRuntimeDescriptor,
} from '@canopy/core-client/node';
import { isDaemonPreferencesWriter } from '@canopy/core-runtime/node/preferences/daemon-writer-row';
import {
  sameW5RootEvidenceScope,
  w5RootEvidenceScope,
  type W5RootEvidenceScope,
} from '@canopy/core-runtime/node/w5/service-history';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { getDesktopInstrumentationConfig } from '@canopy/desktop-instrumentation';
import {
  CanopyRuntimeDescriptorSchema,
  CONFIG_GRANTS,
  CORE_CONFIG_DOCUMENT_QUERY_DEFINITIONS,
  CORE_ERROR_REFERENCE_CAPABILITY,
  CORE_WORKSPACE_RECORDS_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_RECORDS_QUERY_DEFINITIONS,
  WORKER_CODE_GRAPH_GENERATION_REPORT_CAPABILITY,
  WORKER_CODE_GRAPH_READ_REPORT_CAPABILITY,
} from '@canopy/protocol/canopy-core';
import { isW5DaemonFlipCompiled } from '../lib/w5-flip-gate';
import {
  createElectronDaemonCallerLifetime,
  type ElectronDaemonCallerLifetime,
} from './electron-daemon-caller-lifetime';
import {
  createElectronDaemonConnectionService,
  readElectronDaemonSession,
  type ElectronDaemonConnectionOptions,
  type ElectronDaemonConnectionService,
  type ElectronDaemonSession,
  type ElectronDaemonTransport,
} from './electron-daemon-connection';
import {
  createElectronDaemonHost,
  ELECTRON_DAEMON_DEFINITIONS,
  type ElectronDaemonClient,
  type ElectronDaemonHostInputs,
} from './electron-daemon-host';
import { packagedDaemonMigration } from './migration-channel';
import {
  createSessionOwnerClaims,
  reconnectsForDesktopProof,
} from './session-owner-claims';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonOwnerClient } from './electron-daemon-owner';
import {
  noteDaemonConnectionLeaseActive,
  reportDaemonConnectionSetupFailure,
  reportDaemonSetupFailure,
} from './daemon-setup-failure-report';
import {
  isWindowsDaemonAttach,
  probeOutWithdrawingDaemon,
  WITHDRAWING_DAEMON_BOUND_MS,
} from './electron-daemon-withdrawal';
import type {
  BackgroundServiceBackupWarning,
  BackgroundServiceHandoffFailure,
  BackgroundServiceLaunchFacts,
} from '@canopy/desktop-shared/lib/background-service-status';
import { getDaemonCodeGraphQueue } from './daemon-code-graph-queue';
import { closeDaemonCodeGraphBuildStatus } from '../code-graph/daemon-code-graph-build-status';
import { getDaemonExecutionStatus } from './daemon-execution-status';
import { getDaemonMcpCuratedEvents } from '../lib/daemon-mcp-curated-route';
import type { WorkspaceCommitEventBinding } from './workspace-commit-events';

let watchMcpOAuthEvents: ((reconnected?: boolean) => void) | undefined;
function watchMcpOAuthEventsOnSession(reconnected = false): void {
  if (watchMcpOAuthEvents) {
    watchMcpOAuthEvents(reconnected);
    return;
  }
  void import('../mcp/oauth-facts-cache').then(
    (facts) => {
      watchMcpOAuthEvents = facts.watchMcpOAuthEvents;
      watchMcpOAuthEvents(reconnected);
    },
    () => undefined,
  );
}

let resendAccountMcpReauthMarks: (() => void) | undefined;
function resendAccountMcpReauthMarksOnSession(): void {
  if (resendAccountMcpReauthMarks) {
    resendAccountMcpReauthMarks();
    return;
  }
  void import('../mcp/account-reauth-reports').then(
    (reports) => {
      resendAccountMcpReauthMarks = reports.resendAccountMcpReauthMarks;
      resendAccountMcpReauthMarks();
    },
    () => undefined,
  );
}

type ElectronDaemonHost = Awaited<ReturnType<typeof createElectronDaemonHost>>;

let connections:
  | ElectronDaemonConnectionService<ElectronDaemonClient>
  | undefined;
let host: Promise<ElectronDaemonHost> | undefined;
let resolvedHost: ElectronDaemonHost | undefined;
let lifetime: ElectronDaemonCallerLifetime | undefined;
let stopped = false;
const daemonStarts = new AbortController();
let w5HandoffPhase: 'pending' | 'ready' | 'degraded' | 'cancelled' | undefined;
let backupWarning: BackgroundServiceBackupWarning | undefined;
let windowsPreparation:
  | { readonly scope: W5RootEvidenceScope; readonly pending: Promise<void> }
  | undefined;
const ownClientInstances = new Set<string>();
let workspaceCommitEvents: Promise<WorkspaceCommitEventBinding> | undefined;

function observeWorkspaceCommits(
  session: ElectronDaemonSession<ElectronDaemonClient>,
  clientInstanceId: string,
): void {
  ownClientInstances.add(clientInstanceId);
  if (stopped) return;
  const pending = (workspaceCommitEvents ??= Promise.all([
    import('./workspace-commit-events'),
    import('./workspace-commit-event-handlers'),
    import('./w5-read-cache'),
    import('../lib/worktrees-file-watcher'),
  ]).then(([events, handlers, readCache, fileWatcher]) =>
    events.createWorkspaceCommitEventBinding({
      handlers: handlers.createDesktopWorkspaceCommitEventHandlers(),
      isOwnOrigin: (id) => ownClientInstances.has(id),
      readCache: (plan) => readCache.applyDesktopW5ReadCachePlan(plan),
      onStreamChanged: (ready) => {
        readCache.setDesktopW5ReadCacheStreamReady(ready);
        if (!stopped)
          fileWatcher.setWorktreesFileWatchersCommitEventsLive(ready);
      },
      onInvalidated: () => readCache.revokeDesktopW5ReadCache(),
    }),
  ));
  void pending
    .then((binding) => {
      if (!stopped) binding.observe(session);
    })
    .catch(() => undefined);
}

const W5_FLIP_STEP_TIMEOUT_MS = 120_000;

function w5LaunchInputs(): ElectronDaemonHostInputs {
  if (!isW5DaemonFlipCompiled()) return {};
  if (hostPlatformOperatingSystem() === 'win32') return { w5: {} };
  const beforeSpawn: CanopyDaemonBeforeSpawn = {
    timeoutMs: W5_FLIP_STEP_TIMEOUT_MS,
    run: async (signal, protection): Promise<void> => {
      requireW5SpawnAllowed(signal);
      const { prepareW5FlipSpawn } = await import('../lib/w5-flip-backup');
      const prepared = await prepareW5FlipSpawn(app.getVersion(), protection);
      requireW5SpawnAllowed(signal);
      if (prepared.kind === 'advisory') backupWarning = prepared.reason;
    },
  };
  return { w5: { beforeSpawn } };
}

function e2eStagedDaemonInputs(): ElectronDaemonHostInputs {
  if (
    !__CANOPY_E2E__ ||
    app.isPackaged ||
    process.env.CANOPY_E2E_STAGED_CORE_DAEMON !== '1'
  )
    return {};
  const name = `${daemonName(BRAND)}${hostPlatformOperatingSystem() === 'win32' ? '.exe' : ''}`;
  return { executable: resolve('.cache', 'e2e-core-daemon-build', name) };
}

function publishBackupWarning(): void {
  if (!stopped && backupWarning !== undefined)
    getElectronDaemonHealth().noteBackupWarning(backupWarning);
}

export function refuseElectronDaemonStarts(): void {
  daemonStarts.abort(hostCancelled());
}

function daemonStartSignal(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([signal, daemonStarts.signal]);
}

function w5SpawnAllowed(): boolean {
  return (
    !stopped &&
    !daemonStarts.signal.aborted &&
    (w5HandoffPhase === 'pending' || w5HandoffPhase === 'ready')
  );
}

export function areElectronDaemonStartsAllowed(): boolean {
  return (
    !stopped &&
    !daemonStarts.signal.aborted &&
    (!isW5DaemonFlipCompiled() || w5SpawnAllowed())
  );
}

function requireW5SpawnAllowed(signal: AbortSignal): void {
  signal.throwIfAborted();
  daemonStarts.signal.throwIfAborted();
  if (!w5SpawnAllowed())
    throw new CanopyClientError({
      kind: 'failed_precondition',
      message: 'Workspace records startup is not available.',
      retry: { kind: 'never' },
    });
}

async function prepareWindowsW5Spawn(
  trusted: ElectronDaemonHost,
): Promise<void> {
  const { getDataDir } = await import('../lib/paths');
  const scope = await w5RootEvidenceScope(getDataDir());
  const requireRoot = async (): Promise<void> => {
    if (
      !sameW5RootEvidenceScope(
        await w5RootEvidenceScope(trusted.canonicalDataRoot),
        scope,
      ) ||
      !sameW5RootEvidenceScope(await w5RootEvidenceScope(getDataDir()), scope)
    )
      throw new CanopyClientError({
        kind: 'failed_precondition',
        message: 'The workspace records root changed during startup.',
        retry: { kind: 'never' },
        details: { w5Handoff: 'backup_refused', detail: 'scope-mismatch' },
      });
  };
  await requireRoot();
  if (windowsPreparation) {
    if (!sameW5RootEvidenceScope(windowsPreparation.scope, scope))
      throw new CanopyClientError({
        kind: 'failed_precondition',
        message: 'Another workspace records root is being prepared.',
        retry: { kind: 'never' },
      });
    await windowsPreparation.pending;
  } else {
    const pending = (async (): Promise<void> => {
      const { prepareW5FlipSpawn } = await import('../lib/w5-flip-backup');
      const prepared = await prepareW5FlipSpawn(app.getVersion());
      if (prepared.kind === 'advisory') backupWarning = prepared.reason;
    })();
    windowsPreparation = { scope, pending };
    try {
      await pending;
    } finally {
      if (windowsPreparation?.pending === pending)
        windowsPreparation = undefined;
    }
  }
  await requireRoot();
}

const daemonInstance = (identity: ElectronDaemonClient['identity']): string =>
  `${identity.runtimeId}\0${identity.daemonEpoch}`;

const ownDaemons = new Set<string>();
const launches = new Set<Promise<unknown>>();
const spawnedLaunches = new Set<symbol>();
const admittedDaemons = new Set<string>();

async function launchTrusted(
  trusted: ElectronDaemonHost,
  signal: AbortSignal,
  opened?: (connection: ElectronDaemonTransport) => void,
  beforeDial?: (signal: AbortSignal) => Promise<void>,
  spawned?: () => void,
): Promise<ElectronDaemonClient> {
  const launch = Symbol('daemon launch');
  const pending = attachOrStartCanopyDaemon({
    ...trusted.launch,
    signal: daemonStartSignal(signal),
    onSpawn: () => {
      spawnedLaunches.add(launch);
      spawned?.();
    },
    attach: (endpoint, setup) =>
      connectTrusted(trusted, endpoint, setup, opened, beforeDial),
    dispose: (connected) => connected.close(),
  });
  launches.add(pending);
  try {
    const result = await pending;
    if (result.started) ownDaemons.add(daemonInstance(result.value.identity));
    return result.value;
  } finally {
    launches.delete(pending);
    spawnedLaunches.delete(launch);
  }
}

export function isElectronDaemonStarting(): boolean {
  return (
    resolvedHost?.launch.ports.supervisor.retainedDaemon?.()?.expired === false
  );
}

export function isElectronDaemonLaunchPending(): boolean {
  return spawnedLaunches.size > 0 || isElectronDaemonStarting();
}

let hostTeardown: Promise<void> | undefined;
let quitReads: ElectronDaemonHost['quitReads'] | undefined;

async function disposeHost(): Promise<void> {
  if (hostTeardown) return hostTeardown;
  const retiring = resolvedHost;
  if (!retiring) {
    await host?.catch(() => undefined);
    return;
  }
  if (stopped) quitReads = retiring.quitReads;
  host = undefined;
  resolvedHost = undefined;
  hostTeardown = Promise.all([retiring.dispose(), stopRetainedDaemon(retiring)])
    .then(() => undefined)
    .finally(() => {
      hostTeardown = undefined;
    });
  return hostTeardown;
}

async function stopRetainedDaemon(retiring: ElectronDaemonHost): Promise<void> {
  const supervisor = retiring.launch.ports.supervisor;
  const starting = supervisor.retainedDaemon?.();
  if (!starting) return;
  await supervisor
    .terminateDaemon(starting.daemon, AbortSignal.timeout(5_000))
    .catch((error: unknown) =>
      logMainProcessError(
        '[electron-daemon-access] retained daemon stop failed',
        error,
      ),
    );
}

function settledLaunches(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(toCanopyClientError(signal.reason));
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => reject(toCanopyClientError(signal.reason));
    signal.addEventListener('abort', onAbort, { once: true });
    void Promise.allSettled(launches).then(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    });
  });
}

async function isAnotherBuildDaemon(
  client: ElectronDaemonClient,
  signal: AbortSignal,
): Promise<boolean> {
  const instance = daemonInstance(client.identity);
  const another = (): boolean =>
    !ownDaemons.has(instance) &&
    !admittedDaemons.has(instance) &&
    isAnotherCanopyBuild(
      client.identity.buildVersion,
      getDesktopInstrumentationConfig().appVersion,
    );
  if (!another()) return false;
  if (launches.size > 0) await settledLaunches(signal);
  return another();
}

async function refuseAnotherBuild(
  client: ElectronDaemonClient,
  signal: AbortSignal,
): Promise<void> {
  let another: boolean;
  try {
    another = await isAnotherBuildDaemon(client, signal);
  } catch (error) {
    await client.close();
    throw error;
  }
  if (!another) return;
  await client.close();
  throw canopyDaemonRefusalError(
    'version_skew',
    'The running core is another build of this app.',
  );
}

export function admitElectronDaemonOfAnotherBuild(instance: string): void {
  admittedDaemons.add(instance);
}

export function isAdmittedAnotherBuildDaemon(
  identity: ElectronDaemonClient['identity'] | undefined,
): boolean {
  if (identity === undefined) return false;
  const instance = daemonInstance(identity);
  return (
    admittedDaemons.has(instance) ||
    (!ownDaemons.has(instance) &&
      isAnotherCanopyBuild(
        identity.buildVersion,
        getDesktopInstrumentationConfig().appVersion,
      ))
  );
}

function hostCancelled(): CanopyClientError {
  return new CanopyClientError({
    kind: 'cancelled',
    message: 'Core daemon host setup was cancelled.',
    retry: { kind: 'never' },
  });
}

function getHost(): Promise<ElectronDaemonHost> {
  if (stopped) return Promise.reject(hostCancelled());
  if (host) return host;
  if (hostTeardown) return hostTeardown.then(getHost);
  const recovery: AbortSignal | undefined = getElectronDaemonHealth().recovery;
  if (recovery?.aborted) return Promise.reject(hostCancelled());
  const inputs = { ...w5LaunchInputs(), ...e2eStagedDaemonInputs() };
  const pending = packagedDaemonMigration({
    report: (outcome) =>
      logMainProcessInfo('Background service migration facts', outcome),
  })
    .catch(() => undefined)
    .then((migration) => createElectronDaemonHost({ ...inputs, migration }))
    .then(async (resolved) => {
      resolvedHost = resolved;
      if (stopped || recovery?.aborted) {
        await disposeHost();
        throw hostCancelled();
      }
      recovery?.addEventListener('abort', () => void disposeHost(), {
        once: true,
      });
      return resolved;
    });
  host = pending;
  void pending.catch((error: unknown) => {
    if (host !== pending) return;
    host = undefined;
    getElectronDaemonHealth().observe({
      kind: 'unreachable',
      reason: 'host_unavailable',
    });
    reportDaemonSetupFailure(error, 'host_unavailable');
  });
  return pending;
}

export function getElectronDaemonHost(): Promise<ElectronDaemonHost> {
  return getHost();
}

export function peekElectronDaemonHost(): ElectronDaemonHost | undefined {
  return resolvedHost;
}

export async function publishedCoreDaemonPid(
  signal: AbortSignal,
): Promise<number | null> {
  if (!resolvedHost) return null;
  const raw = await resolvedHost.launch.ports.descriptor.read(signal);
  if (raw === null) return null;
  const parsed = CanopyRuntimeDescriptorSchema.safeParse(raw);
  if (!parsed.success)
    throw new Error('The core daemon descriptor is malformed.');
  return parsed.data.pid;
}

export async function readPublishedElectronDaemon(
  signal: AbortSignal,
): Promise<CanopyRuntimeDescriptor | null> {
  const ports = stopped ? quitReads : resolvedHost?.launch.ports;
  if (!ports) return null;
  const raw = await ports.descriptor.read(signal);
  return raw === null ? null : parseCanopyRuntimeDescriptor(raw);
}

const sessionOwnerClaims = createSessionOwnerClaims({
  owner: () => import('./electron-daemon-owner'),
  claimedHere: async (signal) =>
    (await getHost()).owner.isSpawnedDaemon(signal),
  reconnectUnproven: () => connections?.reconnect?.(reconnectsForDesktopProof),
  show: (refusal) => getElectronDaemonHealth().noteOwnerRefusal?.(refusal),
});

const cloudAccountPeerOwner = new AbortController();
const CLOUD_ACCOUNT_PEER_CLIENT = 'desktop-cloud-account-custody';

export function getElectronDaemonConnections(): ElectronDaemonConnectionService<ElectronDaemonClient> {
  const flip = isW5DaemonFlipCompiled();
  connections ??= createElectronDaemonConnectionService({
    enabled: !stopped,
    authorityId: async () => (await getHost()).authorityId,
    ...(flip && { setupTimeoutMs: 30_000 + W5_FLIP_STEP_TIMEOUT_MS }),
    attach: settlingFirstAttach(
      async (signal, connected, opened, beforeDial, spawned) => {
        const trusted = await getHost();
        let client: ElectronDaemonClient;
        const windows = isWindowsDaemonAttach();
        const starting = isElectronDaemonStarting();
        if (flip && !starting && (windows || !w5SpawnAllowed())) {
          const probe = (
            timeoutMs?: number,
            probeSignal = signal,
          ): Promise<CanopyDaemonProbe<ElectronDaemonClient>> =>
            probeCanopyDaemon({
              secureStorageLayout: 'nested-v1',
              dataRootHash: trusted.launch.dataRootHash,
              ports: trusted.launch.ports,
              signal: probeSignal,
              ...(timeoutMs !== undefined && { timeoutMs }),
              connect: (endpoint, setup) =>
                connectTrusted(trusted, endpoint, setup, opened, beforeDial),
              dispose: (late) => late.close(),
            });
          let found = await probe();
          const { supervisor } = trusted.launch.ports;
          const expired = supervisor.retainedDaemon?.();
          if (expired) {
            const { daemon } = expired;
            const reached = found.kind === 'live' ? found : undefined;
            try {
              if (reached && reached.descriptor.pid === daemon.pid) {
                supervisor.commitDaemon?.(daemon, daemonStartSignal(signal));
                ownDaemons.add(daemonInstance(reached.value.identity));
              } else
                await supervisor.terminateDaemon(
                  daemon,
                  AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
                );
            } catch (error) {
              await reached?.value.close();
              throw error;
            }
            if (!reached) found = await probe();
          }
          if (windows && found.kind === 'unreachable')
            found = await probeOutWithdrawingDaemon(found.descriptor, {
              boundMs: WITHDRAWING_DAEMON_BOUND_MS,
              signal,
              probe,
              waitForRelease: (descriptor, timeoutMs, waitSignal) =>
                waitForCanopyDaemonRelease({
                  ports: trusted.launch.ports,
                  descriptor,
                  timeoutMs,
                  signal: waitSignal,
                }),
              dispose: (late) => late.close(),
            });
          if (found.kind === 'live') client = found.value;
          else {
            if (found.kind !== 'absent' && found.kind !== 'stale')
              throw canopyDaemonRefusalError(
                found.kind === 'incompatible' ? 'version_skew' : 'peer_held',
                'The background service cannot serve this app.',
              );
            requireW5SpawnAllowed(signal);
            if (windows) await prepareWindowsW5Spawn(trusted);
            requireW5SpawnAllowed(signal);
            client = await launchTrusted(
              trusted,
              signal,
              opened,
              beforeDial,
              spawned,
            );
          }
        } else
          client = await launchTrusted(
            trusted,
            signal,
            opened,
            beforeDial,
            spawned,
          );
        connected(client);
        await refuseAnotherBuild(client, signal);
        if (flip) {
          const closeOnAbort = (): void => {
            void client.close().catch(() => undefined);
          };
          signal.addEventListener('abort', closeOnAbort, { once: true });
          try {
            signal.throwIfAborted();
            await requireW5Capability(client, signal);
            const { stopInProcessW5Host } =
              await import('../lib/w5-flip-backup');
            await stopInProcessW5Host();
            signal.throwIfAborted();
          } catch (error) {
            await client.close();
            throw error;
          } finally {
            signal.removeEventListener('abort', closeOnAbort);
          }
        }
        return client;
      },
    ),
    onSession: (session, caller) => {
      publishBackupWarning();
      daemonCredentialRoute.observe(session);
      const attached = readElectronDaemonSession(session);
      if (!stopped && attached.state === 'live')
        void triggerCopilotSeedHandoff(attached.client.identity.daemonEpoch);
      observeWorkspaceCommits(session, caller.clientInstanceId);
      if (!stopped) getDaemonExecutionStatus().observe(session);
      if (!stopped) getDaemonMcpCuratedEvents().observe(session);
      if (!stopped) watchMcpOAuthEventsOnSession();
      if (!stopped) resendAccountMcpReauthMarksOnSession();
      if (CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED) {
        let cloudAccountRoute: CloudAccountDaemonRoute | null;
        try {
          cloudAccountRoute = requireDaemonDomainRoute<CloudAccountDaemonRoute>(
            DAEMON_DOMAIN_IDS.cloudAccount,
          );
          if (!cloudAccountRoute) {
            throw new Error(
              `CAN-9913: daemon domain '${DAEMON_DOMAIN_IDS.cloudAccount}' returned null while cloud-account authority composition is selected`,
            );
          }
        } catch (error) {
          logMainProcessError(
            '[electron-daemon-access] cloud-account daemon route unavailable while selected',
            error,
          );
          throw error;
        }
        cloudAccountRoute.observe(session);
        void ensureCloudAccountPeerSession(session, {
          claimOwnership: createCloudAccountOwnerClaim({
            getOwnerSession: async (options) =>
              (await import('./electron-daemon-owner')).getDaemonOwnerSession(
                options,
              ),
            isRefusedForGood: async (error) =>
              (
                await import('./electron-daemon-owner')
              ).isDaemonOwnerRefusedForGood(error),
          }),
          isLaunchingPeer: () =>
            peekElectronDaemonHost()?.owner.hasSpawned() === true,
          openCustodySession: (owner) =>
            getElectronDaemonConnections().get(
              { ...caller, clientInstanceId: CLOUD_ACCOUNT_PEER_CLIENT },
              owner,
            ),
          signal: cloudAccountPeerOwner.signal,
          warn: (message, error) => logMainProcessError(message, error),
        }).catch((error: unknown) =>
          logMainProcessError(
            '[cloud-account] peer session check failed',
            error,
          ),
        );
      }
    },
    onLeaseActive: (client) => {
      noteDaemonConnectionLeaseActive();
      void daemonCredentialRoute.seed();
      if (!stopped) void triggerCopilotSeedHandoff(client.identity.daemonEpoch);
      if (!stopped) watchMcpOAuthEventsOnSession(true);
      notifyLeaseActive();
    },
    hold: () => getElectronDaemonHealth().getHold(),
    recovery: getElectronDaemonHealth().recovery,
    retrySequence: () => getElectronDaemonHealth().getRetrySequence(),
    onReachability: (event) => {
      getElectronDaemonHealth().observe(event);
      if (event.kind === 'reached') {
        publishBackupWarning();
        notifyReached();
      }
    },
    onSetupFailure: reportDaemonConnectionSetupFailure,
    onRefusal: (note) =>
      logMainProcessWarn('Background service call refused in the app', note),
    isRestartRefusal: (error) => {
      if (w5HandoffPhase !== 'pending') return false;
      const refusal = canopyDaemonRefusal(error);
      return (
        refusal !== null &&
        refusal !== 'exited_before_ready' &&
        refusal !== 'endpoint_repair_required' &&
        refusal !== 'data_folder_mismatch'
      );
    },
  });
  return connections;
}

export function handOverWorkflowKeysOnSession(): Promise<void> {
  return daemonCredentialRoute.seedFamily('workflow-vault-keys');
}

export function noteElectronW5Handoff(
  ...[phase, failure, launch]:
    | [phase: 'pending' | 'ready' | 'cancelled']
    | [
        phase: 'degraded',
        failure: BackgroundServiceHandoffFailure,
        launch?: BackgroundServiceLaunchFacts,
      ]
): void {
  w5HandoffPhase = phase;
  if (phase !== 'pending') {
    settleHandoff();
    for (const wake of Array.from(handoffWaiters)) wake();
  }
  if (failure !== undefined)
    getElectronDaemonHealth().requireRestart(failure, launch);
}

export function setElectronDaemonFilesConsumerEnabled(enabled: boolean): void {
  const health = getElectronDaemonHealth();
  health.setConsumerEnabled('files_reads', enabled);
}

export function isElectronW5HandoffPending(): boolean {
  return w5HandoffPhase === 'pending';
}

const handoffWaiters = new Set<() => void>();

export function waitForElectronW5Handoff(signal: AbortSignal): Promise<void> {
  if (!isElectronW5HandoffPending() || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const wake = (): void => {
      handoffWaiters.delete(wake);
      signal.removeEventListener('abort', wake);
      resolve();
    };
    handoffWaiters.add(wake);
    signal.addEventListener('abort', wake, { once: true });
  });
}

let settleHandoff: () => void = () => undefined;
const handoffSettled = new Promise<void>((resolve) => {
  settleHandoff = resolve;
});

let settleFirstAttach: () => void = () => undefined;
const firstAttachSettled = new Promise<void>((resolve) => {
  settleFirstAttach = resolve;
});
const reachListeners = new Set<() => void>();

function notifyReached(): void {
  for (const listener of Array.from(reachListeners)) {
    try {
      listener();
    } catch {}
  }
}

const leaseActiveListeners = new Set<() => void>();

function notifyLeaseActive(): void {
  for (const listener of Array.from(leaseActiveListeners)) {
    try {
      listener();
    } catch {}
  }
}

const connectionsDisposedListeners = new Set<() => void>();

export function onElectronDaemonConnectionsDisposed(
  listener: () => void,
): () => void {
  connectionsDisposedListeners.add(listener);
  return () => {
    connectionsDisposedListeners.delete(listener);
  };
}

export function onElectronDaemonLeaseActive(listener: () => void): () => void {
  leaseActiveListeners.add(listener);
  return () => {
    leaseActiveListeners.delete(listener);
  };
}

function settlingFirstAttach(
  attach: ElectronDaemonConnectionOptions<ElectronDaemonClient>['attach'],
): ElectronDaemonConnectionOptions<ElectronDaemonClient>['attach'] {
  const attachAsOwner = sessionOwnerClaims.beforeSession(attach);
  return (signal, connected, opened, beforeDial, spawned) =>
    attachAsOwner(signal, connected, opened, beforeDial, spawned).finally(
      settleFirstAttach,
    );
}

export interface ElectronDaemonPreferenceSessions {
  client(): ElectronDaemonClient | null;
  waitingForAnotherBuild?(): boolean;
  isReconnecting?(): boolean;
  ownerClient(): Promise<ElectronDaemonOwnerClient>;
  isAnotherBuild(identity: ElectronDaemonClient['identity']): boolean;
  readonly attempted: Promise<void>;
  onReached(listener: () => void): () => void;
}

interface ElectronDaemonPreferenceSource {
  readonly authorityId: () => Promise<string>;
  readonly connections: () => Pick<
    ElectronDaemonConnectionService<ElectronDaemonClient>,
    'get'
  >;
  readonly firstAttachSettled: Promise<void>;
}

const MAIN_PREFERENCE_SOURCE: ElectronDaemonPreferenceSource = {
  authorityId: async () => (await getHost()).authorityId,
  connections: getElectronDaemonConnections,
  firstAttachSettled,
};

export function getElectronDaemonPreferenceSessions(
  clientInstanceId: string,
  source: ElectronDaemonPreferenceSource = MAIN_PREFERENCE_SOURCE,
): ElectronDaemonPreferenceSessions {
  const owner = new AbortController();
  let session: ElectronDaemonSession<ElectronDaemonClient> | undefined;
  let opening: Promise<void> | undefined;
  let mayOpen = false;
  let waitingForAnotherBuild = false;
  const open = (): Promise<void> =>
    (opening ??= (async (): Promise<void> => {
      try {
        const authorityId = await source.authorityId();
        session = await source.connections().get(
          {
            principalId: 'local-desktop-user',
            clientInstanceId,
            authorityId,
            interfaceKind: 'desktop',
            grants: [
              CONFIG_GRANTS.read,
              CONFIG_GRANTS.documentWrite,
              'core.events.read',
            ],
          },
          owner.signal,
          { reprobe: waitingForAnotherBuild },
        );
        waitingForAnotherBuild = false;
        notifyReached();
      } catch (error) {
        waitingForAnotherBuild =
          isElectronW5HandoffPending() &&
          canopyDaemonRefusal(error) === 'version_skew';
        if (waitingForAnotherBuild) {
          void handoffSettled.then(() => {
            if (
              w5HandoffPhase === 'ready' &&
              !stopped &&
              !getElectronDaemonHealth().isLatched()
            )
              void open();
            else waitingForAnotherBuild = false;
          });
        }
      } finally {
        opening = undefined;
      }
    })());
  const attempted = source.firstAttachSettled.then(async () => {
    if (stopped) return;
    if (!getElectronDaemonHealth().isLatched()) await open();
    mayOpen = true;
  });
  return {
    waitingForAnotherBuild: () => waitingForAnotherBuild,
    client: (): ElectronDaemonClient | null => {
      if (waitingForAnotherBuild) return null;
      const current = readElectronDaemonSession(session);
      if (current.state === 'live') return current.client;
      if (
        current.state === 'ended' &&
        mayOpen &&
        !stopped &&
        !getElectronDaemonHealth().isLatched()
      )
        void open();
      return null;
    },
    isReconnecting: () =>
      opening !== undefined ||
      readElectronDaemonSession(session).state === 'recovering',
    ownerClient: async () =>
      (await import('./electron-daemon-owner')).getDaemonPipelineOwnerClient(),
    isAnotherBuild: (identity) =>
      !ownDaemons.has(daemonInstance(identity)) &&
      isAnotherCanopyBuild(
        identity.buildVersion,
        getDesktopInstrumentationConfig().appVersion,
      ),
    attempted,
    onReached: (listener) => {
      reachListeners.add(listener);
      const stopLeaseActive = onElectronDaemonLeaseActive(listener);
      return () => {
        reachListeners.delete(listener);
        stopLeaseActive();
      };
    },
  };
}

type Endpoint = Parameters<ElectronDaemonHost['connect']>[0]['endpoint'];

const verifiedEndpoints = new WeakMap<
  ElectronDaemonClient['identity'],
  Endpoint
>();

export function verifiedDaemonEndpoint(
  client: Pick<ElectronDaemonClient, 'identity'>,
): Endpoint | undefined {
  return verifiedEndpoints.get(client.identity);
}

async function connectTrusted(
  trusted: ElectronDaemonHost,
  endpoint: Endpoint,
  setup: { readonly timeoutMs: number; readonly signal: AbortSignal },
  opened?: (connection: ElectronDaemonTransport) => void,
  beforeDial?: (signal: AbortSignal) => Promise<void>,
): Promise<ElectronDaemonClient> {
  setup.signal.throwIfAborted();
  await beforeDial?.(setup.signal);
  setup.signal.throwIfAborted();
  const client = await trusted.connect({
    endpoint,
    ...setup,
    ...(opened && { onConnection: opened }),
    clientName: 'desktop',
    clientVersion: app.getVersion(),
    clientCapabilities: [
      WORKER_CODE_GRAPH_GENERATION_REPORT_CAPABILITY,
      WORKER_CODE_GRAPH_READ_REPORT_CAPABILITY,
      CORE_ERROR_REFERENCE_CAPABILITY,
    ],
    definitions: ELECTRON_DAEMON_DEFINITIONS,
  });
  verifiedEndpoints.set(client.identity, endpoint);
  return client;
}

const W5_REQUIRED_OPERATIONS = {
  ...CORE_WORKSPACE_RECORDS_QUERY_DEFINITIONS,
  ...CORE_WORKSPACE_RECORDS_INSTRUCTION_DEFINITIONS,
};

const PREFERENCE_DOCUMENT_OPERATIONS = {
  'core.config.document.get':
    CORE_CONFIG_DOCUMENT_QUERY_DEFINITIONS['core.config.document.get'],
};

async function classifyW5Daemon(
  client: ElectronDaemonClient,
  deadline: CanopyDaemonDeadline,
  awaited?: CanopyDaemonCapabilityInput['awaited'],
): Promise<CanopyDaemonCapability> {
  const [{ operations }, health] = await deadline.run((signal) => {
    const options = {
      signal,
      metadata: {
        deadlineAt: new Date(Date.now() + deadline.remainingMs()).toISOString(),
      },
    };
    return Promise.all([
      client.query('core.runtime.manifest.get', {}, options),
      client
        .query('core.runtime.health.get', {}, options)
        .catch(() => undefined),
    ]);
  }, toCanopyClientError);
  return classifyCanopyDaemonCapability({
    required: W5_REQUIRED_OPERATIONS,
    manifest: client.manifest,
    operations,
    ...(health && { checks: health.checks }),
    ...(awaited && { awaited }),
  });
}

async function requireW5Capability(
  client: ElectronDaemonClient,
  signal: AbortSignal,
): Promise<void> {
  const deadline = new CanopyDaemonDeadline(30_000, signal);
  let verdict: CanopyDaemonCapability;
  try {
    verdict = await classifyW5Daemon(client, deadline);
  } catch (error) {
    await client.close();
    throw error;
  } finally {
    deadline.dispose();
  }
  if (verdict.kind === 'accept') return;
  await client.close();
  throw verdict.kind === 'wait'
    ? canopyDaemonRefusalError(
        'peer_held',
        'Another core is running and cannot serve this app.',
      )
    : canopyDaemonRefusalError(
        verdict.refusal,
        verdict.refusal === 'writer_held'
          ? 'Another app holds the workspace records.'
          : 'The running core serves another version of the workspace records.',
      );
}

export type ElectronW5DaemonProbe =
  | { readonly kind: 'absent' }
  | { readonly kind: 'accept' }
  | { readonly kind: 'refuse'; readonly refusal: 'writer_held' }
  | {
      readonly kind: 'wait';
      readonly descriptor: CanopyRuntimeDescriptor;
      readonly refusal?: 'version_skew';
      readonly afterWait?: 'attach';
      readonly anotherBuild?: {
        readonly instance: string;
        readonly buildVersion: string;
      };
    };

export async function probeElectronDaemonW5(
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ElectronW5DaemonProbe> {
  const deadline = new CanopyDaemonDeadline(timeoutMs, signal);
  let client: ElectronDaemonClient | undefined;
  try {
    const trusted = await deadline.run(() => getHost(), toCanopyClientError);
    const found = await deadline.run(
      (probeSignal) =>
        probeCanopyDaemon({
          secureStorageLayout: 'nested-v1',
          dataRootHash: trusted.launch.dataRootHash,
          ports: trusted.launch.ports,
          connect: (endpoint, setup) =>
            connectTrusted(trusted, endpoint, setup),
          dispose: (client) => client.close(),
          timeoutMs: deadline.remainingMs(),
          signal: probeSignal,
        }),
      toCanopyClientError,
      (pending) => {
        void pending
          .then((late) =>
            late.kind === 'live' ? late.value.close() : undefined,
          )
          .catch(() => undefined);
      },
    );
    if (found.kind === 'absent' || found.kind === 'stale')
      return { kind: 'absent' };
    const { descriptor } = found;
    if (found.kind === 'incompatible')
      return { kind: 'wait', descriptor, refusal: 'version_skew' };
    if (found.kind !== 'live') return { kind: 'wait', descriptor };
    client = found.value;
    try {
      const verdict = await classifyW5Daemon(
        client,
        deadline,
        isDaemonPreferencesWriter()
          ? PREFERENCE_DOCUMENT_OPERATIONS
          : undefined,
      );
      if (
        verdict.kind === 'accept' ||
        (verdict.kind === 'wait' && verdict.afterWait === 'accept')
      ) {
        const live = client;
        const another = await deadline.run(
          (buildSignal) => isAnotherBuildDaemon(live, buildSignal),
          toCanopyClientError,
        );
        if (another) {
          const { identity } = live;
          return {
            kind: 'wait',
            descriptor,
            anotherBuild: {
              instance: daemonInstance(identity),
              buildVersion: identity.buildVersion,
            },
          };
        }
        return verdict.kind === 'accept'
          ? verdict
          : { kind: 'wait', descriptor, afterWait: 'attach' };
      }
      if (verdict.kind === 'wait') return { kind: 'wait', descriptor };
      return verdict.refusal === 'writer_held'
        ? { kind: 'refuse', refusal: 'writer_held' }
        : { kind: 'wait', descriptor, refusal: 'version_skew' };
    } catch (error) {
      if (deadline.failure) throw deadline.failure;
      if (
        client.signal.aborted ||
        toCanopyClientError(error).payload.kind === 'unavailable'
      )
        return { kind: 'wait', descriptor };
      throw error;
    }
  } finally {
    deadline.dispose();
    await client?.close();
  }
}

export async function waitForElectronDaemonRelease(
  descriptor: CanopyRuntimeDescriptor,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const trusted = await getHost();
  await waitForCanopyDaemonRelease({
    ports: trusted.launch.ports,
    descriptor,
    timeoutMs,
    ...(signal && { signal }),
  });
}

const PUBLISHED_IDENTITY_TIMEOUT_MS = 10_000;

export type PublishedDaemonIdentity = 'same' | 'changed' | 'unconfirmed';

export async function confirmPublishedElectronDaemon(
  descriptor: CanopyRuntimeDescriptor,
  signal: AbortSignal,
): Promise<PublishedDaemonIdentity> {
  const deadline = new CanopyDaemonDeadline(
    PUBLISHED_IDENTITY_TIMEOUT_MS,
    signal,
  );
  try {
    const ports = stopped
      ? quitReads
      : (await deadline.run(getHost, toCanopyClientError)).launch.ports;
    if (!ports) return 'unconfirmed';
    const raw = await deadline.run(
      (readSignal) => ports.descriptor.read(readSignal),
      toCanopyClientError,
    );
    if (raw === null) return 'changed';
    const published = parseCanopyRuntimeDescriptor(raw);
    if (published === null) return 'unconfirmed';
    if (
      published.pid !== descriptor.pid ||
      published.startIdentity !== descriptor.startIdentity
    )
      return 'changed';
    const running = await deadline.run(
      (inspectSignal) =>
        ports.supervisor.inspectProcess(published.pid, inspectSignal),
      toCanopyClientError,
    );
    return running?.startIdentity === published.startIdentity
      ? 'same'
      : 'unconfirmed';
  } catch {
    signal.throwIfAborted();
    return 'unconfirmed';
  } finally {
    deadline.dispose();
  }
}

export async function getElectronDaemonFilesContext(): Promise<{
  authorityId: string;
  canonicalDataRoot: string;
}> {
  const { authorityId, canonicalDataRoot } = await getHost();
  return { authorityId, canonicalDataRoot };
}

export function getElectronDaemonCallerLifetime(): ElectronDaemonCallerLifetime {
  if (!lifetime) {
    lifetime = createElectronDaemonCallerLifetime();
    if (stopped) lifetime.disposeAll();
  }
  return lifetime;
}

export function disposeElectronDaemonCallerLifetimes(): void {
  getElectronDaemonHealth().stop();
  lifetime?.disposeAll();
}

export async function disposeElectronDaemonConnections(): Promise<void> {
  stopped = true;
  const draining = disposeHost();
  sessionOwnerClaims.stop();
  cloudAccountPeerOwner.abort();
  getElectronDaemonHealth().stop();
  lifetime?.disposeAll();
  await workspaceCommitEvents
    ?.then((binding) => binding.close())
    .catch(() => undefined);
  getDaemonExecutionStatus().close();
  getDaemonMcpCuratedEvents().close();
  getDaemonCodeGraphQueue().close();
  closeDaemonCodeGraphBuildStatus();
  for (const listener of Array.from(connectionsDisposedListeners)) {
    try {
      listener();
    } catch {}
  }
  try {
    await connections?.dispose();
  } finally {
    await draining;
  }
}
