import {
  buildTryItCapabilityKey,
  isTryItCapability,
  type TryItCapability,
  type TryItLaunch,
} from '@canopy/protocol/try-it';

export type WebTryItLaunch = TryItLaunch & {
  operation?: 'stage-draft';
  destination: 'cloud';
  continued?: true;
};

const STORAGE_PREFIX = 'portal:try-it-launch:';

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
  } catch {}
}

export function markTryItLaunchContinued(launch: WebTryItLaunch): void {
  const target = storage();
  if (!target) return;
  const key = tryItLaunchStorageKey(launch.accountId, launch.capability);
  try {
    const stored = parseLaunch(target.getItem(key));
    if (!stored || stored.requestId !== launch.requestId || stored.continued)
      return;
    target.setItem(key, JSON.stringify({ ...stored, continued: true }));
  } catch {}
}

export function clearTryItLaunch(
  accountId: string,
  capability: TryItCapability,
): void {
  try {
    storage()?.removeItem(tryItLaunchStorageKey(accountId, capability));
  } catch {}
}
