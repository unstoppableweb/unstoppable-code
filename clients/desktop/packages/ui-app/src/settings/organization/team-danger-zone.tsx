'use client';

import { useState, type JSX } from 'react';
import { ErrorBanner } from '@canopy/ui-shared/components';
import { SETTINGS_CARD_GROUP_CLASS } from '@canopy/ui-shared/components/settings/SettingsCard';
import type { OrganizationDetail } from '@canopy/protocol/settings/organization';
import { SettingsConfirmDialog, useSettingsClient } from '../host';
import { useSettingsErrorCopy, type KnownSettingsError } from '../errors';
import { deleteOrganization } from './team-api';
import { DeleteOrganizationRow } from './team-danger-zone-row';
import type { SettingsFailure } from '../errors';

const DELETE_ORGANIZATION_KNOWN_ERRORS: readonly KnownSettingsError[] = [
  {
    status: 409,
    copy: "Couldn't delete this organization while it has a live subscription. Cancel the subscription in Billing, then try again.",
  },
];

interface TeamDangerZoneProps {
  detail: OrganizationDetail;
  onDeleted: () => void;
}

export function TeamDangerZone({
  detail,
  onDeleted,
}: TeamDangerZoneProps): JSX.Element | null {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy('settings.organization.delete');
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<SettingsFailure | null>(null);

  if (detail.viewerRole !== 'OWNER') {
    return null;
  }

  const handleDelete = async (): Promise<void> => {
    try {
      setDeleting(true);
      setError(null);
      await deleteOrganization(client, detail.id);
      setConfirmingDelete(false);
      setDeleting(false);
      onDeleted();
    } catch (err) {
      setError(
        errorCopy.actionFailure(err, {
          action: 'delete the organization',
          known: DELETE_ORGANIZATION_KNOWN_ERRORS,
        }),
      );
      setDeleting(false);
      setConfirmingDelete(false);
    }
  };

  return (
    <section
      className={SETTINGS_CARD_GROUP_CLASS}
      aria-label="Delete organization"
      data-testid="team-danger-zone"
    >
      <DeleteOrganizationRow onDelete={() => setConfirmingDelete(true)} />
      {error ? (
        <div className="pb-3">
          <ErrorBanner
            errorSource="team-danger-zone"
            error={error?.copy}
            details={error?.details}
          />
        </div>
      ) : null}

      {confirmingDelete && (
        <SettingsConfirmDialog
          title={`Delete “${detail.name}”?`}
          message="Shared worktrees, chats and Cowork entries are deleted. Billing and usage history is kept. Members keep their local files, but this organization's projects move to their Personal space. This can't be undone."
          confirmLabel="Delete organization"
          busyLabel="Deleting…"
          busy={deleting}
          destructive
          dataTestId="team-delete-dialog"
          confirmTestId="team-delete-confirm"
          onConfirm={() => void handleDelete()}
          onCancel={() => setConfirmingDelete(false)}
        />
      )}
    </section>
  );
}
