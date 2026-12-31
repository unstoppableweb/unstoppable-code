'use client';

import type { JSX } from 'react';
import { buttonClassName, Heading } from '@canopy/ui-shared/components';
import { PageHeader } from '@canopy/ui-shared/primitives/PageHeader';
import { SettingsLink, useSettingsPathname } from '../host';
import {
  accountNavItem,
  matchAccountNavKey,
} from '../navigation/account-nav-items';

/**
 * Names the current account page with the same label the settings rail marks
 * current, so the two cannot disagree. Detail routes keep their page's name
 * (`/account/billing/invoices/<id>` is "AI Credits", and `/account/security` is
 * "Account", the page it opens); a route the rail cannot place falls back to
 * "Account".
 *
 * The Account page itself shows no title: its profile header leads the page.
 *
 * Like every other Settings tab, the header is the title alone: the rail already
 * says where you are and each row explains itself (Settings redesign,
 * docs/design/pages.md).
 *
 * A page's sole action sits here, beside its name, so the content below holds
 * only its own rows. Only the Digests archive has one: its cadence settings.
 *
 * The external-agent consent and confirmation pages name the action in their
 * own heading, so they render no account header.
 *
 * `titleHidden`: the page is one centered state and nothing else (signed out
 * on this host), whose own line names the page, so the title is for assistive
 * technology only and the state sits where the Account page's does.
 */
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
    // The Account page opens with the person (photo, name, email), which
    // says what page this is, so its title is for assistive technology only.
    // The same goes for a page that is one centered state.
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
