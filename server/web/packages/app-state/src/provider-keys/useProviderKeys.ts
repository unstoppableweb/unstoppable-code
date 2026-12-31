import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ProviderKeyProvider,
  ProviderKeyStatus,
} from '@canopy/protocol/canopy-core';
import type { ProviderKeysClient } from '@canopy/app-core';

export type ProviderKeyWriteResult =
  | { readonly ok: true; readonly key: ProviderKeyStatus }
  | { readonly ok: false; readonly error: unknown };

export interface ProviderKeysState {
  readonly keys: readonly ProviderKeyStatus[];
  readonly loaded: boolean;
  readonly statusFor: (provider: ProviderKeyProvider) => ProviderKeyStatus;
  readonly save: (
    provider: ProviderKeyProvider,
    apiKey: string,
  ) => Promise<ProviderKeyWriteResult>;
  readonly remove: (
    provider: ProviderKeyProvider,
  ) => Promise<ProviderKeyWriteResult>;
  readonly reread: () => void;
  readonly loadError: unknown;
}

export function emptyProviderKeyStatus(
  provider: ProviderKeyProvider,
): ProviderKeyStatus {
  return {
    provider,
    status: 'none',
    keyHint: null,
    modelCount: 0,
    modelsListed: false,
    savedAt: null,
    revision: 0,
  };
}

export function providerKeyStatusOf(
  keys: readonly ProviderKeyStatus[],
  provider: ProviderKeyProvider,
): ProviderKeyStatus {
  return (
    keys.find((key) => key.provider === provider) ??
    emptyProviderKeyStatus(provider)
  );
}

export function useProviderKeys(
  client: ProviderKeysClient | undefined,
  initial?: readonly ProviderKeyStatus[],
): ProviderKeysState {
  const [keys, setKeys] = useState<readonly ProviderKeyStatus[]>(initial ?? []);
  const [loaded, setLoaded] = useState(initial !== undefined);
  const [loadError, setLoadError] = useState<unknown>(null);
  const keysRef = useRef(keys);
  useEffect(() => {
    keysRef.current = keys;
  });

  const readSeqRef = useRef(0);
  const apply = useCallback((next: ProviderKeyStatus): void => {
    setKeys((current) => [
      ...current.filter((key) => key.provider !== next.provider),
      next,
    ]);
  }, []);

  const reread = useCallback((): void => {
    if (client === undefined) return;
    readSeqRef.current += 1;
    const seq = readSeqRef.current;
    setLoadError(null);
    void client.list().then(
      (result) => {
        if (seq !== readSeqRef.current) return;
        setKeys((current) =>
          result.map((read) => {
            const written = current.find(
              (key) => key.provider === read.provider,
            );
            return written !== undefined && written.revision > read.revision
              ? written
              : read;
          }),
        );
        setLoaded(true);
      },
      (error: unknown) => {
        if (seq === readSeqRef.current) setLoadError(error);
      },
    );
  }, [client]);

  const readOnMount = initial === undefined;
  useEffect(() => {
    if (readOnMount) reread();
  }, [readOnMount, reread]);

  const save = useCallback(
    async (
      provider: ProviderKeyProvider,
      apiKey: string,
    ): Promise<ProviderKeyWriteResult> => {
      if (client === undefined)
        return { ok: false, error: new Error('capability_unavailable') };
      try {
        const key = await client.set({
          provider,
          apiKey,
          expectedRevision: providerKeyStatusOf(keysRef.current, provider)
            .revision,
        });
        apply(key);
        return { ok: true, key };
      } catch (error) {
        return { ok: false, error };
      }
    },
    [apply, client],
  );

  const remove = useCallback(
    async (provider: ProviderKeyProvider): Promise<ProviderKeyWriteResult> => {
      if (client === undefined)
        return { ok: false, error: new Error('capability_unavailable') };
      try {
        const key = await client.clear({
          provider,
          expectedRevision: providerKeyStatusOf(keysRef.current, provider)
            .revision,
        });
        apply(key);
        return { ok: true, key };
      } catch (error) {
        return { ok: false, error };
      }
    },
    [apply, client],
  );

  const statusFor = useCallback(
    (provider: ProviderKeyProvider): ProviderKeyStatus =>
      providerKeyStatusOf(keys, provider),
    [keys],
  );

  return { keys, loaded, statusFor, save, remove, reread, loadError };
}
