/**
 * One process-global chat seam: a host port, a storage seam or a resolver.
 * Chat code reads `installed`; only `installIntoChatSlot` and the seam's
 * test-only reset change it.
 */
export interface ChatInstallSlot<T> {
  installed: T | undefined;
  /**
   * The identity of the current installation, fresh each time the slot goes
   * from empty to installed. A handle releases only the installation it
   * joined, so a stale handle never clears a later one, even one installing
   * the same value.
   */
  installation: object | undefined;
  /** How many live handles hold the current installation. */
  holders: number;
}

export function emptyChatInstallSlot<T>(): ChatInstallSlot<T> {
  return { installed: undefined, installation: undefined, holders: 0 };
}

export interface ChatInstallOptions<T> {
  /** The seam's typed conflict error, thrown when a different value is live. */
  readonly conflict: () => Error;
  /** Whether `next` is the value already installed. Identity by default. */
  readonly same?: (installed: T, next: T) => boolean;
}

/**
 * Installs `value` once and returns its uninstall handle.
 *
 * - With nothing installed, `value` becomes the installation.
 * - The same value again joins the live installation: each holder's handle
 *   is counted, and the seam clears only when the last one releases.
 * - A different value while one is live throws the seam's conflict error and
 *   changes nothing. A seam never replaces a live value: for chat storage a
 *   replacement would send one host's writes to another host's data root.
 *
 * The handle is idempotent, and it releases only the installation it joined:
 * after the seam was cleared (by its last holder or a test reset), a stale
 * handle does nothing.
 */
export function installIntoChatSlot<T>(
  slot: ChatInstallSlot<T>,
  value: T,
  options: ChatInstallOptions<T>,
): () => void {
  const same = options.same ?? Object.is;
  if (slot.installed === undefined || slot.installation === undefined) {
    slot.installed = value;
    slot.installation = {};
    slot.holders = 0;
  } else if (!same(slot.installed, value)) {
    throw options.conflict();
  }
  const installation = slot.installation;
  slot.holders += 1;
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    if (slot.installation !== installation) return;
    slot.holders -= 1;
    if (slot.holders > 0) return;
    clearChatInstallSlot(slot);
  };
}

/** Empties the slot; every outstanding handle becomes a no-op. */
export function clearChatInstallSlot<T>(slot: ChatInstallSlot<T>): void {
  slot.installed = undefined;
  slot.installation = undefined;
  slot.holders = 0;
}
