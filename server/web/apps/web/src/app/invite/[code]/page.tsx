import { Stack } from '@canopy/ui-shared/primitives/Stack';
import type { JSX, ReactNode } from 'react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { buttonClassName } from '@canopy/ui-shared/primitives/Button';
import { OrgEnforcedConsentList } from '@canopy/ui-shared/components/org-enforced-consent-list';
import { BrandLogo } from '@/components/canopy-logo';
import { SocialSignInButton } from '@/components/social-sign-in-button';
import { ROLE_LABEL } from '@/components/team/team-role-label';
import {
  UnstoppableAuthAside,
  UnstoppableMarketingShell,
} from '@/components/unstoppable-marketing-shell';
import marketingStyles from '@/components/unstoppable-marketing-pages.module.css';
import { isAutoActivateSignupsEnabled } from '@/lib/feature-flags/auto-activate-signups';
import { resolveMarketingViewerSession } from '@/lib/marketing-chrome-flags';
import { isEmailPasswordAuthEnabledForAnonymous } from '@/lib/feature-flags/email-password-auth';
import { MailIcon } from '@canopy/ui-shared/icons/AppIcons';
import { getInviteForLander } from '@/lib/invite-service';
import { browserSocialProviders } from '@/lib/auth/social-providers';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { getRequestOrigin } from '@/lib/request-origin';
import { buildBrandMetadata } from '@/lib/metadata';
import { hasMarketingSurface } from '@/lib/marketing-surface';
import { CALLBACK_URL_PARAM, CHAT_PAGE } from '@/lib/account-api-contracts';
import { isMobileUserAgent } from '@/lib/mobile-user-agent';
import { InviteOpenInAppButton } from './open-in-app-button';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import { Surface } from '@canopy/ui-shared/primitives/Surface';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ code: string }>;
}): Promise<Metadata> {
  const [{ code }, brand, origin] = await Promise.all([
    params,
    getBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  return buildBrandMetadata({
    brand,
    origin,
    title: 'Invitation',
    description: `You have been invited to join ${brand.web.title || brand.displayName}.`,
    url: new URL(`/invite/${encodeURIComponent(code)}`, origin),
    index: false,
    follow: false,
  });
}

interface InviteChromeFlags {
  autoActivateSignups: boolean;
  pendingSession: boolean;
}

const PRIMARY_CTA_CLASS =
  'rounded-md bg-accent px-4 py-2 text-s font-medium fg-emphasis transition-colors hover:opacity-90';
const SECONDARY_CTA_CLASS =
  'rounded-md border px-4 py-2 text-s fg-secondary transition-colors hover:bg-secondary hover:fg-primary';

interface InviteCardProps extends InviteChromeFlags {
  title: string;
  body: ReactNode;
  cta: ReactNode;
  marketing?: boolean;
}

function InviteCard({
  title,
  body,
  cta,
  marketing = false,
  autoActivateSignups,
  pendingSession,
}: InviteCardProps): JSX.Element {
  if (marketing) {
    return (
      <UnstoppableMarketingShell
        autoActivateSignups={autoActivateSignups}
        pendingSession={pendingSession}
      >
        <div className={marketingStyles.authStage}>
          <UnstoppableAuthAside />
          <section
            className={`${marketingStyles.authCard} dark`}
            data-theme="unstoppable"
          >
            <div className={marketingStyles.authFormBody}>
              <div className={marketingStyles.authIntro}>
                <span>Team invitation</span>
                <Heading level={1} variant="page">
                  {title}
                </Heading>
              </div>
              <div className={marketingStyles.inviteBody}>{body}</div>
              <div className={marketingStyles.inviteCta}>{cta}</div>
            </div>
          </section>
        </div>
      </UnstoppableMarketingShell>
    );
  }

  return (
    <Surface as="main" variant="centered-page" padding="page-inline">
      <Surface variant="elevated" corner="16" className="w-full max-w-md">
        <div className="flex flex-col items-center gap-6 p-8 text-center">
          <BrandLogo size={48} className="fg-accent" />
          <Stack gap="inline">
            <Heading level={1} variant="page">
              {title}
            </Heading>
            <div className="max-w-sm text-s fg-secondary">{body}</div>
          </Stack>
          {cta}
        </div>
      </Surface>
    </Surface>
  );
}

function InvalidInviteCard({
  marketing = false,
  ...flags
}: InviteChromeFlags & { marketing?: boolean }): JSX.Element {
  return (
    <InviteCard
      {...flags}
      marketing={marketing}
      title="This invite is no longer valid."
      body="Ask the person who invited you for a new link."
      cta={
        <Link href="/login" className={SECONDARY_CTA_CLASS}>
          Go to log in
        </Link>
      }
    />
  );
}

function WrongEmailInviteCard({
  currentEmail,
  marketing = false,
  ...flags
}: InviteChromeFlags & {
  currentEmail?: string;
  marketing?: boolean;
}): JSX.Element {
  return (
    <InviteCard
      {...flags}
      marketing={marketing}
      title="This invite was sent to a different email."
      body={
        <>
          {currentEmail ? (
            <>
              The account you are signed in with ({currentEmail}) does not own
              the email this invite was sent to.{' '}
            </>
          ) : (
            <>
              The account you are signed in with does not own the email this
              invite was sent to.{' '}
            </>
          )}
          Add and verify that email on the account you signed in with, or ask
          the inviter to re-send the invite to an email you already own.
        </>
      }
      cta={
        <Link href="/login" className={SECONDARY_CTA_CLASS}>
          Go to log in
        </Link>
      }
    />
  );
}

function AlreadyActiveInviteCard({
  productName,
  marketing,
  ...flags
}: InviteChromeFlags & {
  productName: string;
  marketing: boolean;
}): JSX.Element {
  return (
    <InviteCard
      {...flags}
      marketing={marketing}
      title={`You already have access to ${productName}`}
      body="There is nothing to redeem — your account is already active."
      cta={
        <Link href={CHAT_PAGE} className={PRIMARY_CTA_CLASS}>
          Open {productName}
        </Link>
      }
    />
  );
}

export default async function InviteLanderPage({
  params,
  searchParams,
}: {
  params: Promise<{ code: string }>;
  searchParams: Promise<{ error?: string | string[] }>;
}): Promise<JSX.Element> {
  const { code } = await params;
  const { error } = await searchParams;
  const wrongEmail = Array.isArray(error)
    ? error.includes('wrong-email')
    : error === 'wrong-email';
  const currentHeaders = await headers();
  const [brand, autoActivateSignups, session, emailAuthEnabled] =
    await Promise.all([
      getBrandForCurrentRequest(),
      isAutoActivateSignupsEnabled(),
      resolveMarketingViewerSession(currentHeaders),
      isEmailPasswordAuthEnabledForAnonymous(),
    ]);
  const marketing = hasMarketingSurface(brand);
  const productName = brand.web.title || brand.displayName;
  const chromeFlags: InviteChromeFlags = {
    autoActivateSignups,
    pendingSession: session?.user.status === 'PENDING',
  };

  const activeSession = session?.user.status === 'ACTIVE';
  if (activeSession && session.user.isAnonymous === true) {
    return (
      <AlreadyActiveInviteCard
        {...chromeFlags}
        marketing={marketing}
        productName={productName}
      />
    );
  }

  const viewerEmail = activeSession ? session.user.email : '';
  const invite = await getInviteForLander(
    code,
    viewerEmail ? { email: viewerEmail } : undefined,
  );

  if (invite.state === 'invalid') {
    return <InvalidInviteCard {...chromeFlags} marketing={marketing} />;
  }

  if (session && session.user.status === 'INACTIVE') {
    return <InvalidInviteCard {...chromeFlags} marketing={marketing} />;
  }

  if (wrongEmail) {
    return (
      <WrongEmailInviteCard
        {...chromeFlags}
        currentEmail={session?.user.email}
        marketing={marketing}
      />
    );
  }

  if (activeSession && invite.organizationExternalId === null) {
    return (
      <AlreadyActiveInviteCard
        {...chromeFlags}
        marketing={marketing}
        productName={productName}
      />
    );
  }

  const organizationName = invite.organizationName ?? 'this organization';

  if (
    activeSession &&
    invite.organizationExternalId !== null &&
    invite.viewerIsMember
  ) {
    return (
      <InviteCard
        {...chromeFlags}
        marketing={marketing}
        title={`You're already a member of ${organizationName}`}
        body="Open the organization to continue."
        cta={
          <Link
            href={`/organization/${encodeURIComponent(invite.organizationExternalId)}`}
            className={PRIMARY_CTA_CLASS}
            data-testid="invite-open-organization"
          >
            Open organization
          </Link>
        }
      />
    );
  }

  const acceptPath = `/invite/${encodeURIComponent(code)}/accept`;
  const emailSignupPath = `/login?mode=signup&${CALLBACK_URL_PARAM}=${encodeURIComponent(acceptPath)}`;
  const socialProviders = browserSocialProviders();
  const loginPath = `/login?${CALLBACK_URL_PARAM}=${encodeURIComponent(acceptPath)}`;
  const consentList = (
    <div className="pt-4 empty:hidden">
      <OrgEnforcedConsentList
        settings={invite.enforcedSettings}
        heading={
          invite.organizationName
            ? `By joining ${invite.organizationName}, you agree to these organization settings:`
            : 'By joining, you agree to these organization settings:'
        }
      />
    </div>
  );

  if (activeSession) {
    const roleLabel = invite.role ? ROLE_LABEL[invite.role] : null;
    const mobileBrowser = isMobileUserAgent(currentHeaders.get('user-agent'));
    return (
      <InviteCard
        {...chromeFlags}
        marketing={marketing}
        title={`${invite.inviterName} invited you to join ${organizationName}`}
        body={
          <>
            {roleLabel ? (
              <p>
                Role: {roleLabel}
                {invite.organizationTeamName
                  ? ` · Team: ${invite.organizationTeamName}`
                  : null}
              </p>
            ) : invite.organizationTeamName ? (
              <p>Team: {invite.organizationTeamName}</p>
            ) : null}
            {consentList}
          </>
        }
        cta={
          <div className="flex flex-wrap items-center justify-center gap-3">
            <Link
              href={acceptPath}
              className={buttonClassName({ variant: 'primary', size: 'lg' })}
              data-testid="invite-accept"
            >
              Accept invite
            </Link>
            {mobileBrowser ? null : (
              <InviteOpenInAppButton scheme={brand.internalName} />
            )}
            <Link
              href="/organization"
              className={buttonClassName({ variant: 'secondary', size: 'lg' })}
              data-testid="invite-review-settings"
            >
              Review in Settings
            </Link>
          </div>
        }
      />
    );
  }

  return (
    <InviteCard
      {...chromeFlags}
      marketing={marketing}
      title={`${invite.inviterName} invited you to ${productName}`}
      body={
        <>
          {invite.organizationName
            ? `Accept this invite to activate your account and join ${invite.organizationName}.`
            : 'Accept this invite to activate your account.'}
          {consentList}
        </>
      }
      cta={
        session ? (
          <Link
            href={acceptPath}
            className={PRIMARY_CTA_CLASS}
            data-testid="invite-accept"
          >
            Accept invite
          </Link>
        ) : (
          <div className="flex w-full flex-col gap-3">
            {socialProviders.map((provider) => (
              <SocialSignInButton
                key={provider}
                provider={provider}
                callbackURL={acceptPath}
              />
            ))}
            {socialProviders.length === 0 && !emailAuthEnabled ? (
              <Link
                href={loginPath}
                className={buttonClassName({
                  variant: 'secondary',
                  size: 'lg',
                  className: 'w-full',
                })}
                data-testid="invite-sign-in"
              >
                Log in to accept
              </Link>
            ) : null}
            {emailAuthEnabled ? (
              <Link
                href={emailSignupPath}
                className={buttonClassName({
                  variant: 'secondary',
                  size: 'lg',
                  className: 'w-full',
                })}
                data-testid="invite-continue-with-email"
              >
                <MailIcon />
                Continue with email
              </Link>
            ) : null}
          </div>
        )
      }
    />
  );
}
