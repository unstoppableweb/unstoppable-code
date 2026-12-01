'use client';

import { reportWebAppError } from '@/lib/web-app-error';
import { Button } from '@canopy/ui-shared/components';
import {
  AuthRouteCard,
  AuthRouteSurface,
} from '@/components/auth-route-surface';

import { useState, type FormEvent, type JSX } from 'react';
import { useSearchParams } from 'next/navigation';
import {
  ChoiceField,
  FormField,
  OneTimeCodeInput,
} from '@canopy/ui-shared/components';
import {
  ACCOUNT_API_ROUTES,
  buildAuthCompleteUrl,
  CALLBACK_URL_PARAM,
  isOkResponse,
  type TwoFactorSessionRequest,
} from '@/lib/account-api-contracts';
import {
  clearTwoFactorCallback,
  resolveTwoFactorCallback,
} from '@/lib/auth-redirect';
import { navigateToHref } from '@/lib/browser-navigation';
import { BrandLogo } from '@/components/canopy-logo';
import { ThemeToggle } from '@/components/theme-toggle';
import { useBrand } from '@/components/brand-provider';
import { UnstoppableAuthAside } from '@/components/unstoppable-marketing-shell';
import marketingStyles from '@/components/unstoppable-marketing-pages.module.css';
import { hasMarketingSurface } from '@/lib/marketing-surface';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import { ErrorBanner } from '@canopy/ui-shared/primitives/StatusBlocks';

const INVALID_CODE_ERROR = 'Invalid verification code.';

/**
 * Second-factor verification UI shown after a provider/password sign-in for a
 * 2FA-enabled account (Frontend plan — Phase C).
 *
 * Submitting the code calls the custom `POST /api/account/two-factor/session`
 * route (Transport B1) — not the bare `authClient.twoFactor.verifyTotp` — so the
 * server can accept either TOTP or backup codes, rotate the session cookie, and
 * set the `canopy.two_factor_verified` completion cookie before the user
 * reaches a protected page.
 */
export function TwoFactorLoginPanel(): JSX.Element {
  const brand = useBrand();
  const marketing = hasMarketingSurface(brand);
  const searchParams = useSearchParams();

  const [code, setCode] = useState('');
  const [trustDevice, setTrustDevice] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    event.preventDefault();
    if (submitting) return;
    setError(null);
    setSubmitting(true);

    const body: TwoFactorSessionRequest = {
      code: code.trim(),
      trustDevice,
    };

    try {
      const res = await fetchBackendUrl(ACCOUNT_API_ROUTES.twoFactorSession, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        // 401 (invalid code) and any other non-2xx surface the same message.
        setError(INVALID_CODE_ERROR);
        setSubmitting(false);
        return;
      }

      const data: unknown = await res.json().catch(() => null);
      if (!isOkResponse(data)) {
        setError(INVALID_CODE_ERROR);
        setSubmitting(false);
        return;
      }

      // Resolve the redirect target: query string (social path via
      // /auth-complete) first, then the sessionStorage stash (email path).
      const target = resolveTwoFactorCallback(
        searchParams.get(CALLBACK_URL_PARAM),
      );
      clearTwoFactorCallback();
      // Funnel the verified 2FA sign-in back through `/auth-complete` so the
      // server-side team-landing decision runs for 2FA users too. The session
      // route above already set the 2FA completion cookie, so auth-complete's
      // gate is satisfied and won't bounce back here (no loop).
      navigateToHref(buildAuthCompleteUrl(target));
    } catch (error) {
      setError(INVALID_CODE_ERROR);
      setSubmitting(false);
      reportWebAppError(error, { surface: 'window' });
    }
  };

  return (
    <AuthRouteSurface marketing={marketing} positioned={false}>
      {marketing ? (
        <>
          <UnstoppableAuthAside />
          <div className={marketingStyles.authThemeToggle}>
            <ThemeToggle />
          </div>
        </>
      ) : (
        <div className="absolute right-4 top-4">
          <ThemeToggle />
        </div>
      )}
      <AuthRouteCard marketing={marketing} dark={false}>
        <div
          className={`flex flex-col items-center gap-6 ${
            marketing ? marketingStyles.authFormBody : ''
          }`}
        >
          {marketing ? (
            <div className={marketingStyles.authIntro}>
              <span>Secure sign in</span>
              <Heading level={1} variant="page">
                Verify it’s you
              </Heading>
              <p>
                Enter your authenticator code or one backup code to continue to
                your project.
              </p>
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2.5">
                <BrandLogo size={36} className="fg-accent" />
                <span className="font-mono text-xl font-semibold fg-accent">
                  {brand.web.title || brand.displayName}
                </span>
              </div>
              <div className="flex flex-col items-center gap-1 text-center">
                <Heading level={1} variant="page">
                  Two-factor verification
                </Heading>
                <p className="text-s fg-secondary">
                  Enter the 6-digit code from your authenticator app or one
                  backup code.
                </p>
              </div>
            </>
          )}

          <form onSubmit={handleSubmit} className="flex w-full flex-col gap-4">
            <FormField label="Authentication or backup code">
              {(control) => (
                // Backup codes are not numeric, so keep every character.
                <OneTimeCodeInput
                  {...control}
                  format="text"
                  autoFocus
                  required
                  value={code}
                  onValueChange={setCode}
                  disabled={submitting}
                />
              )}
            </FormField>

            <ChoiceField
              label="Trust this device for 30 days"
              checked={trustDevice}
              onChange={(e) => setTrustDevice(e.target.checked)}
              disabled={submitting}
            />

            <ErrorBanner
              errorSource="two-factor-login-panel"
              className=""
              error={error}
            />

            <Button
              type="submit"
              variant="primary"
              disabled={submitting || code.trim().length === 0}
              data-auth-action="submit"
            >
              {submitting ? 'Verifying…' : 'Verify'}
            </Button>
          </form>
        </div>
      </AuthRouteCard>
    </AuthRouteSurface>
  );
}
