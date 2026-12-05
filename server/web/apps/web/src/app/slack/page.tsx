import { Button } from '@canopy/ui-shared/primitives/Button';
import { CheckIcon } from '@canopy/ui-shared/icons/AppIcons';
import { Surface } from '@canopy/ui-shared/primitives/Surface';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import { Notice } from '@canopy/ui-shared/primitives/Notice';
import type { JSX } from 'react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { SiteHeader } from '@/components/site-header';
import { SiteFooter } from '@/components/site-footer';
import { GlyphBackdrop } from '@/components/glyph-field';
import { UnstoppableMarketingShell } from '@/components/unstoppable-marketing-shell';
import marketingStyles from '@/components/unstoppable-marketing-pages.module.css';
import { resolveMarketingChromeFlags } from '@/lib/marketing-chrome-flags';
import { hasMarketingSurface } from '@/lib/marketing-surface';
import styles from './slack-lander.module.css';
import { OfficialBrandMark } from '@/components/unstoppable-official-brand-mark';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { buildBrandMetadata } from '@/lib/metadata';
import { getRequestOrigin } from '@/lib/request-origin';
import {
  SLACK_CONNECT_PAGE_PATH,
  SLACK_INSTALL_PAGE_PATH,
  slackInstallStartUrl,
  type SlackInstallStatus,
} from '@/lib/slack/app-install';
import { readSlackInstallConfig } from '@/lib/slack/config';
// The copy module directly: the package index is a client module.
import { SLACK_MENTION } from '@canopy/ui-app/settings/slack/slack-link-copy';

export async function generateMetadata(): Promise<Metadata> {
  const [brand, origin] = await Promise.all([
    getBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  return buildBrandMetadata({
    brand,
    origin,
    title: 'Add to Slack',
    canonicalPath: SLACK_INSTALL_PAGE_PATH,
  });
}

type NoticeIntent = 'positive' | 'neutral' | 'attention';

/**
 * Each result's notice, above the steps. `attention`, not `destructive`: none
 * of these is an application error, and a destructive notice reports itself
 * as one. No dismiss: the page is server-rendered and the status lives in the
 * URL.
 */
function statusNotice(
  status: SlackInstallStatus,
  productName: string,
): { readonly intent: NoticeIntent; readonly text: string } {
  switch (status) {
    case 'installed':
      return {
        intent: 'positive',
        text: `${productName} is in your Slack workspace. Next, connect your Slack account.`,
      };
    case 'cancelled':
      return {
        intent: 'neutral',
        text: "The install didn't finish. Add to Slack again when you're ready.",
      };
    case 'failed':
      return {
        intent: 'attention',
        text: "We couldn't add the app to Slack. Try again.",
      };
    case 'expired':
      return {
        intent: 'attention',
        text: 'The install took too long. Try again.',
      };
    case 'forwarded':
      // Only the team's own workspace (CAN-7905) can reach this: production
      // forwards its events to staging and refuses to install it here.
      return {
        intent: 'attention',
        text: `This Slack workspace uses the staging ${productName} app. Add it from staging instead.`,
      };
  }
}

function readStatus(value: unknown): SlackInstallStatus | null {
  return value === 'installed' ||
    value === 'cancelled' ||
    value === 'failed' ||
    value === 'expired' ||
    value === 'forwarded'
    ? value
    : null;
}

/**
 * What the app does, one item per behavior, so a later behavior (replying in
 * the thread, CAN-7832) adds one line. Direct messages (CAN-8124) name the
 * paid-plan limit because Slack shows the agent view only on paid plans; the
 * DM itself works on any plan.
 */
const WHAT_IT_DOES: readonly string[] = [
  `Mention ${SLACK_MENTION} in a channel, and your agents on your own computer answer in the thread.`,
  `You can also message ${SLACK_MENTION} directly and get the answer in a thread under your message. Slack's agent view needs a paid Slack plan.`,
];

/**
 * Public "Add to Slack" lander. Add to Slack goes to the start route
 * (`/api/slack/install`), which signs `state`, sets the nonce cookie and
 * redirects to Slack; `/slack/callback` returns here with `?status=`. Each of
 * the five results (`installed`, `cancelled`, `failed`, `expired`,
 * `forwarded`) shows one shared `Notice` above the steps; an unknown value
 * shows none. 404s until `SLACK_APP_INSTALL_URL` and `SLACK_APP_CLIENT_SECRET`
 * are both set.
 *
 * Two numbered step cards (CAN-7606, CAN-7689): add the app to the workspace
 * (once per workspace, through an admin when Slack requires approval), then
 * each person connects their own Slack account (`/slack/connect`, which signs
 * in first when needed). Connect is always offered, for people whose
 * workspace already has the app; once the install succeeds, Add to Slack
 * shows a check and is disabled, and Connect leads. Every other result leaves
 * Add to Slack enabled for a retry.
 *
 * A brand with a marketing surface (Unstoppable Code) gets the public
 * marketing shell the blog and download use; any other brand keeps the
 * plain site header and glyph backdrop, as `/download` does. Both render the
 * same content block.
 */
export default async function SlackPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<JSX.Element> {
  const [params, brand, origin] = await Promise.all([
    searchParams,
    getBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  if (readSlackInstallConfig() === null) notFound();
  // The start route, on the callback's host; it signs `state` and sets the
  // nonce cookie before sending the visitor to Slack (CAN-7689).
  const installUrl = slackInstallStartUrl(origin, origin.origin);
  const productName = brand.web.title || brand.displayName;
  const status = readStatus(params.status);
  const installed = status === 'installed';
  const addButton = installed ? (
    <Button
      variant="secondary"
      size="lg"
      disabled
      data-testid="slack-lander-installed"
    >
      <CheckIcon size="md" className="shrink-0 fg-success" aria-hidden />
      Add to Slack
    </Button>
  ) : (
    <Button
      href={installUrl}
      // Neutral surface: the multicolor Slack mark loses its green on the accent fill.
      variant="secondary"
      size="lg"
      iconGap="roomy"
      target={undefined}
      // A plain anchor, never prefetched: following it starts an install.
      rel="nofollow"
    >
      <span className="flex size-5 [&>svg]:size-full">
        <OfficialBrandMark brand="slack" />
      </span>
      Add to Slack
    </Button>
  );

  const notice = status === null ? null : statusNotice(status, productName);

  const lander = (
    <div className={styles.content}>
      {notice === null ? null : (
        // `Notice` is the live region (`role="status"`) that announces it.
        <div
          className={styles.status}
          data-testid="slack-lander-status"
          data-status={status}
        >
          <Notice intent={notice.intent}>{notice.text}</Notice>
        </div>
      )}
      <ol className={styles.steps}>
        <Surface
          as="li"
          variant="base"
          corner="16"
          padding="default"
          gap="group"
          direction="row"
        >
          <Surface as="span" variant="guidance-step" aria-hidden>
            1
          </Surface>
          <div className={styles.stepBody}>
            <Heading level={2} variant="title">
              Add the app to your workspace
            </Heading>
            <p className={styles.stepText}>
              Someone in your workspace does this once. If your workspace needs
              approval, Slack asks an admin first. Once they approve, come back
              here and add it.
            </p>
            <div className={styles.stepAction}>{addButton}</div>
          </div>
        </Surface>
        <Surface
          as="li"
          variant="base"
          corner="16"
          padding="default"
          gap="group"
          direction="row"
        >
          <Surface as="span" variant="guidance-step" aria-hidden>
            2
          </Surface>
          <div className={styles.stepBody}>
            <Heading level={2} variant="title">
              Connect your Slack account
            </Heading>
            <p className={styles.stepText}>
              Then each person connects their own Slack account and picks their
              computer. Only your own mentions reach it.
            </p>
            <div className={styles.stepAction}>
              <Button
                href={SLACK_CONNECT_PAGE_PATH}
                variant={installed ? 'primary' : 'ghost'}
                size="lg"
                target={undefined}
                rel={undefined}
                data-testid="slack-lander-connect"
              >
                Connect your Slack account
              </Button>
            </div>
          </div>
        </Surface>
      </ol>
    </div>
  );
  const title = `Add ${productName} to Slack`;
  const lede = WHAT_IT_DOES.join(' ');

  if (hasMarketingSurface(brand)) {
    const chrome = await resolveMarketingChromeFlags();
    return (
      <UnstoppableMarketingShell
        autoActivateSignups={chrome.autoActivateSignups}
        pendingSession={chrome.pendingSession}
        signedIn={chrome.signedIn}
      >
        <section
          className={`${styles.page} ${marketingStyles.publicContent}`}
          data-testid="slack-lander"
        >
          <Heading level={1} variant="display">
            {title}
          </Heading>
          <p className={styles.lede}>{lede}</p>
          {lander}
        </section>
      </UnstoppableMarketingShell>
    );
  }

  return (
    <Surface variant="page">
      <SiteHeader brand={brand} />
      <main className="relative flex-1">
        <GlyphBackdrop glow />
        <section
          className="relative mx-auto flex w-full max-w-xl flex-col items-center gap-6 px-4 py-16 text-center sm:px-6"
          data-testid="slack-lander"
        >
          <Heading level={1} variant="display">
            {title}
          </Heading>
          <p className="fg-secondary">{lede}</p>
          {lander}
        </section>
      </main>
      <SiteFooter />
    </Surface>
  );
}
