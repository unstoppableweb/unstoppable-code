'use client';

import { useId, useRef, useState, type JSX } from 'react';
import type { SharedArtifactsClient } from '@canopy/app-core';
import type { SharedArtifact } from '@canopy/protocol/canopy-core';
import {
  MAX_SHARED_ARTIFACT_REPORT_DETAIL_LENGTH,
  SHARED_ARTIFACT_REPORT_REASONS,
  type SharedArtifactReportReason,
} from '@canopy/protocol/shared-artifacts';
import { Stack } from '@canopy/ui-shared/components';
import {
  ChoiceField,
  ChoiceList,
  ConfirmDialog,
  FormField,
  TextArea,
} from '@canopy/ui-shared/primitives';
import {
  SHARED_ARTIFACT_COPY,
  SHARED_ARTIFACT_REPORT_REASON_LABELS,
} from './shared-artifact-copy';
import {
  sharedArtifactFailureNeedsReload,
  sharedArtifactTakedownFailureCopy,
} from './shared-artifact-failure-copy';
import { newSharedArtifactIdempotencyKey } from './shared-artifact-view-model';

/**
 * Take an artifact down, or restore it (CAN-8018). Shown only when the
 * server's `permissions.canTakedown` says so; the server authorizes every
 * call again. Taking down needs a reason and takes an optional note; restore
 * takes only the note. One idempotency key covers retries of the same
 * input, so a double submit applies once.
 */
export function SharedArtifactTakedownDialog({
  client,
  artifactId,
  mode,
  onDone,
  onReload,
  onCancel,
}: {
  readonly client: SharedArtifactsClient;
  readonly artifactId: string;
  readonly mode: 'take_down' | 'restore';
  /** Receives the updated artifact. */
  readonly onDone: (artifact: SharedArtifact) => void;
  /** The artifact is gone or changed state: load it again. */
  readonly onReload: () => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const [reason, setReason] = useState<SharedArtifactReportReason | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const keyRef = useRef<{ input: string; key: string } | null>(null);
  const noteId = useId();
  const takingDown = mode === 'take_down';
  const noteTooLong = note.length > MAX_SHARED_ARTIFACT_REPORT_DETAIL_LENGTH;
  const ready = !noteTooLong && (!takingDown || reason !== null);

  const submit = async (): Promise<void> => {
    if (!ready || busy) return;
    const trimmed = note.trim();
    const noteField = trimmed === '' ? {} : { note: trimmed };
    const action =
      takingDown && reason !== null
        ? { type: 'take_down' as const, reason, ...noteField }
        : { type: 'restore' as const, ...noteField };
    const input = JSON.stringify(action);
    if (keyRef.current?.input !== input)
      keyRef.current = { input, key: newSharedArtifactIdempotencyKey() };
    setBusy(true);
    setError(null);
    try {
      const updated = await client.takedown({
        artifactId,
        action,
        idempotencyKey: keyRef.current.key,
      });
      keyRef.current = null;
      onDone(updated);
    } catch (failure) {
      if (sharedArtifactFailureNeedsReload(failure)) {
        keyRef.current = null;
        onReload();
        return;
      }
      setError(
        sharedArtifactTakedownFailureCopy(
          failure,
          takingDown
            ? SHARED_ARTIFACT_COPY.takedownFailed
            : SHARED_ARTIFACT_COPY.restoreFailed,
        ),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <ConfirmDialog
      title={
        takingDown
          ? SHARED_ARTIFACT_COPY.takedownTitle
          : SHARED_ARTIFACT_COPY.restoreTitle
      }
      message={
        takingDown
          ? SHARED_ARTIFACT_COPY.takedownBody
          : SHARED_ARTIFACT_COPY.restoreBody
      }
      confirmLabel={
        takingDown
          ? SHARED_ARTIFACT_COPY.takedownConfirm
          : SHARED_ARTIFACT_COPY.restoreConfirm
      }
      busyLabel={
        takingDown
          ? SHARED_ARTIFACT_COPY.takedownBusy
          : SHARED_ARTIFACT_COPY.restoreBusy
      }
      busy={busy}
      destructive={takingDown}
      confirmDisabled={!ready}
      errorMessage={error}
      errorSource="shared-artifact-takedown"
      onConfirm={(): void => {
        void submit();
      }}
      onCancel={(): void => {
        if (!busy) onCancel();
      }}
      dataTestId="shared-artifact-takedown-dialog"
      confirmTestId="shared-artifact-takedown-confirm"
    >
      <Stack gap="group">
        {takingDown && (
          <ChoiceList
            kind="radio"
            aria-label={SHARED_ARTIFACT_COPY.takedownReasonLabel}
          >
            {SHARED_ARTIFACT_REPORT_REASONS.map((value) => (
              <ChoiceField
                key={value}
                kind="radio"
                layout="row"
                name="shared-artifact-takedown-reason"
                value={value}
                checked={reason === value}
                disabled={busy}
                label={SHARED_ARTIFACT_REPORT_REASON_LABELS[value]}
                onChange={(): void => setReason(value)}
                data-testid={`shared-artifact-takedown-reason-${value}`}
              />
            ))}
          </ChoiceList>
        )}
        <FormField
          id={noteId}
          label={SHARED_ARTIFACT_COPY.takedownNoteLabel}
          {...(noteTooLong
            ? {
                error: SHARED_ARTIFACT_COPY.reportDetailTooLong(
                  MAX_SHARED_ARTIFACT_REPORT_DETAIL_LENGTH,
                ),
              }
            : {})}
        >
          {(control): JSX.Element => (
            <TextArea
              {...control}
              rows={3}
              value={note}
              disabled={busy}
              onChange={(event): void => setNote(event.target.value)}
              data-testid="shared-artifact-takedown-note"
            />
          )}
        </FormField>
      </Stack>
    </ConfirmDialog>
  );
}
