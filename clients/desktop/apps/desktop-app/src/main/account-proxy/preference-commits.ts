import type { AiCreditsRoutingMode } from '@canopy/desktop-shared/types';
import type { AccountProxyConnection } from '@canopy/desktop-shared/types/account-proxy';

const listeners = new Set<() => void>();
const routingModeAppliers = new Set<(mode: AiCreditsRoutingMode) => void>();
const connectionFencers = new Set<() => void>();
let proxyPreferenceCommitRevision = 0;
let proxyOptOutRevision = 0;
let latestCommittedAiCreditsRoutingMode: AiCreditsRoutingMode | undefined;

export const ACCOUNT_PROXY_PREFERENCE_KEYS = [
  'accountProxyEnabled',
  'accountProxyKeepChatOnOneAccount',
  'accountProxyRouteClaude',
  'accountProxyRouteCodex',
  'accountProxyLocalStartWithApp',
] as const;

type AccountProxyPreferenceKey = (typeof ACCOUNT_PROXY_PREFERENCE_KEYS)[number];

export function getAccountProxyPreferenceCommitRevision(): number {
  return proxyPreferenceCommitRevision;
}

export function getAccountProxyOptOutRevision(): number {
  return proxyOptOutRevision;
}

export function onAccountProxyPreferencesCommitted(
  listener: () => void,
): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export function notifyAccountProxyPreferencesCommitted(): void {
  proxyPreferenceCommitRevision += 1;
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch {}
  }
}

export function registerAiCreditsRoutingModeCommitApplier(
  applier: (mode: AiCreditsRoutingMode) => void,
): () => void {
  routingModeAppliers.add(applier);
  if (latestCommittedAiCreditsRoutingMode !== undefined) {
    try {
      applier(latestCommittedAiCreditsRoutingMode);
    } catch {}
  }
  return (): void => {
    routingModeAppliers.delete(applier);
  };
}

export function registerAccountProxyConnectionCommitFencer(
  fencer: () => void,
): () => void {
  connectionFencers.add(fencer);
  return (): void => {
    connectionFencers.delete(fencer);
  };
}

function sameAccountProxyConnection(
  previous: AccountProxyConnection | null | undefined,
  next: AccountProxyConnection | null | undefined,
): boolean {
  const left = previous ?? null;
  const right = next ?? null;
  if (left === right) return true;
  if (left === null || right === null) return false;
  return (
    left.id === right.id && left.kind === right.kind && left.url === right.url
  );
}

type CommittedPreferences = Readonly<
  Partial<Record<AccountProxyPreferenceKey, unknown>> & {
    accountProxyConnection?: AccountProxyConnection | null;
    aiCreditsRoutingMode?: AiCreditsRoutingMode;
  }
>;

export function noteAccountProxyPreferenceCommit(change: {
  readonly previous: CommittedPreferences;
  readonly next: CommittedPreferences;
}): void {
  if (
    change.previous.aiCreditsRoutingMode !== change.next.aiCreditsRoutingMode
  ) {
    const mode = change.next.aiCreditsRoutingMode ?? 'off';
    latestCommittedAiCreditsRoutingMode = mode;
    for (const apply of Array.from(routingModeAppliers)) {
      try {
        apply(mode);
      } catch {}
    }
  }
  const proxySettingChanged = ACCOUNT_PROXY_PREFERENCE_KEYS.some(
    (key) => change.previous[key] !== change.next[key],
  );
  const connectionChanged = !sameAccountProxyConnection(
    change.previous.accountProxyConnection,
    change.next.accountProxyConnection,
  );
  const optedOut =
    change.previous.accountProxyEnabled !== change.next.accountProxyEnabled &&
    change.next.accountProxyEnabled === false;
  if (optedOut) proxyOptOutRevision += 1;
  if (connectionChanged || optedOut) {
    for (const fence of Array.from(connectionFencers)) {
      try {
        fence();
      } catch {}
    }
  }
  if (proxySettingChanged || connectionChanged) {
    notifyAccountProxyPreferencesCommitted();
  }
}
