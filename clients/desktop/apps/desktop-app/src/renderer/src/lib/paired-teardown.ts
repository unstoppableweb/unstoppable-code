import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { parseAuthorityQualifiedId } from '@canopy/protocol/authority-qualified-id';

/** Whose content goes: every paired computer's, or the named computers'. */
export type PairedTeardownTarget =
  | 'every-computer'
  | { readonly deviceIds: ReadonlySet<string> };

/**
 * Whether an id, or a `projectId/worktreeId` key, names a computer being
 * torn down.
 */
export type DropsPairedKey = (key: string | undefined) => boolean;

const handlers = new Map<string, (drops: DropsPairedKey) => void>();

/**
 * Registers how a renderer store forgets a paired computer's content
 * (CAN-8042). Sign-out, another account's sign-in and unpairing run every
 * handler, and nothing else clears paired content. The store census golden
 * fails for a store that is neither registered nor listed as unable to hold
 * paired content.
 */
export function registerPairedTeardown(
  name: string,
  clear: (drops: DropsPairedKey) => void,
): void {
  handlers.set(name, clear);
}

/** Clears every registered store of `target`'s content. */
export function clearPairedComputers(target: PairedTeardownTarget): void {
  const drops: DropsPairedKey = (key) => {
    if (key === undefined) return false;
    const slash = key.indexOf('/');
    const authority = parseAuthorityQualifiedId(
      slash < 0 ? key : key.slice(0, slash),
    )?.authority;
    return (
      authority?.kind === 'paired-computer' &&
      (target === 'every-computer' || target.deviceIds.has(authority.deviceId))
    );
  };
  for (const clear of handlers.values()) {
    // One store's failure must not leave the others holding content.
    try {
      clear(drops);
    } catch (error) {
      reportClientAppError(error);
    }
  }
}
