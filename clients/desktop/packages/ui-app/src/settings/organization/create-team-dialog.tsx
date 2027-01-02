'use client';

import { useId, useState, type FormEvent, type JSX } from 'react';
import {
  Button,
  FormField,
  DialogModal,
  ErrorBanner,
  TextInput,
} from '@canopy/ui-shared/components';
import type { OrganizationDetail } from '@canopy/protocol/settings';
import { useSettingsClient } from '../host';
import { useSettingsErrorCopy, type KnownSettingsError } from '../errors';
import { createOrganization } from './team-api';
import type { SettingsFailure } from '../errors';

const CREATE_ORGANIZATION_KNOWN_ERRORS: readonly KnownSettingsError[] = [
  {
    status: 409,
    copy: "You've reached the limit of organizations you can own. Delete one you no longer use, then try again.",
  },
];

interface CreateTeamDialogProps {
  onClose: () => void;
  onCreated: (detail: OrganizationDetail) => void;
}

export function CreateTeamDialog({
  onClose,
  onCreated,
}: CreateTeamDialogProps): JSX.Element {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy('settings.organizations');
  const nameId = useId();
  const [name, setName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<SettingsFailure | null>(null);

  const handleSubmit = async (
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      return;
    }
    try {
      setSubmitting(true);
      setError(null);
      const detail = await createOrganization(client, trimmed);
      onCreated(detail);
    } catch (err) {
      setError(
        errorCopy.actionFailure(err, {
          action: 'create the organization',
          known: CREATE_ORGANIZATION_KNOWN_ERRORS,
        }),
      );
      setSubmitting(false);
    }
  };

  return (
    <DialogModal
      onClose={onClose}
      title="Create an organization"
      subtitle="Spin up a shared space for your collaborators. You'll be its owner."
      maxWidth="md"
      dataTestId="create-team-dialog"
    >
      <form onSubmit={handleSubmit} className="flex flex-col gap-4">
        <ErrorBanner
          errorSource="create-team-dialog"
          error={error?.copy}
          details={error?.details}
        />
        <FormField label="Organization name" id={nameId}>
          <TextInput
            id={nameId}
            density="settings"
            type="text"
            autoFocus
            required
            maxLength={120}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Acme Engineering"
            data-testid="create-team-name-input"
          />
        </FormField>
        <div className="flex items-center justify-end gap-2">
          <Button
            type="submit"
            variant="primary"
            size="compact"
            disabled={!name.trim()}
            loading={submitting}
            loadingLabel="Creating…"
            loadingSpinnerOnly
            data-testid="create-team-submit"
          >
            Create organization
          </Button>
        </div>
      </form>
    </DialogModal>
  );
}
