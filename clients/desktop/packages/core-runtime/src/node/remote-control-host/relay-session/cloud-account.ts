import { randomUUID } from 'node:crypto';
import {
  DeviceRelayTokenResponseSchema,
  type DeviceRelayTokenErrorCode,
} from '@canopy/protocol/device-relay';
import type { CloudAccountAuthority } from '../../cloud-account/authority';
import {
  hasCloudAccountCredential,
  isGuestCloudAccount,
} from '../../cloud-account/record';
import type {
  CloudAccountRequestPort,
  CloudAccountRequestResult,
} from '../../cloud-account/request-port';
import { isRecord } from '../../type-guards';
import {
  RelayTokenRefusedError,
  type RemoteControlRelayAccount,
  type RemoteControlRelayAccountBinding,
} from './relay-port';

const REQUEST_TIMEOUT_MS = 10_000;
const UNREADABLE_RETRY_MS = 30_000;

export interface RelayCloudAccountSource {
  readonly authority: Pick<CloudAccountAuthority, 'read'>;
  readonly requests: Pick<
    CloudAccountRequestPort,
    'request' | 'onAccountChanged'
  >;
}

interface HeldAccount extends RemoteControlRelayAccount {
  readonly credentialGeneration: number;
}

const outcome = (result: CloudAccountRequestResult): string =>
  result.kind === 'response' ? String(result.status) : result.reason;

const REFUSAL_CODES: ReadonlySet<unknown> = new Set<DeviceRelayTokenErrorCode>([
  'unauthorized',
  'personal_account_required',
  'entitlement_denied',
]);

const accessRefused = (result: CloudAccountRequestResult): boolean =>
  result.kind === 'response'
    ? result.status === 403 &&
      isRecord(result.body) &&
      REFUSAL_CODES.has(result.body.code)
    : result.reason === 'rejected';

export function relayAccountLost(): Error {
  return new Error('The account that opened this relay connection is gone.');
}

export function createRelayCloudAccount(
  options: RelayCloudAccountSource & {
    readonly onRevocationFailed?: (outcome: string) => void;
    readonly unreadableRetryMs?: number;
  },
): RemoteControlRelayAccountBinding {
  const { authority, requests } = options;
  const listeners = new Set<() => void>();
  let held: HeldAccount | null = null;
  let problem: string | null = null;
  let notices = 0;
  let settledNotice = -1;
  let stopListening: (() => void) | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;

  const cancelRetry = (): void => {
    if (retry !== null) clearTimeout(retry);
    retry = null;
  };

  const read = async (): Promise<HeldAccount | string | null> => {
    try {
      const seen = await authority.read();
      if (seen.kind === 'unavailable') return 'unreadable';
      if (
        seen.kind === 'inactive' ||
        !hasCloudAccountCredential(seen.record) ||
        isGuestCloudAccount(seen.record)
      )
        return null;
      if (seen.sessionExpired || seen.credentialRefused) return 'rejected';
      if (seen.record.accountId === null) return 'incomplete';
      return {
        accountId: seen.record.accountId,
        credentialGeneration: seen.credentialGeneration,
      };
    } catch {
      return 'unreadable';
    }
  };

  const settle = async (): Promise<HeldAccount | null> => {
    let seenNotice: number;
    let next: HeldAccount | string | null;
    do {
      seenNotice = notices;
      next = await read();
    } while (seenNotice !== notices);
    if (stopListening === null) return null;
    settledNotice = seenNotice;
    cancelRetry();
    if (next === 'unreadable') {
      retry = setTimeout(
        () => void settle(),
        options.unreadableRetryMs ?? UNREADABLE_RETRY_MS,
      );
      retry.unref();
    }
    const account = typeof next === 'string' ? null : next;
    problem = typeof next === 'string' ? `The Cloud login is ${next}.` : null;
    const changed =
      account?.accountId !== held?.accountId ||
      account?.credentialGeneration !== held?.credentialGeneration;
    held = account;
    if (changed) for (const listener of Array.from(listeners)) listener();
    return account;
  };

  return {
    current: () => held,
    problem: () => problem,
    settled: () => settledNotice === notices,
    confirm: settle,
    onChange: (listener) => {
      listeners.add(listener);
      if (stopListening === null) {
        stopListening = requests.onAccountChanged(() => {
          notices += 1;
          void settle();
        });
        void settle();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        stopListening?.();
        stopListening = null;
        cancelRetry();
        held = null;
        settledNotice = -1;
      };
    },
    mintToken: async ({ deviceId, accountId }) => {
      const account = await settle();
      if (account?.accountId !== accountId) throw relayAccountLost();
      const result = await requests.request({
        audience: {
          operation: 'core.remoteControl.host.relayToken',
          key: deviceId,
        },
        method: 'POST',
        path: '/api/v1/device-relay/token',
        body: { deviceId, kind: 'desktop' },
        expectedAccountId: accountId,
        expectedCredentialGeneration: account.credentialGeneration,
        timeoutMs: REQUEST_TIMEOUT_MS,
        requireValidated401: true,
      });
      if (result.kind !== 'response' || result.status !== 200) {
        const message = `No relay token was issued (${outcome(result)}).`;
        if (!accessRefused(result)) throw new Error(message);
        const after = await settle();
        throw after?.accountId === accountId &&
          after.credentialGeneration !== account.credentialGeneration
          ? new Error(message)
          : new RelayTokenRefusedError(message);
      }
      const after = await settle();
      if (
        after?.accountId !== accountId ||
        after.credentialGeneration !== result.credentialGeneration
      )
        throw relayAccountLost();
      return DeviceRelayTokenResponseSchema.parse(result.body);
    },
    revokeDevice: async ({ deviceId, accountId }) => {
      const result = await requests
        .request({
          audience: {
            operation: 'core.remoteControl.host.devices.revoke',
            key: deviceId,
          },
          method: 'POST',
          path: '/api/v1/device-relay/revocations',
          body: { deviceId, idempotencyKey: randomUUID() },
          expectedAccountId: accountId,
          timeoutMs: REQUEST_TIMEOUT_MS,
          requireValidated401: true,
        })
        .catch(() => null);
      if (result?.kind === 'response' && result.status === 204) return;
      options.onRevocationFailed?.(result ? outcome(result) : 'failed');
    },
  };
}
