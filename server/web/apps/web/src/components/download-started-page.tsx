import type { JSX } from 'react';
import {
  ForwardIcon,
  DiscordSocialIcon,
  LinkedInSocialIcon,
  RedditSocialIcon,
  XSocialIcon,
  type AppIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import type {
  DownloadCommunityLink,
  DownloadCommunityPlatform,
} from '@/lib/download-community-links';
import type { DownloadPlatformKey } from '@/lib/download-platforms';
import { LinuxAptSigning } from './linux-apt-signing';
import styles from './download-started-page.module.css';

const COMMUNITY_ICONS: Record<DownloadCommunityPlatform, AppIcon> = {
  x: XSocialIcon,
  linkedin: LinkedInSocialIcon,
  reddit: RedditSocialIcon,
  discord: DiscordSocialIcon,
};

const COMMUNITY_ACTIONS: Record<DownloadCommunityPlatform, string> = {
  x: 'Follow on X',
  linkedin: 'Follow on LinkedIn',
  reddit: 'Join our subreddit',
  discord: 'Join our Discord',
};

const COMMUNITY_DESCRIPTIONS: Record<DownloadCommunityPlatform, string> = {
  x: 'Product updates, announcements, and tips.',
  linkedin: 'Company news and ideas from the team.',
  reddit: 'Share workflows, ask questions, and join the discussion.',
  discord: 'Chat with the community, get help, and share feedback.',
};

function CommunityCard({ link }: { link: DownloadCommunityLink }): JSX.Element {
  const Icon = COMMUNITY_ICONS[link.platform];
  const icon = (
    <span className={styles.icon}>
      <Icon size="2xl" />
    </span>
  );
  if (link.href === null) {
    // Unavailable destinations stay inert: no anchor, handler, or hover state.
    return (
      <div className={styles.card} data-testid="download-community-card">
        {icon}
        <div className={styles.cardText}>
          <p className={styles.cardName}>{link.label}</p>
          <p className={styles.cardNote}>Coming soon</p>
        </div>
      </div>
    );
  }
  return (
    <a
      className={`${styles.card} ${styles.cardLink} focus-ring`}
      data-dd-action-name={`Open ${link.label}`}
      data-testid="download-community-card"
      href={link.href}
      rel="noopener noreferrer"
      target="_blank"
    >
      {icon}
      <span className={styles.cardText}>
        <span className={styles.cardName}>{link.label}</span>
        <span className={styles.cardNote}>
          {COMMUNITY_DESCRIPTIONS[link.platform]}
        </span>
      </span>
      <span className={styles.cardAction}>
        {COMMUNITY_ACTIONS[link.platform]}
        <ForwardIcon size={14} />
        <span className="sr-only"> (opens in a new tab)</span>
      </span>
    </a>
  );
}

/**
 * Post-download confirmation (CAN-447). The route owns the automatic start;
 * the signing child loads public identity metadata. The copy never claims the
 * download finished.
 * Intentional exception to DESIGN.md "Reject these defaults" for this page:
 * see `download-started-page.module.css`.
 */
export function DownloadStartedPage({
  communityLinks,
  platform,
  ubuntuGuideHref,
}: {
  platform: DownloadPlatformKey;
  communityLinks: readonly DownloadCommunityLink[];
  /** Same-origin support article, or null on brands without support pages. */
  ubuntuGuideHref: string | null;
}): JSX.Element {
  const showCommunity = communityLinks.some((link) => link.href !== null);
  return (
    <section className={styles.root}>
      <h1 className={styles.heading}>Your download should start soon.</h1>
      <p className={styles.lede}>
        Click{' '}
        {/* Full-document navigation back to the picker, never a client route. */}
        <a className={`${styles.recovery} focus-ring`} href="/download">
          here
          <span className="sr-only"> to return to the download page</span>
        </a>{' '}
        if your download hasn&apos;t started yet.
      </p>
      {(platform === 'linuxX64' || platform === 'linuxArm64') && (
        <>
          {ubuntuGuideHref !== null && (
            <p className={styles.lede}>
              <a
                className={`${styles.recovery} focus-ring`}
                href={ubuntuGuideHref}
              >
                Ubuntu installation and troubleshooting
              </a>
            </p>
          )}
          <LinuxAptSigning />
        </>
      )}
      {showCommunity && (
        <section
          className={styles.community}
          aria-labelledby="download-community-heading"
        >
          <h2 className="sr-only" id="download-community-heading">
            Join the community
          </h2>
          <ul
            className={styles.grid}
            aria-labelledby="download-community-heading"
          >
            {communityLinks.map((link) => (
              <li key={link.platform}>
                <CommunityCard link={link} />
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}
