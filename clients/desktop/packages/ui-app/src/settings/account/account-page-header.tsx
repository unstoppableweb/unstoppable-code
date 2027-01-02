'use client';

import type { JSX } from 'react';
import { buttonClassName, Heading } from '@canopy/ui-shared/components';
import { PageHeader } from '@canopy/ui-shared/primitives/PageHeader';
import { SettingsLink, useSettingsPathname } from '../host';
import {
  accountNavItem,
  matchAccountNavKey,
} from '../navigation/account-nav-items';

export function AccountPageHeader({
  titleHidden = false,
}: {
  readonly titleHidden?: boolean;
} = {}): JSX.Element | null {
  const pathname = useSettingsPathname();
  if (
    pathname === '/account/external-agents/consent' ||
    pathname.startsWith('/account/external-agents/confirm/')
  ) {
    return null;
  }
  const key = matchAccountNavKey(pathname) ?? 'account';
  const item = accountNavItem(key);
  if (key === 'account' || titleHidden) {
    return (
      <Heading
        level={1}
        variant="page"
        className="sr-only"
        data-testid="account-page-title"
      >
        {item.label}
      </Heading>
    );
  }
  return (
    <PageHeader
      inset="none"
      headingLevel="h1"
      reserveActions
      title={item.label}
      actions={
        pathname === '/account/digests' ? (
          <SettingsLink
            href="/account/notifications"
            className={buttonClassName({
              variant: 'secondary',
              size: 'compact',
            })}
            data-testid="account-digest-settings-link"
          >
            Digest settings
          </SettingsLink>
        ) : undefined
      }
    />
  );
}
