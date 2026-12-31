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
import {
  AuthFocusBody,
  AuthFocusStage,
  AuthFocusTitle,
} from '@/components/auth-focus-stage';
import { hasMarketingSurface } from '@/lib/marketing-surface';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import { ErrorBanner } from '@canopy/ui-shared/primitives/StatusBlocks';

const INVALID_CODE_ERROR = 'Invalid verification code.';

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

      const target = resolveTwoFactorCallback(
        searchParams.get(CALLBACK_URL_PARAM),
      );
      clearTwoFactorCallback();
      navigateToHref(buildAuthCompleteUrl(target));
    } catch (error) {
      setError(INVALID_CODE_ERROR);
      setSubmitting(false);
      reportWebAppError(error, { surface: 'window' });
    }
  };

  const form = (
    <form onSubmit={handleSubmit} className="flex w-full flex-col gap-4">
      <FormField label="Authentication or backup code">
        {(control) => (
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
        size="lg"
        disabled={submitting || code.trim().length === 0}
        data-auth-action="submit"
      >
        {submitting ? 'Verifying…' : 'Verify'}
      </Button>
    </form>
  );

  if (marketing) {
    return (
      <AuthFocusStage>
        <AuthFocusTitle>Verify it’s you</AuthFocusTitle>
        <AuthFocusBody>
          <p className="text-s text-center text-pretty fg-secondary">
            Enter your authenticator code or one backup code to continue to your
            project.
          </p>
          {form}
        </AuthFocusBody>
      </AuthFocusStage>
    );
  }

  return (
    <AuthRouteSurface marketing={false} positioned={false}>
      <div className="absolute right-4 top-4">
        <ThemeToggle />
      </div>
      <AuthRouteCard marketing={false} dark={false}>
        <div className="flex flex-col items-center gap-6">
          <div className="flex items-center gap-2.5">
            <BrandLogo size={36} className="fg-accent" />
            <span className="font-mono text-xl font-medium fg-accent">
              {brand.web.title || brand.displayName}
            </span>
          </div>
          <div className="flex flex-col items-center gap-1 text-center">
            <Heading level={1} variant="page">
              Two-factor verification
            </Heading>
            <p className="text-s fg-secondary">
              Enter the 6-digit code from your authenticator app or one backup
              code.
            </p>
          </div>
          {form}
        </div>
      </AuthRouteCard>
    </AuthRouteSurface>
  );
}
