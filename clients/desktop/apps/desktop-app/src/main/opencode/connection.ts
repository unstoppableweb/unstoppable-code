import {
  observeProviderConnection,
  withProviderConnectionAttempt,
  type ConnectionMethod,
} from '../lib/provider-connection-events';
import { withoutStepStartupInjection } from '@canopy/desktop-shared/node/provider-process/step-environment';
import {
  openCodeAccountMetadataSchema,
  type OpenCodeAccountSnapshot,
} from '@canopy/protocol/remote-control/shell';
import {
  peekOpenCodeAccounts,
  publishOpenCodeAccounts,
} from './account-information';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { broadcastPreferencesChanged } from '../lib/preferences-broadcast';
import { buildDelegationCursorEnvironment } from '@canopy/desktop-shared/node/delegation/environment';
import {
  beginOpenCodeAvailabilityProbe,
  invalidateOpenCodeRuntimeAvailability,
} from './runtime-availability';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OpenCodeConnectionStatus } from '@canopy/desktop-shared/types/opencode-connection';
import type { OpenCodeModelEntry } from '@canopy/execution-engine/types/opencode-models';
import {
  initOpenCodeModels,
  resolveRuntimeModel,
} from '@canopy/desktop-shared/types';
import {
  enrichOpenCodeModels,
  openCodeModelsFromConfig,
} from '@canopy/execution-engine/lib/opencode-models';
import {
  getOpenCodeRuntimeRootDir,
  getOpenCodeRuntimeStateDir,
} from '@canopy/execution-engine/pipelines/config-paths';
import {
  getOpenCodeRuntimeArtifact,
  opencodeExecutableName,
  OPENCODE_RUNTIME_VERSION,
} from '@canopy/desktop-shared/node/opencode/runtime-metadata';
import { readOpenCodeProviderConfig } from '@canopy/desktop-shared/node/opencode/provider-config';
import {
  readPreferencesFile,
  readPreferencesFileDetailed,
  syncPreferencesFromAuthority,
  getOpenCodeEnabledRevision,
} from '../lib/preferences-store';
import { getEnhancedEnv } from '../pipelines/config-paths';
import { OpenCodeRuntimeInstaller } from './runtime-installer';
import {
  connectOpenCodeOnDaemon,
  instructOpenCodeOnDaemon,
  OpenCodeDaemonRefusal,
  OpenCodeDaemonUnavailableError,
  readOpenCodeStatusOnDaemon,
} from './daemon-opencode-route';
import type { ProviderProcessSpawner } from '@canopy/desktop-shared/node/provider-process/spawn';
import {
  openCodeProcessOwner,
  spawnOpenCodeProcessForWorkerRun,
  type OpenCodeProcessOwner,
} from '@canopy/core-runtime/node/agent/providers/opencode';

let generation = 0;
let cached:
  | { generation: number; expires: number; models: OpenCodeModelEntry[] }
  | undefined;
interface DiscoveryResult {
  models: OpenCodeModelEntry[];
  accounts: OpenCodeAccountSnapshot;
}
interface Discovery {
  promise: Promise<OpenCodeModelEntry[]>;
  controller: AbortController;
  waiters: number;
}
let discovery: Discovery | undefined;
let connecting = false;
let setupAbort: AbortController | undefined;
/**
 * The `opencodeEnabled` value main's own last setup settled (CAN-9909). The
 * daemon writes the preference; its commit reaches main as a foreign commit
 * after the setup already revoked and published, so that echo revokes
 * nothing.
 */
let settledEnabled: boolean | undefined;
const live = new Set<{ abort: AbortController; done: Promise<void> }>();

function artifact(): ReturnType<typeof getOpenCodeRuntimeArtifact> {
  const pinned = getOpenCodeRuntimeArtifact();
  if (
    !pinned ||
    typeof __CANOPY_E2E__ === 'undefined' ||
    !__CANOPY_E2E__ ||
    !process.env.CANOPY_E2E_OPENCODE_RUNTIME
  )
    return pinned;
  const value: unknown = JSON.parse(process.env.CANOPY_E2E_OPENCODE_RUNTIME);
  if (
    !value ||
    typeof value !== 'object' ||
    !('url' in value) ||
    typeof value.url !== 'string' ||
    !('integrity' in value) ||
    typeof value.integrity !== 'string' ||
    !('executableSha256' in value) ||
    typeof value.executableSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.executableSha256) ||
    !('archiveBytes' in value) ||
    typeof value.archiveBytes !== 'number' ||
    !Number.isSafeInteger(value.archiveBytes) ||
    value.archiveBytes <= 0 ||
    value.archiveBytes > 1024 * 1024
  )
    throw new Error('Invalid OpenCode runtime fixture.');
  return {
    version: pinned.version,
    url: value.url,
    integrity: value.integrity,
    executableSha256: value.executableSha256,
    archiveBytes: value.archiveBytes,
  };
}

/**
 * Electron main keeps runtime install and verification until a production
 * split agent worker exists (CAN-9909, RC-10 / CAN-3745).
 */
function installer(): OpenCodeRuntimeInstaller {
  const selected = artifact();
  if (!selected) throw new Error('OpenCode is not available on this device.');
  return new OpenCodeRuntimeInstaller({
    root: getOpenCodeRuntimeRootDir(),
    artifact: selected,
    executableName: opencodeExecutableName(),
    allowLoopback: typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__,
  });
}

/**
 * The connection's status. Settings reads it from the daemon (`fromDaemon`,
 * CAN-9909); main's own availability checks read the installed runtime and
 * the preference here, without a daemon round trip.
 */
export async function opencodeConnectionStatus(options?: {
  allowPreferenceRecovery?: boolean;
  fromDaemon?: boolean;
}): Promise<OpenCodeConnectionStatus> {
  const publish = beginOpenCodeAvailabilityProbe();
  const epoch = generation;
  const enabledRevision = getOpenCodeEnabledRevision();
  const pendingSetup = setupAbort;
  const selected = artifact();
  const installed = !!selected && (await installer().isInstalled());
  let opencodeEnabled: boolean;
  // A daemon that can't take the read (nothing sent) falls back to the same
  // read-only preference read main's own leases use.
  const fromDaemon =
    options?.fromDaemon === true
      ? await readOpenCodeStatusOnDaemon().catch((error: unknown) => {
          if (error instanceof OpenCodeDaemonUnavailableError) return null;
          throw error;
        })
      : null;
  if (fromDaemon !== null) {
    opencodeEnabled = fromDaemon.enabled && !fromDaemon.setupRunning;
  } else {
    if (options?.allowPreferenceRecovery === false) {
      const read = await readPreferencesFileDetailed();
      opencodeEnabled =
        read.authority !== 'unreadable' &&
        read.preferences.opencodeEnabled === true;
    } else {
      opencodeEnabled = (await readPreferencesFile()).opencodeEnabled === true;
    }
  }
  const enabled = !connecting && opencodeEnabled;
  // Setup commits without revoking its model-discovery generation. Reads begun
  // during setup, or before a preference change, cannot replace its observations.
  const current =
    epoch === generation &&
    enabledRevision === getOpenCodeEnabledRevision() &&
    pendingSetup === setupAbort;
  if (current && installed && enabled && !peekOpenCodeAccounts())
    publishOpenCodeAccounts(unavailableAccounts());
  if (current) publish(!!selected && installed && enabled);
  if (current && !connecting) {
    observeOpenCodeRuntime(installed && enabled, 'read');
    if (installed && enabled) observeOpenCodeConnection('read');
    else resetOpenCodeAccountConnection();
  }
  return {
    supported: !!selected,
    installed,
    enabled,
    version: OPENCODE_RUNTIME_VERSION,
    phase: enabled && installed ? 'connected' : 'idle',
    archiveBytes: selected?.archiveBytes,
  };
}

export function assertOpenCodeConnectionGeneration(expected: number): void {
  if (generation !== expected)
    throw new Error('OpenCode connection changed. Try again.');
}

export interface ManagedOpenCodeRuntime {
  runtimeIdentity: {
    version: string;
    executableSha256?: string;
    platform: string;
  };
  executable: string;
  spawnProcess: ProviderProcessSpawner;
  processOwner: OpenCodeProcessOwner;
  env: NodeJS.ProcessEnv;
  providerConfig: Record<string, unknown>;
  generation: number;
  signal: AbortSignal;
  close(): Promise<void>;
}

export async function openManagedOpenCodeRuntime(options: {
  signal: AbortSignal;
  workspaceId?: string;
  requireEnabled?: boolean;
  restrictedEnvironment?: boolean;
  /** Host-managed routes must not load unrelated native provider settings. */
  providerConfiguration?: 'host-inference';
  executionKind?: 'agent' | 'pipeline';
  environment?: Record<string, string>;
}): Promise<ManagedOpenCodeRuntime> {
  if (connecting && options.requireEnabled !== false)
    throw new Error('OpenCode setup is still in progress.');
  const epoch = generation;
  const processOwner = openCodeProcessOwner(options.executionKind);
  const abort = new AbortController();
  const signal = AbortSignal.any([options.signal, abort.signal]);
  let finish: () => void = () => undefined;
  const record = {
    abort,
    done: new Promise<void>((resolve) => {
      finish = resolve;
    }),
  };
  live.add(record);
  const close = (): Promise<void> => {
    live.delete(record);
    finish();
    return Promise.resolve();
  };
  try {
    const preferences = await readPreferencesFile();
    if (options.requireEnabled !== false && !preferences.opencodeEnabled)
      throw new Error('Connect OpenCode in Settings.');
    const executable = await installer().verify(signal);
    const env = {
      ...getEnhancedEnv({
        includeCanopySecrets: false,
        environment: options.workspaceId
          ? {
              runtime: options.executionKind ?? 'agent',
              workspaceId: options.workspaceId,
            }
          : false,
      }),
      ...Object.fromEntries(
        Object.entries(
          withoutStepStartupInjection(options.environment ?? {}),
        ).filter(
          ([key]) =>
            ![
              'HOME',
              'USERPROFILE',
              'HOMEDRIVE',
              'HOMEPATH',
              'HOMESHARE',
            ].includes(key.toUpperCase()),
        ),
      ),
    };
    const providerConfig =
      options.providerConfiguration === 'host-inference'
        ? {}
        : await readOpenCodeProviderConfig(env);
    signal.throwIfAborted();
    assertOpenCodeConnectionGeneration(epoch);
    return {
      runtimeIdentity: {
        version: OPENCODE_RUNTIME_VERSION,
        executableSha256: artifact()?.executableSha256,
        platform: `${hostPlatformOperatingSystem()}-${process.arch}`,
      },
      executable,
      spawnProcess: spawnOpenCodeProcessForWorkerRun,
      processOwner,
      env: options.restrictedEnvironment
        ? buildDelegationCursorEnvironment(env)
        : env,
      providerConfig,
      signal,
      generation: epoch,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function revokeOpenCodeRuntimes(): Promise<void> {
  generation++;
  if (!connecting) observedAccountIdentities = undefined;
  cached = undefined;
  publishOpenCodeAccounts(undefined);
  invalidateOpenCodeRuntimeAvailability();
  discovery?.controller.abort();
  discovery = undefined;
  initOpenCodeModels([]);
  const pending = Array.from(live);
  for (const record of pending) record.abort.abort();
  await Promise.allSettled(pending.map((record) => record.done));
}

async function discover(
  signal: AbortSignal,
  requireEnabled: boolean,
  context?: { runtime: ManagedOpenCodeRuntime; cwd: string },
): Promise<DiscoveryResult> {
  const managed =
    context?.runtime ??
    (await openManagedOpenCodeRuntime({ signal, requireEnabled }));
  let directory: string | undefined;
  try {
    managed.signal.throwIfAborted();
    assertOpenCodeConnectionGeneration(managed.generation);
    directory = await mkdtemp(join(tmpdir(), 'opencode-discovery-'));
    const cwd = context?.cwd ?? directory;
    const { startOpenCodeRuntime } =
      await import('@canopy/desktop-shared/node/opencode/runtime');
    // Once session/new starts, allow its bounded request and deletion to finish
    // even if discovery is cancelled. Killing that process first would strand
    // the temporary session in the user's credential/session database.
    const discoveryAbort = new AbortController();
    const abortStartup = (): void => discoveryAbort.abort();
    managed.signal.addEventListener('abort', abortStartup, { once: true });
    if (managed.signal.aborted) abortStartup();
    const runtime = await startOpenCodeRuntime({
      ...managed,
      cwd,
      profileDir: context
        ? join(directory, 'profile')
        : join(getOpenCodeRuntimeStateDir(), 'discovery'),
      authorize: () => Promise.resolve({ decision: 'deny' }),
      onUpdate: () => undefined,
      signal: discoveryAbort.signal,
    }).finally(() => managed.signal.removeEventListener('abort', abortStartup));
    let sessionId: string | undefined;
    let models: OpenCodeModelEntry[];
    let accounts: OpenCodeAccountSnapshot = unavailableAccounts();
    try {
      managed.signal.throwIfAborted();
      const session = await runtime.client.newSession({
        cwd,
        mcpServers: [],
      });
      sessionId = session.sessionId;
      managed.signal.throwIfAborted();
      runtime.assertApprovalReady();
      models = enrichOpenCodeModels(
        openCodeModelsFromConfig(session.configOptions ?? []),
        await runtime.readMetadata('/models'),
      );
      // Scoped pipeline/delegation discovery must never replace global accounts.
      if (!context) {
        const metadata = await runtime
          .readMetadata('/accounts')
          .catch(() => undefined);
        const parsed = openCodeAccountMetadataSchema.safeParse(metadata);
        accounts = parsed.success
          ? {
              status: 'ready',
              updatedAt: new Date().toISOString(),
              providers: parsed.data.providers,
            }
          : unavailableAccounts();
      }
    } finally {
      try {
        if (sessionId) await runtime.client.deleteSession(sessionId);
      } finally {
        await runtime.close();
      }
    }
    assertOpenCodeConnectionGeneration(managed.generation);
    managed.signal.throwIfAborted();
    // Publish only after native session deletion and runtime teardown succeed.
    if (requireEnabled && !context) {
      cached = {
        generation: managed.generation,
        expires: Date.now() + 60_000,
        models,
      };
      initOpenCodeModels(models);
      publishOpenCodeAccounts(accounts);
      observeOpenCodeConnection(
        pendingInAppAccountConnection ? 'in_app' : 'read',
      );
      pendingInAppAccountConnection = false;
    }
    return { models, accounts };
  } finally {
    if (!context) await managed.close();
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}

export async function listOpenCodeModels(
  signal: AbortSignal,
): Promise<OpenCodeModelEntry[]> {
  signal.throwIfAborted();
  const preferences = await readPreferencesFile();
  signal.throwIfAborted();
  if (!preferences.opencodeEnabled || connecting) return [];
  const clone = (models: readonly OpenCodeModelEntry[]): OpenCodeModelEntry[] =>
    models.map((entry) => ({
      ...entry,
      supportedThinkingLevels: [...entry.supportedThinkingLevels],
    }));
  if (cached?.generation === generation && cached.expires > Date.now())
    return clone(cached.models);
  if (!discovery) {
    const controller = new AbortController();
    const epoch = generation;
    const current: Discovery = {
      controller,
      waiters: 0,
      promise: discover(
        AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]),
        true,
      )
        .then((result) => result.models)
        .catch((error: unknown) => {
          if (epoch === generation && !controller.signal.aborted)
            publishOpenCodeAccounts(unavailableAccounts());
          throw error;
        }),
    };
    discovery = current;
    void current.promise
      .finally(() => {
        if (discovery === current) discovery = undefined;
      })
      .catch(() => undefined);
  }
  const current = discovery;
  current.waiters++;
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (): boolean => {
      if (done) return false;
      done = true;
      signal.removeEventListener('abort', abort);
      current.waiters--;
      if (!current.waiters) {
        current.controller.abort();
        if (discovery === current) discovery = undefined;
      }
      return true;
    };
    const abort = (): void => {
      if (finish()) reject(new Error('OpenCode model discovery cancelled.'));
    };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) {
      abort();
      return;
    }
    void current.promise.then(
      (models) => {
        if (finish()) resolve(clone(models));
      },
      (error: unknown) => {
        if (finish())
          reject(
            error instanceof Error
              ? error
              : new Error('OpenCode model discovery failed.'),
          );
      },
    );
  });
}

function openCodeConnectionMethod(): ConnectionMethod {
  const accounts = (peekOpenCodeAccounts()?.providers ?? [])
    .flatMap((provider) => provider.accounts)
    .filter((account) => !account.needsSignIn);
  if (
    accounts.some(
      (account) => account.method === 'key' || account.method === 'env',
    )
  )
    return 'api_key';
  return accounts.length > 0 ? 'native_login' : 'provider_runtime';
}

let pendingInAppAccountConnection = false;
let observedAccountIdentities: string[] | undefined;

function observeOpenCodeRuntime(
  connected: boolean,
  via: 'read' | 'in_app',
): void {
  observeProviderConnection({
    provider: 'opencode',
    connectionMethod: openCodeConnectionMethod(),
    via,
    scope: 'runtime',
    fingerprint: connected ? 'runtime' : null,
  });
}

function resetOpenCodeAccountConnection(): void {
  observedAccountIdentities = undefined;
  observeProviderConnection({
    provider: 'opencode',
    connectionMethod: 'native_login',
    via: 'read',
    scope: 'accounts',
    fingerprint: null,
  });
}

function observeOpenCodeConnection(
  via: 'read' | 'in_app',
  baselineOnly = false,
): void {
  const snapshot = peekOpenCodeAccounts();
  // Unavailable metadata is not account loss. Retain the last known baseline.
  if (snapshot?.status !== 'ready') return;
  const identities = snapshot.providers
    .flatMap((provider) =>
      provider.accounts
        .filter((account) => !account.needsSignIn)
        .map((account) =>
          JSON.stringify([provider.id, account.method, account.label]),
        ),
    )
    .sort();
  const lossOnly =
    observedAccountIdentities !== undefined &&
    identities.every((identity) =>
      observedAccountIdentities?.includes(identity),
    );
  observedAccountIdentities = identities;
  observeProviderConnection({
    provider: 'opencode',
    connectionMethod: openCodeConnectionMethod(),
    via,
    scope: 'accounts',
    fingerprint: identities.length > 0 ? JSON.stringify(identities) : null,
    baselineOnly: baselineOnly || lossOnly,
  });
}

/**
 * Options for the OpenCode setups that revoke every live OpenCode runtime.
 * `beforeRevoke` runs right before that revoke, with nothing awaited in
 * between, and may throw to stop the setup there (CAN-6718: a remote
 * controller's setup may not end another window's OpenCode sign-in).
 */
export interface OpenCodeRevokeOptions {
  beforeRevoke?: () => void;
  /** The daemon's id for this setup: its progress, cancel and enable. */
  operationId?: string;
}

/**
 * Brings main's preferences view up to the daemon's committed value before a
 * setup settles, so the commit's echo finds `settledEnabled` already set.
 */
async function syncAfterSetup(): Promise<void> {
  await syncPreferencesFromAuthority().catch(() => undefined);
}

/**
 * A committed `opencodeEnabled` change reached main (CAN-9909: only the
 * daemon writes it). Main's own setup already revoked and published, so its
 * echo, and any commit while a setup runs, revokes nothing; any other change
 * revokes every live runtime, as before. Resolves whether it revoked.
 */
export async function handleOpenCodeEnabledCommitted(
  enabled: boolean,
): Promise<boolean> {
  if (connecting || settledEnabled === enabled) return false;
  settledEnabled = enabled;
  await revokeOpenCodeRuntimes();
  return true;
}

export async function connectOpenCode(
  signal: AbortSignal,
  progress: (status: OpenCodeConnectionStatus) => void,
  options: OpenCodeRevokeOptions = {},
): Promise<OpenCodeConnectionStatus> {
  return withProviderConnectionAttempt(
    'opencode',
    openCodeConnectionMethod(),
    signal,
    async () => {
      const previous = await opencodeConnectionStatus();
      const newRuntimeConnection = !previous.installed || !previous.enabled;
      const connected = await connectOpenCodeImpl(signal, progress, options);
      if (connected.phase === 'connected') {
        observeOpenCodeRuntime(true, 'in_app');
        // A new runtime event already carries the discovered account method.
        observeOpenCodeConnection('in_app', newRuntimeConnection);
      }
      return connected;
    },
  );
}

/** Aborts any in-flight setup in this process (used on app quit). */
export function abortOpenCodeSetup(): void {
  setupAbort?.abort();
}

/**
 * One Settings setup (CAN-9909, RC-10 / CAN-3745). The daemon admits and
 * reserves the setup and saves `opencodeEnabled: false` (`connect`); only
 * once that succeeds does main revoke its live runtimes, install (or verify)
 * the pinned runtime and discover models and accounts; then the daemon saves
 * `opencodeEnabled: true` for that same setup (`enable`). A refusal before
 * admission touches nothing. A failure after admission and before `enable`
 * ends the daemon's setup with nothing enabled; one after `enable` puts
 * `false` back through the daemon.
 */
async function connectOpenCodeImpl(
  signal: AbortSignal,
  progress: (status: OpenCodeConnectionStatus) => void,
  options: OpenCodeRevokeOptions,
): Promise<OpenCodeConnectionStatus> {
  if (connecting) throw new Error('OpenCode setup is already running.');
  signal.throwIfAborted();
  const selected = artifact();
  const runtimeInstaller = installer();
  options.beforeRevoke?.();
  connecting = true;
  const controller = new AbortController();
  setupAbort = controller;
  signal = AbortSignal.any([signal, controller.signal]);
  const operationId = options.operationId ?? randomUUID();
  let started = false;
  let enabled = false;
  try {
    try {
      await connectOpenCodeOnDaemon(operationId, signal);
      started = true;
    } catch (error) {
      if (
        !(error instanceof OpenCodeDaemonUnavailableError) &&
        !(error instanceof OpenCodeDaemonRefusal)
      ) {
        started = true;
      }
      throw error;
    }
    signal.throwIfAborted();
    options.beforeRevoke?.();
    settledEnabled = false;
    await revokeOpenCodeRuntimes();
    const epoch = generation;
    signal.throwIfAborted();
    const base: OpenCodeConnectionStatus = {
      supported: true,
      installed: await runtimeInstaller.isInstalled(),
      enabled: false,
      version: OPENCODE_RUNTIME_VERSION,
      phase: 'idle',
      archiveBytes: selected?.archiveBytes,
    };
    await runtimeInstaller.install(signal, (phase, percent) => {
      if (!signal.aborted)
        progress({
          ...base,
          phase,
          ...(percent === undefined ? {} : { percent }),
        });
    });
    signal.throwIfAborted();
    progress({ ...base, installed: true, phase: 'discovering' });
    const { models, accounts } = await discover(signal, false);
    signal.throwIfAborted();
    assertOpenCodeConnectionGeneration(epoch);
    await instructOpenCodeOnDaemon('core.opencode.connection.enable', {
      operationId,
    });
    enabled = true;
    await syncAfterSetup();
    signal.throwIfAborted();
    assertOpenCodeConnectionGeneration(epoch);
    settledEnabled = true;
    cached = { generation: epoch, expires: Date.now() + 60_000, models };
    initOpenCodeModels(models);
    publishOpenCodeAccounts(accounts);
    const status: OpenCodeConnectionStatus = {
      supported: true,
      installed: true,
      enabled: true,
      version: OPENCODE_RUNTIME_VERSION,
      phase: 'connected',
      archiveBytes: selected?.archiveBytes,
    };
    // Public status suppresses availability while setup is pending. This reply
    // describes the committed result after the final cancellation check.
    // Publish that same result for Portal snapshots without another status IPC.
    // Keep no await between here and the `finally` that clears `connecting`:
    // a status read started in between would publish false again.
    beginOpenCodeAvailabilityProbe()(status.supported && status.installed);
    return status;
  } catch (error) {
    if (enabled) {
      // Roll back this setup's own enablement through its one writer.
      await instructOpenCodeOnDaemon('core.opencode.connection.disconnect', {})
        .then(() => {
          settledEnabled = false;
        })
        .catch(() => undefined);
    } else if (started) {
      // End the daemon's setup with nothing enabled.
      await instructOpenCodeOnDaemon('core.opencode.connection.cancel', {
        operationId,
      }).catch(() => undefined);
    }
    await syncAfterSetup();
    // A Stop or the setup's bound reads as the caller's own abort, as it did
    // when main installed, never as a refusal.
    throw signal.aborted ? signal.reason : error;
  } finally {
    if (setupAbort === controller) setupAbort = undefined;
    connecting = false;
    broadcastPreferencesChanged();
  }
}

/**
 * The daemon saves `opencodeEnabled: false` (CAN-9909), and only once it has
 * main revokes its live runtimes: a daemon that can't take or refuses the
 * save leaves every runtime running. New runtimes are held off meanwhile.
 * `beforeRevoke` runs before the save and again right before the revoke,
 * with nothing awaited in between; a refusal there revokes nothing.
 */
export async function disconnectOpenCode(
  options: OpenCodeRevokeOptions = {},
): Promise<void> {
  if (connecting) throw new Error('OpenCode setup is already running.');
  options.beforeRevoke?.();
  connecting = true;
  try {
    await instructOpenCodeOnDaemon('core.opencode.connection.disconnect', {});
    // Saved: its echo revokes nothing; the revoke below is this setup's.
    settledEnabled = false;
    options.beforeRevoke?.();
    const revoked = revokeOpenCodeRuntimes();
    observeOpenCodeRuntime(false, 'in_app');
    resetOpenCodeAccountConnection();
    await revoked;
    await syncAfterSetup();
  } finally {
    connecting = false;
    broadcastPreferencesChanged();
  }
}

export async function assertOpenCodeModelAvailable(
  model: string | undefined,
  signal: AbortSignal = AbortSignal.timeout(60_000),
): Promise<OpenCodeModelEntry> {
  return findAvailableModel(model, await listOpenCodeModels(signal));
}

/** Scoped discovery owns only its temporary ACP runtime; the caller owns the lease. */
export async function assertOpenCodeRuntimeModelAvailable(
  model: string | undefined,
  runtime: ManagedOpenCodeRuntime,
  cwd: string,
): Promise<OpenCodeModelEntry> {
  return findAvailableModel(
    model,
    (await discover(runtime.signal, true, { runtime, cwd })).models,
  );
}

function findAvailableModel(
  model: string | undefined,
  models: readonly OpenCodeModelEntry[],
): OpenCodeModelEntry {
  // Pickers and preflight callers may hold a custom Agent identity. Match its
  // canonical provider model without changing the selected Agent or its policy.
  const runtimeModel =
    model === undefined ? undefined : resolveRuntimeModel(model);
  const entry = models.find((entry) => entry.id === runtimeModel);
  if (!entry)
    throw new Error(
      'This OpenCode model is unavailable. Choose another model.',
    );
  return entry;
}

export function getOpenCodeConnectionGeneration(): number {
  return generation;
}

function unavailableAccounts(): OpenCodeAccountSnapshot {
  return {
    status: 'unavailable',
    updatedAt: new Date().toISOString(),
    providers: [],
  };
}

/** Explicit refresh joins owned discovery. Snapshot reads never start a process. */
export async function refreshOpenCodeAccounts(
  signal: AbortSignal = AbortSignal.timeout(60_000),
  via: 'read' | 'in_app' = 'read',
): Promise<void> {
  const epoch = generation;
  if (via === 'in_app') pendingInAppAccountConnection = true;
  try {
    const preferences = await readPreferencesFile();
    if (epoch !== generation) return;
    if (!preferences.opencodeEnabled || connecting) {
      publishOpenCodeAccounts(undefined);
      return;
    }
    // An in-flight model discovery already reads accounts; keep its waiters alive.
    if (!discovery) cached = undefined;
    await listOpenCodeModels(signal);
  } catch {
    if (epoch === generation) publishOpenCodeAccounts(unavailableAccounts());
  } finally {
    if (via === 'in_app') pendingInAppAccountConnection = false;
  }
}
