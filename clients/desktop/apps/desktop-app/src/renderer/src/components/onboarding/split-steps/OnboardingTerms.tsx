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

/**
 * A legal document's name in the terms line: the shared sentence link, which
 * opens the hosted page in the browser. Until its address is known, or in a
 * build without one, it is plain text.
 */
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

/**
 * What the welcome step says about the app, under its title: the points the
 * terms screen made (open source where the brand's code is public, and the
 * data promise), and what the app is for. `children` are more points after
 * them: the data choices, which are points with a switch.
 */
export function OnboardingWelcomePoints({
  children,
}: {
  readonly children?: ReactNode;
}): JSX.Element {
  // Brands without a public client repository make no open-source claim.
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
      {/* New copy (2026-11-19): one line each, the data promise shortened
          from the terms screen's. Points, not sentences: no full stops. */}
      <OnboardingPoint icon={<ShieldCheck size="md" aria-hidden />}>
        We never sell or train on your data
      </OnboardingPoint>
      {/* The agents step signs in with the person's own Claude, Codex and
          other accounts. */}
      <OnboardingPoint icon={<KeyIcon size="md" aria-hidden />}>
        <span className="flex flex-col gap-0.5">
          <span>Bring your own subscription</span>
          {/* As the data choices' notes below: what the point means (CAN-9588). */}
          <span className="text-xs fg-tertiary">Claude, Codex and more</span>
        </span>
      </OnboardingPoint>
      {children}
    </OnboardingPoints>
  );
}

/**
 * The terms, as the foot of the first step's card instead of a screen of
 * their own (`LegalConsentGate`'s copy). The step's button is the agreement:
 * pressing it records acceptance before the flow moves on.
 */
export function OnboardingTerms({
  error,
}: {
  /** Why saving the agreement failed, shown under the terms. */
  readonly error: string | null;
}): JSX.Element {
  const { termsUrl, privacyUrl } = useCanopyLegalUrls();
  const errorId = useId();
  return (
    <div className="flex flex-col gap-2" data-testid="onboarding-terms">
      <p className="text-xs fg-tertiary text-pretty">
        By continuing, you agree to the{' '}
        {/* A document's name never breaks across lines: it moves down whole. */}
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
