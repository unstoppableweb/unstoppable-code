'use client';

import type { JSX, ReactNode } from 'react';
import { SettingsPageColumn } from '@canopy/ui-shared/components/settings/SettingsPageColumn';
import { SettingsPageNotice } from '../layout/settings-page-notice';
import { AccountPageHeader } from './account-page-header';

/**
 * The account pages' chrome on every host: the shared settings column and the
 * header naming the current page, with the page's sections beneath it. Web passes its settings rail as `before`; desktop's settings
 * overlay supplies its own navigation and passes none. Desktop passes its
 * per-device sections as `after`, below the page content; web passes none.
 *
 * Hosts render this one frame for every state of an account page (loading,
 * ready, failed), so the header never moves while the body changes. A host
 * notice about the page renders below the header.
 *
 * `titleHidden` keeps the title for assistive technology only, for a page
 * that is one centered state and nothing else (desktop, signed out).
 */
export function AccountSettingsFrame({
  children,
  before,
  after,
  titleHidden = false,
}: {
  children: ReactNode;
  before?: ReactNode;
  after?: ReactNode;
  titleHidden?: boolean;
}): JSX.Element {
  return (
    <SettingsPageColumn as="main">
      {before}
      <AccountPageHeader titleHidden={titleHidden} />
      <div
        className="flex w-full flex-1 flex-col gap-10"
        data-testid="account-settings-body"
      >
        <SettingsPageNotice />
        {children}
        {after}
      </div>
    </SettingsPageColumn>
  );
}
