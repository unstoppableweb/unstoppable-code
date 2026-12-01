import { Stack } from '@canopy/ui-shared/primitives/Stack';
import { cache, type JSX, type ReactNode } from 'react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { headers } from 'next/headers';
import {
  sharedContainerLinkPath,
  type SharedContainerLinkContents,
  type SharedContainerLinkLanding,
} from '@canopy/protocol/shared-containers';
import { PublicPageShell } from '@/components/profile/PublicPageShell';
import { ShareDetailShell } from '@/components/share/marketplace/share-detail-shell';
import { ShareEntityHeader } from '@/components/share/marketplace/share-entity-header';
import {
  SHARE_CTA_PRIMARY_CLASS,
  SHARE_NOTICE_CLASS,
} from '@/components/share/share-cta-styles';
import { SharedContainerLinkOpenCta } from '@/components/share/shared-container-link-open-cta';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { buildBrandMetadata } from '@/lib/metadata';
import { isMobileUserAgent } from '@/lib/mobile-user-agent';
import { getCanopyApiUserForWebSession } from '@/lib/plans/plan-web-session';
import { getRequestOrigin } from '@/lib/request-origin';
import { resolveLinkLanding } from '@/lib/shared-containers/link-service';
import { Heading } from '@canopy/ui-shared/primitives/Heading';

interface PageParams {
  params: Promise<{ token: string }>;
}

/**
 * One resolution per request, shared by `generateMetadata()` and the page.
 * The landing summary reads the latest revision's manifest from storage, so
 * resolving it twice would double that read.
 */
const loadLanding = cache(
  async (token: string): Promise<SharedContainerLinkLanding | null> => {
    const viewer = await getCanopyApiUserForWebSession(await headers());
    return resolveLinkLanding(token, viewer ?? undefined);
  },
);

export async function generateMetadata({
  params,
}: PageParams): Promise<Metadata> {
  const { token } = await params;
  const [landing, brand, origin] = await Promise.all([
    loadLanding(token),
    getBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  // Only an "anyone with the link" share may name itself in the title and
  // link previews. An organization-only link stays generic in every state,
  // even for a signed-in member, because an unfurl is shown to everyone in
  // the conversation it was pasted into. No `url`: the canonical and
  // OpenGraph URLs fall back to the origin, so the token never appears in
  // either.
  const title =
    landing?.state === 'ready' && landing.audience === 'ANYONE'
      ? landing.title
      : undefined;
  return {
    ...buildBrandMetadata({
      brand,
      origin,
      ...(title !== undefined ? { title } : {}),
      index: false,
      follow: false,
    }),
    // Belt-and-braces with the `Referrer-Policy` response header
    // (`src/lib/capability-url-headers.ts`): the URL is the capability.
    referrer: 'no-referrer',
  };
}

function countLabel(count: number, singular: string, plural: string): string {
  return `${String(count)} ${count === 1 ? singular : plural}`;
}

function ContentsSection({
  contents,
}: {
  contents: SharedContainerLinkContents;
}): JSX.Element {
  return (
    <div className="pt-8 empty:hidden">
      <Stack
        as="section"
        gap="item"
        aria-labelledby="shared-container-link-contents-title"
        data-testid="shared-container-link-contents"
      >
        <Heading
          level={2}
          variant="title"
          id="shared-container-link-contents-title"
        >
          What&apos;s inside
        </Heading>
        <ul className="flex flex-col gap-1 text-s fg-secondary">
          {contents.repositoryCount > 0 && (
            <li data-testid="shared-container-link-contents-repositories">
              {`${countLabel(contents.repositoryCount, 'repository', 'repositories')}${
                contents.repositoryNames.length > 0
                  ? `: ${contents.repositoryNames.join(', ')}`
                  : ''
              }`}
            </li>
          )}
          <li data-testid="shared-container-link-contents-chats">
            {countLabel(contents.chatCount, 'chat', 'chats')}
          </li>
          <li data-testid="shared-container-link-contents-files">
            {countLabel(contents.fileCount, 'file', 'files')}
          </li>
        </ul>
      </Stack>
    </div>
  );
}

/** A state with nothing to show about the share: heading, body, action. */
function StatusPanel({
  testId,
  title,
  body,
  action,
}: {
  testId: string;
  title: string;
  body?: string;
  action?: ReactNode;
}): JSX.Element {
  return (
    <section
      data-testid={testId}
      aria-labelledby={`${testId}-title`}
      className="mx-auto pt-8 w-full max-w-xl flex flex-col gap-6"
    >
      <Stack gap="inline">
        <Heading level={1} variant="page" id={`${testId}-title`}>
          {title}
        </Heading>

        {body && <p className="text-s fg-secondary">{body}</p>}
      </Stack>

      {action && <div className="">{action}</div>}
    </section>
  );
}

/**
 * Shared-container "anyone with the link" lander.
 *
 * The token in the URL is a bearer capability: opening it in the desktop app
 * turns it into a grant for the signed-in account. The page describes the
 * share and hands the token to the app; it never renders transcript content.
 * Organization-only links reveal nothing (name, owner, organization, or
 * contents) until the viewer is signed in as an active member.
 */
export default async function SharedContainerLinkPage({
  params,
}: PageParams): Promise<JSX.Element> {
  const { token } = await params;
  const landing = await loadLanding(token);

  let body: JSX.Element;
  if (landing === null) {
    body = (
      <StatusPanel
        testId="shared-container-link-unavailable"
        title="This link no longer works"
        body="Ask the person who shared it for a new one."
      />
    );
  } else if (landing.state === 'sign-in-required') {
    body = (
      <StatusPanel
        testId="shared-container-link-sign-in"
        title="Sign in to see what's shared"
        action={
          <Link
            href={`/login?callbackURL=${encodeURIComponent(sharedContainerLinkPath(token))}`}
            data-testid="shared-container-link-sign-in-button"
            className={SHARE_CTA_PRIMARY_CLASS}
          >
            Sign in
          </Link>
        }
      />
    );
  } else if (landing.state === 'not-eligible') {
    body = (
      <StatusPanel
        testId="shared-container-link-not-eligible"
        title="You don't have access to this link"
        body="Ask the person who shared it to invite you."
      />
    );
  } else {
    const [brand, requestHeaders] = await Promise.all([
      getBrandForCurrentRequest(),
      headers(),
    ]);
    body = (
      <ShareDetailShell title={landing.title}>
        <div data-testid="shared-container-link-ready">
          <ShareEntityHeader
            name={landing.title}
            meta={`Shared by ${landing.owner.name}`}
          />
          <ContentsSection contents={landing.contents} />
          <div className="flex flex-col gap-6 pt-6">
            <p
              role="note"
              className={SHARE_NOTICE_CLASS}
              data-testid="shared-container-link-read-only-notice"
            >
              Browse the chats, files and changes, or make your own copy to
              customize.
            </p>
            <SharedContainerLinkOpenCta
              token={token}
              scheme={brand.internalName}
              appName={brand.displayName}
              apiNamespace={brand.web.apiNamespace}
              // The mobile app has no share handler, so phones and tablets get
              // the "open this on your computer" guidance directly.
              desktop={!isMobileUserAgent(requestHeaders.get('user-agent'))}
            />
          </div>
        </div>
      </ShareDetailShell>
    );
  }

  return (
    <PublicPageShell>
      <div
        data-testid="shared-container-link-page"
        className="mx-auto w-full max-w-3xl px-4 py-8 sm:px-6 lg:px-8"
      >
        {body}
      </div>
    </PublicPageShell>
  );
}
