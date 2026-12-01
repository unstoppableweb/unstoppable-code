/**
 * The computer this browser controls directly, per account (CAN-5985). Only
 * the device ID and display name are kept, so `/chat` can name the computer
 * while it is offline or must be paired again; no key material or remote
 * content. Pairing itself lives in the owner's IndexedDB pins.
 */
import { z } from 'zod';
import type { DirectSelection } from './remote-control-mode';

const KEY_PREFIX = 'canopy.remote_control_direct_selection:';

const SelectionSchema = z.object({
  deviceId: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
  name: z.string().max(120),
});

const listeners = new Set<() => void>();
const cache = new Map<string, DirectSelection | null>();

function storageKey(accountKey: string): string {
  return `${KEY_PREFIX}${accountKey}`;
}

export function readDirectSelection(
  accountKey: string,
): DirectSelection | null {
  if (cache.has(accountKey)) return cache.get(accountKey) ?? null;
  let selection: DirectSelection | null = null;
  try {
    const raw = window.localStorage.getItem(storageKey(accountKey));
    const parsed = SelectionSchema.safeParse(raw ? JSON.parse(raw) : null);
    selection = parsed.success ? parsed.data : null;
  } catch {
    selection = null;
  }
  cache.set(accountKey, selection);
  return selection;
}

export function writeDirectSelection(
  accountKey: string,
  selection: DirectSelection | null,
): void {
  cache.set(accountKey, selection);
  try {
    if (selection === null)
      window.localStorage.removeItem(storageKey(accountKey));
    else
      window.localStorage.setItem(
        storageKey(accountKey),
        JSON.stringify(selection),
      );
  } catch {
    // Storage unavailable: the choice lasts for this page only.
  }
  for (const listener of [...listeners]) listener();
}

export function subscribeDirectSelection(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
