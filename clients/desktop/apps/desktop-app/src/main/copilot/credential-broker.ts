import type { SecureStorageFailure } from '@canopy/execution-engine/types/secure-storage';
import type { GitHubTokenProviderResult } from '@github/copilot-sdk';
import type { CopilotAccount } from '@canopy/desktop-shared/types';
import {
  DeviceFlowRefreshRejectedError,
  type DeviceFlowGrant,
} from '@canopy/desktop-shared/node/copilot/device-flow';
import type { CopilotRuntimeAuth } from '@canopy/copilot-recipient/runtime-auth';
import { sameCopilotAccount } from '@canopy/desktop-shared/node/copilot/auth';
import type {
  CopilotCredential,
  CopilotCredentialDelete,
  CopilotCredentialRead,
  CopilotCredentialReplace,
  CopilotCredentialRevision,
  CopilotGrant,
} from './credential-store';

export class CopilotSignInExpiredError extends Error {
  constructor() {
    super('Copilot login expired. Reconnect Copilot in Settings.');
    this.name = 'CopilotSignInExpiredError';
  }
}

export class CopilotSignInChangedError extends Error {
  constructor() {
    super(
      'Copilot login changed. Reconnect the account you want to use in Settings.',
    );
    this.name = 'CopilotSignInChangedError';
  }
}

export class CopilotSignInMovingError extends Error {
  constructor() {
    super('Copilot is moving its sign-in. Try again in a moment.');
    this.name = 'CopilotSignInMovingError';
  }
}

export class CopilotCredentialUnreadableError extends Error {
  constructor(readonly secureStorageFailure?: SecureStorageFailure) {
    super("Couldn't read the Copilot login on this device.");
    this.name = 'CopilotCredentialUnreadableError';
  }
}

export interface CopilotCredentialBrokerDeps {
  pin: CopilotAccount | undefined;
  read(): Promise<CopilotCredentialRead>;
  save(
    from: CopilotCredentialRevision,
    grant: CopilotGrant,
  ): Promise<CopilotCredentialReplace>;
  clear(from: CopilotCredentialRevision): Promise<CopilotCredentialDelete>;
  refresh(refreshToken: string, signal: AbortSignal): Promise<DeviceFlowGrant>;
  migrationAdmitted?: () => boolean;
}

export const REFRESH_THRESHOLD_MS = 60 * 60 * 1000;
const PROVIDER_TIMEOUT_MS = 30_000;
const REFRESH_TIMEOUT_MS = 30_000;

export function untilAborted<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      const reason: unknown = signal.reason;
      reject(reason instanceof Error ? reason : new Error(String(reason)));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', onAbort);
    });
  });
}

function normalizeHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/[/?#].*$/, '');
}

const NETWORK_REFRESH_FAILURE =
  "Couldn't refresh the Copilot login. Check your connection and try again.";

function sameRevision(
  left: CopilotCredentialRevision,
  right: CopilotCredentialRevision,
): boolean {
  return left.entryId === right.entryId && left.revision === right.revision;
}

interface Rotation {
  from: CopilotCredential;
  to: CopilotCredential;
  saved: boolean;
}

function landed(credential: CopilotCredential, rotation: Rotation): boolean {
  return (
    credential.entryId === rotation.from.entryId &&
    credential.revision === rotation.from.revision + 1 &&
    credential.accessToken === rotation.to.accessToken &&
    credential.refreshToken === rotation.to.refreshToken
  );
}

export interface CopilotCredentialBroker extends CopilotRuntimeAuth {
  access(
    signal: AbortSignal,
    admit?: () => Promise<void>,
  ): Promise<{ accessToken: string; expiresAt: number }>;
  quiesce(permanent?: boolean): Promise<void>;
  resume(): void;
  quiesceForMigration(): Promise<boolean>;
}

export function createCopilotCredentialBroker(
  deps: CopilotCredentialBrokerDeps,
): CopilotCredentialBroker {
  let accepting = true;
  let permanentlyFenced = false;
  let quiescing: Promise<void> | undefined;
  const pending = new Set<Promise<CopilotCredential>>();
  let refreshing: Promise<CopilotCredential> | undefined;
  let lastRotation: Rotation | undefined;

  const load = async (): Promise<CopilotCredential> => {
    const read = await deps.read();
    if (read.status === 'absent') {
      lastRotation = undefined;
      throw new CopilotSignInExpiredError();
    }
    if (read.status === 'unreadable')
      throw new CopilotCredentialUnreadableError(read.secureStorageFailure);
    const { credential } = read;
    const unsaved =
      lastRotation && !lastRotation.saved && landed(credential, lastRotation)
        ? lastRotation
        : undefined;
    if (
      lastRotation &&
      !unsaved &&
      !sameRevision(credential, lastRotation.from) &&
      !sameRevision(credential, lastRotation.to)
    )
      lastRotation = undefined;
    if (
      !sameCopilotAccount(
        { host: credential.host, login: credential.login },
        deps.pin,
      )
    ) {
      lastRotation = undefined;
      throw new CopilotSignInChangedError();
    }
    if (unsaved && !(await persist(unsaved))) return load();
    return credential;
  };

  const stillStored = async (current: CopilotCredential): Promise<boolean> => {
    const read = await deps.read();
    if (read.status === 'unreadable')
      throw new CopilotCredentialUnreadableError(read.secureStorageFailure);
    return read.status === 'present' && sameRevision(read.credential, current);
  };

  const persist = async (rotation: Rotation): Promise<boolean> => {
    let result: CopilotCredentialReplace;
    try {
      result = await deps.save(rotation.from, rotation.to);
    } catch {
      return true;
    }
    if (result.status === 'written') {
      rotation.to = result.credential;
      rotation.saved = true;
    } else if (result.status === 'conflict') {
      if (lastRotation === rotation) lastRotation = undefined;
      return false;
    }
    return true;
  };

  const refresh = async (
    current: CopilotCredential,
  ): Promise<CopilotCredential> => {
    if (refreshing) return refreshing;
    const retained = lastRotation;
    if (retained && sameRevision(retained.from, current)) {
      if (!retained.saved && !(await persist(retained)))
        throw new CopilotSignInChangedError();
      return retained.to;
    }
    refreshing ??= (async (): Promise<CopilotCredential> => {
      try {
        let grant: DeviceFlowGrant;
        try {
          grant = await deps.refresh(
            current.refreshToken,
            AbortSignal.timeout(REFRESH_TIMEOUT_MS),
          );
        } catch (error) {
          if (error instanceof DeviceFlowRefreshRejectedError) {
            if (!(await stillStored(current)))
              throw new CopilotSignInChangedError();
            const cleared = await deps.clear(current);
            if (cleared.status === 'unreadable')
              throw new CopilotCredentialUnreadableError(
                cleared.secureStorageFailure,
              );
            if (cleared.status === 'conflict')
              throw new CopilotSignInChangedError();
            throw new CopilotSignInExpiredError();
          }
          if (Date.parse(current.accessTokenExpiresAt) > Date.now())
            return current;
          throw new Error(NETWORK_REFRESH_FAILURE);
        }
        const rotation: Rotation = {
          from: current,
          to: { ...current, ...grant },
          saved: false,
        };
        lastRotation = rotation;
        if (!(await stillStored(current))) {
          if (lastRotation === rotation) lastRotation = undefined;
          throw new CopilotSignInChangedError();
        }
        if (!(await persist(rotation))) throw new CopilotSignInChangedError();
        return rotation.to;
      } finally {
        refreshing = undefined;
      }
    })();
    return refreshing;
  };

  const resolveCurrent = async (
    signal: AbortSignal,
    admit?: () => Promise<void>,
  ): Promise<CopilotCredential> => {
    const credential = await load();
    signal.throwIfAborted();
    await admit?.();
    signal.throwIfAborted();
    const remaining = Date.parse(credential.accessTokenExpiresAt) - Date.now();
    if (remaining > REFRESH_THRESHOLD_MS) return credential;
    return refresh(credential);
  };

  const current = (
    signal: AbortSignal,
    admit?: () => Promise<void>,
  ): Promise<CopilotCredential> => {
    signal.throwIfAborted();
    if (deps.migrationAdmitted?.() === false)
      return Promise.reject(new CopilotSignInMovingError());
    if (!accepting) return Promise.reject(new CopilotSignInChangedError());
    const operation = resolveCurrent(signal, admit);
    pending.add(operation);
    void operation
      .finally(() => pending.delete(operation))
      .catch(() => undefined);
    return untilAborted(operation, signal);
  };

  return {
    async access(
      signal: AbortSignal,
      admit?: () => Promise<void>,
    ): Promise<{ accessToken: string; expiresAt: number }> {
      const credential = await current(signal, admit);
      if (deps.migrationAdmitted?.() === false)
        throw new CopilotSignInMovingError();
      return {
        accessToken: credential.accessToken,
        expiresAt: Date.parse(credential.accessTokenExpiresAt),
      };
    },
    resume(): void {
      if (permanentlyFenced || deps.migrationAdmitted?.() === false) return;
      accepting = true;
      quiescing = undefined;
    },
    async quiesce(permanent = false): Promise<void> {
      permanentlyFenced ||= permanent;
      accepting = false;
      quiescing ??= (async (): Promise<void> => {
        await Promise.allSettled(Array.from(pending));
        if (lastRotation && !lastRotation.saved) await persist(lastRotation);
      })();
      await quiescing;
    },
    async quiesceForMigration(): Promise<boolean> {
      await this.quiesce();
      return !lastRotation || lastRotation.saved;
    },
    async token(signal: AbortSignal): Promise<string> {
      const credential = await current(signal);
      if (deps.migrationAdmitted?.() === false)
        throw new CopilotSignInMovingError();
      return credential.accessToken;
    },
    tokenProvider: async ({ host }): Promise<GitHubTokenProviderResult> => {
      const credential = await current(
        AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
      );
      if (deps.migrationAdmitted?.() === false)
        throw new CopilotSignInMovingError();
      if (normalizeHost(host) !== normalizeHost(credential.host))
        throw new Error(
          'Copilot asked for a GitHub token for a different host than the connected account. Reconnect Copilot in Settings.',
        );
      const remaining =
        Date.parse(credential.accessTokenExpiresAt) - Date.now();
      if (remaining <= REFRESH_THRESHOLD_MS)
        throw new Error(NETWORK_REFRESH_FAILURE);
      return {
        kind: 'token',
        accessToken: credential.accessToken,
        expiresIn: Math.floor(remaining / 1000),
      };
    },
  };
}
