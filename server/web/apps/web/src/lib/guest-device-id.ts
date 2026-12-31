export const GUEST_DEVICE_ID_HEADER = 'x-canopy-device-id';

const GUEST_DEVICE_ID_STORAGE_KEY = 'canopy.guest-device-id';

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
    return null;
  }
}
