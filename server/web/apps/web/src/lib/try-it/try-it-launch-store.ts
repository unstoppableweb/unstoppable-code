import {
  buildTryItCapabilityKey,
  isTryItCapability,
  type TryItCapability,
  type TryItLaunch,
} from '@canopy/protocol/try-it';

/**
 * Recoverable detail-page Try it launches on the web (CAN-4359): one record
 * per account-scoped capability, written before any asynchronous step and
 * advanced to completed after the editor acknowledges a stage-draft launch.
 *
 * Records are separate from the one-slot guest draft, so a launch of another
 * capability never overwrites this one's state, and a consumed draft does not
 * erase the evidence that its send may already be in flight.
 */

export type WebTryItLaunch = TryItLaunch & {
  /** Explicit intent; legacy launches must never be resumed as sends. */
  operation?: 'stage-draft';
  destination: 'cloud';
  /**
   * Set once a continuation was saved from this launch (CAN-4451). That
   * continuation alone owns the prompt from then on, even after a refusal
   * retires it, so nothing may save another one from the same launch.
   */
  continued?: true;
};

const STORAGE_PREFIX = 'portal:try-it-launch:';

// Time alone never proves a chat was deleted or an uncertain send failed.
// Keep the receipt identity until an authoritative outcome retires it.
interface StoredLaunch extends WebTryItLaunch {
  readonly savedAtMs: number;
}

export function tryItLaunchStorageKey(
  accountId: string,
  capability: TryItCapability,
): string {
  return `${STORAGE_PREFIX}${buildTryItCapabilityKey(accountId, capability)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseLaunch(raw: string | null): StoredLaunch | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const { accountId, requestId, chatId, prompt, status, savedAtMs } = value;
  const capability = value.capability;
  if (
    value.version !== 1 ||
    value.destination !== 'cloud' ||
    typeof accountId !== 'string' ||
    typeof requestId !== 'string' ||
    typeof chatId !== 'string' ||
    typeof prompt !== 'string' ||
    (status !== 'pending' && status !== 'completed') ||
    typeof savedAtMs !== 'number' ||
    !Number.isFinite(savedAtMs) ||
    !isTryItCapability(capability)
  ) {
    return null;
  }
  return {
    version: 1,
    ...(value.operation === 'stage-draft'
      ? { operation: 'stage-draft' as const }
      : {}),
    accountId,
    requestId,
    capability,
    chatId,
    prompt,
    destination: 'cloud',
    status,
    savedAtMs,
    ...(value.continued === true ? { continued: true } : {}),
  };
}

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** The live record for this account and capability, or `null`. */
export function readTryItLaunch(
  accountId: string,
  capability: TryItCapability,
): WebTryItLaunch | null {
  const key = tryItLaunchStorageKey(accountId, capability);
  let raw: string | null = null;
  try {
    raw = storage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
  const stored = parseLaunch(raw);
  if (
    !stored ||
    stored.accountId !== accountId ||
    buildTryItCapabilityKey(accountId, stored.capability) !==
      buildTryItCapabilityKey(accountId, capability)
  ) {
    return null;
  }
  return {
    version: 1,
    ...(stored.operation === 'stage-draft'
      ? { operation: 'stage-draft' as const }
      : {}),
    accountId: stored.accountId,
    requestId: stored.requestId,
    capability: stored.capability,
    chatId: stored.chatId,
    prompt: stored.prompt,
    destination: 'cloud',
    status: stored.status,
    ...(stored.continued ? { continued: true } : {}),
  };
}

/** Writes the record; `false` when storage refused it. */
export function writeTryItLaunch(launch: WebTryItLaunch): boolean {
  const target = storage();
  if (!target) return false;
  const stored: StoredLaunch = { ...launch, savedAtMs: Date.now() };
  try {
    target.setItem(
      tryItLaunchStorageKey(launch.accountId, launch.capability),
      JSON.stringify(stored),
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Settles the named launch once `/chat` knows its fate: `completed` after its
 * editor accepted a stage-draft launch (or a legacy turn was submitted). A
 * failed outcome leaves retry possible. An
 * uncertain outcome is never settled. A record replaced by a newer launch is
 * left alone.
 */
export function settleTryItLaunch(
  launch: { storageKey: string; requestId: string },
  outcome: 'completed' | 'failed',
): void {
  const target = storage();
  if (!target) return;
  let stored: StoredLaunch | null = null;
  try {
    stored = parseLaunch(target.getItem(launch.storageKey));
  } catch {
    return;
  }
  if (!stored || stored.requestId !== launch.requestId) return;
  try {
    if (outcome === 'failed') {
      target.removeItem(launch.storageKey);
      return;
    }
    target.setItem(
      launch.storageKey,
      JSON.stringify({ ...stored, status: 'completed', savedAtMs: Date.now() }),
    );
  } catch {
    // The record stays pending, which only reopens `/chat` on a repeat.
  }
}

/**
 * Records that a continuation now owns this launch's prompt. A record replaced
 * by a newer launch is left alone; a refused write only leaves it unmarked.
 */
export function markTryItLaunchContinued(launch: WebTryItLaunch): void {
  const target = storage();
  if (!target) return;
  const key = tryItLaunchStorageKey(launch.accountId, launch.capability);
  try {
    const stored = parseLaunch(target.getItem(key));
    if (!stored || stored.requestId !== launch.requestId || stored.continued)
      return;
    target.setItem(key, JSON.stringify({ ...stored, continued: true }));
  } catch {
    // Unmarked, a signed-in chat could offer setup for it once more.
  }
}

/** Drops the record after a confirmed failure, so a retry starts over. */
export function clearTryItLaunch(
  accountId: string,
  capability: TryItCapability,
): void {
  try {
    storage()?.removeItem(tryItLaunchStorageKey(accountId, capability));
  } catch {
    // An unremovable record only reopens `/chat` on the next Try it.
  }
}
