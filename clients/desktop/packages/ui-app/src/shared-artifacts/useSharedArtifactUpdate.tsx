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

/** Update from file or folder, for the gallery and the viewer's ⋯ menu. */
export interface SharedArtifactUpdate {
  /** The client can find an artifact's source and publish a revision. */
  readonly available: boolean;
  /** An update of this artifact is in flight. */
  readonly isUpdating: (artifactId: string) => boolean;
  /** Finds the artifact's source and publishes it; a public link asks first. */
  readonly update: (artifact: SharedArtifact) => void;
  /** The confirmation a public artifact's update is waiting on, or null. */
  readonly confirmation: JSX.Element | null;
}

interface PendingRepublish {
  readonly artifact: SharedArtifact;
  readonly source: SharedArtifactSource;
}

/**
 * Publishes an artifact's source again as a new revision (CAN-8227,
 * CAN-8229). Capability-gated: without the client's `findSource` and
 * `revise` nothing is available, and the host offers no Update.
 */
export function useSharedArtifactUpdate({
  client,
  notify,
  onUpdated,
}: {
  readonly client: SharedArtifactsClient;
  readonly notify: ShareNotify;
  readonly onUpdated: (artifact: SharedArtifact) => void;
}): SharedArtifactUpdate {
  // Artifacts with an update in flight; each tile or menu says so.
  const [updating, setUpdating] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [pending, setPending] = useState<PendingRepublish | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One key per artifact's update, kept across a failure whose outcome is
  // unknown, so a retry replays rather than publishing a second revision.
  const reviseKeysRef = useRef(new Map<string, string>());
  const updatingRef = useRef(new Set<string>());
  // The confirmed publish is in flight. A ref, not `busy`, so a second
  // confirm before the next render can't start another (CAN-8232).
  const confirmingRef = useRef(false);

  const markUpdating = useCallback((artifactId: string, on: boolean): void => {
    if (on) updatingRef.current.add(artifactId);
    else updatingRef.current.delete(artifactId);
    setUpdating(new Set(updatingRef.current));
  }, []);

  /** Publishes `source`; a failure shows in the confirmation when one asked. */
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
        // A changed source needs a new key; any other failure keeps it, so
        // a retry after a lost answer replays the same revision.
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
        // A public link asks first: its viewers see the new version at once.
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
