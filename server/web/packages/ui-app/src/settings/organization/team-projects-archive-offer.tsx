'use client';

import { useState, type JSX, type RefObject } from 'react';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { SettingsConfirmDialog, useSettingsClient } from '../host';
import { useSettingsErrorCopy, type SettingsFailure } from '../errors';
import { PROJECTS_ERROR_SCOPE } from './team-projects-create-dialog';
import { MaskedNameList } from './settings/shared-connection-display';

export interface ArchiveDisconnectOffer {
  readonly projectName: string;
  readonly connections: readonly { id: string; name: string }[];
}

export function ArchiveDisconnectDialog({
  organizationId,
  offer,
  onClose,
  restoreFocusRef,
}: {
  organizationId: string;
  offer: ArchiveDisconnectOffer;
  onClose: () => void;
  restoreFocusRef?: RefObject<HTMLElement | null>;
}): JSX.Element {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy(PROJECTS_ERROR_SCOPE);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<SettingsFailure | null>(null);
  const [remaining, setRemaining] = useState(offer.connections);
  const several = offer.connections.length > 1;

  const disconnect = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    let left = remaining;
    try {
      for (const connection of remaining) {
        await client.write('organization.settings.connections.disconnect', {
          organizationId,
          connectionId: connection.id,
          idempotencyKey: crypto.randomUUID(),
        });
        left = left.filter((entry) => entry.id !== connection.id);
      }
      onClose();
    } catch (failure) {
      setRemaining(left);
      setError(
        errorCopy.actionFailure(failure, {
          action: several ? 'disconnect these connections' : 'disconnect it',
        }),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsConfirmDialog
      title={
        several
          ? 'Disconnect unused connections?'
          : 'Disconnect unused connection?'
      }
      message={
        <p>
          <span className={REPLAY_MASK_CLASS}>{offer.projectName}</span> was the
          only active project using{' '}
          <MaskedNameList names={offer.connections} noun="connection" />.
          Disconnect {several ? 'them' : 'it'} so the organization stops holding{' '}
          {several ? 'their' : 'its'} login? You can reconnect from the
          Connectors page.
        </p>
      }
      confirmLabel="Disconnect"
      busyLabel="Disconnecting…"
      busy={busy}
      destructive
      dataTestId="team-projects-archive-disconnect"
      errorSource="organization-projects-archive-offer"
      errorMessage={error?.copy}
      errorDetails={error?.details}
      restoreFocusRef={restoreFocusRef}
      onCancel={onClose}
      onConfirm={(): void => void disconnect()}
    />
  );
}
