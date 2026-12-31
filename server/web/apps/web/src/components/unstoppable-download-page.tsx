'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import {
  ControlButton,
  CopyStatusRegion,
  Notice,
  useAnnouncedCopy,
} from '@canopy/ui-shared/components';
import {
  AndroidPlatformIcon,
  ApplePlatformIcon,
  ArrowUpRightIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  LinuxPlatformIcon,
  ScanLineIcon,
  WindowsPlatformIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  LandingCell,
  LandingGrid,
  LandingPage,
  landingTextClass,
  landingTitleClass,
} from '@/components/landing/landing-layout';
import { geistMono } from '@/components/landing/landing-fonts';
import { UnstoppableSolidMark } from '@/components/unstoppable-full-logo';
import { StyledQrCode } from '@canopy/ui-shared/components/StyledQrCode';
import { clientLoggerFor } from '@/lib/client-logger';
import { downloadIntentHref } from '@/lib/downloads/download-contract';
import { reportInPlaceDownloadConversion } from '@/lib/download-conversion';
import { supportArticlePath } from '@/lib/support/support-paths';
import {
  isMobileVisitorPlatform,
  type VisitorPlatform,
} from '@/lib/visitor-platform';
import {
  ARCH_LINUX_LABEL,
  type DownloadPlatformKey,
  type TerminalInstall,
} from '@/lib/download-platforms';
import type {
  DownloadStoreCode,
  StoreQrMatrix,
} from '@/lib/mobile/store-qr-codes';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import styles from './unstoppable-download-page.module.css';

const logger = clientLoggerFor('unstoppable-download-page');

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

type Os = 'mac' | 'windows' | 'linux';

const BUILD_NAMES: Record<DownloadPlatformKey, string> = {
  macArm64: 'Mac (Apple Silicon)',
  macIntel: 'Mac (Intel)',
  windowsX64: 'Windows (x64)',
  linuxX64: 'Linux (x64)',
  linuxArm64: 'Linux (arm64)',
};

const OS_NAME: Record<Os, string> = {
  mac: 'macOS',
  windows: 'Windows',
  linux: 'Linux',
};
const OS_ANCHOR: Record<Os, string> = {
  mac: 'macos',
  windows: 'windows',
  linux: 'linux',
};
const OS_BUILDS: Record<Os, readonly DownloadPlatformKey[]> = {
  mac: ['macArm64', 'macIntel'],
  windows: ['windowsX64'],
  linux: ['linuxX64', 'linuxArm64'],
};

const STORE_LABELS = {
  'apple-app-store': {
    platform: 'iOS',
    action: 'App Store',
    linkName: 'Get the iOS app on the App Store',
    qrName: 'the App Store',
  },
  'google-play': {
    platform: 'Android',
    action: 'Google Play',
    linkName: 'Get the Android app on Google Play',
    qrName: 'Google Play',
  },
} as const;

const INSTALL_GUIDE_PATH = supportArticlePath({
  category: 'getting-started',
  slug: 'install-the-app',
});

function OsMark({ os }: { os: Os }): JSX.Element {
  if (os === 'windows') return <WindowsPlatformIcon size="xl" aria-hidden />;
  if (os === 'linux') return <LinuxPlatformIcon size="xl" aria-hidden />;
  return <ApplePlatformIcon size="xl" aria-hidden />;
}

function StripeMark(): JSX.Element {
  const width = 10;
  const rise = width * Math.tan(Math.PI / 6);
  const upright = 8;
  return (
    <svg
      aria-hidden="true"
      className={styles.stripeMark}
      height={rise + upright}
      viewBox={`0 0 ${width} ${rise + upright}`}
      width={width}
    >
      <polygon
        points={`0,${rise} ${width},0 ${width},${upright} 0,${rise + upright}`}
      />
    </svg>
  );
}

function VersionEyebrow({
  version,
  releasesUrl,
}: {
  version: string | null;
  releasesUrl: string | null;
}): JSX.Element | null {
  if (version === null && releasesUrl === null) return null;
  return (
    <p className={styles.badge} data-testid="download-version-eyebrow">
      {version !== null && <span>{version}</span>}
      {version !== null && releasesUrl !== null && (
        <span aria-hidden="true" className={styles.badgeDivider} />
      )}
      {releasesUrl !== null && (
        <span className={styles.badgeLink}>
          <a
            data-dd-action-name="Open all releases"
            href={releasesUrl}
            rel="noopener noreferrer"
            target="_blank"
          >
            All versions
            <ArrowUpRightIcon aria-hidden size="xs" />
          </a>
        </span>
      )}
    </p>
  );
}

function Card({
  id,
  mark,
  title,
  titleLevel,
  own = false,
  subtitle,
  rows,
  foot,
  command = false,
  testId,
}: {
  id?: string;
  mark: ReactNode;
  title: string;
  titleLevel: 2 | 3;
  own?: boolean;
  subtitle?: ReactNode;
  rows: ReactNode;
  foot?: ReactNode;
  command?: boolean;
  testId: string;
}): JSX.Element {
  const Title = titleLevel === 2 ? 'h2' : 'h3';
  return (
    <article
      className={styles.card}
      data-command={command ? '' : undefined}
      data-own={own ? '' : undefined}
      data-testid={testId}
      id={id}
    >
      <div className={styles.cardHead}>
        <span className={styles.cardMark}>{mark}</span>
        <Title className={styles.cardTitle}>{title}</Title>
        {own && (
          <span className={styles.deviceBadge}>
            <StripeMark />
            Your device
          </span>
        )}
      </div>
      {subtitle !== undefined && (
        <p className={styles.cardSubtitle}>{subtitle}</p>
      )}
      <ul className={styles.rows}>{rows}</ul>
      {foot !== undefined && <div className={styles.cardFoot}>{foot}</div>}
    </article>
  );
}

function NoteLink({
  href,
  children,
  external = false,
  actionName,
}: {
  href: string;
  children: string;
  external?: boolean;
  actionName?: string;
}): JSX.Element {
  return (
    <span className={styles.noteLink}>
      <a
        data-dd-action-name={actionName}
        href={href}
        rel={external ? 'noopener noreferrer' : undefined}
        target={external ? '_blank' : undefined}
      >
        <span className={styles.underline}>{children}</span>
      </a>
    </span>
  );
}

function Row({
  label,
  href,
  kind,
  ariaLabel,
  external = false,
  onClick,
  actionName,
  testId,
}: {
  label: string;
  href: string;
  kind: 'download' | 'open';
  ariaLabel?: string;
  external?: boolean;
  onClick?: () => void;
  actionName?: string;
  testId?: string;
}): JSX.Element {
  return (
    <li className={styles.row} data-testid={testId}>
      <a
        aria-label={ariaLabel}
        data-dd-action-name={actionName}
        data-kind={kind}
        href={href}
        onClick={onClick}
        rel={external ? 'noopener noreferrer' : undefined}
        target={external ? '_blank' : undefined}
      >
        <span className={styles.rowLabel}>{label}</span>
        {kind === 'download' ? (
          <DownloadIcon aria-hidden size="md" />
        ) : (
          <ArrowUpRightIcon aria-hidden size="md" />
        )}
      </a>
    </li>
  );
}

function PendingRow({
  label,
  state,
  testId,
}: {
  label: string;
  state: ListStatus | 'missing';
  testId: string;
}): JSX.Element {
  return (
    <li className={styles.row} data-testid={testId}>
      <span
        aria-busy={state === 'loading' ? true : undefined}
        aria-disabled="true"
        className={styles.pending}
        data-kind="pending"
      >
        <span className={styles.rowLabel}>{label}</span>
        {state === 'loading' ? (
          <DownloadIcon aria-hidden size="md" />
        ) : (
          <span className={styles.rowState}>
            {state === 'error' ? 'Unavailable' : 'Coming soon'}
          </span>
        )}
      </span>
    </li>
  );
}

function DesktopCard({
  os,
  own,
  status,
  stable,
  releasesUrl,
}: {
  os: Os;
  own: boolean;
  status: ListStatus;
  stable: StableDownloadResponse | null;
  releasesUrl: string | null;
}): JSX.Element {
  const platforms = stable?.platforms ?? {};
  const rows = OS_BUILDS[os].flatMap((key) => {
    const name = BUILD_NAMES[key];
    const build = platforms[key];
    if (os === 'linux' && build === undefined) return [];
    if (build === undefined) {
      return [
        <PendingRow
          key={key}
          label={name}
          state={status === 'ready' ? 'missing' : status}
          testId={`download-row-${key}`}
        />,
      ];
    }
    return [
      <Row
        actionName={`Download for ${name}`}
        ariaLabel={`Download for ${name}`}
        href={downloadIntentHref(key, 'download-page')}
        key={key}
        kind="download"
        label={name}
        onClick={reportInPlaceDownloadConversion}
        testId={`download-row-${key}`}
      />,
    ];
  });
  if (os === 'linux' && stable?.archLinuxX64 !== undefined) {
    rows.push(
      <Row
        actionName="Open the Arch Linux install guide"
        ariaLabel="View the Arch Linux install guide"
        href={stable.archLinuxX64.guidePath}
        key="arch"
        kind="open"
        label={ARCH_LINUX_LABEL}
        testId="download-row-archLinuxX64"
      />,
    );
  }
  return (
    <Card
      foot={<DesktopNote os={os} releasesUrl={releasesUrl} />}
      id={OS_ANCHOR[os]}
      mark={<OsMark os={os} />}
      own={own}
      rows={rows}
      testId={`download-card-${OS_ANCHOR[os]}`}
      title={OS_NAME[os]}
      titleLevel={2}
    />
  );
}

function DesktopNote({
  os,
  releasesUrl,
}: {
  os: Os;
  releasesUrl: string | null;
}): JSX.Element {
  if (os === 'mac') {
    return (
      <p>
        Not sure which Mac you have? Open the Apple menu and choose About This
        Mac.
      </p>
    );
  }
  if (os === 'windows') {
    return (
      <p>
        If Git is missing, the app can install it for you with winget.{' '}
        <NoteLink href={INSTALL_GUIDE_PATH}>Install guide</NoteLink>
      </p>
    );
  }
  return <LinuxNote releasesUrl={releasesUrl} />;
}

function LinuxNote({
  releasesUrl,
}: {
  releasesUrl: string | null;
}): JSX.Element {
  return (
    <p>
      The x64 and arm64 builds need Ubuntu 24.04 or newer.
      {releasesUrl !== null && (
        <>
          {' '}
          <NoteLink
            actionName="Open the latest release"
            external
            href={`${releasesUrl}/latest`}
          >
            Checksums and command-line tool
          </NoteLink>
        </>
      )}
    </p>
  );
}

function RowIntro({
  title,
  body,
  id,
}: {
  title: string;
  body: string;
  id: string;
}): JSX.Element {
  return (
    <div className={styles.intro}>
      <h2 className={landingTextClass('text-l')} id={id}>
        {title}
      </h2>
      <p>{body}</p>
    </div>
  );
}

function QrRow({
  matrix,
  storeName,
}: {
  matrix: StoreQrMatrix;
  storeName: string;
}): JSX.Element {
  const rowRef = useRef<HTMLLIElement | null>(null);
  const followRef = useRef<HTMLDivElement | null>(null);
  const place = (x: number, y: number, glide: boolean): void => {
    const follow = followRef.current;
    if (!follow) return;
    if (glide) follow.setAttribute('data-tracking', '');
    else follow.removeAttribute('data-tracking');
    follow.style.setProperty('--qr-x', `${x}px`);
    follow.style.setProperty('--qr-y', `${y}px`);
  };
  const atPointer = (
    event: ReactPointerEvent<HTMLButtonElement>,
    glide: boolean,
  ): void => {
    const rect = rowRef.current?.getBoundingClientRect();
    if (!rect) return;
    const pop = followRef.current?.firstElementChild;
    const reach = (pop instanceof HTMLElement ? pop.offsetWidth / 2 : 0) + 8;
    const x = Math.min(
      Math.max(event.clientX, reach),
      Math.max(reach, document.documentElement.clientWidth - reach),
    );
    place(x - rect.left, event.clientY - rect.top, glide);
  };
  return (
    <li className={`${styles.row} ${styles.qrRow}`} ref={rowRef}>
      <ControlButton
        aria-label={`Scan a QR code to open ${storeName}`}
        onFocus={(event) => {
          const row = rowRef.current?.getBoundingClientRect();
          const glyph = event.currentTarget
            .querySelector('svg')
            ?.getBoundingClientRect();
          if (row && glyph) {
            place(
              glyph.left + glyph.width / 2 - row.left - 48,
              glyph.top - row.top,
              false,
            );
          }
        }}
        onPointerEnter={(event) => atPointer(event, false)}
        onPointerMove={(event) => atPointer(event, true)}
        presentation="marketing-download-qr"
      >
        <span className={styles.rowLabel}>Scan QR code</span>
        <ScanLineIcon aria-hidden size="md" />
      </ControlButton>
      <div className={styles.qrFollow} ref={followRef}>
        <div className={styles.qrPop} role="tooltip">
          <div className={styles.qrTile}>
            <div className={styles.qrImage}>
              <StyledQrCode
                center={<UnstoppableSolidMark />}
                label={`QR code for the app on ${storeName}`}
                matrix={matrix}
              />
            </div>
          </div>
        </div>
      </div>
    </li>
  );
}

const SLOT_LINES: readonly (readonly [number, number])[] = [
  [1, 5],
  [5, 9],
  [9, 13],
];

function CardRow({
  id,
  labelledBy,
  testId,
  slots,
}: {
  id?: string;
  labelledBy?: string;
  testId: string;
  slots: readonly { key: string; own?: boolean; content: ReactNode }[];
}): JSX.Element {
  return (
    <section
      aria-labelledby={labelledBy}
      className={styles.cardRow}
      data-testid={testId}
      id={id}
    >
      <LandingGrid className={styles.cards} columns={3}>
        {slots.map((slot, index) => (
          <LandingCell
            className={
              slot.own ? `${styles.slot} ${styles.slotOwn}` : styles.slot
            }
            col={SLOT_LINES[index] ?? [1, 13]}
            key={slot.key}
          >
            {slot.content}
          </LandingCell>
        ))}
      </LandingGrid>
    </section>
  );
}

function DesktopSection({
  info,
  status,
  productName,
  visitorOs,
  releasesUrl,
}: {
  info: DesktopDownloadResponse | null;
  status: ListStatus;
  productName: string;
  visitorOs: Os | null;
  releasesUrl: string | null;
}): JSX.Element {
  if (info?.stream === 'internal') {
    return (
      <CardRow
        slots={[
          {
            key: 'internal',
            content: (
              <Card
                foot={
                  <p>
                    Internal builds ship as GitHub prereleases for Mac and
                    Windows.
                  </p>
                }
                mark={<OsMark os="mac" />}
                rows={
                  <Row
                    actionName="Download internal build"
                    external
                    href={info.releasesUrl}
                    kind="open"
                    label="Open releases"
                    testId="download-row-internal"
                  />
                }
                testId="download-card-internal"
                title={productName}
                titleLevel={2}
              />
            ),
          },
        ]}
        testId="download-section-desktop"
      />
    );
  }
  const stable = info?.stream === 'stable' ? info : null;
  const hasLinux =
    status === 'ready' &&
    stable !== null &&
    (stable.platforms.linuxX64 !== undefined ||
      stable.platforms.linuxArm64 !== undefined ||
      stable.archLinuxX64 !== undefined);
  const systems: Os[] = hasLinux
    ? ['mac', 'windows', 'linux']
    : ['mac', 'windows'];
  return (
    <CardRow
      slots={systems.map((os) => ({
        key: os,
        own: os === visitorOs,
        content: (
          <DesktopCard
            os={os}
            own={os === visitorOs}
            releasesUrl={releasesUrl}
            stable={stable}
            status={status}
          />
        ),
      }))}
      testId="download-section-desktop"
    />
  );
}

function MobileSection({
  storeCodes,
  visitorPlatform,
}: {
  storeCodes: readonly DownloadStoreCode[];
  visitorPlatform: VisitorPlatform;
}): JSX.Element | null {
  if (storeCodes.length === 0) return null;
  return (
    <CardRow
      id="mobile"
      labelledBy="download-mobile-title"
      slots={[
        {
          key: 'intro',
          content: (
            <RowIntro
              body="Pair the app with your computer and keep agents moving on the go."
              id="download-mobile-title"
              title="On your phone"
            />
          ),
        },
        ...storeCodes.map((code) => {
          const labels = STORE_LABELS[code.store];
          const own =
            (visitorPlatform === 'ios' && code.store === 'apple-app-store') ||
            (visitorPlatform === 'android' && code.store === 'google-play');
          return {
            key: code.store,
            own,
            content: (
              <Card
                mark={
                  code.store === 'apple-app-store' ? (
                    <ApplePlatformIcon aria-hidden size="xl" />
                  ) : (
                    <AndroidPlatformIcon aria-hidden size="xl" />
                  )
                }
                own={own}
                rows={
                  <>
                    <Row
                      actionName={`Download for ${labels.platform}`}
                      ariaLabel={labels.linkName}
                      external
                      href={code.url}
                      kind="open"
                      label={labels.action}
                      testId={`download-row-${labels.platform.toLowerCase()}`}
                    />
                    {code.qr !== null && (
                      <QrRow matrix={code.qr} storeName={labels.qrName} />
                    )}
                  </>
                }
                testId={`download-card-${labels.platform.toLowerCase()}`}
                title={labels.platform}
                titleLevel={3}
              />
            ),
          };
        }),
      ]}
      testId="download-section-mobile"
    />
  );
}

function CommandText({ command }: { command: string }): JSX.Element {
  return (
    <>
      {command.split(' ').map((word, wordIndex) => (
        <span key={wordIndex}>
          {wordIndex > 0 ? ' ' : null}
          {word.split(/(?<=[^/]\/)(?!\/)/).map((part, partIndex) => (
            <span key={partIndex}>
              {partIndex > 0 ? <wbr /> : null}
              <span className={styles.noWrap}>{part}</span>
            </span>
          ))}
        </span>
      ))}
    </>
  );
}

function CommandField({
  command,
  label,
}: {
  command: string;
  label: string;
}): JSX.Element {
  const { copied, announcement, copy } = useAnnouncedCopy({
    failureAnnouncement: "Couldn't copy to the clipboard",
  });
  return (
    <div className={styles.commandItem}>
      <ControlButton
        aria-label={label}
        data-copied={copied ? '' : undefined}
        onClick={() => void copy(command)}
        presentation="marketing-download-command"
      >
        <span aria-hidden="true" className={styles.commandPrompt}>
          $
        </span>
        <code className={styles.commandText}>
          <CommandText command={command} />
        </code>
        <span aria-hidden="true" className={styles.commandGlyph}>
          <span className={`${styles.glyph} ${styles.glyphCopy}`}>
            <CopyIcon size="md" />
          </span>
          <span className={`${styles.glyph} ${styles.glyphCheck}`}>
            <CheckIcon size="md" />
          </span>
        </span>
      </ControlButton>
      <CopyStatusRegion announcement={announcement} />
    </div>
  );
}

function CommandCard({
  title,
  os,
  meta,
  install,
  guideActionName,
}: {
  title: string;
  os: Os;
  meta: string;
  install: TerminalInstall;
  guideActionName: string;
}): JSX.Element {
  return (
    <Card
      command
      mark={<OsMark os={os} />}
      rows={
        <li className={styles.commandRow}>
          <CommandField
            command={install.command}
            label={`Copy the ${title} command`}
          />
        </li>
      }
      subtitle={
        <>
          <span className={styles.subtitleLine}>{meta}</span>
          <NoteLink actionName={guideActionName} href={install.guidePath}>
            View guide
          </NoteLink>
        </>
      }
      testId={`command-card-${title.toLowerCase()}`}
      title={title}
      titleLevel={3}
    />
  );
}

function TerminalSection({
  homebrewInstall,
  ubuntuInstall,
  visitorPlatform,
}: {
  homebrewInstall: TerminalInstall | null;
  ubuntuInstall: TerminalInstall | null;
  visitorPlatform: VisitorPlatform;
}): JSX.Element | null {
  const cards = [
    homebrewInstall === null
      ? null
      : {
          key: 'homebrew',
          content: (
            <CommandCard
              guideActionName="Open the Homebrew install guide"
              install={homebrewInstall}
              meta="macOS · Apple Silicon and Intel"
              os="mac"
              title="Homebrew"
            />
          ),
        },
    ubuntuInstall === null
      ? null
      : {
          key: 'ubuntu',
          content: (
            <CommandCard
              guideActionName="Open the Ubuntu one-command install guide"
              install={ubuntuInstall}
              meta="Ubuntu 24.04 or newer · x64 and arm64"
              os="linux"
              title="Ubuntu"
            />
          ),
        },
  ].filter((card) => card !== null);
  if (cards.length === 0) return null;
  const ordered = visitorPlatform === 'linux' ? [...cards].reverse() : cards;
  return (
    <CardRow
      id="terminal"
      labelledBy="download-terminal-title"
      slots={[
        {
          key: 'intro',
          content: (
            <RowIntro
              body="Install with one command. Updates come with the app."
              id="download-terminal-title"
              title="Install from the terminal"
            />
          ),
        },
        ...ordered,
      ]}
      testId="download-section-terminal"
    />
  );
}

export function UnstoppableDownloadPage({
  productName,
  storeCodes = [],
  visitorPlatform = 'mac',
  initialDownloads,
  homebrewInstall = null,
  ubuntuInstall = null,
  releasesUrl = null,
}: {
  productName: string;
  storeCodes?: readonly DownloadStoreCode[];
  homebrewInstall?: TerminalInstall | null;
  ubuntuInstall?: TerminalInstall | null;
  releasesUrl?: string | null;
  initialDownloads?: DesktopDownloadResponse | null;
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

  const refresh = useCallback(async (): Promise<void> => {
    try {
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

  const stable = info?.stream === 'stable' ? info : null;
  const version =
    info?.stream === 'internal'
      ? 'Internal build'
      : stable === null
        ? null
        : `Version ${stable.version}`;
  const visitorOs: Os | null =
    visitorPlatform === 'mac' ||
    visitorPlatform === 'windows' ||
    visitorPlatform === 'linux'
      ? visitorPlatform
      : null;
  const mobileFirst = isMobileVisitorPlatform(visitorPlatform);

  const desktop = (
    <DesktopSection
      info={info}
      productName={productName}
      releasesUrl={releasesUrl}
      status={status}
      visitorOs={visitorOs}
    />
  );
  const mobile = (
    <MobileSection storeCodes={storeCodes} visitorPlatform={visitorPlatform} />
  );
  const terminal =
    info?.stream === 'internal' ? null : (
      <TerminalSection
        homebrewInstall={homebrewInstall}
        ubuntuInstall={ubuntuInstall}
        visitorPlatform={visitorPlatform}
      />
    );

  return (
    <LandingPage className={`${styles.page} ${geistMono.variable}`}>
      <div data-testid="unstoppable-download-page">
        <LandingGrid className={styles.hero}>
          <LandingCell col={[1, 13]} row={1}>
            <VersionEyebrow releasesUrl={releasesUrl} version={version} />
          </LandingCell>
          <LandingCell col={[1, 6]} row={2}>
            <h1
              className={landingTitleClass({
                wide: 'display-m',
                medium: 'display-m',
                compact: 'display-s',
              })}
            >
              {`Download ${productName.replace(/ /g, ' ')}`}
            </h1>
          </LandingCell>
          {status === 'error' && (
            <LandingCell col={[1, 13]} row={3}>
              <div className={styles.notice}>
                <Notice role="status">
                  Desktop downloads could not be loaded right now. Refresh to
                  try again.
                </Notice>
              </div>
            </LandingCell>
          )}
        </LandingGrid>

        <div className={styles.downloads}>{mobileFirst ? mobile : desktop}</div>
        {(mobileFirst || storeCodes.length > 0) && (
          <div className={styles.section}>{mobileFirst ? desktop : mobile}</div>
        )}
        {terminal !== null && <div className={styles.section}>{terminal}</div>}
      </div>
    </LandingPage>
  );
}
