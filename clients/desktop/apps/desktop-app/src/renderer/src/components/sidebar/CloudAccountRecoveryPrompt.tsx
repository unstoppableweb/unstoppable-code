import { type JSX } from 'react';
import { WarningIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  SidebarFooterBanner,
  SidebarFooterBannerIcon,
} from './SidebarFooterBanner';
import { openCloudAccountSettings } from '@/lib/navigation/settings-destinations';

export interface CloudAccountRecoveryPromptProps {
  visible: boolean;
}

export function CloudAccountRecoveryPrompt({
  visible,
}: CloudAccountRecoveryPromptProps): JSX.Element {
  if (!visible) {
    return <></>;
  }

  return (
    <div>
      <SidebarFooterBanner
        ariaLabel="Login needs repair: open account settings"
        surface="status"
        onClick={(): void =>
          openCloudAccountSettings({
            scrollTo: 'cloud-account-recovery-notice',
          })
        }
        testId="sidebar-cloud-account-recovery"
        title="Your saved login can’t be read. Open account settings to reset it."
      >
        <SidebarFooterBannerIcon tone="warning">
          <WarningIcon size={16} aria-hidden="true" />
        </SidebarFooterBannerIcon>
        <span className="min-w-0 flex-1 truncate-fade">Login needs repair</span>
      </SidebarFooterBanner>
    </div>
  );
}
