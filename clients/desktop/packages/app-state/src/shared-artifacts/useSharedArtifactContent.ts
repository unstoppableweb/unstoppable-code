import { useCallback, useEffect, useRef, useState } from 'react';
import type { SharedArtifactsClient } from '@canopy/app-core';
import type {
  SharedArtifact,
  SharedArtifactGetResult,
} from '@canopy/protocol/canopy-core';
import {
  MAX_SHARED_ARTIFACT_BYTES,
  type SharedArtifactMediaType,
} from '@canopy/protocol/shared-artifacts';
import {
  resolveSharedArtifactMediaType,
  sharedArtifactSha256,
} from './shared-artifact-content-rules';
import {
  toSharedArtifactFailure,
  type SharedArtifactFailure,
} from './useSharedArtifact';

export type SharedArtifactContentFailureReason =
  | 'tooLarge'
  | 'mismatch'
  | 'unavailable';

export type SharedArtifactContentState =
  | { readonly status: 'idle' }
  | { readonly status: 'loading' }
  | {
      readonly status: 'ready';
      readonly bytes: Uint8Array;
      readonly mediaType: SharedArtifactMediaType;
      readonly sha256: string;
    }
  | {
      readonly status: 'failed';
      readonly reason: SharedArtifactContentFailureReason;
      readonly failure?: SharedArtifactFailure;
    };

export interface UseSharedArtifactContentOptions {
  readonly onArtifactRefreshed?: (result: SharedArtifactGetResult) => void;
}

export interface UseSharedArtifactContentResult {
  readonly content: SharedArtifactContentState;
  readonly retry: () => void;
}

interface Settled {
  readonly key: string;
  readonly state: SharedArtifactContentState;
}

function contentKey(
  artifactId: string,
  sha256: string,
  attempt: number,
): string {
  return `${artifactId}:${sha256}:${attempt}`;
}

function isTooLarge(failure: SharedArtifactFailure): boolean {
  return failure.code === 'core.sharedArtifact.tooLarge';
}

export function useSharedArtifactContent(
  client: SharedArtifactsClient | null,
  artifact: SharedArtifact | null,
  options: UseSharedArtifactContentOptions = {},
): UseSharedArtifactContentResult {
  const [content, setContent] = useState<SharedArtifactContentState>({
    status: 'idle',
  });
  const [attempt, setAttempt] = useState(0);
  const settledRef = useRef<Settled | null>(null);
  const artifactRef = useRef(artifact);
  artifactRef.current = artifact;
  const refreshedRef = useRef(options.onArtifactRefreshed);
  refreshedRef.current = options.onArtifactRefreshed;

  const artifactId = artifact?.id ?? null;
  const expectedSha = artifact?.latestRevision.sha256 ?? null;

  useEffect(() => {
    if (client === null || artifactId === null || expectedSha === null) {
      setContent({ status: 'idle' });
      return undefined;
    }
    const settled = settledRef.current;
    if (settled?.key === contentKey(artifactId, expectedSha, attempt)) {
      setContent(settled.state);
      return undefined;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const settle = (sha: string, state: SharedArtifactContentState): void => {
      if (signal.aborted) return;
      settledRef.current = { key: contentKey(artifactId, sha, attempt), state };
      setContent(state);
    };
    const fail = (sha: string, error: unknown): void => {
      if (signal.aborted) return;
      const failure = toSharedArtifactFailure(error);
      settle(sha, {
        status: 'failed',
        reason: isTooLarge(failure) ? 'tooLarge' : 'unavailable',
        failure,
      });
    };
    const read = async (): Promise<{
      bytes: Uint8Array;
      header: string | null;
      hash: string | null;
    } | null> => {
      const response = await client.readContent(artifactId, signal);
      if (signal.aborted) return null;
      if (response.bytes.byteLength > MAX_SHARED_ARTIFACT_BYTES) {
        settle(expectedSha, { status: 'failed', reason: 'tooLarge' });
        return null;
      }
      const hash = await sharedArtifactSha256(response.bytes);
      if (signal.aborted) return null;
      return { bytes: response.bytes, header: response.mediaType, hash };
    };
    const ready = (
      against: Pick<SharedArtifact, 'kind' | 'mediaType'>,
      sha: string,
      bytes: Uint8Array,
      header: string | null,
    ): void =>
      settle(sha, {
        status: 'ready',
        bytes,
        mediaType: resolveSharedArtifactMediaType(against, header),
        sha256: sha,
      });

    setContent({ status: 'loading' });
    void (async (): Promise<void> => {
      let sha = expectedSha;
      try {
        const first = await read();
        if (first === null) return;
        const current = artifactRef.current;
        if (current === null) return;
        if (first.hash === null || first.hash === expectedSha) {
          ready(current, expectedSha, first.bytes, first.header);
          return;
        }
        const refreshed = await client.get(artifactId);
        if (signal.aborted) return;
        const next = refreshed.artifact;
        if (next.takedown !== null) {
          refreshedRef.current?.(refreshed);
          return;
        }
        sha = next.latestRevision.sha256;
        const publish = (): void => {
          if (sha !== expectedSha) refreshedRef.current?.(refreshed);
        };
        if (first.hash === sha) {
          ready(next, sha, first.bytes, first.header);
          publish();
          return;
        }
        const second = await read();
        if (second === null) return;
        if (second.hash === null || second.hash === sha) {
          ready(next, sha, second.bytes, second.header);
        } else {
          settle(sha, { status: 'failed', reason: 'mismatch' });
        }
        publish();
      } catch (error) {
        fail(sha, error);
      }
    })();
    return (): void => controller.abort();
  }, [artifactId, attempt, client, expectedSha]);

  const retry = useCallback((): void => {
    settledRef.current = null;
    setAttempt((value) => value + 1);
  }, []);

  return { content, retry };
}
