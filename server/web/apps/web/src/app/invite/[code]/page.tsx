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
import { isInviteLinksEnabledForAnonymous } from '@/lib/feature-flags/invites';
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
    // The code is a redeemable capability token, so the lander must never reach
    // a search index. Link unfurls are unaffected (unfurlers ignore robots).
    index: false,
    follow: false,
  });
}

/**
 * Chrome flags every card on this page must forward.
 *
 * REQUIRED, with no defaults, on purpose. This page renders the public
 * marketing chrome from every branch, and an optional `= true` once made a
 * dropped flag invisible on the already-active branch. Making them required
 * turns the next such omission into a compile error.
 */
interface InviteChromeFlags {
  /**
   * Whether sign-ups self-activate. With it off there is no trial to offer and
   * the chrome's primary CTA is "Request access", not "Try it free".
   */
  autoActivateSignups: boolean;
  /**
   * Viewer is signed in but still awaiting approval. Without it a PENDING
   * invitee is offered a trial they cannot take, while `app/(marketing)/page.tsx` gives that same viewer "Request status"
   * in the same session.
   */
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

/**
 * Single generic card for every invalid state — unknown code, expired,
 * revoked, already redeemed, INACTIVE viewer, or kill switch off. Identical
 * rendering for every reason so the page never leaks which one applied.
 */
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

/**
 * Shown after the accept route returns the `wrong-email` outcome (redirected
 * here with `?error=wrong-email`). The invite is bound to a specific, verified
 * email; we intentionally do not reveal which address so the bound recipient is
 * not leaked to whoever is holding the link.
 *
 * Invite matching now considers every verified email on the signed-in account
 * (primary plus all verified GitHub addresses), so this card is the rarer
 * remaining case: the account genuinely does not own the bound address. We show
 * the user their own current email so it is clear which account they are signed
 * in as, without revealing the invited address.
 */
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

/**
 * Shown to ACTIVE viewers when the invite has nothing organization-scoped to
 * offer them: a valid personal invite, or any invite opened in a guest session
 * (whose semantics are unchanged here).
 */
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
  // This page is public (the proxy exempts `/invite/<code>`), so the session is
  // nullable. Fetched exactly once, in the same `Promise.all` as the brand and
  // the other flags so the anonymous path pays no extra serial round trip.
  const currentHeaders = await headers();
  const [brand, autoActivateSignups, session, enabled, emailAuthEnabled] =
    await Promise.all([
      getBrandForCurrentRequest(),
      isAutoActivateSignupsEnabled(),
      resolveMarketingViewerSession(currentHeaders),
      isInviteLinksEnabledForAnonymous(),
      isEmailPasswordAuthEnabledForAnonymous(),
    ]);
  const marketing = hasMarketingSurface(brand);
  const productName = brand.web.title || brand.displayName;
  // Spread into every card below so a new branch cannot forward one flag and
  // forget the other.
  const chromeFlags: InviteChromeFlags = {
    autoActivateSignups,
    pendingSession: session?.user.status === 'PENDING',
  };

  if (!enabled) {
    return <InvalidInviteCard {...chromeFlags} marketing={marketing} />;
  }

  const activeSession = session?.user.status === 'ACTIVE';
  // Guest sessions keep their existing shortcut, before any viewer lookup, so
  // they can never reach the membership or Accept cards below.
  if (activeSession && session.user.isAnonymous === true) {
    return (
      <AlreadyActiveInviteCard
        {...chromeFlags}
        marketing={marketing}
        productName={productName}
      />
    );
  }

  // Viewer identity comes only from the trusted session, never the URL. It is
  // advisory: the accept route revalidates email, membership, and billing.
  const viewerEmail = activeSession ? session.user.email : '';
  const invite = await getInviteForLander(
    code,
    viewerEmail ? { email: viewerEmail } : undefined,
  );

  if (invite.state === 'invalid') {
    return <InvalidInviteCard {...chromeFlags} marketing={marketing} />;
  }

  if (session && session.user.status === 'INACTIVE') {
    // Never resurrect deactivated users — collapse into the generic card.
    return <InvalidInviteCard {...chromeFlags} marketing={marketing} />;
  }

  if (wrongEmail) {
    // The accept route already determined the redeemer's email does not match
    // (or is unverified for) this bound invite. The invite itself is still
    // valid for the right recipient, so explain the mismatch instead of the
    // generic invalid card or re-offering the accept button in a loop.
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
    // Membership does not prove THIS invite was redeemed, so the copy stays
    // invitation-independent.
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

  // Signed-in users can accept directly. Everyone else signs in with a social
  // provider straight from here; Better Auth carries this accept path through
  // the OAuth round trip and returns them to it, so there is no detour via
  // /login. Email sign-up needs the /login steps and returns through the
  // validated callback.
  const acceptPath = `/invite/${encodeURIComponent(code)}/accept`;
  const emailSignupPath = `/login?mode=signup&${CALLBACK_URL_PARAM}=${encodeURIComponent(acceptPath)}`;
  // Only configured providers get a button (CAN-7959). With none and email
  // off, /login is the way in: it may offer Single Sign-On, which this lander
  // deliberately doesn't.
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
    // ACTIVE non-member of the inviting organization. Their account is already
    // active, so none of the activation wording below applies. Only this card
    // offers the desktop app: its accept needs an ACTIVE account, so PENDING and
    // signed-out viewers keep the web flow. Phones have no desktop app.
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
          // One `lg` Button family with the shared Open in app button.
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
