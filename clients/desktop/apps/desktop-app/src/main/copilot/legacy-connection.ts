import {
  authorizeCopilotSetup,
  copilotSignInCodeExpiredError,
  copilotSignInDeclinedError,
} from '@canopy/desktop-shared/node/copilot/setup-flow';
import { atCopilotSetupStep } from '@canopy/desktop-shared/node/copilot/setup-step';
import {
  observeProviderConnection,
  withProviderConnectionAttempt,
} from '../lib/provider-connection-events';
import type { CopilotAccountUsage } from '@canopy/desktop-shared/types/copilot-connection';
import { notifyCopilotUsageChanged } from './usage-events';
import type {
  CopilotAccount,
  CopilotConnectionStatus,
  CopilotModelEntry,
} from '@canopy/desktop-shared/types';
import { initCopilotModels } from '@canopy/desktop-shared/types';
import { copilotModelsFromSdk } from '@canopy/execution-engine/lib/copilot-models';
import {
  getCopilotRuntimeRootDir,
  getCopilotRuntimeReceiptsDir,
  getCopilotRuntimeStateDir,
} from '@canopy/execution-engine/pipelines/config-paths';
import {
  copilotExecutableName,
  getCopilotRuntimeArtifact,
  COPILOT_RUNTIME_VERSION,
} from '@canopy/desktop-shared/node/copilot/runtime-metadata';
import {
  startCopilotRuntime,
  type OwnedCopilotRuntime,
} from '@canopy/copilot-recipient/runtime';
import { copilotReceiptStorage } from '@canopy/desktop-shared/node/copilot/receipt-storage';
import { reapCopilotProcessReceipts } from '@canopy/copilot-recipient/process-receipts';
import { runCopilotTurn } from '@canopy/copilot-recipient/turn-driver';
import type { CopilotRecipientHandle } from '@canopy/desktop-shared/node/copilot/recipient-handle';
import type { ProviderProcessRequest } from '@canopy/desktop-shared/node/provider-process/spawn';
import { spawnProviderProcess } from '../agent-runs/provider-process-host';
import { probeCopilotRotationAttempt } from './rotation-attempt';
import type { GitHubTokenProvider } from '@github/copilot-sdk';
import {
  CopilotRecipient,
  type CopilotRecipientLease,
  type CopilotLeasePurpose,
} from './recipient';
import {
  pollDeviceFlow,
  refreshDeviceGrant,
  startDeviceFlow,
  type DeviceFlowOptions,
} from '@canopy/desktop-shared/node/copilot/device-flow';
import { sameCopilotAccount } from '@canopy/desktop-shared/node/copilot/auth';
import { BRAND } from '@canopy/brand/current';
import { copilotLaunchEnvironment } from './launch-environment';
import { isE2eBuild } from '../lib/e2e-gate';
import { loadOctokitConstructor } from '../lib/github-octokit-loader';
import { resolveOctokitClientOptions } from '../lib/github-octokit-options';
import {
  readPreferencesFile,
  readPreferencesFileDetailed,
  updatePreferencesFile,
} from '../lib/preferences-store';
import { CopilotRuntimeInstaller } from './runtime-installer';
import {
  beginCopilotAvailabilityProbe,
  invalidateCopilotRuntimeAvailability,
} from './runtime-availability';
import {
  clearCopilotGrant,
  drainCopilotGrant,
  resetCopilotGrantFenceForTests,
  resumeCopilotGrant,
  commitCopilotGrant,
  copilotGrantAuthority,
  deleteCopilotGrant,
  isCopilotCredentialStorageAvailable,
  readCopilotCredential,
  type CopilotCredential,
  type CopilotGrant,
  type CopilotGrantHandle,
  type CopilotAccountEpoch,
} from './grant-authority';
import {
  CopilotSignInChangedError,
  CopilotSignInExpiredError,
  CopilotSignInMovingError,
  untilAborted,
} from './credential-broker';
import {
  CopilotSetupCancelledError,
  copilotAccessCheckFailedError,
  copilotAccessRefusedError,
  copilotCredentialStoreUnavailableError,
  copilotPolicyBlockedError,
  copilotSetupInProgressError,
  copilotUnavailableError,
  describeCopilotServiceRefusal,
  isCopilotNetworkFailure,
  isCopilotNoSeatRefusal,
} from './service-errors';

const GITHUB_HOST = 'https://github.com';
const COPILOT_INSTALL_TIMEOUT_MS = 10 * 60_000;

let generation = 0;
let observationGeneration = 0;
let shutDown = false;
function assertCopilotAdmissionOpen(): void {
  if (shutDown) throw new Error('Copilot is shutting down.');
}
let recovery: Promise<void> | undefined;
export function recoverCopilotAtStartup(): Promise<void> {
  recovery ??= (async (): Promise<void> => {
    if ((await probeCopilotRotationAttempt()) === 'present')
      process.emitWarning(
        'A Copilot rotation was interrupted; the stored grant is unchanged.',
        { code: 'COPILOT_ROTATION_UNCERTAIN' },
      );
    await reapCopilotProcessReceipts(
      getCopilotRuntimeReceiptsDir(),
      copilotReceiptStorage,
    );
  })().catch((error: unknown): never => {
    recovery = undefined;
    throw error;
  });
  return recovery;
}
let activeSetup:
  | { token: symbol; abort: AbortController; done: Promise<void> }
  | undefined;
const live = new Set<{ abort: AbortController; done: Promise<void> }>();
let cachedModels:
  | {
      generation: number;
      accountEpoch: CopilotAccountEpoch;
      expires: number;
      models: CopilotModelEntry[];
    }
  | undefined;
let discovery:
  | {
      generation: number;
      accountEpoch: CopilotAccountEpoch;
      operation: Promise<CopilotModelEntry[]>;
    }
  | undefined;

function sameAccountEpoch(
  left: CopilotAccountEpoch,
  right: CopilotAccountEpoch,
): boolean {
  return (
    left.host === right.host &&
    left.id === right.id &&
    left.entryId === right.entryId
  );
}

async function modelAccountEpoch(
  source: CopilotGrantHandle,
  signal: AbortSignal,
  expectedGeneration: number,
): Promise<CopilotAccountEpoch> {
  try {
    return await untilAborted(source.binding(), signal);
  } catch (error) {
    signal.throwIfAborted();
    assertCopilotConnectionGeneration(expectedGeneration);
    if (error instanceof CopilotSignInChangedError)
      throw new Error('Copilot connection was revoked.');
    throw error;
  }
}

function runtimeArtifact(): ReturnType<typeof getCopilotRuntimeArtifact> {
  const artifact = getCopilotRuntimeArtifact();
  if (
    !artifact ||
    typeof __CANOPY_E2E__ === 'undefined' ||
    !__CANOPY_E2E__ ||
    !process.env.CANOPY_E2E_COPILOT_RUNTIME
  )
    return artifact;
  const value: unknown = JSON.parse(process.env.CANOPY_E2E_COPILOT_RUNTIME);
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !('url' in value) ||
    !('integrity' in value) ||
    !('executableSha256' in value) ||
    !('archiveBytes' in value) ||
    typeof value.url !== 'string' ||
    typeof value.integrity !== 'string' ||
    typeof value.executableSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.executableSha256) ||
    typeof value.archiveBytes !== 'number' ||
    !Number.isSafeInteger(value.archiveBytes) ||
    value.archiveBytes <= 0 ||
    value.archiveBytes > 1024 * 1024
  )
    throw new Error('Invalid Copilot runtime test fixture.');
  return {
    version: artifact.version,
    url: value.url,
    integrity: value.integrity,
    executableSha256: value.executableSha256,
    archiveBytes: value.archiveBytes,
  };
}

function installer(): CopilotRuntimeInstaller {
  const artifact = runtimeArtifact();
  if (!artifact)
    throw copilotUnavailableError(
      'GitHub Copilot is not available on this device.',
    );
  return new CopilotRuntimeInstaller({
    root: getCopilotRuntimeRootDir(),
    artifact,
    executableName: copilotExecutableName(),
    allowLoopback: typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__,
  });
}

function deviceFlowOptions(): DeviceFlowOptions {
  const clientId = BRAND.copilot?.gitHubAppClientId;
  if (!clientId)
    throw copilotUnavailableError(
      "GitHub Copilot sign-in isn't set up for this build.",
    );
  const override = isE2eBuild()
    ? process.env.CANOPY_GITHUB_OAUTH_BASE_URL?.trim()
    : undefined;
  return { clientId, baseUrl: override || undefined };
}

function grantAuthority(pin: CopilotAccount | undefined): CopilotGrantHandle {
  const options = deviceFlowOptions();
  return copilotGrantAuthority(pin, {
    refresh: (refreshToken, signal) =>
      refreshDeviceGrant(options, refreshToken, signal),
    onCleared: () => {
      observationGeneration++;
      invalidateCopilotRuntimeAvailability();
      cachedModels = undefined;
    },
  });
}

function isTransportFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /fetch failed|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|socket|network|timed? ?out|closed|exited/i.test(
    message,
  );
}

async function resolveGitHubIdentity(
  token: string,
  signal: AbortSignal,
): Promise<{ login: string; id: string }> {
  const Octokit = loadOctokitConstructor();
  const octokit = new Octokit(resolveOctokitClientOptions(token));
  const { data } = await octokit.rest.users.getAuthenticated({
    request: { signal },
  });
  if (
    typeof data.login !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(data.login)
  )
    throw new Error('GitHub did not return a usable account.');
  return { login: data.login, id: String(data.id) };
}

async function signedInAccount(preferences: {
  copilotAccount?: CopilotAccount;
}): Promise<CopilotAccount | null> {
  const pin = preferences.copilotAccount;
  if (!pin) return null;
  const read = await readCopilotCredential();
  if (read.status !== 'present') return null;
  if (Date.parse(read.credential.refreshTokenExpiresAt) <= Date.now())
    return null;
  return sameCopilotAccount(
    { host: read.credential.host, login: read.credential.login },
    pin,
  )
    ? pin
    : null;
}

async function entryLeftByFailedCreate(
  grant: CopilotGrant,
): Promise<
  | { status: 'installed'; credential: CopilotCredential }
  | { status: 'none' }
  | { status: 'unknown' }
> {
  const read = await readCopilotCredential();
  if (read.status === 'unreadable') return { status: 'unknown' };
  return read.status === 'present' &&
    read.credential.refreshToken === grant.refreshToken
    ? { status: 'installed', credential: read.credential }
    : { status: 'none' };
}

async function signInExpired(): Promise<boolean> {
  if (activeSetup) return false;
  const preferences = await readPreferencesFile();
  if (preferences.copilotEnabled !== true || !preferences.copilotAccount)
    return false;
  const read = await readCopilotCredential();
  return (
    read.status === 'absent' ||
    (read.status === 'present' &&
      Date.parse(read.credential.refreshTokenExpiresAt) <= Date.now())
  );
}

export async function copilotConnectionStatus(options?: {
  allowPreferenceRecovery?: boolean;
}): Promise<CopilotConnectionStatus> {
  const epoch = observationGeneration;
  const cache = beginCopilotAvailabilityProbe();
  try {
    const artifact = runtimeArtifact();
    const installed = !!artifact && (await installer().isInstalled());
    let preferences;
    let unreadable = false;
    if (options?.allowPreferenceRecovery === false) {
      const read = await readPreferencesFileDetailed();
      unreadable = read.authority === 'unreadable';
      preferences = read.preferences;
    } else {
      preferences = await readPreferencesFile();
    }
    const account =
      artifact && !unreadable ? await signedInAccount(preferences) : null;
    const enabled =
      !unreadable &&
      epoch === observationGeneration &&
      !shutDown &&
      !activeSetup &&
      preferences.copilotEnabled === true &&
      account !== null;
    cache(!!artifact && installed && enabled);
    if (!activeSetup && enabled && installed && account)
      observeProviderConnection({
        provider: 'copilot',
        connectionMethod: 'native_login',
        via: 'read',
        fingerprint: `${account.host}:${account.login}`,
      });
    return {
      supported: !!artifact,
      installed,
      enabled,
      version: COPILOT_RUNTIME_VERSION,
      phase: enabled && installed ? 'connected' : 'idle',
      archiveBytes: artifact?.archiveBytes,
      account: enabled ? account : null,
    };
  } catch (error) {
    cache(false);
    throw error;
  }
}

export interface ManagedCopilotRuntimeOptions {
  owner: ProviderProcessRequest['owner'];
  signal: AbortSignal;
  cwd?: string;
  workspaceId?: string;
  requireAccount?: boolean;
  purpose?: CopilotLeasePurpose;
  executionKind?: 'agent' | 'pipeline';
  restrictedEnvironment?: boolean;
  environment?: Record<string, string>;
}

export async function openManagedCopilotRuntime(
  options: ManagedCopilotRuntimeOptions,
): Promise<CopilotRecipientHandle> {
  return (await openCopilotRuntime(options)).handle;
}

interface OpenedCopilotRecipient {
  handle: CopilotRecipientHandle;
  probeAccess(signal: AbortSignal): Promise<void>;
}

async function openCopilotRuntime(
  options: ManagedCopilotRuntimeOptions,
  setupToken?: symbol,
  setupGrant?: CopilotGrant,
): Promise<OpenedCopilotRecipient> {
  assertCopilotAdmissionOpen();
  const verifiedInstaller = installer();
  if (activeSetup && activeSetup.token !== setupToken)
    throw new Error(
      'Copilot account setup is in progress. Try again when it finishes.',
    );
  const epoch = generation;
  const abort = new AbortController();
  const signal = AbortSignal.any([options.signal, abort.signal]);
  let finish!: () => void;
  const record = {
    abort,
    done: new Promise<void>((resolve) => {
      finish = resolve;
    }),
  };
  live.add(record);
  let runtime: OwnedCopilotRuntime | undefined;
  let closing: Promise<void> | undefined;
  let recipient: CopilotRecipient | undefined;
  const onAbort = (): void => {
    void close().catch(() => undefined);
  };
  const close = (): Promise<void> => {
    recipient?.revoke();
    closing ??= (async (): Promise<void> => {
      try {
        await runtime?.close();
      } finally {
        signal.removeEventListener('abort', onAbort);
        live.delete(record);
        finish();
      }
    })();
    return closing;
  };
  try {
    await recoverCopilotAtStartup();
    const preferences = await readPreferencesFile();
    const requireAccount = options.requireAccount !== false;
    if (requireAccount && !preferences.copilotEnabled)
      throw new Error('Connect GitHub Copilot in Settings.');
    const executable = await verifiedInstaller.verify(signal);
    const source = requireAccount
      ? grantAuthority(preferences.copilotAccount)
      : undefined;
    const binding = setupGrant
      ? {
          host: setupGrant.host,
          id: setupGrant.id,
          entryId: `setup:${String(setupToken)}`,
        }
      : await source?.binding();
    if (!binding) throw new Error('Copilot runtime is unavailable.');
    assertCopilotAdmissionOpen();
    if (epoch !== generation)
      throw new Error('Copilot connection changed. Try again.');
    runtime = await startCopilotRuntime({
      spawnProcess: spawnProviderProcess,
      owner: options.owner,
      executable,
      expectedVersion: COPILOT_RUNTIME_VERSION,
      workingDirectory: options.cwd ?? getCopilotRuntimeStateDir(),
      stateDirectory: getCopilotRuntimeStateDir(),
      receiptDirectory: getCopilotRuntimeReceiptsDir(),
      receiptStorage: copilotReceiptStorage,
      env: copilotLaunchEnvironment(options),
      signal,
    });
    signal.addEventListener('abort', onAbort, { once: true });
    void runtime.exited.then(close, close).catch(() => undefined);
    signal.throwIfAborted();
    if (epoch !== generation)
      throw new Error('Copilot connection changed. Try again.');
    const owned = runtime;
    recipient = new CopilotRecipient({
      accountEpoch: binding,
      generation: epoch,
      recipient: owned.identity,
      signal,
      binding: source
        ? (): Promise<CopilotAccountEpoch> => source.binding()
        : (): Promise<CopilotAccountEpoch> => Promise.resolve(binding),
      access: source
        ? (
            requestSignal,
            admit,
          ): Promise<{ accessToken: string; expiresAt: number }> =>
            source.access(requestSignal, admit)
        : (): Promise<{ accessToken: string; expiresAt: number }> => {
            if (!setupGrant) throw new Error('Copilot runtime is unavailable.');
            return Promise.resolve({
              accessToken: setupGrant.accessToken,
              expiresAt: Date.parse(setupGrant.accessTokenExpiresAt),
            });
          },
      assertGeneration: assertCopilotConnectionGeneration,
      isClosed: (): boolean => closing !== undefined || owned.isClosed(),
    });
    const admittedRecipient = recipient;
    const purpose = options.purpose ?? 'session';
    const auth = admittedRecipient.issue(purpose);
    if (purpose === 'session') await auth.token(signal);
    const notAdmitted = (): Error =>
      new Error('Copilot lease purpose is not admitted.');
    let sessionLease: CopilotRecipientLease | undefined;
    const tokenProviderForSession = (
      sessionId?: string,
    ): GitHubTokenProvider => {
      if (sessionLease) admittedRecipient.revokeLease(sessionLease);
      sessionLease = admittedRecipient.issue('session', sessionId);
      return sessionLease.tokenProvider;
    };
    const pushOperation = async <T>(
      lease: CopilotRecipientLease,
      requestSignal: AbortSignal,
      call: (gitHubToken: string) => Promise<T>,
    ): Promise<T> => {
      const result = await call(await lease.token(requestSignal));
      await admittedRecipient.admit(lease, lease.purpose);
      return result;
    };
    const readModels = (
      lease: CopilotRecipientLease,
      requestSignal: AbortSignal,
    ): ReturnType<OwnedCopilotRuntime['client']['rpc']['models']['list']> =>
      pushOperation(lease, requestSignal, (gitHubToken) =>
        owned.client.rpc.models.list({ gitHubToken }),
      );
    const handle: CopilotRecipientHandle = {
      account: requireAccount ? (preferences.copilotAccount ?? null) : null,
      generation: epoch,
      close,
      runTurn: async (request) => {
        if (purpose !== 'session') throw notAdmitted();
        return runCopilotTurn({
          ...request,
          gitHubTokenProvider: undefined,
          runtime: {
            exited: owned.exited,
            close,
            client: owned.client,
            tokenProviderForSession,
          },
        });
      },
      listModels: async (requestSignal) => {
        const lease =
          purpose === 'session'
            ? admittedRecipient.issue('thinking-levels')
            : purpose === 'models'
              ? auth
              : undefined;
        if (!lease) throw notAdmitted();
        const listed = await readModels(lease, requestSignal);
        return copilotModelsFromSdk(listed.models);
      },
      getQuota: async (requestSignal) => {
        if (purpose !== 'quota') throw notAdmitted();
        return pushOperation(auth, requestSignal, (gitHubToken) =>
          owned.client.rpc.account.getQuota({ gitHubToken }),
        );
      },
    };
    return {
      handle: Object.freeze(handle),
      probeAccess: async (requestSignal): Promise<void> => {
        if (purpose !== 'setup-probe') throw notAdmitted();
        await readModels(auth, requestSignal);
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export interface CopilotLentAccess {
  readonly accessToken: string;
  readonly expiresAt: number;
  readonly account: {
    readonly host: string;
    readonly id: string;
    readonly login: string;
  };
}

export async function lendCopilotAccess(
  signal: AbortSignal,
): Promise<CopilotLentAccess | null> {
  assertCopilotAdmissionOpen();
  if (activeSetup) throw new CopilotSignInMovingError();
  const epoch = generation;
  const preferences = await readPreferencesFile();
  const pin = preferences.copilotAccount;
  if (preferences.copilotEnabled !== true || !pin) return null;
  const source = grantAuthority(pin);
  const binding = await untilAborted(source.binding(), signal);
  const admit = async (): Promise<void> => {
    assertCopilotAdmissionOpen();
    if (activeSetup) throw new CopilotSignInMovingError();
    assertCopilotConnectionGeneration(epoch);
    if (!sameAccountEpoch(await source.binding(), binding))
      throw new CopilotSignInChangedError();
  };
  const { accessToken, expiresAt } = await source.access(signal, admit);
  await admit();
  signal.throwIfAborted();
  return {
    accessToken,
    expiresAt,
    account: { host: binding.host, id: binding.id, login: pin.login },
  };
}

export async function copilotLendState(): Promise<
  'ready' | 'moving' | 'expired' | 'signed_out'
> {
  assertCopilotAdmissionOpen();
  if (activeSetup) return 'moving';
  const preferences = await readPreferencesFile();
  if (preferences.copilotEnabled !== true || !preferences.copilotAccount)
    return 'signed_out';
  if (await signedInAccount(preferences)) return 'ready';
  return (await signInExpired()) ? 'expired' : 'signed_out';
}

function assertCopilotConnectionGeneration(expected: number): void {
  if (expected !== generation)
    throw new Error('Copilot connection was revoked.');
}

export async function revokeCopilotRuntimes(): Promise<void> {
  await revokeRuntimes();
}

async function revokeRuntimes(preserveSetup?: symbol): Promise<void> {
  const setup = activeSetup?.token === preserveSetup ? undefined : activeSetup;
  setup?.abort.abort();
  generation++;
  observationGeneration++;
  notifyCopilotUsageChanged(false);
  invalidateCopilotRuntimeAvailability();
  cachedModels = undefined;
  discovery = undefined;
  initCopilotModels([]);
  const pending = Array.from(live);
  for (const record of pending) record.abort.abort();
  await Promise.allSettled([
    ...pending.map((record) => record.done),
    ...(setup ? [setup.done] : []),
  ]);
}

async function writeDisconnectedPreferences(): Promise<void> {
  try {
    await updatePreferencesFile(() => ({
      copilotEnabled: false,
      copilotAccount: undefined,
    }));
  } catch (error) {
    resumeCopilotGrant();
    throw error;
  }
}

async function signOut(): Promise<void> {
  await drainCopilotGrant();
  await writeDisconnectedPreferences();
  observationGeneration++;
  await clearCopilotGrant();
  observeProviderConnection({
    provider: 'copilot',
    connectionMethod: 'native_login',
    via: 'in_app',
    fingerprint: null,
  });
  invalidateCopilotRuntimeAvailability();
}

export async function connectCopilot(
  signal: AbortSignal,
  progress: (status: CopilotConnectionStatus) => void,
  changeAccount = false,
): Promise<CopilotConnectionStatus> {
  return withProviderConnectionAttempt(
    'copilot',
    'native_login',
    signal,
    async () => {
      await copilotConnectionStatus();
      const connected = await connectCopilotImpl(
        signal,
        progress,
        changeAccount,
      );
      if (connected.phase === 'connected' && connected.account)
        observeProviderConnection({
          provider: 'copilot',
          connectionMethod: 'native_login',
          via: 'in_app',
          fingerprint: `${connected.account.host}:${connected.account.login}`,
        });
      return connected;
    },
  );
}

async function connectCopilotImpl(
  signal: AbortSignal,
  progress: (status: CopilotConnectionStatus) => void,
  changeAccount = false,
): Promise<CopilotConnectionStatus> {
  installer();
  if (activeSetup) throw copilotSetupInProgressError();
  let finishSetup: () => void = () => undefined;
  const setup = {
    token: Symbol('copilot-setup'),
    abort: new AbortController(),
    done: new Promise<void>((resolve) => {
      finishSetup = resolve;
    }),
  };
  activeSetup = setup;
  signal = AbortSignal.any([signal, setup.abort.signal]);
  try {
    const flow = deviceFlowOptions();
    if (!isCopilotCredentialStorageAvailable())
      throw copilotCredentialStoreUnavailableError();
    await revokeRuntimes(setup.token);
    const epoch = generation;
    const base = await copilotConnectionStatus();
    await atCopilotSetupStep('runtime-install', () =>
      installer().install(
        AbortSignal.any([
          signal,
          AbortSignal.timeout(COPILOT_INSTALL_TIMEOUT_MS),
        ]),
        (phase, percent) => progress({ ...base, phase, percent }),
      ),
    );
    assertCopilotConnectionGeneration(epoch);
    if (changeAccount) await signOut();
    const preferences = await readPreferencesFile();
    let account = changeAccount ? null : await signedInAccount(preferences);
    let pending: CopilotGrant | undefined;
    let created: CopilotCredential | undefined;
    if (!account) {
      const start = await atCopilotSetupStep('github-device-code', () =>
        startDeviceFlow(flow, signal),
      );
      progress({
        ...base,
        installed: true,
        phase: 'authorizing',
        userCode: start.userCode,
        verificationUri: start.verificationUri,
        expiresAt: start.expiresAt,
      });
      const grant = await atCopilotSetupStep('github-approval', async () => {
        let outcome;
        try {
          outcome = await pollDeviceFlow(flow, start, signal);
        } catch (error) {
          if (Date.now() >= Date.parse(start.expiresAt))
            throw copilotSignInCodeExpiredError();
          throw error;
        }
        if (outcome.status === 'declined') throw copilotSignInDeclinedError();
        if (outcome.status === 'expired') throw copilotSignInCodeExpiredError();
        return outcome.grant;
      });
      progress({ ...base, installed: true, phase: 'checking' });
      const identity = await atCopilotSetupStep('github-account', () =>
        resolveGitHubIdentity(grant.accessToken, signal),
      );
      signal.throwIfAborted();
      await atCopilotSetupStep('copilot-access', async () => {
        const probe = await openCopilotRuntime(
          {
            signal,
            requireAccount: false,
            purpose: 'setup-probe',
            owner: { kind: 'discovery', id: 'copilot-setup-probe' },
          },
          setup.token,
          {
            clientId: flow.clientId,
            host: GITHUB_HOST,
            login: identity.login,
            id: identity.id,
            ...grant,
          },
        );
        try {
          await probe.probeAccess(signal);
        } catch (error) {
          signal.throwIfAborted();
          if (isTransportFailure(error))
            throw copilotAccessCheckFailedError(
              error,
              isCopilotNetworkFailure(error),
            );
          const refusal = describeCopilotServiceRefusal(error);
          throw refusal
            ? copilotPolicyBlockedError(refusal)
            : copilotAccessRefusedError(error, isCopilotNoSeatRefusal(error));
        } finally {
          await probe.handle.close();
        }
      });
      signal.throwIfAborted();
      assertCopilotConnectionGeneration(epoch);
      pending = {
        clientId: flow.clientId,
        host: GITHUB_HOST,
        login: identity.login,
        id: identity.id,
        ...grant,
      };
      account = { host: GITHUB_HOST, login: identity.login };
    }
    try {
      const saving = pending;
      if (saving)
        created = await atCopilotSetupStep('sign-in-save', () =>
          commitCopilotGrant(saving),
        );
      signal.throwIfAborted();
      if (generation !== epoch) throw new CopilotSetupCancelledError();
      await atCopilotSetupStep('sign-in-save', () =>
        updatePreferencesFile(() => ({
          copilotEnabled: true,
          copilotAccount: account ?? undefined,
        })),
      );
      if (signal.aborted || generation !== epoch)
        throw new CopilotSetupCancelledError();
    } catch (error) {
      if (pending && !created) {
        const left = await entryLeftByFailedCreate(pending);
        if (left.status === 'none') throw error;
        if (left.status === 'installed') created = left.credential;
      }
      try {
        if (created) {
          const rollback = await deleteCopilotGrant({
            entryId: created.entryId,
          });
          if (rollback.status === 'unreadable') await clearCopilotGrant();
        }
      } finally {
        await updatePreferencesFile(() => ({
          copilotEnabled: false,
          ...(created ? { copilotAccount: undefined } : {}),
        }));
      }
      throw error;
    }
    await revokeRuntimes(setup.token);
    signal.throwIfAborted();
    if (pending)
      observeProviderConnection({
        provider: 'copilot',
        connectionMethod: 'native_login',
        via: 'in_app',
        fingerprint: null,
      });
    const connected: CopilotConnectionStatus = {
      ...base,
      installed: true,
      enabled: true,
      phase: 'connected',
      account,
    };
    progress(connected);
    return connected;
  } finally {
    if (activeSetup === setup) activeSetup = undefined;
    finishSetup();
    invalidateCopilotRuntimeAvailability();
    notifyCopilotUsageChanged(true);
  }
}

export function resetCopilotShutdownForTests(): void {
  shutDown = false;
  resetCopilotGrantFenceForTests();
}

export async function shutdownCopilotRuntimes(): Promise<void> {
  shutDown = true;
  const teardown = revokeCopilotRuntimes();
  await Promise.allSettled([drainCopilotGrant(true), teardown]);
}

export async function disconnectCopilot(): Promise<void> {
  installer();
  const teardown = revokeCopilotRuntimes();
  try {
    await signOut();
  } finally {
    await teardown;
  }
}

export async function listCopilotModels(
  signal: AbortSignal,
): Promise<CopilotModelEntry[]> {
  signal.throwIfAborted();
  const deliveryGeneration = generation;
  const status = await copilotConnectionStatus();
  signal.throwIfAborted();
  assertCopilotConnectionGeneration(deliveryGeneration);
  if (!status.supported) return [];
  if (!status.enabled || !status.installed) {
    if (await signInExpired()) throw new CopilotSignInExpiredError();
    return [];
  }
  const source = grantAuthority(status.account ?? undefined);
  const accountEpoch = await modelAccountEpoch(
    source,
    signal,
    deliveryGeneration,
  );
  signal.throwIfAborted();
  assertCopilotConnectionGeneration(deliveryGeneration);
  if (
    cachedModels &&
    !sameAccountEpoch(cachedModels.accountEpoch, accountEpoch)
  )
    cachedModels = undefined;
  if (
    cachedModels?.generation === generation &&
    cachedModels.expires > Date.now()
  )
    return structuredClone(cachedModels.models);
  if (
    !discovery ||
    discovery.generation !== deliveryGeneration ||
    !sameAccountEpoch(discovery.accountEpoch, accountEpoch)
  ) {
    const epoch = generation;
    const operation = (async (): Promise<CopilotModelEntry[]> => {
      const timeout = AbortSignal.timeout(45_000);
      const runtime = await openManagedCopilotRuntime({
        signal: timeout,
        purpose: 'models',
        owner: { kind: 'discovery', id: 'copilot-models' },
      });
      try {
        let models;
        try {
          models = await runtime.listModels(timeout);
        } catch (error) {
          throw describeCopilotServiceRefusal(error) ?? error;
        }
        await modelAccountEpoch(source, timeout, epoch);
        assertCopilotConnectionGeneration(epoch);
        cachedModels = {
          generation: epoch,
          accountEpoch,
          expires: Date.now() + 60_000,
          models,
        };
        initCopilotModels(models);
        return models;
      } finally {
        await runtime.close();
      }
    })();
    discovery = { generation: epoch, accountEpoch, operation };
    void operation
      .finally(() => {
        if (discovery?.operation === operation) discovery = undefined;
      })
      .catch(() => undefined);
  }
  const models = await waitForModelDiscovery(discovery.operation, signal);
  await modelAccountEpoch(source, signal, deliveryGeneration);
  signal.throwIfAborted();
  assertCopilotConnectionGeneration(deliveryGeneration);
  return structuredClone(models);
}

function waitForModelDiscovery(
  operation: Promise<CopilotModelEntry[]>,
  signal: AbortSignal,
): Promise<CopilotModelEntry[]> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cleanup = (): void => signal.removeEventListener('abort', onAbort);
    const onAbort = (): void => {
      cleanup();
      const reason: unknown = signal.reason;
      reject(
        reason instanceof Error
          ? reason
          : new Error('Copilot model discovery cancelled.'),
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
    void operation.then(
      (models) => {
        cleanup();
        resolve(models);
      },
      (error: unknown) => {
        cleanup();
        reject(
          error instanceof Error
            ? error
            : new Error(
                typeof error === 'string'
                  ? error
                  : 'Copilot model discovery failed.',
              ),
        );
      },
    );
  });
}

export async function readCopilotAccountUsage(
  signal: AbortSignal,
): Promise<CopilotAccountUsage> {
  const runtime = await openManagedCopilotRuntime({
    signal,
    purpose: 'quota',
    owner: { kind: 'discovery', id: 'copilot-quota' },
  });
  try {
    if (!runtime.account)
      throw new Error('Connect Copilot to see account usage.');
    const response = await runtime.getQuota(signal);
    assertCopilotConnectionGeneration(runtime.generation);
    const limits = Object.entries(response.quotaSnapshots)
      .slice(0, 16)
      .flatMap(([id, quota]) => {
        if (!quota || !/^[a-z_]{1,64}$/.test(id)) return [];
        const remaining = quota.remainingPercentage;
        return [
          {
            id,
            label:
              id === 'premium_interactions'
                ? 'Premium requests'
                : id === 'chat'
                  ? 'Chat'
                  : id === 'completions'
                    ? 'Completions'
                    : id.replace(/_/g, ' '),
            unlimited: quota.isUnlimitedEntitlement === true,
            ...(Number.isFinite(remaining) && remaining >= 0 && remaining <= 100
              ? { usedPercent: 100 - remaining }
              : {}),
            ...(quota.resetDate && Number.isFinite(Date.parse(quota.resetDate))
              ? { resetsAt: new Date(quota.resetDate).toISOString() }
              : {}),
          },
        ];
      });
    return { account: runtime.account, limits };
  } finally {
    await runtime.close();
  }
}

export async function copilotInstallationStatus(): Promise<CopilotConnectionStatus> {
  const artifact = runtimeArtifact();
  return {
    supported: !!artifact,
    installed: !!artifact && (await installer().isInstalled()),
    enabled: false,
    version: COPILOT_RUNTIME_VERSION,
    phase: 'idle',
    account: null,
    ...(artifact ? { archiveBytes: artifact.archiveBytes } : {}),
  };
}

export async function authorizeCopilotDevice(
  signal: AbortSignal,
  progress: (status: CopilotConnectionStatus) => void,
): Promise<CopilotGrant & { version: 1 }> {
  return authorizeCopilotSetup({
    flow: deviceFlowOptions(),
    signal,
    progress,
    base: await copilotInstallationStatus(),
    install: (onProgress) =>
      installer().install(
        AbortSignal.any([
          signal,
          AbortSignal.timeout(COPILOT_INSTALL_TIMEOUT_MS),
        ]),
        onProgress,
      ),
    identity: resolveGitHubIdentity,
  });
}
