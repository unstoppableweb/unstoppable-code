'use client';

import { AuthRouteSurface } from '@/components/auth-route-surface';

import { useState, type JSX } from 'react';
import Link from 'next/link';
import { Clock, MailCheck } from 'lucide-react';
import {
  Stack,
  Button,
  StatusIllustration,
  buttonClassName,
} from '@canopy/ui-shared/components';
import { useRouter } from 'next/navigation';
import { BrandLogo } from '@/components/canopy-logo';
import { ThemeToggle } from '@/components/theme-toggle';
import { useBrand } from '@/components/brand-provider';
import { UnstoppableAuthAside } from '@/components/unstoppable-marketing-shell';
import marketingStyles from '@/components/unstoppable-marketing-pages.module.css';
import { hasMarketingSurface } from '@/lib/marketing-surface';
import { signOutLocally } from '@/lib/web-signin/sign-out';
import { Heading } from '@canopy/ui-shared/primitives/Heading';

export interface PendingViewProps {
  /**
   * `CANOPY_SIGN_UP=closed`: an admin, not capacity, lets the account in, so
   * the waitlist copy would mislead (CAN-8123).
   */
  readonly signUpClosed: boolean;
  /** Whether `/` shows anything other than this page again. */
  readonly showHomeLink: boolean;
}

export function PendingView({
  signUpClosed,
  showHomeLink,
}: PendingViewProps): JSX.Element {
  const router = useRouter();
  const brand = useBrand();
  const marketing = hasMarketingSurface(brand);
  const productName = brand.web.title || brand.displayName;
  const [signOutPending, setSignOutPending] = useState(false);

  const handleSignOut = async (): Promise<void> => {
    if (signOutPending) return;
    setSignOutPending(true);
    await signOutLocally((href) => router.push(href));
  };

  return (
    <AuthRouteSurface marketing={marketing}>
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
      <div
        {...(marketing ? { 'data-theme': 'unstoppable' } : {})}
        className={
          marketing
            ? `${marketingStyles.authCard} dark`
            : 'flex flex-col items-center gap-6 text-center'
        }
      >
        <div
          className={`flex flex-col items-center gap-6 text-center ${
            marketing ? marketingStyles.authFormBody : ''
          }`}
        >
          {!marketing && <BrandLogo size={48} className="fg-accent" />}
          {signUpClosed ? (
            <StatusIllustration tone="neutral">
              <Clock size={28} className="fg-secondary" />
            </StatusIllustration>
          ) : (
            <StatusIllustration tone="success">
              <MailCheck size={28} className="fg-success" />
            </StatusIllustration>
          )}
          {signUpClosed ? (
            <Stack gap="inline">
              <Heading level={1} variant="page">
                Waiting for an admin
              </Heading>
              <p className="max-w-sm text-s fg-secondary">
                An admin needs to activate your account before you can use{' '}
                {productName}. Ask an admin to activate it or send you an invite
                link.
              </p>
            </Stack>
          ) : (
            <Stack gap="inline">
              <Heading level={1} variant="page">
                Early access requested
              </Heading>
              <p className="max-w-sm text-s fg-secondary">
                You&apos;re on the list! We let new accounts into {productName}{' '}
                as capacity opens up — we&apos;ll get you in as soon as we can.
              </p>
            </Stack>
          )}
          <div className="flex items-center gap-3">
            {showHomeLink && (
              <Link
                href="/"
                className={buttonClassName({ variant: 'secondary' })}
              >
                Back to home
              </Link>
            )}
            <Button
              variant="secondary"
              disabled={signOutPending}
              onClick={() => void handleSignOut()}
            >
              Sign out
            </Button>
          </div>
        </div>
      </div>
    </AuthRouteSurface>
  );
}
