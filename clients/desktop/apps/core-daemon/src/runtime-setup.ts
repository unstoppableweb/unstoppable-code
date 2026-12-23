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
} from '@canopy/protocol/canopy-core';

type CloudAccountSetup = CoreRuntimeSetupGetResult['cloudAccount'];

/**
 * 10 s: a cold Claude probe may retry for 40 s, past `daemon status`'s budget.
 * A slower check reads as unknown and keeps running, so the next read has it.
 */
export const RUNTIME_SETUP_PROVIDER_WAIT_MS = 10_000;
/** A failed vault open is retried once it is this old: the key probe's own throttle. */
const RUNTIME_SETUP_OPEN_RETRY_MS = 2_000;
type ProviderSetup = CoreRuntimeSetupGetResult['providers']['claude'];
type ProviderSignIn = Omit<ProviderSetup, 'customProfile'>;

export interface DaemonRuntimeSetupOptions {
  readonly vault: Pick<DaemonVault, 'status' | 'openFailure' | 'probeKeyIfDue'>;
  /** Tests only; defaults to {@link RUNTIME_SETUP_PROVIDER_WAIT_MS}. */
  readonly providerWaitMs?: number;
  /** Undefined where this daemon holds no Cloud account. */
  readonly cloudAccount: () => Pick<CloudAccountAuthority, 'read'> | undefined;
  /**
   * Whether the environment the provider checks run under sets
   * `CLAUDE_CONFIG_DIR` / `CODEX_HOME`, so `daemon status` can say a login
   * from another shell must use the same folder.
   */
  readonly customProfiles: Readonly<Record<'claude' | 'codex', boolean>>;
  /**
   * The provider auth module's cached status; never forces a probe. Without
   * `checkUserSupplied` it must not read the vault.
   */
  readonly providerStatus: (
    provider: CoreProviderAuthProvider,
    signal: AbortSignal,
    checkUserSupplied: boolean,
  ) => Promise<CoreProviderAuthStatus>;
}

/**
 * Whether `environment` sets `name` to a non-blank value. On Windows a copied
 * environment keeps the user's casing, and children match names without case.
 */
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
  // A 401 sets both flags: `sessionExpired` is the narrower cause.
  if (read.sessionExpired) return { state: 'session_expired' };
  if (read.credentialRefused === true) return { state: 'credential_refused' };
  return { state: isGuestCloudAccount(record) ? 'guest' : 'signed_in' };
}

export function providerSetup(status: CoreProviderAuthStatus): ProviderSignIn {
  // A failed check keeps the last confirmed identity; it confirms nothing.
  if (status.probeFailed === true)
    return {
      // Codex's stable unknown: a custom model provider that needs no login.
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

/**
 * `core.runtime.setup.get` (CAN-10778): the daemon's own vault, Cloud account
 * and provider sign-in, read together so `daemon status` can name what is
 * missing. Each part fails into its own state; the read itself never fails
 * because one part could not be read.
 */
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
      // Raced: the API key check may wait on the environment queue past `wait`.
      const status = await Promise.race([
        options.providerStatus(name, wait, vaultUsable),
        aborted(wait),
      ]);
      if (status !== null) return providerSetup(status);
    } catch {
      // Reported as unknown below.
    }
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
  // A rerun after an unlock must see it: re-probe an unconfirmed key, or
  // retry an open that failed, prompt-free and throttled.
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
          // A provider check may prompt for credentials no one is waiting for.
          // The dispatcher's deadline timer can fire late, so the clock is read too.
          context.signal.throwIfAborted();
          if (Date.parse(context.metadata.deadlineAt ?? '') <= Date.now())
            throw canopyDeadlineExceededError();
          // Only the recheck may retry a failed open: other vault reads here
          // would bypass its throttle, so they wait for a working vault.
          const vaultUsable = options.vault.openFailure() === null;
          const [account, claude, codex] = await Promise.all([
            cloudAccount(vaultUsable),
            provider('claude', context.signal, vaultUsable),
            provider('codex', context.signal, vaultUsable),
          ]);
          // Read last: another caller's open may have settled meanwhile.
          return {
            vault: {
              protection: options.vault.status().protection,
              openFailure: options.vault.openFailure(),
            },
            cloudAccount: account,
            providers: { claude, codex },
            remoteControl: { state: 'unsupported' },
            lifetime: { mode: 'on_demand' },
          };
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
