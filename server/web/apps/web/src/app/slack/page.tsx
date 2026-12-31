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

const WHAT_IT_DOES: readonly string[] = [
  `Mention ${SLACK_MENTION} in a channel, and your agents on your own computer answer in the thread.`,
  `You can also message ${SLACK_MENTION} directly and get the answer in a thread under your message. Slack's agent view needs a paid Slack plan.`,
];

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
      variant="secondary"
      size="lg"
      iconGap="roomy"
      target={undefined}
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
