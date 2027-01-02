'use client';

import { useRef, useState, type JSX } from 'react';
import type { SharedArtifactsClient } from '@canopy/app-core';
import type { AnySharedArtifact } from '@canopy/protocol/canopy-core';
import { MAX_SHARED_ARTIFACT_TITLE_LENGTH } from '@canopy/protocol/shared-artifacts';
import { RenameDialog } from '@canopy/ui-shared/components';
import { SHARED_ARTIFACT_COPY } from './shared-artifact-copy';
import { sharedArtifactRenameFailureCopy } from './shared-artifact-failure-copy';
import { newSharedArtifactIdempotencyKey } from './shared-artifact-view-model';

export function SharedArtifactRenameDialog({
  client,
  artifact,
  onRenamed,
  onClose,
}: {
  readonly client: SharedArtifactsClient;
  readonly artifact: AnySharedArtifact;
  readonly onRenamed: (artifact: AnySharedArtifact) => void;
  readonly onClose: () => void;
}): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const keyRef = useRef<{ title: string; key: string } | null>(null);

  const submit = async (value: string): Promise<void> => {
    if (busy) return;
    const title = value.trim();
    if (title === '') {
      setError(SHARED_ARTIFACT_COPY.renameEmpty);
      return;
    }
    if (keyRef.current === null && title === artifact.title) {
      onClose();
      return;
    }
    if (keyRef.current?.title !== title)
      keyRef.current = { title, key: newSharedArtifactIdempotencyKey() };
    setBusy(true);
    setError(null);
    try {
      const renamed = await client.rename({
        artifactId: artifact.id,
        title,
        idempotencyKey: keyRef.current.key,
      });
      onRenamed(renamed);
      onClose();
    } catch (failure) {
      setError(sharedArtifactRenameFailureCopy(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <RenameDialog
      title={SHARED_ARTIFACT_COPY.renameTitle}
      label={SHARED_ARTIFACT_COPY.renameLabel}
      initialValue={artifact.title}
      maxLength={MAX_SHARED_ARTIFACT_TITLE_LENGTH}
      submitLabel={
        busy
          ? SHARED_ARTIFACT_COPY.renameBusy
          : SHARED_ARTIFACT_COPY.renameSubmit
      }
      busy={busy}
      error={error}
      onSubmit={(value): void => {
        void submit(value);
      }}
      onClose={onClose}
      dataTestId="shared-artifact-rename-dialog"
      inputTestId="shared-artifact-rename-input"
      submitTestId="shared-artifact-rename-submit"
      cancelTestId="shared-artifact-rename-cancel"
    />
  );
}
