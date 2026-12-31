'use client';

import { useCallback, useState } from 'react';
import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import {
  MAX_AVATAR_UPLOAD_BYTES,
  isAllowedAvatarMimeType,
  type AllowedAvatarMimeType,
  type UpdateProfileResponse,
} from '@canopy/protocol/settings/account';
import { useSettingsClient } from '../../host';
import {
  useSettingsErrorCopy,
  type KnownSettingsError,
  type SettingsFailure,
} from '../../errors';

const INVALID_FILE_ERROR = 'Choose a PNG, JPEG, or GIF image up to 5 MB.';

const UPLOAD_AVATAR_KNOWN_ERRORS: readonly KnownSettingsError[] = [
  {
    status: 422,
    copy: "This image can't be used as a profile photo. Choose a different image.",
  },
];

function isUpdateProfileResponse(
  value: unknown,
): value is UpdateProfileResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    'name' in value &&
    typeof value.name === 'string' &&
    'image' in value &&
    (value.image === null || typeof value.image === 'string')
  );
}

export type ProfileEditTarget =
  | { mode: 'self' }
  | { mode: 'org-member'; orgId: string; userId: string };

const SELF_TARGET: ProfileEditTarget = { mode: 'self' };

type ResolvedTarget =
  | { mode: 'self' }
  | { mode: 'org-member'; organizationId: string; userId: string };

function resolveTarget(
  mode: ProfileEditTarget['mode'],
  orgId: string | null,
  userId: string | null,
): ResolvedTarget {
  return mode === 'org-member' && orgId && userId
    ? { mode: 'org-member', organizationId: orgId, userId }
    : { mode: 'self' };
}

async function uploadAvatarImage(
  client: AccountOrganizationSettingsClient,
  target: ResolvedTarget,
  file: File,
  mimeType: AllowedAvatarMimeType,
): Promise<string> {
  const upload = { mimeType, size: file.size, file };
  const result =
    target.mode === 'org-member'
      ? await client.write('organization.members.profile.avatar.upload', {
          organizationId: target.organizationId,
          userId: target.userId,
          ...upload,
        })
      : await client.write('account.avatar.upload', upload);
  return result.image;
}

async function patchProfileIdentity(
  client: AccountOrganizationSettingsClient,
  target: ResolvedTarget,
  payload: { name: string } | { image: null },
): Promise<unknown> {
  if (target.mode === 'org-member')
    return client.write('organization.members.profile.update', {
      organizationId: target.organizationId,
      userId: target.userId,
      ...payload,
    });
  return 'name' in payload
    ? client.write('account.details.update', { name: payload.name })
    : client.write('account.avatar.remove', {});
}

function patchAction(payload: { name: string } | { image: null }): string {
  return 'name' in payload ? 'save the name' : 'remove the photo';
}

export interface UseProfileEditorResult {
  busy: boolean;
  error: SettingsFailure | null;
  clearError: () => void;
  uploadAvatar: (file: File) => Promise<string | null>;
  removeAvatar: () => Promise<boolean>;
  updateName: (name: string) => Promise<string | null>;
}

export function useProfileEditor(
  target: ProfileEditTarget = SELF_TARGET,
): UseProfileEditorResult {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy('settings.profile.identity');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<SettingsFailure | null>(null);

  const targetMode = target.mode;
  const targetOrgId = target.mode === 'org-member' ? target.orgId : null;
  const targetUserId = target.mode === 'org-member' ? target.userId : null;

  const clearError = useCallback((): void => {
    setError(null);
  }, []);

  const uploadAvatar = useCallback(
    async (file: File): Promise<string | null> => {
      if (busy) {
        return null;
      }
      const mimeType = file.type;
      if (!isAllowedAvatarMimeType(mimeType) || file.size <= 0) {
        setError({ copy: INVALID_FILE_ERROR });
        return null;
      }
      if (file.size > MAX_AVATAR_UPLOAD_BYTES) {
        setError({ copy: INVALID_FILE_ERROR });
        return null;
      }

      setBusy(true);
      setError(null);
      try {
        return await uploadAvatarImage(
          client,
          resolveTarget(targetMode, targetOrgId, targetUserId),
          file,
          mimeType,
        );
      } catch (err: unknown) {
        setError(
          errorCopy.actionFailure(err, {
            action: 'upload the photo',
            known: UPLOAD_AVATAR_KNOWN_ERRORS,
          }),
        );
        return null;
      } finally {
        setBusy(false);
      }
    },
    [busy, client, errorCopy, targetMode, targetOrgId, targetUserId],
  );

  const patchProfile = useCallback(
    async (
      payload: { name: string } | { image: null },
    ): Promise<UpdateProfileResponse | null> => {
      setBusy(true);
      setError(null);
      try {
        const body = await patchProfileIdentity(
          client,
          resolveTarget(targetMode, targetOrgId, targetUserId),
          payload,
        );
        if (!isUpdateProfileResponse(body)) {
          setError(
            errorCopy.actionFailure(new Error('Invalid profile response'), {
              action: patchAction(payload),
            }),
          );
          return null;
        }
        return body;
      } catch (err: unknown) {
        setError(
          errorCopy.actionFailure(err, { action: patchAction(payload) }),
        );
        return null;
      } finally {
        setBusy(false);
      }
    },
    [client, errorCopy, targetMode, targetOrgId, targetUserId],
  );

  const updateName = useCallback(
    async (name: string): Promise<string | null> => {
      if (busy) {
        return null;
      }
      const result = await patchProfile({ name });
      return result?.name ?? null;
    },
    [busy, patchProfile],
  );

  const removeAvatar = useCallback(async (): Promise<boolean> => {
    if (busy) {
      return false;
    }
    const result = await patchProfile({ image: null });
    return result !== null;
  }, [busy, patchProfile]);

  return {
    busy,
    error,
    clearError,
    uploadAvatar,
    removeAvatar,
    updateName,
  };
}
