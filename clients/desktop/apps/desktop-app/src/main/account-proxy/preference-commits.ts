/**
 * Account proxy preference commits (opt-in, provider routing, connection),
 * signalled synchronously as soon as the effective served preferences change
 * (durable own commit, foreign revision adoption, or locally persisted outbox
 * save), before client-local writes and host effects (CAN-9909). The proxy
 * service reconciles them later, asynchronously; a provider usage lookup or
 * route lookup that captured the old settings in between must not use or date
 * retired settings as current, so its readers fence on this signal and its
 * monotonic commit revision.
 */
import type { AiCreditsRoutingMode } from '@canopy/desktop-shared/types';
import type { AccountProxyConnection } from '@canopy/desktop-shared/types/account-proxy';

const listeners = new Set<() => void>();
const routingModeAppliers = new Set<(mode: AiCreditsRoutingMode) => void>();
const connectionFencers = new Set<() => void>();
let proxyPreferenceCommitRevision = 0;
let proxyOptOutRevision = 0;
let latestCommittedAiCreditsRoutingMode: AiCreditsRoutingMode | undefined;

/** The domain preference keys that change the account proxy's settings. */
export const ACCOUNT_PROXY_PREFERENCE_KEYS = [
  'accountProxyEnabled',
  'accountProxyKeepChatOnOneAccount',
  'accountProxyRouteClaude',
  'accountProxyRouteCodex',
  'accountProxyLocalStartWithApp',
] as const;

type AccountProxyPreferenceKey = (typeof ACCOUNT_PROXY_PREFERENCE_KEYS)[number];

/** Monotonic revision advanced synchronously on every proxy preference or connection commit. */
export function getAccountProxyPreferenceCommitRevision(): number {
  return proxyPreferenceCommitRevision;
}

/**
 * Monotonic revision advanced synchronously only when a commit turns
 * `accountProxyEnabled` off. A (re)connect's own connection commit does not
 * advance it, so the connect can tell the user's opt-out apart (CAN-9909).
 */
export function getAccountProxyOptOutRevision(): number {
  return proxyOptOutRevision;
}

/** Subscribe to committed account proxy preference or connection changes. */
export function onAccountProxyPreferencesCommitted(
  listener: () => void,
): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

/** Call right after a commit that changed an account proxy preference or connection. */
export function notifyAccountProxyPreferencesCommitted(): void {
  proxyPreferenceCommitRevision += 1;
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch {
      // A subscriber cannot prevent the preference commit from progressing.
    }
  }
}

/**
 * Applies a committed AI Credits routing mode to its live cache. Usage
 * lookups read the mode there, so it is applied before any signal; the
 * cache announces its own change. If a commit already landed before this
 * module registered, it is applied immediately.
 */
export function registerAiCreditsRoutingModeCommitApplier(
  applier: (mode: AiCreditsRoutingMode) => void,
): () => void {
  routingModeAppliers.add(applier);
  if (latestCommittedAiCreditsRoutingMode !== undefined) {
    try {
      applier(latestCommittedAiCreditsRoutingMode);
    } catch {
      // An applier cannot prevent module registration from succeeding.
    }
  }
  return (): void => {
    routingModeAppliers.delete(applier);
  };
}

/**
 * Registers a synchronous fencer invoked immediately when `accountProxyConnection`
 * changes (disconnect or replacement) or `accountProxyEnabled` turns off, so
 * the proxy service retires its cached generation before downstream listeners
 * or quota fetches can expose the retired connection (CAN-9909).
 */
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

/**
 * A committed or adopted effective preference change (own, foreign, or
 * locally persisted outbox): applies a changed AI Credits routing mode first,
 * then signals a changed account proxy preference or connection identity. Any
 * other commit does nothing.
 */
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
      } catch {
        // An applier cannot prevent the preference commit from progressing.
      }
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
      } catch {
        // A fencer cannot prevent the preference commit from progressing.
      }
    }
  }
  if (proxySettingChanged || connectionChanged) {
    notifyAccountProxyPreferencesCommitted();
  }
}

/** Reset cached commit state between tests. */
export function resetAccountProxyPreferenceCommitsForTests(): void {
  latestCommittedAiCreditsRoutingMode = undefined;
}
