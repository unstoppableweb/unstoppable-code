import { useCallback, useEffect, useRef, useState } from 'react';
import {
  isSharedArtifactsClientError,
  type SharedArtifactErrorCode,
  type SharedArtifactsClient,
} from '@canopy/app-core';
import type {
  CanopyErrorKind,
  SharedArtifact,
  SharedArtifactGetResult,
} from '@canopy/protocol/canopy-core';

export interface SharedArtifactFailure {
  readonly kind: CanopyErrorKind | 'unknown';
  readonly code?: SharedArtifactErrorCode;
}

export function toSharedArtifactFailure(error: unknown): SharedArtifactFailure {
  if (isSharedArtifactsClientError(error)) {
    return error.code === undefined
      ? { kind: error.kind }
      : { kind: error.kind, code: error.code };
  }
  return { kind: 'unknown' };
}

export type SharedArtifactInitialState =
  | { readonly status: 'ready'; readonly result: SharedArtifactGetResult }
  | { readonly status: 'failed'; readonly failure: SharedArtifactFailure };

export type SharedArtifactLoad =
  | { readonly status: 'unavailable' }
  | { readonly status: 'unshared' }
  | { readonly status: 'loading' }
  | { readonly status: 'failed'; readonly failure: SharedArtifactFailure }
  | {
      readonly status: 'ready';
      readonly result: SharedArtifactGetResult;
      readonly refreshing: boolean;
    };

export interface UseSharedArtifactResult {
  readonly load: SharedArtifactLoad;
  readonly reload: () => Promise<SharedArtifactGetResult | null>;
  readonly applyArtifact: (artifact: SharedArtifact) => void;
  readonly applyResult: (result: SharedArtifactGetResult) => void;
  readonly markUnshared: () => void;
}

function initialLoad(
  client: SharedArtifactsClient | null,
  initial: SharedArtifactInitialState | undefined,
): SharedArtifactLoad {
  if (client === null) return { status: 'unavailable' };
  if (initial?.status === 'ready')
    return { status: 'ready', result: initial.result, refreshing: false };
  if (initial?.status === 'failed')
    return { status: 'failed', failure: initial.failure };
  return { status: 'loading' };
}

export function useSharedArtifact(
  client: SharedArtifactsClient | null,
  artifactId: string,
  initial?: SharedArtifactInitialState,
): UseSharedArtifactResult {
  const [load, setLoad] = useState<SharedArtifactLoad>(() =>
    initialLoad(client, initial),
  );
  const sequenceRef = useRef(0);
  const unsharedRef = useRef(false);
  const mountedRef = useRef(true);
  const initialIdRef = useRef<string | null>(
    initial === undefined ? null : artifactId,
  );

  const reload =
    useCallback(async (): Promise<SharedArtifactGetResult | null> => {
      if (client === null || unsharedRef.current) return null;
      sequenceRef.current += 1;
      const sequence = sequenceRef.current;
      setLoad((current) =>
        current.status === 'ready' && current.result.artifact.id === artifactId
          ? { ...current, refreshing: true }
          : { status: 'loading' },
      );
      try {
        const result = await client.get(artifactId);
        if (!mountedRef.current || sequence !== sequenceRef.current)
          return null;
        if (unsharedRef.current) return null;
        setLoad({ status: 'ready', result, refreshing: false });
        return result;
      } catch (error) {
        if (!mountedRef.current || sequence !== sequenceRef.current)
          return null;
        if (unsharedRef.current) return null;
        setLoad({ status: 'failed', failure: toSharedArtifactFailure(error) });
        return null;
      }
    }, [artifactId, client]);

  useEffect(() => {
    mountedRef.current = true;
    if (client === null) {
      setLoad({ status: 'unavailable' });
    } else if (initialIdRef.current !== artifactId) {
      initialIdRef.current = null;
      unsharedRef.current = false;
      void reload();
    }
    return (): void => {
      mountedRef.current = false;
      sequenceRef.current += 1;
    };
  }, [artifactId, client, reload]);

  const applyResult = useCallback((result: SharedArtifactGetResult): void => {
    if (unsharedRef.current) return;
    sequenceRef.current += 1;
    setLoad({ status: 'ready', result, refreshing: false });
  }, []);

  const applyArtifact = useCallback((artifact: SharedArtifact): void => {
    if (unsharedRef.current) return;
    sequenceRef.current += 1;
    setLoad((current) =>
      current.status === 'ready'
        ? {
            status: 'ready',
            result: { ...current.result, artifact },
            refreshing: false,
          }
        : { status: 'ready', result: { artifact }, refreshing: false },
    );
  }, []);

  const markUnshared = useCallback((): void => {
    unsharedRef.current = true;
    sequenceRef.current += 1;
    setLoad({ status: 'unshared' });
  }, []);

  return { load, reload, applyArtifact, applyResult, markUnshared };
}
