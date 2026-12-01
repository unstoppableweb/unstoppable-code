'use client';

import type { JSX } from 'react';
import { Button } from '@canopy/ui-shared/primitives/Button';
import { useCookieConsent } from '@/components/cookie-consent-provider';

export interface CookiePreferencesButtonProps {
  readonly className?: string;
}

const LABEL = 'Cookie preferences';

/**
 * The inline Privacy-page entry point back into the preferences dialog.
 *
 * Reusable rather than page-specific because "where do I change this?" is the
 * question a consent banner is judged on. Signed-in account menus call the
 * same provider action directly so both surfaces open the same dialog.
 */
export function CookiePreferencesButton({
  className,
}: CookiePreferencesButtonProps): JSX.Element {
  const { openPreferences, registerPreferencesButton } = useCookieConsent();

  return (
    <Button
      ref={registerPreferencesButton}
      type="button"
      variant="secondary"
      size="md"
      data-testid="cookie-preferences-button"
      onClick={(): void => openPreferences()}
      className={className}
    >
      {LABEL}
    </Button>
  );
}
