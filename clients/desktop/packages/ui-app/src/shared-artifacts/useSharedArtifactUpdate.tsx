'use client';

import { useCallback, useRef, useState, type JSX } from 'react';
import type { SharedArtifactsClient } from '@canopy/app-core';
import type { SharedArtifact } from '@canopy/protocol/canopy-core';
import type { SharedArtifactSource } from '@canopy/protocol/shared-artifacts';
import type { ShareNotify } from '../sharing';
import { RepublishPublicArtifactConfirmDialog } from './RepublishPublicArtifactConfirmDialog';
import { SHARED_ARTIFACT_COPY } from './shared-artifact-copy';
import {
  sharedArtifactPublishFailureCopy,
  sharedArtifactSourceChanged,
} from './shared-artifact-failure-copy';
import { newSharedArtifactIdempotencyKey } from './shared-artifact-view-model';

export interface SharedArtifactUpdate {
  readonly available: boolean;
  readonly isUpdating: (artifactId: string) => boolean;
  readonly update: (artifact: SharedArtifact) => void;
  readonly confirmation: JSX.Element | null;
}

interface PendingRepublish {
  readonly artifact: SharedArtifact;
  readonly source: SharedArtifactSource;
}

export function useSharedArtifactUpdate({
  client,
  notify,
  onUpdated,
}: {
  readonly client: SharedArtifactsClient;
  readonly notify: ShareNotify;
  readonly onUpdated: (artifact: SharedArtifact) => void;
}): SharedArtifactUpdate {
  const [updating, setUpdating] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [pending, setPending] = useState<PendingRepublish | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reviseKeysRef = useRef(new Map<string, string>());
  const updatingRef = useRef(new Set<string>());
  const confirmingRef = useRef(false);

  const markUpdating = useCallback((artifactId: string, on: boolean): void => {
    if (on) updatingRef.current.add(artifactId);
    else updatingRef.current.delete(artifactId);
    setUpdating(new Set(updatingRef.current));
  }, []);

  const revise = useCallback(
    async (
      artifact: SharedArtifact,
      source: SharedArtifactSource,
      confirming: boolean,
    ): Promise<boolean> => {
      if (client.revise === undefined) return false;
      const keys = reviseKeysRef.current;
      const idempotencyKey =
        keys.get(artifact.id) ?? newSharedArtifactIdempotencyKey();
      keys.set(artifact.id, idempotencyKey);
      try {
        const next = await client.revise({
          artifactId: artifact.id,
          source,
          idempotencyKey,
        });
        keys.delete(artifact.id);
        onUpdated(next);
        notify({ tone: 'success', message: SHARED_ARTIFACT_COPY.updated });
        return true;
      } catch (failure) {
        if (sharedArtifactSourceChanged(failure)) keys.delete(artifact.id);
        const message = sharedArtifactPublishFailureCopy(
          failure,
          SHARED_ARTIFACT_COPY.updateFailed,
          artifact.kind,
        );
        if (confirming) setError(message);
        else notify({ tone: 'warning', message });
        return false;
      }
    },
    [client, notify, onUpdated],
  );

  const update = useCallback(
    async (artifact: SharedArtifact): Promise<void> => {
      if (
        client.findSource === undefined ||
        updatingRef.current.has(artifact.id)
      )
        return;
      markUpdating(artifact.id, true);
      try {
        const found = await client.findSource(artifact.id);
        if (found.source === null) {
          notify({
            tone: 'warning',
            message: SHARED_ARTIFACT_COPY.gallerySourceMissing[found.reason],
          });
          return;
        }
        const { source } = found;
        if (artifact.public.enabled) {
          setError(null);
          setPending({ artifact, source });
          return;
        }
        await revise(artifact, source, false);
      } catch {
        notify({ tone: 'warning', message: SHARED_ARTIFACT_COPY.updateFailed });
      } finally {
        markUpdating(artifact.id, false);
      }
    },
    [client, markUpdating, notify, revise],
  );

  const confirmation =
    pending === null ? null : (
      <RepublishPublicArtifactConfirmDialog
        busy={busy}
        errorMessage={error}
        onCancel={(): void => {
          if (confirmingRef.current) return;
          setPending(null);
          setError(null);
        }}
        onConfirm={(): void => {
          if (confirmingRef.current) return;
          confirmingRef.current = true;
          const { artifact, source } = pending;
          setBusy(true);
          markUpdating(artifact.id, true);
          void revise(artifact, source, true).then((ok) => {
            confirmingRef.current = false;
            setBusy(false);
            markUpdating(artifact.id, false);
            if (ok) setPending(null);
          });
        }}
      />
    );

  return {
    available: client.revise !== undefined && client.findSource !== undefined,
    isUpdating: (artifactId): boolean => updating.has(artifactId),
    update: (artifact): void => {
      void update(artifact);
    },
    confirmation,
  };
}
