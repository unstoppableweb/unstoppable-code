import type { JSX } from 'react';
import type { OrganizationPromotionDialogProps } from '@canopy/ui-app/settings/organization/organization-settings-slots';
import { useSettingsRouter } from '@canopy/ui-app/settings/host';
import { DesktopCreateTeamDialog } from '../../sidebar/DesktopCreateTeamDialog';

export function DesktopSettingsPromotionDialog({
  accountKey,
  personalOrganizationId,
  inviteRequired = false,
  onClose,
}: OrganizationPromotionDialogProps): JSX.Element {
  const router = useSettingsRouter();
  return (
    <DesktopCreateTeamDialog
      accountId={accountKey}
      personalOrganizationId={personalOrganizationId}
      inviteRequired={inviteRequired}
      onPromoted={() => router.refresh()}
      onClose={onClose}
    />
  );
}
