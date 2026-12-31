import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import type { CanopyCloudAccountPublicState } from '@canopy/desktop-shared/types';
import { clearRecentUserVisibleError } from '@canopy/ui-shared/lib';
import { readRemoteControlContext } from '@/stores/remoteControlStore';

export type CanopyCloudAccountChangeReason =
  | 'identity'
  | 'same-account-refresh'
  | 'refresh-failed';

export function announceCanopyCloudAccountChanged(
  reason?: CanopyCloudAccountChangeReason,
): void {
  window.dispatchEvent(
    reason === undefined
      ? new Event(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT)
      : new CustomEvent(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, {
          detail: { reason },
        }),
  );
}

export const CANOPY_CLOUD_MAIN_PROCESS_ACCOUNT_CHANGED_EVENT =
  'canopy:main-process-account-changed';

export function followMainProcessAccountChanges(
  showsThisComputer: () => boolean = () =>
    readRemoteControlContext().mode === 'local',
): () => void {
  if (!showsThisComputer()) return () => undefined;
  return window.api.onCanopyCloudAccountChanged(() => {
    window.dispatchEvent(
      new Event(CANOPY_CLOUD_MAIN_PROCESS_ACCOUNT_CHANGED_EVENT),
    );
  });
}

export function subscribeMainProcessAccountChanges(
  listener: () => void,
): () => void {
  const handler = (): void => listener();
  window.addEventListener(
    CANOPY_CLOUD_MAIN_PROCESS_ACCOUNT_CHANGED_EVENT,
    handler,
  );
  return (): void => {
    window.removeEventListener(
      CANOPY_CLOUD_MAIN_PROCESS_ACCOUNT_CHANGED_EVENT,
      handler,
    );
  };
}

export function readCanopyCloudAccountChangeReason(
  event: Event,
): CanopyCloudAccountChangeReason | 'unknown' {
  if (!(event instanceof CustomEvent)) return 'unknown';
  const detail: unknown = event.detail;
  const reason: unknown =
    typeof detail === 'object' && detail !== null
      ? Reflect.get(detail, 'reason')
      : undefined;
  return reason === 'identity' ||
    reason === 'same-account-refresh' ||
    reason === 'refresh-failed'
    ? reason
    : 'unknown';
}

export function mayChangeCanopyCloudIdentity(event: Event): boolean {
  const reason = readCanopyCloudAccountChangeReason(event);
  return reason === 'identity' || reason === 'unknown';
}

export function canopyCloudAccountIdentity(
  state: CanopyCloudAccountPublicState | null | undefined,
): string | null {
  if (!state || (state.read !== undefined && state.read !== 'ok')) return null;
  if (!state.hasApiKey) return 'signed-out';
  const accountId = state.account?.id ?? null;
  const serverApiKeyId = state.serverApiKeyId ?? null;
  if (accountId === null && serverApiKeyId === null) return null;
  return JSON.stringify([
    state.authMode,
    state.credentialSource,
    accountId,
    serverApiKeyId,
    state.createdAt ?? null,
  ]);
}

let identityGeneration = 0;

if (
  typeof window !== 'undefined' &&
  typeof window.addEventListener === 'function'
) {
  window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, (event): void => {
    if (mayChangeCanopyCloudIdentity(event)) {
      identityGeneration += 1;
      clearRecentUserVisibleError();
    }
  });
}

type RefreshedReason = CanopyCloudAccountChangeReason | undefined;

export type CanopyCloudAccountRefreshOutcome =
  | {
      readonly status: 'refreshed';
      readonly reason: RefreshedReason;
      readonly account: CanopyCloudAccountPublicState;
    }
  | {
      readonly status: 'failed';
      readonly reason: 'identity' | 'refresh-failed';
    };

function readStoredIdentity(): Promise<string | null> {
  return Promise.resolve()
    .then(() => window.api.loadCanopyCloudAccount())
    .then(canopyCloudAccountIdentity, () => null);
}

function mayHaveChanged(before: string | null, after: string | null): boolean {
  return after !== null && before !== after;
}

export async function refreshCanopyCloudAccountData(): Promise<CanopyCloudAccountRefreshOutcome> {
  const generation = identityGeneration;
  const before = await readStoredIdentity();
  let account: CanopyCloudAccountPublicState;
  try {
    account = await window.api.refreshCanopyCloudEnforcedSettings();
  } catch {
    const stored = await readStoredIdentity();
    return {
      status: 'failed',
      reason: mayHaveChanged(before, stored) ? 'identity' : 'refresh-failed',
    };
  }
  const after = canopyCloudAccountIdentity(account);
  const reason: RefreshedReason = mayHaveChanged(before, after)
    ? 'identity'
    : generation !== identityGeneration
      ? undefined
      : before !== null && after !== null
        ? 'same-account-refresh'
        : 'refresh-failed';
  return { status: 'refreshed', reason, account };
}

export async function refreshAndAnnounceCanopyCloudAccount(): Promise<void> {
  const outcome = await refreshCanopyCloudAccountData();
  announceCanopyCloudAccountChanged(outcome.reason);
}
