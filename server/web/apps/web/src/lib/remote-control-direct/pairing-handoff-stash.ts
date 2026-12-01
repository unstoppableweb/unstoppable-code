/**
 * Carries a scanned direct Remote Control pairing link across sign-in
 * (CAN-2938, CAN-5985).
 *
 * The desktop's QR code opens `/portal/pair#device=<id>&secret=<secret>`.
 * That page moves the link out of the URL into this stash, then hands off to
 * `/chat?pair=1` directly or through `/login?callbackURL=...`. The pairing
 * dialog on `/chat` reads the link back and pairs by it. Portal's legacy
 * `#code=` scan is retired (CAN-5986) and is never stashed.
 *
 * Deliberately `sessionStorage`, not `localStorage` or a cookie: it is scoped
 * to this tab and origin, is never sent to a server, and dies with the tab.
 * Every supported sign-in method (social, SSO, email and password) returns to
 * the same tab, so the stash survives the round trip. The stash adds a
 * client-side TTL and single use so an old scan is never replayed. The secret
 * authorizes pairing on its own, so the stash binds to the signed-in account
 * that first sees it, is cleared on sign-out, and is never logged or sent to
 * the server.
 */

import {
  parsePairingFragment,
  type PairingFragment,
} from '@canopy/protocol/remote-control';

/** Namespaced `sessionStorage` key holding the stashed pairing link. */
export const REMOTE_CONTROL_PAIRING_STASH_KEY = 'canopy.remote_control_pairing';

/** Matches the desktop's pairing lifetime; older links are already dead. */
export const REMOTE_CONTROL_PAIRING_STASH_TTL_MS = 10 * 60_000;

interface LinkStash {
  kind: 'link';
  link: PairingFragment;
  /** Account external ID that may redeem it; null until a signed-in read. */
  accountId: string | null;
  storedAt: number;
}

type PairingStash = LinkStash;

/** A stashed handoff a pairing dialog can redeem. */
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
  // A legacy Portal code stashed before the deploy has no `link`: ignored.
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
    // Private mode / disabled storage: the dialog lists the computers instead.
    return false;
  }
}

function isFresh(stash: PairingStash, now: number): boolean {
  const age = now - stash.storedAt;
  return age >= 0 && age <= REMOTE_CONTROL_PAIRING_STASH_TTL_MS;
}

/**
 * Stores a scanned direct pairing link. `accountId` is the signed-in viewer,
 * or null when the link was opened signed out; the first signed-in read binds
 * it. Returns false when storage fails.
 */
export function stashRemoteControlPairingLink(
  link: PairingFragment,
  accountId: string | null,
  now: number = Date.now(),
): boolean {
  if (typeof window === 'undefined') return false;
  return writeStash({ kind: 'link', link, accountId, storedAt: now });
}

/**
 * Reads the stashed handoff for `accountId` without consuming it. A link stashed
 * by another account is dropped, never returned; an unbound link binds to this
 * account. Callers clear it with {@link clearRemoteControlPairingCode} as soon
 * as they have read it.
 */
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

/** Drops any stashed link. Safe to call when nothing is stashed. */
export function clearRemoteControlPairingCode(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(REMOTE_CONTROL_PAIRING_STASH_KEY);
  } catch {
    // Nothing to clear when storage is unavailable.
  }
}
