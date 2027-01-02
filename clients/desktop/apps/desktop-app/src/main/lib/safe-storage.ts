import { createHash } from 'node:crypto';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { logMainProcessWarn } from './main-process-logging';
import { isRecord } from './type-guards';
import {
  getLinuxSecretServiceState,
  getLinuxSecretServiceStateAsync,
} from './linux-secret-service';
import type { SecureStorageFailure } from '@canopy/execution-engine/types/secure-storage';
import {
  probeLinuxSafeStorageRecovery,
  encryptWithLinuxSafeStorageRecovery,
  decryptWithLinuxSafeStorageRecovery,
} from './linux-safe-storage-recovery';

export interface ReadableSafeStorage {
  isEncryptionAvailable: () => boolean;
  decryptString: (encrypted: Buffer) => string;
}

export interface WritableSafeStorage extends ReadableSafeStorage {
  encryptString: (text: string) => Buffer;
}

export type SafeStorageBackendState = 'secure' | 'unavailable' | 'locked';

export interface SafeStorageStatus {
  readonly state: SafeStorageBackendState;
  readonly backend: string | null;
}

type DeniedSafeStorageStatus = {
  readonly state: Exclude<SafeStorageBackendState, 'secure'>;
  readonly backend: string | null;
};

const refusalMessages: Record<DeniedSafeStorageStatus['state'], string> = {
  unavailable: 'Secure storage write refused: encryption unavailable.',
  locked:
    'Secure storage write refused: backend locked or temporarily unavailable.',
};

export class SafeStorageWriteError extends Error {
  readonly code = 'SECURE_STORAGE_WRITE_REFUSED';
  readonly state: DeniedSafeStorageStatus['state'];
  readonly backend: string | null;

  constructor(status: DeniedSafeStorageStatus) {
    super(refusalMessages[status.state]);
    this.name = 'SafeStorageWriteError';
    this.state = status.state;
    this.backend = status.backend;
  }
}

function isReadableSafeStorage(value: unknown): value is ReadableSafeStorage {
  return (
    isRecord(value) &&
    typeof value.isEncryptionAvailable === 'function' &&
    typeof value.decryptString === 'function'
  );
}

function isWritableSafeStorage(value: unknown): value is WritableSafeStorage {
  return (
    isReadableSafeStorage(value) &&
    isRecord(value) &&
    typeof value.encryptString === 'function'
  );
}

interface ElectronContext {
  readonly app: unknown;
  readonly safeStorage: unknown;
}

interface ReadyApp {
  isReady: () => unknown;
}

interface StorageBackendSelector {
  getSelectedStorageBackend: () => unknown;
}

function isReadyApp(value: unknown): value is ReadyApp {
  return isRecord(value) && typeof value.isReady === 'function';
}

function isStorageBackendSelector(
  value: unknown,
): value is StorageBackendSelector {
  return (
    isRecord(value) && typeof value.getSelectedStorageBackend === 'function'
  );
}

function isAppReady(value: unknown): boolean {
  if (!isReadyApp(value)) return false;
  try {
    return value.isReady() === true;
  } catch {
    return false;
  }
}

function getSelectedStorageBackend(storage: unknown): string | null {
  if (!isStorageBackendSelector(storage)) return null;
  try {
    const backend: unknown = storage.getSelectedStorageBackend();
    return typeof backend === 'string' ? backend : null;
  } catch {
    return null;
  }
}

function getElectronContext(): ElectronContext | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electronModule: unknown = require('electron');
    if (!isRecord(electronModule)) return null;
    return { app: electronModule.app, safeStorage: electronModule.safeStorage };
  } catch {
    return null;
  }
}

function isCallable(value: unknown): value is (...args: unknown[]) => unknown {
  return typeof value === 'function';
}

export function disableSafeStoragePlainTextEncryption(): void {
  const storage = getElectronContext()?.safeStorage;
  if (!isRecord(storage) || !isCallable(storage.setUsePlainTextEncryption)) {
    throw new SafeStorageWriteError({ state: 'unavailable', backend: null });
  }
  storage.setUsePlainTextEncryption(false);
  if (hostOperatingSystem() === 'linux') {
    if (isReadableSafeStorage(storage)) probeLinuxSecretService(storage);
    else recordProviderState(storage, getLinuxSecretServiceState());
  }
}

export interface SafeStorageReadOptions {
  readonly forSpawn?: boolean;
}

const NEGATIVE_RECHECK_MS = 5_000;
const FAILURE_RECHECK_MS = 30_000;
const SHOWN_RECHECK_MS = 30_000;

let providerObservation: {
  storage: ReadableSafeStorage;
  state: SafeStorageBackendState;
} | null = null;
let synchronousObservations = 0;
let asyncRechecks = 0;
let appliedAsyncRecheck = 0;
const negativeRecheckAt = new WeakMap<ReadableSafeStorage, number>();
const failureRecheckAt = new WeakMap<ReadableSafeStorage, number>();
const shownRecheckAt = new WeakMap<ReadableSafeStorage, number>();

const nativeConfirmed = new WeakSet<object>();
const nativeAttempted = new WeakSet<object>();
const recoveryRequired = new WeakSet<object>();

function recordProviderState(
  storage: object,
  state: SafeStorageBackendState,
): void {
  if (state !== 'secure' && !nativeConfirmed.has(storage)) {
    recoveryRequired.add(storage);
  }
}

function clearProviderObservation(): void {
  providerObservation = null;
  synchronousObservations += 1;
}

function recordProviderObservation(
  storage: ReadableSafeStorage,
  state: SafeStorageBackendState,
  synchronous = true,
): void {
  recordProviderState(storage, state);
  providerObservation = { storage, state };
  negativeRecheckAt.set(storage, performance.now() + NEGATIVE_RECHECK_MS);
  if (synchronous) synchronousObservations += 1;
}

function probeLinuxSecretService(
  storage: ReadableSafeStorage,
): SafeStorageBackendState {
  const state = getLinuxSecretServiceState();
  recordProviderObservation(storage, state);
  return state;
}

function nativeInitialized(storage: ReadableSafeStorage): boolean {
  return nativeAttempted.has(storage) || recoveryRequired.has(storage);
}

function observeLinuxSecretService(
  storage: ReadableSafeStorage,
): SafeStorageBackendState {
  const observation = providerObservation;
  if (
    observation?.storage !== storage ||
    (observation.state === 'secure' && !nativeInitialized(storage)) ||
    (observation.state !== 'secure' &&
      performance.now() >= (negativeRecheckAt.get(storage) ?? 0))
  )
    return probeLinuxSecretService(storage);
  return observation.state;
}

function recheckAfterFailure(storage: ReadableSafeStorage): void {
  if (hostOperatingSystem() !== 'linux') return;
  const now = performance.now();
  if (now < (failureRecheckAt.get(storage) ?? 0)) return;
  failureRecheckAt.set(storage, now + FAILURE_RECHECK_MS);
  probeLinuxSecretService(storage);
}

function readyLinuxStorage(): ReadableSafeStorage | null {
  if (hostOperatingSystem() !== 'linux') return null;
  const context = getElectronContext();
  if (!isAppReady(context?.app)) return null;
  const storage = context?.safeStorage;
  return isReadableSafeStorage(storage) ? storage : null;
}

export function recheckSafeStorageAfterFailure(): void {
  const storage = readyLinuxStorage();
  if (storage) recheckAfterFailure(storage);
}

export type SafeStorageRecheckTrigger = 'retry' | 'shown';

export async function recheckSafeStorage(
  trigger: SafeStorageRecheckTrigger,
): Promise<boolean> {
  const storage = readyLinuxStorage();
  if (!storage) return false;
  const now = performance.now();
  if (trigger === 'shown') {
    if (now < (shownRecheckAt.get(storage) ?? 0)) return false;
  } else {
    negativeRecheckAt.delete(storage);
    failureRecheckAt.delete(storage);
    recoveryRetryAt.delete(storage);
  }
  shownRecheckAt.set(storage, now + SHOWN_RECHECK_MS);
  const previous =
    providerObservation?.storage === storage ? providerObservation.state : null;
  const request = ++asyncRechecks;
  const synchronousAtStart = synchronousObservations;
  const state = await getLinuxSecretServiceStateAsync();
  if (
    synchronousObservations === synchronousAtStart &&
    request > appliedAsyncRecheck
  ) {
    appliedAsyncRecheck = request;
    recordProviderObservation(storage, state, false);
  }
  return providerObservation?.state !== previous;
}

const recoveryReady = new WeakSet<ReadableSafeStorage>();
const recoveryRetryAt = new WeakMap<ReadableSafeStorage, number>();

interface SpawnDecryption {
  readonly expiresAt: number;
  readonly plaintext: string | null;
}

const spawnDecryptions = new WeakMap<
  ReadableSafeStorage,
  Map<string, SpawnDecryption>
>();
const MAX_SPAWN_DECRYPTIONS_PER_OUTCOME = 64;
const MAX_SPAWN_PLAINTEXT_BYTES = 1_048_576;

function rememberSpawnDecryption(
  storage: ReadableSafeStorage,
  digest: string,
  plaintext: string | null,
): void {
  const size = (plaintext?.length ?? 0) * 2;
  if (size > MAX_SPAWN_PLAINTEXT_BYTES) return;
  const results =
    spawnDecryptions.get(storage) ?? new Map<string, SpawnDecryption>();
  const now = performance.now();
  let retainedBytes = 0;
  let retainedOutcomes = 0;
  for (const [key, result] of Array.from(results)) {
    if (now >= result.expiresAt || key === digest) results.delete(key);
    else {
      retainedBytes += (result.plaintext?.length ?? 0) * 2;
      if ((result.plaintext === null) === (plaintext === null))
        retainedOutcomes += 1;
    }
  }
  for (const [key, result] of Array.from(results)) {
    if ((result.plaintext === null) !== (plaintext === null)) continue;
    if (
      retainedOutcomes < MAX_SPAWN_DECRYPTIONS_PER_OUTCOME &&
      retainedBytes + size <= MAX_SPAWN_PLAINTEXT_BYTES
    )
      break;
    results.delete(key);
    retainedOutcomes -= 1;
    retainedBytes -= (result.plaintext?.length ?? 0) * 2;
  }
  results.set(digest, { plaintext, expiresAt: now + 1_000 });
  spawnDecryptions.set(storage, results);
}

function unreadableRecoveryCiphertext(): Error {
  const secureStorageFailure: SecureStorageFailure = Object.freeze({
    version: 1,
    code: 'SECURE_STORAGE_DECRYPT_FAILED',
    operation: 'read',
    state: 'secure',
    backend: 'gnome_libsecret',
    retryable: false,
  });
  return Object.assign(new Error('Secure storage decryption failed'), {
    secureStorageFailure,
  });
}

function recoveryAvailable(
  storage: ReadableSafeStorage,
  options: SafeStorageReadOptions,
): boolean {
  if (getSelectedStorageBackend(storage) !== 'gnome_libsecret') return false;
  if (!recoveryReady.has(storage)) {
    if (
      options.forSpawn &&
      performance.now() < (recoveryRetryAt.get(storage) ?? 0)
    )
      return false;
    try {
      if (!probeLinuxSafeStorageRecovery()) {
        recoveryRetryAt.set(storage, performance.now() + 1_000);
        return false;
      }
      recoveryReady.add(storage);
      recoveryRetryAt.delete(storage);
    } catch {
      recoveryRetryAt.set(storage, performance.now() + 1_000);
      return false;
    }
  }
  return true;
}

function invalidateRecovery(storage: ReadableSafeStorage): void {
  spawnDecryptions.delete(storage);
  recoveryReady.delete(storage);
  recoveryRetryAt.set(storage, performance.now() + 1_000);
  recheckAfterFailure(storage);
}

function usesRecovery(storage: ReadableSafeStorage): boolean {
  return (
    hostOperatingSystem() === 'linux' &&
    recoveryReady.has(storage) &&
    getSelectedStorageBackend(storage) === 'gnome_libsecret'
  );
}

function decryptString(
  storage: ReadableSafeStorage,
  encrypted: Buffer,
  options: SafeStorageReadOptions = {},
): string {
  if (hostOperatingSystem() === 'linux' && recoveryRequired.has(storage)) {
    if (!isEncryptionAvailable(storage, options)) {
      const secureStorageFailure: SecureStorageFailure = Object.freeze({
        version: 1,
        code: 'SECURE_STORAGE_READ_UNAVAILABLE',
        operation: 'read',
        state: 'unavailable',
        backend: getSelectedStorageBackend(storage),
        retryable: true,
      });
      throw Object.assign(new Error('Secure storage recovery unavailable.'), {
        secureStorageFailure,
      });
    }
  }
  if (!usesRecovery(storage)) return storage.decryptString(encrypted);
  const digest = createHash('sha256').update(encrypted).digest('hex');
  const results = spawnDecryptions.get(storage);
  const recent = results?.get(digest);
  if (options.forSpawn && recent && performance.now() < recent.expiresAt) {
    if (recent.plaintext === null) throw unreadableRecoveryCiphertext();
    return recent.plaintext;
  }
  results?.delete(digest);
  try {
    const plaintext = decryptWithLinuxSafeStorageRecovery(encrypted);
    if (options.forSpawn) rememberSpawnDecryption(storage, digest, plaintext);
    return plaintext;
  } catch (error) {
    const failure = isRecord(error) ? error.secureStorageFailure : undefined;
    const unreadableCiphertext =
      isRecord(failure) &&
      failure.version === 1 &&
      failure.code === 'SECURE_STORAGE_DECRYPT_FAILED' &&
      failure.operation === 'read' &&
      failure.state === 'secure' &&
      failure.backend === 'gnome_libsecret' &&
      failure.retryable === false;
    if (!unreadableCiphertext) invalidateRecovery(storage);
    else if (options.forSpawn) rememberSpawnDecryption(storage, digest, null);
    throw error;
  }
}

function classifySafeStorage(
  context: ElectronContext | null,
  options: SafeStorageReadOptions = {},
): SafeStorageStatus {
  const unavailable: SafeStorageStatus = {
    state: 'unavailable',
    backend: null,
  };
  if (!isAppReady(context?.app)) {
    clearProviderObservation();
    return unavailable;
  }

  const storage = context?.safeStorage;
  if (!isWritableSafeStorage(storage)) {
    clearProviderObservation();
    return unavailable;
  }
  const platform = hostOperatingSystem();
  if (platform === null) return unavailable;

  if (platform === 'linux') {
    const state = observeLinuxSecretService(storage);
    if (state !== 'secure')
      return { state, backend: getSelectedStorageBackend(storage) };
    if (recoveryRequired.has(storage)) {
      const backend = getSelectedStorageBackend(storage);
      return {
        state: recoveryAvailable(storage, options) ? 'secure' : 'unavailable',
        backend,
      };
    }
  }

  let available: boolean;
  try {
    if (platform === 'linux') nativeAttempted.add(storage);
    const result: unknown = storage.isEncryptionAvailable();
    if (platform === 'linux' && result === true) nativeConfirmed.add(storage);
    if (typeof result !== 'boolean') return unavailable;
    available = result;
  } catch {
    return unavailable;
  }
  if (available) recoveryReady.delete(storage);
  if (platform !== 'linux') {
    return { state: available ? 'secure' : 'unavailable', backend: null };
  }

  const backend = getSelectedStorageBackend(storage);
  if (backend !== 'gnome_libsecret') return { state: 'unavailable', backend };
  return {
    state:
      available || recoveryAvailable(storage, options)
        ? 'secure'
        : 'unavailable',
    backend,
  };
}

function isEncryptionAvailable(
  storage: ReadableSafeStorage,
  options: SafeStorageReadOptions = {},
  requireSecureProvider = false,
): boolean {
  if (hostOperatingSystem() !== 'linux') return storage.isEncryptionAvailable();
  const provider = observeLinuxSecretService(storage);
  if (provider !== 'secure') {
    if (requireSecureProvider) {
      refuseSafeStorageWrite({
        state: provider,
        backend: getSelectedStorageBackend(storage),
      });
    }
    return false;
  }
  if (recoveryRequired.has(storage)) {
    const available = recoveryAvailable(storage, options);
    if (!available && requireSecureProvider) {
      refuseSafeStorageWrite({
        state: 'unavailable',
        backend: getSelectedStorageBackend(storage),
      });
    }
    return available;
  }
  nativeAttempted.add(storage);
  const available = storage.isEncryptionAvailable();
  if (available === true) {
    nativeConfirmed.add(storage);
    recoveryReady.delete(storage);
  }
  return available === false ? recoveryAvailable(storage, options) : available;
}

export function getSafeStorageStatus(
  options: SafeStorageReadOptions = {},
): SafeStorageStatus {
  return classifySafeStorage(getElectronContext(), options);
}

function refuseSafeStorageWrite(status: DeniedSafeStorageStatus): never {
  try {
    logMainProcessWarn('Secure storage write refused', {
      state: status.state,
      backend: status.backend,
    });
  } catch {}
  throw new SafeStorageWriteError(status);
}

function encryptString(text: string): Buffer {
  const context = getElectronContext();
  const status = classifySafeStorage(context);
  if (status.state !== 'secure') {
    refuseSafeStorageWrite({
      state: status.state,
      backend: status.backend,
    });
  }
  const storage = context?.safeStorage;
  if (!isWritableSafeStorage(storage)) {
    refuseSafeStorageWrite({ state: 'unavailable', backend: null });
  }
  if (!usesRecovery(storage)) return storage.encryptString(text);
  try {
    return encryptWithLinuxSafeStorageRecovery(text);
  } catch {
    invalidateRecovery(storage);
    refuseSafeStorageWrite({ state: 'unavailable', backend: status.backend });
  }
}

export function getReadableSafeStorage(
  options: SafeStorageReadOptions & {
    readonly requireSecureProvider?: boolean;
  } = {},
): ReadableSafeStorage | null {
  const storage = getElectronContext()?.safeStorage;
  if (!isReadableSafeStorage(storage)) {
    if (options.requireSecureProvider && hostOperatingSystem() === 'linux') {
      const provider = getLinuxSecretServiceState();
      if (provider !== 'secure') {
        refuseSafeStorageWrite({ state: provider, backend: null });
      }
    }
    return null;
  }
  return Object.freeze({
    isEncryptionAvailable: (): boolean =>
      isEncryptionAvailable(storage, options, options.requireSecureProvider),
    decryptString: (encrypted: Buffer): string =>
      decryptString(storage, encrypted, options),
  });
}

export function getWritableSafeStorage(): WritableSafeStorage | null {
  const storage = getElectronContext()?.safeStorage;
  if (!isWritableSafeStorage(storage)) return null;
  return Object.freeze({
    isEncryptionAvailable: (): boolean => isEncryptionAvailable(storage),
    decryptString: (encrypted: Buffer): string =>
      decryptString(storage, encrypted),
    encryptString,
  });
}
