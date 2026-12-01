/**
 * Stable, per-browser device id minted client-side and kept in `localStorage`.
 * It is attacker-controlled and is NOT an identity (see below); it exists to
 * give the guest rate limiter a second, narrower bucket and to keep the
 * `GuestDevice` binding meaningful across re-mints.
 *
 * Declared in this leaf module — with no imports — so the server-side mint gate
 * and the browser can share one literal without the client bundle pulling in
 * Prisma or the LaunchDarkly server SDK.
 */
export const GUEST_DEVICE_ID_HEADER = 'x-canopy-device-id';

const GUEST_DEVICE_ID_STORAGE_KEY = 'canopy.guest-device-id';

/**
 * Read (or mint) this browser's guest device id.
 *
 * Accepted limitation, signed off in REG-2784: **the session cookie is the
 * identity, not this id.** Losing the cookie yields a brand-new guest and a
 * `GuestDevice` re-point, even though the stored device id survives; the id
 * exists for rate limiting and device bookkeeping, never for identity recovery.
 * That is why it is safe for it to live in `localStorage`, be readable by page
 * scripts, and be trivially forgeable — nothing is authorized by it.
 *
 * Returns `null` when `localStorage` is unavailable (SSR, or a browser with
 * storage blocked). Callers must treat that as "cannot mint" rather than
 * falling back to a random per-request id, which would defeat the per-device
 * rate-limit bucket.
 */
export function readOrCreateGuestDeviceId(): string | null {
  if (typeof window === 'undefined') {
    return null;
  }

  try {
    const existing = window.localStorage.getItem(GUEST_DEVICE_ID_STORAGE_KEY);
    if (existing && existing.trim()) {
      return existing.trim();
    }
    const minted = window.crypto.randomUUID();
    window.localStorage.setItem(GUEST_DEVICE_ID_STORAGE_KEY, minted);
    return minted;
  } catch {
    // Private-mode / blocked storage. Deliberately silent: this is an expected
    // browser state, not an error worth a console entry on every render.
    return null;
  }
}
