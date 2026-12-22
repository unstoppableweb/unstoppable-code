import { daemonCredentialRoute } from './daemon-credential-route';
import {
  DAEMON_DOMAIN_IDS,
  requireDaemonDomainRoute,
} from './electron-daemon-runtime-client';
import type { CloudAccountDaemonRoute } from './daemon-cloud-account-cutover';
import { CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED } from '@canopy/core-runtime/node/cloud-account/activation';
import {
  logMainProcessError,
  logMainProcessInfo,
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

type ElectronDaemonHost = Awaited<ReturnType<typeof createElectronDaemonHost>>;

let connections:
  | ElectronDaemonConnectionService<ElectronDaemonClient>
  | undefined;
let host: Promise<ElectronDaemonHost> | undefined;
let resolvedHost: ElectronDaemonHost | undefined;
let lifetime: ElectronDaemonCallerLifetime | undefined;
let stopped = false;
let w5HandoffPhase: 'pending' | 'ready' | 'degraded' | 'cancelled' | undefined;
let backupWarning: BackgroundServiceBackupWarning | undefined;
let windowsPreparation:
  | { readonly scope: W5RootEvidenceScope; readonly pending: Promise<void> }
  | undefined;
// W5e: every client instance id this process ever leased, so its subscriber
// skips the commit events of its own commits (a session may end first).
const ownClientInstances = new Set<string>();
let workspaceCommitEvents: Promise<WorkspaceCommitEventBinding> | undefined;

/** Loaded with the first session; observing never opens a connection. */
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
        // CAN-7156: the worktrees.json watcher is the fallback for W5e;
        // closing the binding at quit starts none.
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

/** The pre-spawn step's own budget: a large root's backup outlasts the launch's. */
const W5_FLIP_STEP_TIMEOUT_MS = 120_000;

/**
 * TRANSITIONAL (CAN-5543, GB12): a flip build spawns every daemon with the W5
 * host; off Windows, the claimed spawn first runs the backup and stops the
 * in-process commit log. Windows launches claim startup too (CAN-10274), but
 * the pre-spawn step stays off there until L7a: the connection boundary probes
 * without spawning and freshly prepares each spawn-capable attempt.
 */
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

/**
 * CAN-6995 (#12932): an E2E build of the app may launch the E2E-built daemon
 * (`CANOPY_E2E_BUILD=1 pnpm run build:core-daemon`), which builds into
 * `.cache/e2e-core-daemon-build` and never into `dist/core-daemon` (#12803).
 * Only with `CANOPY_E2E_STAGED_CORE_DAEMON=1`, only in an unpackaged E2E
 * build, and only that fixed path, resolved as the default daemon path is.
 * A production build compiles this to nothing; the default is unchanged.
 */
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

/** Health keeps the first warning of the launch; repeats are no-ops. */
function publishBackupWarning(): void {
  if (!stopped && backupWarning !== undefined)
    getElectronDaemonHealth().noteBackupWarning(backupWarning);
}

function w5SpawnAllowed(): boolean {
  return (
    !stopped && (w5HandoffPhase === 'pending' || w5HandoffPhase === 'ready')
  );
}

function requireW5SpawnAllowed(signal: AbortSignal): void {
  signal.throwIfAborted();
  if (!w5SpawnAllowed())
    throw new CanopyClientError({
      kind: 'failed_precondition',
      message: 'Workspace records startup is not available.',
      retry: { kind: 'never' },
    });
}

/** Coalesce overlapping work only; every later attempt revalidates evidence. */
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

/** One daemon process: a restarted daemon has a new epoch. */
const daemonInstance = (identity: ElectronDaemonClient['identity']): string =>
  `${identity.runtimeId}\0${identity.daemonEpoch}`;

/** Daemons this process spawned: this build by construction, whatever their stamp. */
const ownDaemons = new Set<string>();
/** Launches in flight: a sibling's spawn is ours before it reports so. */
const launches = new Set<Promise<unknown>>();
/**
 * COMPATIBILITY DEBT (CAN-8121 Q1): another build's daemons the handoff
 * attached to at its bound; see `settleRefusedW5Daemon`.
 */
const admittedDaemons = new Set<string>();

async function launchTrusted(
  trusted: ElectronDaemonHost,
  signal: AbortSignal,
  opened?: (connection: ElectronDaemonTransport) => void,
  beforeDial?: (signal: AbortSignal) => Promise<void>,
  spawned?: () => void,
): Promise<ElectronDaemonClient> {
  const pending = attachOrStartCanopyDaemon({
    ...trusted.launch,
    signal,
    ...(spawned && { onSpawn: spawned }),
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
  }
}

/**
 * CAN-9855: whether a daemon this process spawned is still starting after its
 * launch ran out of time, within the host's bound. The next launch adopts it
 * instead of spawning; past the bound it is replaced by a prepared spawn.
 */
export function isElectronDaemonStarting(): boolean {
  return (
    resolvedHost?.launch.ports.supervisor.retainedDaemon?.()?.expired === false
  );
}

// Abort listeners cannot return a promise to W5. Its subsequent connection
// teardown (or a new host generation) must join the same drain.
let hostTeardown: Promise<void> | undefined;
// CAN-8315 runs after sessions close. Keep only the two lease-free reads
// for quit, never a launchable host or a descriptor snapshot.
let quitReads: ElectronDaemonHost['quitReads'] | undefined;

async function disposeHost(): Promise<void> {
  if (hostTeardown) return hostTeardown;
  const retiring = resolvedHost;
  if (!retiring) {
    // Setup in progress observes stopped/recovery before publishing the host.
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

/** Stops a retained, still-starting daemon (quit, W5 recovery); never a committed one. */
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

/** Settles when every launch settles, or rejects when `signal` aborts. */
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

/**
 * CAN-8121: whether `client` reached another build's daemon, which this app
 * never routes to; lease-free. This app's build is the expression the daemon
 * is stamped with, never `app.getVersion()`; an unknown one never mismatches.
 */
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
  // A concurrent launch may have spawned it, as an unstamped dev build does.
  if (launches.size > 0) await settledLaunches(signal);
  return another();
}

/** Closes and refuses another build's daemon, before any lease. */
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

/**
 * COMPATIBILITY DEBT (CAN-8121 Q1): lets every connection use this other
 * build's daemon, as before CAN-8121. Only the handoff's bound calls it.
 */
export function admitElectronDaemonOfAnotherBuild(instance: string): void {
  admittedDaemons.add(instance);
}

/**
 * Whether `identity` belongs to an admitted surviving daemon from another build
 * (either explicitly admitted at the handoff bound or mismatched against this
 * app's build stamp and not spawned by this process).
 */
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

// One trusted host per health generation. Never reuse a disposed host.
function getHost(): Promise<ElectronDaemonHost> {
  if (stopped) return Promise.reject(hostCancelled());
  if (host) return host;
  if (hostTeardown) return hostTeardown.then(getHost);
  const recovery: AbortSignal | undefined = getElectronDaemonHealth().recovery;
  if (recovery?.aborted) return Promise.reject(hostCancelled());
  const inputs = { ...w5LaunchInputs(), ...e2eStagedDaemonInputs() };
  // Off main's thread; no migration facts never stops the launch.
  const pending = packagedDaemonMigration({
    // CAN-9055: why this launch does or doesn't migrate, closed codes only.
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
    // Without a prepared data root no daemon can start. Reads resolve the host
    // before they ask the connection service, so it never sees this failure.
    getElectronDaemonHealth().observe({
      kind: 'unreachable',
      reason: 'host_unavailable',
    });
    reportDaemonSetupFailure(error, 'host_unavailable');
  });
  return pending;
}

/** The trusted daemon host, set up on first use (CAN-5771's owner session). */
export function getElectronDaemonHost(): Promise<ElectronDaemonHost> {
  return getHost();
}

/** The resolved trusted host, or `undefined`; never starts one. */
export function peekElectronDaemonHost(): ElectronDaemonHost | undefined {
  return resolvedHost;
}

/**
 * The process id the published core daemon descriptor names, or null when
 * no host is set up or no daemon is published. Never starts a host or a
 * daemon. Remote Control web preview counts it as Canopy's own (CAN-7679).
 */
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

/**
 * CAN-8315: the published core daemon descriptor, or null when none is
 * published, it is malformed, or no host is set up. Never starts a host or a
 * daemon, and never connects.
 */
export async function readPublishedElectronDaemon(
  signal: AbortSignal,
): Promise<CanopyRuntimeDescriptor | null> {
  const ports = stopped ? quitReads : resolvedHost?.launch.ports;
  if (!ports) return null;
  const raw = await ports.descriptor.read(signal);
  return raw === null ? null : parseCanopyRuntimeDescriptor(raw);
}

/** Explicit migrated-consumer opt-in; construction does not open or start a daemon. */
// CAN-6997: owns a session reopened as the proven peer; it lives until quit.
const cloudAccountPeerOwner = new AbortController();
const CLOUD_ACCOUNT_PEER_CLIENT = 'desktop-cloud-account-custody';

export function getElectronDaemonConnections(): ElectronDaemonConnectionService<ElectronDaemonClient> {
  const flip = isW5DaemonFlipCompiled();
  connections ??= createElectronDaemonConnectionService({
    enabled: !stopped,
    authorityId: async () => (await getHost()).authorityId,
    // A flip setup can include the pre-spawn step on top of the launch.
    ...(flip && { setupTimeoutMs: 30_000 + W5_FLIP_STEP_TIMEOUT_MS }),
    attach: settlingFirstAttach(
      async (signal, connected, opened, beforeDial, spawned) => {
        const trusted = await getHost();
        let client: ElectronDaemonClient;
        const windows = isWindowsDaemonAttach();
        // CAN-9855: a daemon still starting from an earlier attempt already
        // had its spawn prepared. The launch adopts it, never spawning beside
        // it, and a probe would only time out on it again.
        const starting = isElectronDaemonStarting();
        if (flip && !starting && (windows || !w5SpawnAllowed())) {
          // Attachment cannot create a writer and needs no capture permission.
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
          // CAN-9855: a kept child past its bound is committed when the
          // probe reached it serving; otherwise it is stopped before any
          // withdrawal wait, backup or spawn, never left beside them.
          const { supervisor } = trusted.launch.ports;
          const expired = supervisor.retainedDaemon?.();
          if (expired) {
            const { daemon } = expired;
            const reached = found.kind === 'live' ? found : undefined;
            try {
              if (reached && reached.descriptor.pid === daemon.pid) {
                supervisor.commitDaemon?.(daemon, signal);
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
          // CAN-8196: on Windows, wait for a withdrawing daemon (a live
          // descriptor whose endpoint or token is gone) to stop publishing,
          // then probe again, up to the bound. Only a fresh probe may spawn.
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
            // Unreachable/incompatible is not absence; discovery never permits
            // the combined launcher to turn a failed attachment into a spawn.
            // A daemon still unreachable here outlived the wait, or (off
            // Windows) was never waited for.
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
        // A setup timeout from here on means the daemon took the connection,
        // then these checks didn't finish: its build and W5 capability answers
        // or, in a flip build, stopping the in-process W5 host (CAN-10106).
        connected(client);
        // Before the lease, on every connection: a reconnect may find another.
        await refuseAnotherBuild(client, signal);
        if (flip) {
          // The connection service owns the client only after this attach returns.
          const closeOnAbort = (): void => {
            void client.close().catch(() => undefined);
          };
          signal.addEventListener('abort', closeOnAbort, { once: true });
          try {
            signal.throwIfAborted();
            await requireW5Capability(client, signal);
            // Discovery may disappear; stop only after actual attach or prepared spawn.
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
      observeWorkspaceCommits(session, caller.clientInstanceId);
      // The resource monitor follows the daemon's status (CAN-5690).
      if (!stopped) getDaemonExecutionStatus().observe(session);
      // Window pushes for MCP curated & removal changes (CAN-3166 S11b).
      if (!stopped) getDaemonMcpCuratedEvents().observe(session);
      // CAN-6997 / CAN-9913: provisions the daemon's own account record from
      // this app's sign-in via the Lane 7 seam. desktop-runtime.ts (statically
      // imported by main/index.ts, the sole main bundle entry) side-effect-
      // imports daemon-cloud-account-cutover before any session can open.
      // Inert when selection is off; fail loudly (log + throw) when selected
      // and the route is missing so sign-in/sign-out sync never drops silently
      // behind electron-daemon-connection's observer catch.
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
        // A reopened desktop's pre-handover session is no proven peer: take
        // the daemon over and open main's own custody session, once.
        void ensureCloudAccountPeerSession(session, {
          // Only a definitive refusal answers `refused`; transport and other
          // transient failures throw and stay eligible for a retry.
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
          // Its own connection key, and a new owner per open (bounded by
          // cloudAccountPeerOwner): a session cached for the previous owner is
          // closed and handshakes again after the takeover. The feature
          // session that triggered this stays with its owner.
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
    onLeaseActive: () => {
      noteDaemonConnectionLeaseActive();
      // CAN-10232: a reconnect may reach a daemon whose PAT copy is missing or stale.
      void daemonCredentialRoute.seed();
      notifyLeaseActive();
    },
    // CAN-9912: W5 recovery fences every session; any hold refuses acquire.
    hold: () => getElectronDaemonHealth().getHold(),
    recovery: getElectronDaemonHealth().recovery,
    retrySequence: () => getElectronDaemonHealth().getRetrySequence(),
    onReachability: (event) => {
      getElectronDaemonHealth().observe(event);
      // A lease reconnect, as after a respawn, reaches without onSession.
      if (event.kind === 'reached') {
        publishBackupWarning();
        notifyReached();
      }
    },
    onSetupFailure: reportDaemonConnectionSetupFailure,
    // The handoff waits a refused daemon out and settles any attach it
    // refuses; after it, a refusal is a failed start that warns and latches.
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

/**
 * TRANSITIONAL (CAN-5543, GB12): the flip handoff's phase, as daemon
 * reachability sees it. Pending is a restart window (q-13): attach refusals
 * show nothing and Files reads stay in-process. A degraded handoff warns at
 * once and latches, so reads stop contacting a daemon that cannot serve this
 * app, with its typed failure code and closed launch facts; `cancelled` is
 * quit.
 */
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
  if (failure !== undefined)
    getElectronDaemonHealth().requireRestart(failure, launch);
}

/** Health remembers an early flip failure until a consumer depends on it. */
export function setElectronDaemonFilesConsumerEnabled(enabled: boolean): void {
  const health = getElectronDaemonHealth();
  health.setConsumerEnabled('files_reads', enabled);
}

/** Files reads bypass the daemon meanwhile, with nothing shown. */
export function isElectronW5HandoffPending(): boolean {
  return w5HandoffPhase === 'pending';
}

let settleFirstAttach: () => void = () => undefined;
/** Settles once this process's first interface attach attempt settles. */
const firstAttachSettled = new Promise<void>((resolve) => {
  settleFirstAttach = resolve;
});
/** Notified each time any interface session reaches the daemon. */
const reachListeners = new Set<() => void>();

function notifyReached(): void {
  for (const listener of Array.from(reachListeners)) {
    try {
      listener();
    } catch {
      // A listener never fails the connection or the others.
    }
  }
}

/** Notified each time an interface session's lease is active on its client. */
const leaseActiveListeners = new Set<() => void>();

function notifyLeaseActive(): void {
  for (const listener of Array.from(leaseActiveListeners)) {
    try {
      listener();
    } catch {
      // A listener never fails the lease or the others.
    }
  }
}

const connectionsDisposedListeners = new Set<() => void>();

/**
 * Fires synchronously when {@link disposeElectronDaemonConnections} tears down
 * daemon sessions (quit or W5 recovery), so background stream consumers stop
 * reattaching without circular imports. Returns the unsubscribe.
 */
export function onElectronDaemonConnectionsDisposed(
  listener: () => void,
): () => void {
  connectionsDisposedListeners.add(listener);
  return () => {
    connectionsDisposedListeners.delete(listener);
  };
}

/**
 * Each time an interface session's lease is active on its adopted client, as
 * after a reconnect; a reach comes before that. Returns the unsubscribe.
 */
export function onElectronDaemonLeaseActive(listener: () => void): () => void {
  leaseActiveListeners.add(listener);
  return () => {
    leaseActiveListeners.delete(listener);
  };
}

function settlingFirstAttach(
  attach: ElectronDaemonConnectionOptions<ElectronDaemonClient>['attach'],
): ElectronDaemonConnectionOptions<ElectronDaemonClient>['attach'] {
  return (signal, connected, opened, beforeDial, spawned) =>
    attach(signal, connected, opened, beforeDial, spawned).finally(
      settleFirstAttach,
    );
}

/**
 * The preference route's session getters (CAN-5722 F1c1, T37), over this
 * module's connections, which bind every session to the trusted host's data
 * root. The preferences session is leased under the route's own client
 * instance, so the daemon attributes its commits to it.
 */
export interface ElectronDaemonPreferenceSessions {
  /**
   * The live session's client, or null. With none, asks for one in the
   * background, only once `attempted` settled and while health isn't latched.
   */
  client(): ElectronDaemonClient | null;
  /** The owner session's client; rejects while this app isn't the daemon's owner. */
  ownerClient(): Promise<ElectronDaemonOwnerClient>;
  /** Whether `identity` is another build's daemon (CAN-8121). */
  isAnotherBuild(identity: ElectronDaemonClient['identity']): boolean;
  /**
   * Settles once this process's first attach attempt, then the preferences
   * session's own first attempt, settled: a preference read never makes the
   * first attach, and one before it proves nothing about the daemon.
   */
  readonly attempted: Promise<void>;
  /** Reached and adopted-lease notifications; returns the unsubscribe. */
  onReached(listener: () => void): () => void;
}

export function getElectronDaemonPreferenceSessions(
  clientInstanceId: string,
): ElectronDaemonPreferenceSessions {
  // Main's own session, as the W5 record port's: it lives until quit.
  const owner = new AbortController();
  let session: ElectronDaemonSession<ElectronDaemonClient> | undefined;
  let opening: Promise<void> | undefined;
  let mayOpen = false;
  const open = (): Promise<void> =>
    (opening ??= (async (): Promise<void> => {
      try {
        const { authorityId } = await getHost();
        session = await getElectronDaemonConnections().get(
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
        );
        // Its own reach can land before the session is set: drain again.
        notifyReached();
      } catch {
        // The connection service reports why to health; saves stay held.
      } finally {
        opening = undefined;
      }
    })());
  const attempted = firstAttachSettled.then(async () => {
    if (stopped) return;
    // As every consumer: a latched start failure waits for a reach or Try again.
    if (!getElectronDaemonHealth().isLatched()) await open();
    mayOpen = true;
  });
  return {
    client: (): ElectronDaemonClient | null => {
      const live = session;
      const state = live?.lease.state;
      if (live && !live.signal.aborted && state === 'active') {
        try {
          // A lease replaces its client in place; the getter refuses meanwhile.
          const { client } = live;
          return client.signal.aborted ? null : client;
        } catch {
          return null;
        }
      }
      // Still recovering: the lease brings its own client back.
      if (
        live &&
        !live.signal.aborted &&
        state !== 'released' &&
        state !== 'failed'
      )
        return null;
      if (mayOpen && !stopped && !getElectronDaemonHealth().isLatched())
        void open();
      return null;
    },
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
      // Reached is reported before a reconnecting lease adopts its client.
      // Consumers must also retry once client() can return that live client.
      const stopLeaseActive = onElectronDaemonLeaseActive(listener);
      return () => {
        reachListeners.delete(listener);
        stopLeaseActive();
      };
    },
  };
}

type Endpoint = Parameters<ElectronDaemonHost['connect']>[0]['endpoint'];

/** Keyed by each connection's own identity, which a session's fenced client passes through. */
const verifiedEndpoints = new WeakMap<
  ElectronDaemonClient['identity'],
  Endpoint
>();

/**
 * The endpoint a connection reached after both runtime checks passed, so a
 * window admitted on it connects where main did (CAN-8068). Trusted main only.
 */
export function verifiedDaemonEndpoint(
  client: Pick<ElectronDaemonClient, 'identity'>,
): Endpoint | undefined {
  return verifiedEndpoints.get(client.identity);
}

/** Connects and initializes; never leases. */
async function connectTrusted(
  trusted: ElectronDaemonHost,
  endpoint: Endpoint,
  setup: { readonly timeoutMs: number; readonly signal: AbortSignal },
  /** Each authenticated socket, before initialize (CAN-10106 budget). */
  opened?: (connection: ElectronDaemonTransport) => void,
  /** Awaited before this dial: the session's earlier sockets have closed. */
  beforeDial?: (signal: AbortSignal) => Promise<void>,
): Promise<ElectronDaemonClient> {
  // The attach signal carries W5 recovery: no dial once it begins.
  setup.signal.throwIfAborted();
  await beforeDial?.(setup.signal);
  setup.signal.throwIfAborted();
  const client = await trusted.connect({
    endpoint,
    ...setup,
    ...(opened && { onConnection: opened }),
    clientName: 'desktop',
    clientVersion: app.getVersion(),
    // Electron main records daemon builds' generation reports (CAN-5627)
    // and daemon reads' read reports (CAN-5691).
    clientCapabilities: [
      WORKER_CODE_GRAPH_GENERATION_REPORT_CAPABILITY,
      WORKER_CODE_GRAPH_READ_REPORT_CAPABILITY,
      // Only this verified connection keeps daemon failure references
      // (CAN-8606); every other client drops them.
      CORE_ERROR_REFERENCE_CAPABILITY,
    ],
    definitions: ELECTRON_DAEMON_DEFINITIONS,
  });
  verifiedEndpoints.set(client.identity, endpoint);
  return client;
}

/** The record port the daemon-backed W5 store calls, at these versions. */
const W5_REQUIRED_OPERATIONS = {
  ...CORE_WORKSPACE_RECORDS_QUERY_DEFINITIONS,
  ...CORE_WORKSPACE_RECORDS_INSTRUCTION_DEFINITIONS,
};

/**
 * TRANSITIONAL (CAN-5722 Q3 (b), GB12): under a compiled daemon preferences
 * row, the flip launch waits out a W5 daemon that doesn't serve the document,
 * then attaches to it anyway; saves wait in the outbox meanwhile. Remove at
 * W15 with GB12.
 */
const PREFERENCE_DOCUMENT_OPERATIONS = {
  'core.config.document.get':
    CORE_CONFIG_DOCUMENT_QUERY_DEFINITIONS['core.config.document.get'],
};

/** Lease-free reads only, so a daemon's idle grace keeps running. */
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
      // Health only tells writer_held from a daemon to wait out.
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

/** Closes and refuses a daemon that cannot serve the W5 store. */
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
  // The handoff already waited a refused daemon out; a connection never waits
  // on a capability refusal (attach waits only for a withdrawing daemon).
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
  /** Nothing live: a launch spawns ours. */
  | { readonly kind: 'absent' }
  | { readonly kind: 'accept' }
  /** A peer holds the log; it will not go idle, so nothing waits. */
  | { readonly kind: 'refuse'; readonly refusal: 'writer_held' }
  /**
   * Live but unable to serve W5, or refusing connections: wait it out. A
   * daemon that outlives the wait refuses `refusal`, else `peer_held`.
   */
  | {
      readonly kind: 'wait';
      readonly descriptor: CanopyRuntimeDescriptor;
      /** An older W5 build's daemon after an update, or an RC or prod peer. */
      readonly refusal?: 'version_skew';
      /** Serves W5 but not the preference document: attach once the wait runs out. */
      readonly afterWait?: 'attach';
      /**
       * Serves W5 but is another build (CAN-8121), as after an in-app
       * update: never routed to while it publishes. It carries no
       * `afterWait`, served preference document or not: at the bound
       * `settleRefusedW5Daemon`'s Q1 branch alone decides.
       */
      readonly anotherBuild?: {
        /** Opaque; {@link admitElectronDaemonOfAnotherBuild} takes it. */
        readonly instance: string;
        readonly buildVersion: string;
      };
    };

/** GB12 step 1: reads, connects and classifies without a lease; closes what it opened. */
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
        // Discovery can finish late; its returned client still needs closing.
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
      // Either serves W5, so either could be routed to: check its build first.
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
      // Timeout/cancellation may close the socket too; they are not idle exits.
      if (deadline.failure) throw deadline.failure;
      // A daemon exiting on idle can drop the probe mid-read.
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

/** Re-reads the descriptor until `descriptor`'s daemon stops publishing. */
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

/** A descriptor read and a process inspection are local; this bounds a stuck one. */
const PUBLISHED_IDENTITY_TIMEOUT_MS = 10_000;

export type PublishedDaemonIdentity =
  /** Still published, and its PID still has the start identity it published. */
  | 'same'
  /** It stopped publishing, or another daemon publishes in its place. */
  | 'changed'
  /** A failed read or inspection, a malformed descriptor, or a PID that is gone or reused. */
  | 'unconfirmed';

/**
 * CAN-8314: re-reads the descriptor and inspects the PID it names, before a
 * signal to `descriptor`'s daemon. Lease-free; never connects or signals.
 */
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

/**
 * The verified authority and canonical data root a daemon read projects
 * against. Trusted main only; resolving it prepares the data root but never
 * contacts a daemon.
 */
export async function getElectronDaemonFilesContext(): Promise<{
  authorityId: string;
  canonicalDataRoot: string;
}> {
  const { authorityId, canonicalDataRoot } = await getHost();
  return { authorityId, canonicalDataRoot };
}

/**
 * Document lifetimes shared by every migrated consumer, so one renderer
 * document holds one daemon session.
 */
export function getElectronDaemonCallerLifetime(): ElectronDaemonCallerLifetime {
  if (!lifetime) {
    lifetime = createElectronDaemonCallerLifetime();
    // Created after quit began: every owner is already closed.
    if (stopped) lifetime.disposeAll();
  }
  return lifetime;
}

/** Quit, before the W5 slot: ends document sessions, keeping W5 sessions and observation. */
export function disposeElectronDaemonCallerLifetimes(): void {
  // Quitting is never an unreachable service, though W5 sessions stay open.
  getElectronDaemonHealth().stop();
  lifetime?.disposeAll();
}

export async function disposeElectronDaemonConnections(): Promise<void> {
  stopped = true;
  const draining = disposeHost();
  // Ends the custody session and any open retries (CAN-6997).
  cloudAccountPeerOwner.abort();
  // Before the sessions close: quitting is never an unreachable service.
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
    } catch {
      // One teardown listener never blocks sibling cleanup.
    }
  }
  try {
    await connections?.dispose();
  } finally {
    // A daemon still starting is never left behind uncommitted (CAN-9855),
    // even when a session's cleanup timed out.
    await draining;
  }
}
