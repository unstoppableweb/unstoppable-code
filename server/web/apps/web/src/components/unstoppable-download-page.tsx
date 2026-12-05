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
  TextLink,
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

type Os = 'mac' | 'windows' | 'linux';

/**
 * A desktop build's name in its card, one line: the system, then the chip in
 * brackets (Daniil, 2026-12-02: "Mac (Apple Silicon), Windows (x64)"). No
 * size or file type (Daniil, 2026-12-02: "no need to show MB and file
 * format").
 */
const BUILD_NAMES: Record<DownloadPlatformKey, string> = {
  macArm64: 'Mac (Apple Silicon)',
  macIntel: 'Mac (Intel)',
  windowsX64: 'Windows (x64)',
  linuxX64: 'Linux (x64)',
  linuxArm64: 'Linux (arm64)',
};

/** The OS names as the cards say them. */
const OS_NAME: Record<Os, string> = {
  mac: 'macOS',
  windows: 'Windows',
  linux: 'Linux',
};
/** Card anchors: `/download#macos` and so on. */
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

/** The support article for installing the desktop app (setup, Git). */
const INSTALL_GUIDE_PATH = supportArticlePath({
  category: 'getting-started',
  slug: 'install-the-app',
});

function OsMark({ os }: { os: Os }): JSX.Element {
  if (os === 'windows') return <WindowsPlatformIcon size="xl" aria-hidden />;
  if (os === 'linux') return <LinuxPlatformIcon size="xl" aria-hidden />;
  return <ApplePlatformIcon size="xl" aria-hidden />;
}

/** The landing's 30° stripe, the "Your device" badge's mark. */
function StripeMark(): JSX.Element {
  // A parallelogram 10 wide rising at 30°, 8 tall at each end.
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

/**
 * "Version N | All versions": the release and the brand's releases page, in
 * Geist Mono capitals (Daniil, 2026-12-02). "All versions" replaces the old
 * Help section's "Older versions" link; its arrow moves up and out on hover.
 */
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
          <TextLink
            data-dd-action-name="Open all releases"
            href={releasesUrl}
            rel="noopener noreferrer"
            target="_blank"
            variant="inherited"
          >
            All versions
            <ArrowUpRightIcon aria-hidden size="xs" />
          </TextLink>
        </span>
      )}
    </p>
  );
}

/**
 * A square grey card (bg-secondary): a header with a mark and a name, rows
 * between hairlines, and an optional note pinned to the bottom. Every card
 * looks the same; the visitor's adds only "Your device", which shimmers
 * once as it appears (Daniil, 2026-12-02: "make sure all cards have same
 * styling").
 */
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
  /** h2 when the card heads its own row, h3 under a row intro. */
  titleLevel: 2 | 3;
  own?: boolean;
  subtitle?: ReactNode;
  rows: ReactNode;
  foot?: ReactNode;
  /** A terminal card: the code block reaches 8 from the card's edges. */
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

/** A quiet link inside a card's note: its underline fills from the centre. */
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
      <TextLink
        data-dd-action-name={actionName}
        href={href}
        rel={external ? 'noopener noreferrer' : undefined}
        target={external ? '_blank' : undefined}
        variant="inherited"
      >
        <span className={styles.underline}>{children}</span>
      </TextLink>
    </span>
  );
}

/**
 * One hairline row, a link as a whole (Daniil, 2026-12-02: "make the whole
 * items clickable, no need to have buttons on the right"): the name and a
 * small trailing glyph that says what a click does, the download arrow or an
 * up-right arrow to open a page.
 */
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
      <TextLink
        aria-label={ariaLabel}
        data-dd-action-name={actionName}
        data-kind={kind}
        href={href}
        onClick={onClick}
        rel={external ? 'noopener noreferrer' : undefined}
        target={external ? '_blank' : undefined}
        variant="inherited"
      >
        <span className={styles.rowLabel}>{label}</span>
        {kind === 'download' ? (
          <DownloadIcon aria-hidden size="md" />
        ) : (
          <ArrowUpRightIcon aria-hidden size="md" />
        )}
      </TextLink>
    </li>
  );
}

/** A build that can't be downloaded now: loading, missing or unavailable. */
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
    // Linux rows show only for builds a ready feed carries.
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
        // The tracked download: the tracker records it first-party and hands
        // the browser the file, so the link sends no beacon of its own and
        // the visitor stays on this page (Daniil, 2026-12-02).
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
    // A package-manager row opening its guide, one line like the others.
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

/**
 * A desktop card's note, balanced, its links quiet and inside the sentence
 * (Daniil, 2026-12-02: "subtler links, in same text block as the hint").
 */
function DesktopNote({
  os,
  releasesUrl,
}: {
  os: Os;
  releasesUrl: string | null;
}): JSX.Element {
  if (os === 'mac') {
    // The support article's tip for picking a Mac build.
    return (
      <p>
        Not sure which Mac you have? Open the Apple menu and choose About This
        Mac.
      </p>
    );
  }
  if (os === 'windows') {
    // On Windows the app can set up Git with winget; the install guide
    // (setup, Git) moved here from the old Help section.
    return (
      <p>
        If Git is missing, the app can install it for you with winget.{' '}
        <NoteLink href={INSTALL_GUIDE_PATH}>Install guide</NoteLink>
      </p>
    );
  }
  return <LinuxNote releasesUrl={releasesUrl} />;
}

/** The .deb builds' requirement, then their checksums and command-line tool. */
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
          {/* The latest release lists each file's checksum and the
              command-line archive, for x64 and arm64. */}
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

/** The first slot of a two-card row: the row's title and one line. */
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

/**
 * A store listing's QR code drawn as the page's own mark (Daniil,
 * 2026-12-02: "stylize qr code, like on my reference"): dots on the tile,
 * rounded finder squares, and the logo in a cleared centre. The server
 * encodes the short link at error correction Q (`store-qr-codes.ts`); this
 * only draws the modules it sends. The finders are drawn as shapes, the
 * logo's 7-module clearing stays under 6% of the code, and dots are 0.46 of
 * a module (a decode harness read every Q code at 1x, 1.5x and 2x).
 */
function StyledQr({
  matrix,
  label,
}: {
  matrix: StoreQrMatrix;
  label: string;
}): JSX.Element {
  const n = matrix.size;
  const dark = (x: number, y: number): boolean =>
    matrix.modules.charCodeAt(y * n + x) === 49;
  const inFinder = (x: number, y: number): boolean =>
    (x < 7 && y < 7) || (x >= n - 7 && y < 7) || (x < 7 && y >= n - 7);
  const clear = 7;
  const c0 = Math.floor((n - clear) / 2);
  const inLogo = (x: number, y: number): boolean =>
    x >= c0 && x < c0 + clear && y >= c0 && y < c0 + clear;
  const dots: JSX.Element[] = [];
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      if (dark(x, y) && !inFinder(x, y) && !inLogo(x, y)) {
        dots.push(
          <circle cx={x + 0.5} cy={y + 0.5} key={`${x}-${y}`} r={0.46} />,
        );
      }
    }
  }
  const finder = (fx: number, fy: number): JSX.Element => (
    <g key={`f-${fx}-${fy}`}>
      <rect
        className={styles.qrFinderRing}
        height={6}
        rx={1.75}
        strokeWidth={1}
        width={6}
        x={fx + 0.5}
        y={fy + 0.5}
      />
      <rect height={3} rx={0.9} width={3} x={fx + 2} y={fy + 2} />
    </g>
  );
  // The logo at 5.5 modules, centred in its clearing (its paths are 24 wide).
  const logo = 5.5;
  const offset = c0 + (clear - logo) / 2;
  return (
    <svg
      aria-label={label}
      className={styles.qrImage}
      role="img"
      viewBox={`0 0 ${n} ${n}`}
    >
      {dots}
      {finder(0, 0)}
      {finder(n - 7, 0)}
      {finder(0, n - 7)}
      <g transform={`translate(${offset} ${offset}) scale(${logo / 24})`}>
        <UnstoppableSolidMark />
      </g>
    </svg>
  );
}

/**
 * "Scan QR code" (Daniil, 2026-12-02: "just the scan qr list item, so
 * hovering on it we will show qr code"): hovering or focusing the row shows
 * the store's code just above the cursor, and it follows the cursor (Daniil,
 * 2026-12-02: "show qr code just above my cursor"). Hidden on touch screens,
 * where the visitor is already on the device it would open; a narrow window
 * on a computer keeps it, and there the code stays inside the window's
 * edges instead of following the cursor out of them.
 */
function QrRow({
  matrix,
  storeName,
}: {
  matrix: StoreQrMatrix;
  storeName: string;
}): JSX.Element {
  const rowRef = useRef<HTMLLIElement | null>(null);
  const followRef = useRef<HTMLDivElement | null>(null);
  // The first move after entering places the code without the glide, so it
  // doesn't fly in from the last spot.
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
    // The code is centred on the cursor: keep its half width, and 8 more,
    // inside the window on both sides.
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
          // Keyboard focus: above the glyph at the row's right end.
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
            <StyledQr
              label={`QR code for the app on ${storeName}`}
              matrix={matrix}
            />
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

/**
 * A row of cards on the page's three slots, 12 + 1 + 12 + 1 + 12 of the 38
 * columns. Below 1080 every slot takes the full width and the visitor's card
 * comes first.
 */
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
            // Phones only, no tablets (Daniil, 2026-12-02: "just for phones,
            // on the go").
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

/**
 * A command set to wrap only between words and after a path's slashes, never
 * inside a name ("unstoppable-code" stays whole).
 */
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

/**
 * A terminal command as a block (Daniil, 2026-12-02: "literally show input
 * like, with bg border and copy icon"): a "$" prompt, the command in mono and
 * a copy glyph. The whole block copies the command; the glyph morphs into a
 * check while it's copied, and a live region announces it.
 */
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
        {/* Both glyphs stay mounted, stacked, and morph into each other. */}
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

/** A terminal install: what it's for and its guide, then the command. */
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
      // Under the title, with the guide as a quiet link on a line of its own
      // (Daniil, 2026-12-02: "view guide show as the link as a part of
      // subtitle"), so both cards' code blocks line up.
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
  // A Linux visitor sees Ubuntu first.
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

/**
 * The `/download` page for brands with the marketing surface (Daniil,
 * 2026-12-02): the release badge and the title, then rows of cards
 * on the 38-column grid: the computers, the phones, and the terminal, each
 * section a divider apart.
 *
 * Desktop rows come from the server-resolved release (`initialDownloads`), so
 * working anchors are in the initial HTML; the client falls back to
 * `/api/download` only when the server had no result. Phone cards come from
 * the brand's store listings, their QR codes encoded on the server. The
 * visitor's own platform is resolved from the user agent on the server, so
 * the order is right on first paint: phones put the phone section first, the
 * visitor's card is marked "Your device" (and leads once the cards stack),
 * and a Linux visitor sees Ubuntu's command first.
 */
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
  /** The brand's store listings and their server-encoded QR codes. */
  storeCodes?: readonly DownloadStoreCode[];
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
      // `credentials: 'omit'`: `/download` is anonymous release metadata,
      // and keeping the session cookie off it preserves its public,
      // cacheable shape.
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
  // The internal stream has no terminal installs.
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
            {/* A no-break space keeps the product's name on one line. */}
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

        {/* Computers and phones in sections of their own, a divider between
            them (Daniil, 2026-12-02). A phone visitor sees phones first. */}
        <div className={styles.downloads}>{mobileFirst ? mobile : desktop}</div>
        {(mobileFirst || storeCodes.length > 0) && (
          <div className={styles.section}>{mobileFirst ? desktop : mobile}</div>
        )}
        {terminal !== null && <div className={styles.section}>{terminal}</div>}
      </div>
    </LandingPage>
  );
}
