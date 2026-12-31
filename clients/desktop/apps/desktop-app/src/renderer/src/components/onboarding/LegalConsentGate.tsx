import { type JSX, type ReactNode, useState } from 'react';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import { usesNativeWindowFrame } from '@canopy/desktop-shared/platform-capabilities';
import { localPlatform } from '@/lib/local-platform';
import { Button } from '@canopy/ui-shared';
import { BrandLogo } from '@/components/BrandLogo';
import { brand, brandText } from '@/lib/brand';
import { useCanopyLegalUrls } from '@/hooks/useCanopyLegalUrls';
import {
  ChoiceField,
  DataChoicesCard,
  ErrorBanner,
  Heading,
  Surface,
} from '@canopy/ui-shared/components';
import {
  CircleCheckIcon,
  GitHubIcon,
  ShieldIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { useConsentDataChoices } from './useConsentDataChoices';

export interface LegalConsentGateProps {
  onAccepted: () => void;
  preferences: Pick<PreferencesData, 'usageData' | 'telemetrySharing'> | null;
}

function openExternal(url: string): void {
  void window.api.browser.openExternal({ url });
}

interface LegalDocumentLinkProps {
  url: string | null;
  testId: string;
  children: ReactNode;
}

function LegalDocumentLink({
  url,
  testId,
  children,
}: LegalDocumentLinkProps): JSX.Element {
  if (!url) {
    return <span data-testid={testId}>{children}</span>;
  }
  return (
    <Button
      variant="link"
      data-testid={testId}
      onClick={(): void => openExternal(url)}
    >
      {children}
    </Button>
  );
}

function ConsentFact({
  icon,
  testId,
  children,
}: {
  icon: ReactNode;
  testId: string;
  children: ReactNode;
}): JSX.Element {
  return (
    <p
      className="flex items-center gap-3 text-s fg-secondary"
      data-testid={testId}
    >
      <span className="flex w-4 shrink-0 justify-center">{icon}</span>
      <span>{children}</span>
    </p>
  );
}

export function LegalConsentGate({
  onAccepted,
  preferences,
}: LegalConsentGateProps): JSX.Element {
  const [agreed, setAgreed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dataChoices = useConsentDataChoices(preferences);
  const { sharingAvailable } = dataChoices;
  const { termsUrl, privacyUrl } = useCanopyLegalUrls();
  const sourceUrl = brand.web.marketing?.sourceRepository?.url ?? null;

  const handleContinue = async (): Promise<void> => {
    if (!agreed || submitting) {
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await window.api.savePreferences(
        dataChoices.acceptancePatch(new Date().toISOString()),
      );
      onAccepted();
    } catch {
      setError('Could not save your acceptance. Please try again.');
      setSubmitting(false);
    }
  };

  return (
    <Surface
      variant="startup-pane"
      extent="viewport"
      className="flex w-full flex-col items-center justify-center overflow-hidden"
      data-testid="legal-consent-gate"
    >
      {!usesNativeWindowFrame(localPlatform()) && (
        <div className="electron-drag h-10 shrink-0 w-full" />
      )}
      <div className="flex flex-1 w-full justify-center overflow-y-auto px-6 pb-10">
        <div className="my-auto w-full max-w-md flex flex-col items-center gap-8">
          <div className="flex flex-col items-center gap-4 text-center">
            <BrandLogo size={72} className="select-none fg-accent" />
            <Heading level={1} variant="page">
              Welcome to {brandText.appName}
            </Heading>
          </div>

          <div className="flex w-fit flex-col gap-3">
            {sourceUrl && (
              <ConsentFact
                icon={<GitHubIcon size={16} aria-hidden />}
                testId="legal-consent-open-source"
              >
                {brandText.appName} is{' '}
                <LegalDocumentLink
                  url={sourceUrl}
                  testId="legal-consent-source-link"
                >
                  open source
                </LegalDocumentLink>
              </ConsentFact>
            )}
            <ConsentFact
              icon={<ShieldIcon size={16} aria-hidden />}
              testId="legal-consent-data-promise"
            >
              Your data is yours. We don’t sell it or train AI on it.
            </ConsentFact>
            {sharingAvailable && (
              <ConsentFact
                icon={<CircleCheckIcon size={16} aria-hidden />}
                testId="legal-consent-opt-in"
              >
                You choose what you share.
              </ConsentFact>
            )}
          </div>

          {sharingAvailable && (
            <div className="w-full text-left">
              <DataChoicesCard
                {...dataChoices.choices}
                disabled={submitting}
                footnote="Change these anytime in Settings → Privacy."
                idPrefix="legal-consent"
              />
            </div>
          )}

          <ErrorBanner
            errorSource="legal-consent-error"
            className="w-full"
            error={error}
            testId="legal-consent-error"
          />

          <Surface
            variant="base"
            corner="16"
            padding="default"
            className="w-full"
          >
            <div className="text-left">
              <ChoiceField
                aria-label="I agree to the Terms of Service and Privacy Policy"
                checked={agreed}
                onChange={(e): void => setAgreed(e.target.checked)}
                disabled={submitting}
                data-testid="legal-consent-checkbox"
                label={
                  <span data-testid="legal-consent-label">I agree to the</span>
                }
                trailing={
                  <>
                    <LegalDocumentLink
                      url={termsUrl}
                      testId="legal-consent-terms-link"
                    >
                      Terms of Service
                    </LegalDocumentLink>{' '}
                    and{' '}
                    <LegalDocumentLink
                      url={privacyUrl}
                      testId="legal-consent-privacy-link"
                    >
                      Privacy Policy
                    </LegalDocumentLink>
                    .
                  </>
                }
              />
            </div>
          </Surface>

          <Button
            variant="primary"
            className="w-full"
            data-testid="legal-consent-accept"
            disabled={!agreed || submitting}
            onClick={(): void => void handleContinue()}
          >
            {submitting ? 'Saving…' : 'Agree & continue'}
          </Button>
        </div>
      </div>
    </Surface>
  );
}
