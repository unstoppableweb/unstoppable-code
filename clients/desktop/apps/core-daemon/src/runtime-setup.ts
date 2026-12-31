import {
  canopyDeadlineExceededError,
  defineRuntimeModule,
  type PlatformOperatingSystem,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  hasCloudAccountCredential,
  isGuestCloudAccount,
  type CloudAccountAuthority,
  type CloudAccountAuthorityRead,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import type { DaemonVault } from '@canopy/core-runtime/node/vault';
import {
  CORE_RUNTIME_SETUP_QUERY_DEFINITIONS,
  type CoreProviderAuthProvider,
  type CoreProviderAuthStatus,
  type CoreRuntimeSetupGetResult,
  type LegacySecretReport,
} from '@canopy/protocol/canopy-core';
import type { DaemonLifetimeMode } from './arguments';

type CloudAccountSetup = CoreRuntimeSetupGetResult['cloudAccount'];

export const RUNTIME_SETUP_PROVIDER_WAIT_MS = 10_000;
const RUNTIME_SETUP_OPEN_RETRY_MS = 2_000;
type ProviderSetup = CoreRuntimeSetupGetResult['providers']['claude'];
type ProviderSignIn = Omit<ProviderSetup, 'customProfile'>;

export interface DaemonRuntimeSetupOptions {
  readonly lifetime: DaemonLifetimeMode;
  readonly vault: Pick<DaemonVault, 'status' | 'openFailure' | 'probeKeyIfDue'>;
  readonly legacySecrets: (vaultUsable: boolean) => Promise<LegacySecretReport>;
  readonly providerWaitMs?: number;
  readonly cloudAccount: () => Pick<CloudAccountAuthority, 'read'> | undefined;
  readonly customProfiles: Readonly<Record<'claude' | 'codex', boolean>>;
  readonly providerStatus: (
    provider: CoreProviderAuthProvider,
    signal: AbortSignal,
    checkUserSupplied: boolean,
  ) => Promise<CoreProviderAuthStatus>;
}

export function setsProfileVariable(
  environment: Readonly<Record<string, string | undefined>>,
  name: 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME',
  os: PlatformOperatingSystem,
): boolean {
  return Object.entries(environment).some(
    ([key, value]) =>
      (os === 'win32' ? key.toUpperCase() : key) === name &&
      Boolean(value?.trim()),
  );
}

export function cloudAccountSetup(
  read: CloudAccountAuthorityRead | undefined,
): CloudAccountSetup {
  if (read === undefined) return { state: 'unsupported' };
  if (read.kind === 'inactive') return { state: 'signed_out' };
  if (read.kind === 'unavailable')
    return { state: 'unavailable', unavailableReason: read.reason };
  const { record } = read;
  if (!hasCloudAccountCredential(record)) return { state: 'signed_out' };
  if (read.sessionExpired) return { state: 'session_expired' };
  if (read.credentialRefused === true) return { state: 'credential_refused' };
  return { state: isGuestCloudAccount(record) ? 'guest' : 'signed_in' };
}

export function providerSetup(status: CoreProviderAuthStatus): ProviderSignIn {
  if (status.probeFailed === true)
    return {
      state: status.probeRetryable === false ? 'not_required' : 'unknown',
      userSuppliedCredential: false,
    };
  if (status.authenticated)
    return { state: 'signed_in', userSuppliedCredential: false };
  return {
    state: 'signed_out',
    userSuppliedCredential: status.userSuppliedCredential === true,
  };
}

function aborted(signal: AbortSignal): Promise<null> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve(null);
    else signal.addEventListener('abort', () => resolve(null), { once: true });
  });
}

export function createDaemonRuntimeSetupModule(
  options: DaemonRuntimeSetupOptions,
): RuntimeModule {
  const signIn = async (
    name: CoreProviderAuthProvider,
    signal: AbortSignal,
    vaultUsable: boolean,
  ): Promise<ProviderSignIn> => {
    const wait = AbortSignal.any([
      signal,
      AbortSignal.timeout(
        options.providerWaitMs ?? RUNTIME_SETUP_PROVIDER_WAIT_MS,
      ),
    ]);
    try {
      const status = await Promise.race([
        options.providerStatus(name, wait, vaultUsable),
        aborted(wait),
      ]);
      if (status !== null) return providerSetup(status);
    } catch {}
    signal.throwIfAborted();
    return { state: 'unknown', userSuppliedCredential: false };
  };
  const provider = async (
    name: 'claude' | 'codex',
    signal: AbortSignal,
    vaultUsable: boolean,
  ): Promise<ProviderSetup> => ({
    ...(await signIn(name, signal, vaultUsable)),
    customProfile: options.customProfiles[name],
  });
  const recheckVault = async (): Promise<void> => {
    const { protection, observedAt } = options.vault.status();
    if (options.vault.openFailure() !== null) {
      const elapsed = Date.now() - Date.parse(observedAt ?? '');
      if (elapsed >= 0 && elapsed < RUNTIME_SETUP_OPEN_RETRY_MS) return;
    } else if (protection.state === 'available') return;
    await options.vault.probeKeyIfDue().catch(() => undefined);
  };
  const cloudAccount = async (
    vaultUsable: boolean,
  ): Promise<CloudAccountSetup> => {
    const authority = options.cloudAccount();
    if (!authority) return cloudAccountSetup(undefined);
    if (!vaultUsable)
      return { state: 'unavailable', unavailableReason: 'unavailable' };
    try {
      return cloudAccountSetup(await authority.read());
    } catch {
      return { state: 'unavailable', unavailableReason: 'unavailable' };
    }
  };
  return defineRuntimeModule({
    name: 'core.runtime.setup',
    plane: 'core',
    definitions: {
      queries: CORE_RUNTIME_SETUP_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.runtime.setup.get': async (
          _params,
          context,
        ): Promise<CoreRuntimeSetupGetResult> => {
          await recheckVault();
          context.signal.throwIfAborted();
          if (Date.parse(context.metadata.deadlineAt ?? '') <= Date.now())
            throw canopyDeadlineExceededError();
          const vaultUsable = options.vault.openFailure() === null;
          const [legacySecrets, account, claude, codex] = await Promise.all([
            options.legacySecrets(vaultUsable),
            cloudAccount(vaultUsable),
            provider('claude', context.signal, vaultUsable),
            provider('codex', context.signal, vaultUsable),
          ]);
          return {
            vault: {
              protection: options.vault.status().protection,
              openFailure: options.vault.openFailure(),
            },
            legacySecrets,
            cloudAccount: account,
            providers: { claude, codex },
            remoteControl: { state: 'unsupported' },
            lifetime: {
              mode: options.lifetime === 'service' ? 'service' : 'on_demand',
            },
          };
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
