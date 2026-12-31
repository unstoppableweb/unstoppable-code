import {
  parsePairingFragment,
  type PairingFragment,
} from '@canopy/protocol/remote-control';

export const REMOTE_CONTROL_PAIRING_STASH_KEY = 'canopy.remote_control_pairing';

export const REMOTE_CONTROL_PAIRING_STASH_TTL_MS = 10 * 60_000;

interface LinkStash {
  kind: 'link';
  link: PairingFragment;
  accountId: string | null;
  storedAt: number;
}

type PairingStash = LinkStash;

export type RemoteControlPairingHandoff = {
  kind: 'link';
  link: PairingFragment;
};

function parseLink(value: unknown): PairingFragment | null {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('deviceId' in value) ||
    !('secret' in value) ||
    typeof value.deviceId !== 'string' ||
    typeof value.secret !== 'string'
  )
    return null;
  return parsePairingFragment(
    `#device=${value.deviceId}&secret=${value.secret}`,
  );
}

function readStash(): PairingStash | null {
  if (typeof window === 'undefined') return null;
  let raw: string | null;
  try {
    raw = window.sessionStorage.getItem(REMOTE_CONTROL_PAIRING_STASH_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('storedAt' in parsed) ||
    typeof parsed.storedAt !== 'number'
  ) {
    return null;
  }
  if (!('link' in parsed)) return null;
  const link = parseLink(parsed.link);
  const accountId = 'accountId' in parsed ? parsed.accountId : undefined;
  if (!link || (accountId !== null && typeof accountId !== 'string'))
    return null;
  return { kind: 'link', link, accountId, storedAt: parsed.storedAt };
}

function writeStash(payload: PairingStash): boolean {
  try {
    window.sessionStorage.setItem(
      REMOTE_CONTROL_PAIRING_STASH_KEY,
      JSON.stringify(payload),
    );
    return true;
  } catch {
    return false;
  }
}

function isFresh(stash: PairingStash, now: number): boolean {
  const age = now - stash.storedAt;
  return age >= 0 && age <= REMOTE_CONTROL_PAIRING_STASH_TTL_MS;
}

export function stashRemoteControlPairingLink(
  link: PairingFragment,
  accountId: string | null,
  now: number = Date.now(),
): boolean {
  if (typeof window === 'undefined') return false;
  return writeStash({ kind: 'link', link, accountId, storedAt: now });
}

export function peekRemoteControlPairingHandoff(
  accountId: string,
  now: number = Date.now(),
): RemoteControlPairingHandoff | null {
  const stash = readStash();
  if (!stash || !isFresh(stash, now)) return null;
  if (stash.accountId !== null && stash.accountId !== accountId) {
    clearRemoteControlPairingCode();
    return null;
  }
  if (stash.accountId === null) writeStash({ ...stash, accountId });
  return { kind: 'link', link: stash.link };
}

export function clearRemoteControlPairingCode(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(REMOTE_CONTROL_PAIRING_STASH_KEY);
  } catch {}
}
