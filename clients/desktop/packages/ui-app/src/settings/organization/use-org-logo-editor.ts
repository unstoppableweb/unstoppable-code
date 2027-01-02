'use client';

import { useCallback, useState } from 'react';
import {
  ORGANIZATION_LOGO_MAX_BYTES,
  isOrganizationLogoContentType,
  type OrganizationDetail,
} from '@canopy/protocol/settings/organization';
import { useSettingsClient } from '../host';
import {
  useSettingsErrorCopy,
  type KnownSettingsError,
  type SettingsFailure,
} from '../errors';
import { clearOrgLogo, uploadOrgLogo } from './team-api';

const INVALID_FILE_ERROR = 'Choose a PNG, JPEG, or GIF image up to 5 MB.';

const UPLOAD_LOGO_KNOWN_ERRORS: readonly KnownSettingsError[] = [
  {
    status: 422,
    copy: "This image can't be used as a logo. Choose a different image.",
  },
];

export interface UseOrgLogoEditorResult {
  busy: boolean;
  error: SettingsFailure | null;
  clearError: () => void;
  uploadLogo: (file: File) => Promise<OrganizationDetail | null>;
  removeLogo: () => Promise<OrganizationDetail | null>;
}

export function useOrgLogoEditor(orgId: string): UseOrgLogoEditorResult {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy('settings.organization.logo');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<SettingsFailure | null>(null);

  const clearError = useCallback((): void => {
    setError(null);
  }, []);

  const uploadLogo = useCallback(
    async (file: File): Promise<OrganizationDetail | null> => {
      if (busy) {
        return null;
      }
      const mimeType = file.type;
      if (
        !isOrganizationLogoContentType(mimeType) ||
        file.size <= 0 ||
        file.size > ORGANIZATION_LOGO_MAX_BYTES
      ) {
        setError({ copy: INVALID_FILE_ERROR });
        return null;
      }

      setBusy(true);
      setError(null);
      try {
        return await uploadOrgLogo(client, orgId, file, mimeType);
      } catch (err) {
        setError(
          errorCopy.actionFailure(err, {
            action: 'upload the logo',
            known: UPLOAD_LOGO_KNOWN_ERRORS,
          }),
        );
        return null;
      } finally {
        setBusy(false);
      }
    },
    [busy, client, errorCopy, orgId],
  );

  const removeLogo =
    useCallback(async (): Promise<OrganizationDetail | null> => {
      if (busy) {
        return null;
      }
      setBusy(true);
      setError(null);
      try {
        return await clearOrgLogo(client, orgId);
      } catch (err) {
        setError(errorCopy.actionFailure(err, { action: 'remove the logo' }));
        return null;
      } finally {
        setBusy(false);
      }
    }, [busy, client, errorCopy, orgId]);

  return { busy, error, clearError, uploadLogo, removeLogo };
}
