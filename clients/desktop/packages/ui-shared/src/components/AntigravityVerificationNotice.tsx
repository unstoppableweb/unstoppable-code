import type { JSX } from 'react';
import type { AntigravityVerification } from '@canopy/protocol/session-recovery';
import { Button } from '../primitives/Button';
import { Notice, NoticeButton } from '../primitives/Notice';

const VERIFY_LABEL = 'Verify Google account';

/** Only for a provider-stamped failure narrowed by readAntigravityVerification. */
export function AntigravityVerificationNotice({
  verification,
  openInBrowser,
}: {
  readonly verification: AntigravityVerification;
  /** Desktop opens the system browser, not a workspace tab. */
  readonly openInBrowser?: (url: string) => void;
}): JSX.Element {
  const { url } = verification;
  return (
    <Notice
      intent="attention"
      role="none"
      data-chat-notice
      data-testid="antigravity-verification-notice"
      title="Google needs to verify your account."
      actions={
        url === undefined ? undefined : openInBrowser ? (
          <NoticeButton variant="primary" onClick={() => openInBrowser(url)}>
            {VERIFY_LABEL}
          </NoticeButton>
        ) : (
          <Button href={url} variant="primary" size="sm">
            {VERIFY_LABEL}
          </Button>
        )
      }
    >
      {url === undefined
        ? 'Open Antigravity with the same Google account to complete verification, then send your message again.'
        : 'Finish verification in your browser, then send your message again.'}
    </Notice>
  );
}
