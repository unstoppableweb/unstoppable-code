'use client';

import {
  useCallback,
  useEffect,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type { BrandWebMobileApps } from '@canopy/protocol/brand';
import {
  CodeBlock,
  CopyButton,
  Surface,
  TextLink,
  Button,
} from '@canopy/ui-shared/components';
import {
  ApplePlatformIcon,
  ArrowUpRightIcon,
  DownloadIcon,
  GitHubIcon,
  LaptopIcon,
  LinuxPlatformIcon,
  PhoneDynamicIslandFilledIcon,
  PhoneFilledIcon,
  TerminalIcon,
  WindowsPlatformIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { clientLoggerFor } from '@/lib/client-logger';
import { downloadStartedHref } from '@/lib/downloads/download-contract';
import { reportDownloadConversion } from '@/lib/download-conversion';
import { LinuxDownloadLinks } from './download-panel';
import { mobileStoreLinksFor } from '@/lib/mobile/store-links';
import {
  isMobileVisitorPlatform,
  type VisitorPlatform,
} from '@/lib/visitor-platform';
import {
  PLATFORM_DETAILS,
  PLATFORM_LABELS,
  PLATFORM_ORDER,
  formatSizeMb,
  type DownloadPlatformKey,
  type TerminalInstall,
} from '@/lib/download-platforms';
import styles from './unstoppable-download-page.module.css';
import marketingStyles from './unstoppable-marketing-pages.module.css';
import { LinuxAptSigning } from './linux-apt-signing';
import { fetchBackendUrl } from '@/lib/backend-api/base';

const logger = clientLoggerFor('unstoppable-download-page');

/*
 * Mirrors the `/api/download` contract the way `download-panel.tsx` does, so
 * this client component never imports server code.
 */
interface DesktopDownloadPlatform {
  url: string;
  filename: string;
  sizeBytes?: number;
  checksumsUrl?: string;
  cliArchiveUrl?: string;
  version?: string;
}

interface StableDownloadResponse {
  stream: 'stable';
  version: string;
  platforms: Partial<Record<DownloadPlatformKey, DesktopDownloadPlatform>>;
  /** Present only when the stable Arch Linux repository is published. */
  archLinuxX64?: { guidePath: string };
}

interface InternalDownloadResponse {
  stream: 'internal';
  releasesUrl: string;
}

export type DesktopDownloadResponse =
  | StableDownloadResponse
  | InternalDownloadResponse;

type ListStatus = 'loading' | 'ready' | 'error';

const STORE_LABELS = {
  'apple-app-store': {
    platform: 'iOS',
    action: 'App Store',
    linkName: 'Get the iOS app on the App Store',
  },
  'google-play': {
    platform: 'Android',
    action: 'Google Play',
    linkName: 'Get the Android app on Google Play',
  },
} as const;

/** App platform marks. */
function PlatformMark({
  platform,
}: {
  platform: DownloadPlatformKey | 'ios' | 'android';
}): JSX.Element {
  if (platform === 'windowsX64') return <WindowsPlatformIcon size={20} />;
  if (platform === 'linuxX64' || platform === 'linuxArm64')
    return <LinuxPlatformIcon size={20} />;
  if (platform === 'ios') return <PhoneDynamicIslandFilledIcon size={20} />;
  if (platform === 'android') return <PhoneFilledIcon size={20} />;
  return <ApplePlatformIcon size={20} />;
}

/** The visitor's own desktop build leads; the rest keep the catalog order. */
function desktopOrderFor(
  visitorPlatform: VisitorPlatform,
): readonly DownloadPlatformKey[] {
  if (visitorPlatform === 'linux') {
    return [
      'linuxX64',
      'linuxArm64',
      ...PLATFORM_ORDER.filter(
        (key) => key !== 'linuxX64' && key !== 'linuxArm64',
      ),
    ];
  }
  if (visitorPlatform !== 'windows') return PLATFORM_ORDER;
  return [
    'windowsX64',
    ...PLATFORM_ORDER.filter((key) => key !== 'windowsX64'),
  ];
}

function isLinuxKey(key: DownloadPlatformKey): boolean {
  return key === 'linuxX64' || key === 'linuxArm64';
}

function osOf(key: DownloadPlatformKey): 'mac' | 'windows' | 'linux' {
  if (key === 'windowsX64') return 'windows';
  return isLinuxKey(key) ? 'linux' : 'mac';
}

/** The visitor's order, cut into one row per operating system. */
function osRowsFor(
  visitorPlatform: VisitorPlatform,
): readonly (readonly DownloadPlatformKey[])[] {
  const rows: DownloadPlatformKey[][] = [];
  for (const key of desktopOrderFor(visitorPlatform)) {
    const last = rows.at(-1);
    if (last !== undefined && osOf(last[0]) === osOf(key)) last.push(key);
    else rows.push([key]);
  }
  return rows;
}

/** One row of cells: stacked on phones, side by side from `md` up. */
const CELL_ROW_CLASS =
  'flex flex-col divide-y divide-line-base md:flex-row md:divide-x md:divide-y-0';
const CELL_CLASS = 'flex min-w-0 flex-1 items-start gap-4 p-5';

/** A page section: an h2 with an icon, a description and an optional action. */
function DownloadSection({
  icon,
  title,
  description,
  action,
  testId,
  children,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  action?: ReactNode;
  testId: string;
  children: ReactNode;
}): JSX.Element {
  return (
    <section className="flex w-full flex-col gap-6" data-testid={testId}>
      <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between md:gap-6">
        <div className="flex max-w-xl flex-col gap-2">
          <h2 className="flex items-center gap-3 text-2xl font-medium fg-primary">
            <span className="fg-secondary">{icon}</span>
            {title}
          </h2>
          <p className="text-m text-pretty fg-secondary">{description}</p>
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

function DesktopCells({
  productName,
  info,
  status,
  visitorPlatform,
}: {
  productName: string;
  info: DesktopDownloadResponse | null;
  status: ListStatus;
  visitorPlatform: VisitorPlatform;
}): JSX.Element {
  if (info?.stream === 'internal') {
    return (
      <div className={CELL_CLASS} data-testid="download-row-internal">
        <span className="mt-0.5 fg-primary">
          <PlatformMark platform="macArm64" />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <p className="text-m font-medium fg-primary">{productName}</p>
          <p className="text-s fg-secondary">
            Internal builds ship as GitHub prereleases for Mac and Windows.
          </p>
        </div>
        <TextLink
          data-dd-action-name="Download internal build"
          href={info.releasesUrl}
          rel="noopener noreferrer"
          target="_blank"
        >
          Open releases
        </TextLink>
      </div>
    );
  }
  const platforms = info?.stream === 'stable' ? info.platforms : {};
  const version = info?.stream === 'stable' ? info.version : null;
  const renderCell = (key: DownloadPlatformKey): JSX.Element | null => {
    const build = platforms[key];
    // Linux is discoverable only when a ready feed carries its installer.
    // Keep the existing Mac/Windows loading and missing-build states.
    if (isLinuxKey(key) && (status !== 'ready' || build === undefined)) {
      return null;
    }
    const label = PLATFORM_LABELS[key];
    const meta = [
      PLATFORM_DETAILS[key] ?? null,
      // A build from another release than the rest names its version.
      build?.version !== undefined && build.version !== version
        ? `Version ${build.version}`
        : null,
      formatSizeMb(build?.sizeBytes),
    ]
      .filter((part) => part !== null)
      .join(' · ');
    return (
      <div className={CELL_CLASS} data-testid={`download-row-${key}`} key={key}>
        <span className="mt-0.5 fg-primary">
          <PlatformMark platform={key} />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <p className="text-m font-medium fg-primary">{label}</p>
          {status === 'loading' ? (
            // Holds the meta line's height while the feed loads so the
            // cell does not shift when the size arrives.
            <span aria-hidden="true" className={styles.rowMetaSkeleton} />
          ) : (
            meta !== '' && <p className="text-s fg-secondary">{meta}</p>
          )}
          {build !== undefined && (
            <LinuxDownloadLinks platformKey={key} platform={build} />
          )}
        </div>
        {build !== undefined ? (
          <Button
            aria-label={`Download for ${label}`}
            data-dd-action-name={`Download for ${label}`}
            href={downloadStartedHref(key, 'download-page')}
            iconOnly
            onClick={reportDownloadConversion}
            variant="ghost"
          >
            <DownloadIcon size={18} />
          </Button>
        ) : status === 'loading' ? (
          <Button
            aria-label={`Download for ${label}`}
            disabled
            disabledAppearance="dimmed"
            href={downloadStartedHref(key, 'download-page')}
            iconOnly
            variant="ghost"
          >
            <DownloadIcon size={18} />
          </Button>
        ) : (
          <span aria-disabled="true" className="text-s fg-quaternary">
            {status === 'error' ? 'Unavailable' : 'Coming soon'}
          </span>
        )}
      </div>
    );
  };
  return (
    <div className="divide-y divide-line-base">
      {osRowsFor(visitorPlatform).map((keys) => {
        const cells = keys.map(renderCell).filter((cell) => cell !== null);
        if (cells.length === 0) return null;
        return (
          <div className={CELL_ROW_CLASS} key={keys[0]}>
            {cells}
          </div>
        );
      })}
    </div>
  );
}

/** A terminal install: the command, a copy button and its guide. */
function CommandCard({
  icon,
  title,
  meta,
  install,
  guideLabel,
  guideActionName,
}: {
  icon: ReactNode;
  title: string;
  meta: string;
  install: TerminalInstall;
  guideLabel: string;
  /** Datadog action name for the guide link. */
  guideActionName?: string;
}): JSX.Element {
  return (
    <Surface
      data-testid={`command-card-${title.toLowerCase()}`}
      gap="item"
      padding="roomy"
      variant="outline"
    >
      <div className="flex items-center gap-3">
        <span className="fg-primary">{icon}</span>
        <div className="flex min-w-0 flex-col">
          <p className="text-m font-medium fg-primary">{title}</p>
          <p className="text-s fg-secondary">{meta}</p>
        </div>
      </div>
      <Surface variant="inset">
        <div className="flex items-center gap-3 py-1 pr-1 pl-3">
          <CodeBlock
            className="min-w-0 flex-1"
            overflow="horizontal"
            replay="inherit"
            size="s"
            tone="primary"
            variant="bare"
            wrap="none"
          >
            {install.command}
          </CodeBlock>
          <CopyButton
            ariaLabel={`Copy the ${title} command`}
            label="Copy"
            value={install.command}
          />
        </div>
      </Surface>
      <TextLink
        className="self-start"
        data-dd-action-name={guideActionName}
        href={install.guidePath}
      >
        <span className="text-s">{guideLabel}</span>
      </TextLink>
    </Surface>
  );
}

function TerminalSection({
  homebrewInstall,
  ubuntuInstall,
  archLinuxGuidePath,
  visitorPlatform,
}: {
  homebrewInstall: TerminalInstall | null;
  ubuntuInstall: TerminalInstall | null;
  archLinuxGuidePath: string | null;
  visitorPlatform: VisitorPlatform;
}): JSX.Element | null {
  const homebrew =
    homebrewInstall === null ? null : (
      <CommandCard
        guideActionName="Open the Homebrew install guide"
        guideLabel="Homebrew install guide"
        icon={<ApplePlatformIcon size={20} />}
        install={homebrewInstall}
        key="homebrew"
        meta="macOS · Apple Silicon and Intel"
        title="Homebrew"
      />
    );
  const ubuntu =
    ubuntuInstall === null ? null : (
      <CommandCard
        guideActionName="Open the Ubuntu one-command install guide"
        guideLabel="Ubuntu install guide"
        icon={<LinuxPlatformIcon size={20} />}
        install={ubuntuInstall}
        key="ubuntu"
        meta="Ubuntu 24.04 LTS or newer · x64 and arm64"
        title="Ubuntu"
      />
    );
  if (homebrew === null && ubuntu === null && archLinuxGuidePath === null) {
    return null;
  }
  return (
    <DownloadSection
      description="Install with one command."
      icon={<TerminalIcon size={24} />}
      testId="download-section-terminal"
      title="Install from the terminal"
    >
      <div className="flex flex-col gap-4">
        {visitorPlatform === 'linux' ? [ubuntu, homebrew] : [homebrew, ubuntu]}
      </div>
      {archLinuxGuidePath !== null && (
        <p className="text-s fg-secondary">
          On Arch Linux, install from the signed pacman repository.{' '}
          <TextLink
            data-dd-action-name="Open the Arch Linux install guide"
            href={archLinuxGuidePath}
          >
            Arch Linux install guide
          </TextLink>
        </p>
      )}
    </DownloadSection>
  );
}

function MobileSection({
  mobileApps,
  visitorPlatform,
}: {
  mobileApps: BrandWebMobileApps | null;
  visitorPlatform: VisitorPlatform;
}): JSX.Element | null {
  const links = mobileStoreLinksFor(mobileApps);
  if (links.length === 0) return null;
  // An Android visitor sees Google Play first; everyone else the App Store.
  const ordered =
    visitorPlatform === 'android'
      ? [...links].sort((a, b) =>
          a.store === b.store ? 0 : a.store === 'google-play' ? -1 : 1,
        )
      : links;
  return (
    <DownloadSection
      description="Pair the mobile app with your computer to follow and steer your agents from anywhere."
      icon={<PhoneFilledIcon size={24} />}
      testId="download-section-mobile"
      title="Mobile"
    >
      <Surface variant="outline">
        <div className={CELL_ROW_CLASS}>
          {ordered.map((link) => {
            const { platform, action, linkName } = STORE_LABELS[link.store];
            return (
              <div
                className={CELL_CLASS}
                data-testid={`download-row-${platform.toLowerCase()}`}
                key={link.store}
              >
                <span className="mt-0.5 fg-primary">
                  <PlatformMark
                    platform={platform === 'iOS' ? 'ios' : 'android'}
                  />
                </span>
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <p className="text-m font-medium fg-primary">{platform}</p>
                  <p className="text-s fg-secondary">{action}</p>
                </div>
                <Button
                  aria-label={linkName}
                  data-dd-action-name={`Download for ${platform}`}
                  href={link.url}
                  iconOnly
                  rel="noopener noreferrer"
                  target="_blank"
                  variant="ghost"
                >
                  <ArrowUpRightIcon size={18} />
                </Button>
              </div>
            );
          })}
        </div>
      </Surface>
    </DownloadSection>
  );
}

/**
 * The `/download` page for brands with the marketing surface, in three
 * sections: Desktop, Install from the terminal, and Mobile. Desktop cells come
 * from the server-resolved release (`initialDownloads`), so working anchors
 * are in the initial HTML; the client falls back to `/api/download` only when
 * the server had no result. Mobile cells come from the brand's store listings.
 * The visitor's own platform leads: phones put Mobile first, and the
 * visitor's desktop row and terminal command come first in their sections.
 */
export function UnstoppableDownloadPage({
  productName,
  mobileApps,
  visitorPlatform = 'mac',
  initialDownloads,
  homebrewInstall = null,
  ubuntuInstall = null,
  releasesUrl = null,
}: {
  productName: string;
  mobileApps: BrandWebMobileApps | null;
  /** The Homebrew command and guide, or `null` when the guide is unpublished. */
  homebrewInstall?: TerminalInstall | null;
  /** The Ubuntu one-command install and guide, or `null` when unpublished. */
  ubuntuInstall?: TerminalInstall | null;
  /** The brand's public releases page, or `null` when it declares no repository. */
  releasesUrl?: string | null;
  /**
   * Server-resolved release. `null` means the server lookup failed: rows show
   * as unavailable and the client retries once. Omitted means the caller did
   * not resolve one, so the client fetches it.
   */
  initialDownloads?: DesktopDownloadResponse | null;
  /**
   * Resolved server-side from the `user-agent` header so the order is right
   * on first paint and never keys off viewport width.
   */
  visitorPlatform?: VisitorPlatform;
}): JSX.Element {
  const hasServerResult =
    initialDownloads !== undefined && initialDownloads !== null;
  const [status, setStatus] = useState<ListStatus>(
    hasServerResult ? 'ready' : initialDownloads === null ? 'error' : 'loading',
  );
  const [info, setInfo] = useState<DesktopDownloadResponse | null>(
    initialDownloads ?? null,
  );

  // Status is not reset to `loading` here: after a server failure the rows
  // keep their unavailable state while the retry runs and if it fails.
  const refresh = useCallback(async (): Promise<void> => {
    try {
      // `credentials: 'omit'` overrides the `fetchBackendUrl` default on
      // purpose: `/download` is anonymous release metadata, and keeping the
      // session cookie off it preserves the public, cacheable shape the
      // endpoint was given.
      const response = await fetchBackendUrl('/download', {
        method: 'GET',
        headers: { Accept: 'application/json' },
        credentials: 'omit',
      });
      if (!response.ok) {
        throw new Error(`Unexpected status ${response.status}`);
      }
      const data: DesktopDownloadResponse = await response.json();
      setInfo(data);
      setStatus('ready');
    } catch (error) {
      logger.error('Failed to load desktop downloads', { error });
      setStatus('error');
    }
  }, []);

  useEffect(() => {
    if (hasServerResult) return undefined;
    const timeoutId = setTimeout(() => {
      void refresh();
    }, 0);
    return (): void => {
      clearTimeout(timeoutId);
    };
  }, [hasServerResult, refresh]);

  // Name only the stores the brand declares, in a fixed iOS-first order, so
  // the lede never promises a listing the rows below cannot offer. The
  // non-breaking space keeps "and Android" together at a wrap.
  const declaredStores = mobileStoreLinksFor(mobileApps).map(
    (link) => STORE_LABELS[link.store].platform,
  );
  const mobilePhrase = (['iOS', 'Android'] as const)
    .filter((platform) => declaredStores.includes(platform))
    .join(' and\u00a0');
  const stable = info?.stream === 'stable' ? info : null;
  const hasLinux =
    status === 'ready' &&
    stable !== null &&
    (stable.platforms.linuxX64 !== undefined ||
      stable.platforms.linuxArm64 !== undefined ||
      stable.archLinuxX64 !== undefined);
  const desktopPhrase = hasLinux
    ? 'Mac, Windows, and Linux'
    : 'Mac and Windows';
  // Internal builds are prereleases; while the stable feed loads or after
  // it fails there is no version to name.
  const releaseName =
    info?.stream === 'internal'
      ? 'the latest internal build'
      : stable === null
        ? 'the latest stable build'
        : `version ${stable.version}`;
  const desktop = (
    <DownloadSection
      action={
        releasesUrl === null ? null : (
          <Button
            className="w-full md:w-auto"
            data-dd-action-name="Open all releases"
            href={releasesUrl}
            leadingIcon
            rel="noopener noreferrer"
            target="_blank"
            variant="secondary"
          >
            <GitHubIcon size={16} />
            All releases
          </Button>
        )
      }
      description={`Download ${releaseName} for your computer${
        releasesUrl === null ? '.' : ', or browse every release on GitHub.'
      }`}
      icon={<LaptopIcon size={24} />}
      key="desktop"
      testId="download-section-desktop"
      title="Desktop"
    >
      <Surface variant="outline">
        <DesktopCells
          info={info}
          productName={productName}
          status={status}
          visitorPlatform={visitorPlatform}
        />
      </Surface>
      {/* One key signs the APT and Arch repositories. */}
      {hasLinux && <LinuxAptSigning />}
    </DownloadSection>
  );
  // The internal stream has no terminal installs. The commands and guides
  // do not depend on the release feed, so a failed feed hides only Arch,
  // which the feed reports.
  const terminal =
    info?.stream === 'internal' ? null : (
      <TerminalSection
        archLinuxGuidePath={stable?.archLinuxX64?.guidePath ?? null}
        homebrewInstall={homebrewInstall}
        key="terminal"
        ubuntuInstall={ubuntuInstall}
        visitorPlatform={visitorPlatform}
      />
    );
  const mobile = (
    <MobileSection
      key="mobile"
      mobileApps={mobileApps}
      visitorPlatform={visitorPlatform}
    />
  );

  return (
    <section
      className={`${styles.page} ${marketingStyles.publicContent}`}
      data-testid="unstoppable-download-page"
    >
      <h1 className={styles.heading}>{`Download ${productName}`}</h1>
      <p className={styles.lede}>
        {mobilePhrase !== ''
          ? `${productName} runs on ${desktopPhrase}, with a mobile app for ${mobilePhrase} so you can steer your agents from anywhere.`
          : `${productName} runs on ${desktopPhrase}.`}
      </p>
      {status === 'error' && (
        <p className={styles.notice} role="status">
          Desktop downloads could not be loaded right now. Refresh to try again.
        </p>
      )}
      <div className={`${styles.list} flex flex-col gap-14 lg:gap-20`}>
        {isMobileVisitorPlatform(visitorPlatform)
          ? [mobile, desktop, terminal]
          : [desktop, terminal, mobile]}
      </div>
    </section>
  );
}
