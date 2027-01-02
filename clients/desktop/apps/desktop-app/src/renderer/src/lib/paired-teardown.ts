import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { parseAuthorityQualifiedId } from '@canopy/protocol/authority-qualified-id';

export type PairedTeardownTarget =
  | 'every-computer'
  | { readonly deviceIds: ReadonlySet<string> };

export type DropsPairedKey = (key: string | undefined) => boolean;

const handlers = new Map<string, (drops: DropsPairedKey) => void>();

export function registerPairedTeardown(
  name: string,
  clear: (drops: DropsPairedKey) => void,
): void {
  handlers.set(name, clear);
}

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
    try {
      clear(drops);
    } catch (error) {
      reportClientAppError(error);
    }
  }
}
