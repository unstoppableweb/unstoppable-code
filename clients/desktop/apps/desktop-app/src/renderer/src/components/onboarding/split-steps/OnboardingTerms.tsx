import { useId, type JSX, type ReactNode } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  FieldError,
  OnboardingPoint,
  OnboardingPoints,
  TextLink,
} from '@canopy/ui-shared/components';
import {
  GitHubIcon,
  KeyIcon,
  ShieldCheck,
} from '@canopy/ui-shared/icons/AppIcons';
import { useCanopyLegalUrls } from '@/hooks/useCanopyLegalUrls';
import { brand, brandText } from '@/lib/brand';

function DocumentLink({
  url,
  testId,
  children,
}: {
  readonly url: string | null;
  readonly testId: string;
  readonly children: ReactNode;
}): JSX.Element {
  if (url === null) return <span data-testid={testId}>{children}</span>;
  return (
    <TextLink
      variant="inline"
      href={url}
      data-testid={testId}
      onClick={(event): void => {
        event.preventDefault();
        void window.api.browser
          .openExternal({ url })
          .catch((error: unknown): void => {
            reportClientAppError(error);
          });
      }}
    >
      {children}
    </TextLink>
  );
}

export function OnboardingWelcomePoints({
  children,
}: {
  readonly children?: ReactNode;
}): JSX.Element {
  const sourceUrl = brand.web.marketing?.sourceRepository?.url ?? null;
  return (
    <OnboardingPoints dataTestId="onboarding-welcome-points">
      {sourceUrl !== null && (
        <OnboardingPoint icon={<GitHubIcon size="md" aria-hidden />}>
          {brandText.appName} is{' '}
          <DocumentLink url={sourceUrl} testId="onboarding-terms-source">
            open source
          </DocumentLink>
        </OnboardingPoint>
      )}
      <OnboardingPoint icon={<ShieldCheck size="md" aria-hidden />}>
        We never sell or train on your data
      </OnboardingPoint>
      <OnboardingPoint icon={<KeyIcon size="md" aria-hidden />}>
        <span className="flex flex-col gap-0.5">
          <span>Bring your own subscription</span>
          <span className="text-xs fg-tertiary">Claude, Codex and more</span>
        </span>
      </OnboardingPoint>
      {children}
    </OnboardingPoints>
  );
}

export function OnboardingTerms({
  error,
}: {
  readonly error: string | null;
}): JSX.Element {
  const { termsUrl, privacyUrl } = useCanopyLegalUrls();
  const errorId = useId();
  return (
    <div className="flex flex-col gap-2" data-testid="onboarding-terms">
      <p className="text-xs fg-tertiary text-pretty">
        By continuing, you agree to the{' '}
        <span className="whitespace-nowrap">
          <DocumentLink url={termsUrl} testId="onboarding-terms-tos">
            Terms of Service
          </DocumentLink>
        </span>{' '}
        and{' '}
        <span className="whitespace-nowrap">
          <DocumentLink url={privacyUrl} testId="onboarding-terms-privacy">
            Privacy Policy
          </DocumentLink>
        </span>
      </p>
      {error !== null && (
        <FieldError id={errorId} announce data-testid="onboarding-terms-error">
          {error}
        </FieldError>
      )}
    </div>
  );
}
