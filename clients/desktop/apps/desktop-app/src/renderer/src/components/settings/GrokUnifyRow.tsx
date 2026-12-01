import type { JSX } from 'react';
import {
  LabsBadge,
  SettingsButtonRow,
  SettingsMarkLabel,
} from '@canopy/ui-shared/components';
import { GrokLogo } from '@/components/GrokLogo';

/** Where a Grok subscriber starts unifying their Grok and Cursor accounts. */
const CURSOR_UNIFY_ACCOUNTS_URL = 'https://cursor.com/unify';

/**
 * Grok has no sign-in of its own here. Its plans now cover Cursor, but
 * Cursor's sign-in takes a Cursor account only, so a Grok subscriber unifies
 * the two accounts and then signs in with Cursor. That is Grok's own row on
 * Settings, Providers, among the providers not connected yet, shown
 * wherever, and only where, Cursor can be connected: under Cursor's row a standing unify
 * button read as a step every Cursor account still owed, and as a row named
 * Grok it is only for someone who came looking for Grok. It has one line of
 * state like every provider row, and no sign-in state: there is no Grok
 * connection to report.
 */
export function GrokUnifyRow({
  preview = false,
}: {
  /** Cursor is still a Labs feature, so Grok through it is too. */
  readonly preview?: boolean;
}): JSX.Element {
  // The whole row is the action, with the plus of a provider not connected
  // yet. The hint is the row's tooltip.
  return (
    <SettingsButtonRow
      trailing="add"
      rowTestId="grok-unify"
      data-testid="grok-unify-accounts"
      aria-label="Grok: unify accounts"
      tooltip="Opens Cursor's page for unifying your accounts. Once they are unified, your Grok plan shows next to your Cursor sign-in."
      onClick={(): void => {
        void window.api.browser.openExternal({
          url: CURSOR_UNIFY_ACCOUNTS_URL,
        });
      }}
      label={
        <SettingsMarkLabel
          mark={
            <GrokLogo
              data-testid="grok-unify-logo"
              width={16}
              height={16}
              className="shrink-0"
              aria-hidden
            />
          }
          title="Grok"
          {...(preview ? { badge: <LabsBadge /> } : {})}
          subtitle="Grok is now merged with Cursor. Unify your accounts, then sign in with Cursor."
        />
      }
    />
  );
}
