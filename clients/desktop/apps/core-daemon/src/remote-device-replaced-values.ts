import type { DaemonVaultOptions } from '@canopy/core-runtime/node/vault';
import { savedSecretsIn } from '@canopy/core-runtime/node/vault/saved-secret-values';

const KEPT_VALUE_MS = 7 * 24 * 60 * 60 * 1000;
const MOST_KEPT_VALUES = 5_000;

export interface RemoteDeviceReplacedValues {
  readonly documents: NonNullable<DaemonVaultOptions['documents']>;
  readonly toHide: <T>(
    loaded: readonly string[],
    isOlder: boolean,
    build: (values: readonly string[]) => T,
  ) => T | undefined;
  readonly isBlocked: () => boolean;
}

export function createRemoteDeviceReplacedValues(
  onError: (error: Error) => void,
): RemoteDeviceReplacedValues {
  const kept = new Map<string, number>();
  let saved = new Set<string>();
  let blockedUntil = 0;

  const keep = (values: readonly string[]): void => {
    const now = Date.now();
    for (const value of values) {
      kept.delete(value);
      kept.set(value, now);
    }
    for (const [value, at] of kept)
      if (now > at + KEPT_VALUE_MS) kept.delete(value);
  };
  const isBlocked = (): boolean => Date.now() <= blockedUntil;
  const secretsIn = (
    family: string,
    document: Uint8Array | undefined,
  ): readonly string[] => {
    try {
      if (!document) throw new Error('The vault could not open it.');
      return savedSecretsIn(family, document);
    } catch {
      onError(new Error(`A replaced ${family} document could not be read.`));
      return [];
    }
  };

  return {
    isBlocked,
    documents: {
      replaced: (family, old, next): void => {
        const still = new Set(next && secretsIn(family, next));
        keep(secretsIn(family, old).filter((one) => !still.has(one)));
      },
    },
    toHide: (loaded, isOlder, build) => {
      keep([]);
      const found = new Set(loaded);
      const [old, now] = isOlder ? [found, saved] : [saved, found];
      const gone = [...old].filter((value) => !now.has(value));
      const all = new Set([...now, ...kept.keys(), ...gone]);
      const isFull = all.size - now.size > MOST_KEPT_VALUES;
      let most = MOST_KEPT_VALUES;
      let built: ReturnType<typeof build> | undefined;
      try {
        built = isFull || isBlocked() ? undefined : build([...all]);
      } catch {
        build([...now]);
        onError(new Error("A replaced value can't be searched for."));
        most = 0;
      }
      saved = now;
      for (const value of saved) kept.delete(value);
      keep(gone);
      for (const [value, at] of kept) {
        if (kept.size <= most) break;
        kept.delete(value);
        blockedUntil = Math.max(blockedUntil, at + KEPT_VALUE_MS);
      }
      return isBlocked() ? undefined : built;
    },
  };
}
