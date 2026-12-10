'use client';

import { type JSX, useCallback, useEffect, useState } from 'react';
import {
  Stack,
  ErrorBanner,
  Surface,
  Button,
} from '@canopy/ui-shared/components';
import { Terminal } from '@canopy/ui-shared/icons/AppIcons';
import { Download, ExternalLink } from 'lucide-react';
import { clientLoggerFor } from '@/lib/client-logger';
import {
  downloadStartedHref,
  type DownloadFeedSource,
} from '@/lib/downloads/download-contract';
import { reportDownloadConversion } from '@/lib/download-conversion';
import {
  ARCH_LINUX_DETAILS,
  ARCH_LINUX_LABEL,
  PLATFORM_DETAILS,
  PLATFORM_LABELS,
  PLATFORM_ORDER,
  detectPrimaryPlatform,
  formatSizeMb,
  type DownloadPlatformKey,
} from '@/lib/download-platforms';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { LinuxAptSigning } from './linux-apt-signing';

const logger = clientLoggerFor('download-panel');

/**
 * Which surface this panel is rendered on, so download-intent beacons can tell
 * the `/download` page apart from the dashboard hero.
 */
export type DownloadBeaconSource = Extract<
  DownloadFeedSource,
  'download-page' | 'dashboard'
>;

/**
 * Wire shapes returned by `GET /api/download`. Mirrors
 * `DesktopDownloadResponse` in `@/lib/desktop-download-service` — kept as a
 * local client-side contract so this client component does not import server
 * code.
 */
interface DesktopDownloadPlatform {
  url: string;
  filename: string;
  sizeBytes?: number;
  checksumsUrl?: string;
  cliArchiveUrl?: string;
  version?: string;
}

interface DesktopDownloadInfo {
  version: string;
  platforms: Partial<Record<DownloadPlatformKey, DesktopDownloadPlatform>>;
  /** Present only when the stable Arch Linux repository is published. */
  archLinuxX64?: { guidePath: string };
}

/** Stable stream: per-platform download builds resolved from the update CDN. */
interface StableDownloadResponse extends DesktopDownloadInfo {
  stream: 'stable';
}

/** Internal stream: a single link out to the GitHub releases page. */
interface InternalDownloadResponse {
  stream: 'internal';
  releasesUrl: string;
}

type DesktopDownloadResponse =
  | StableDownloadResponse
  | InternalDownloadResponse;

// The platform keys, labels, order, detection, and size formatting live in
// `@/lib/download-platforms` so other download surfaces share them; they are
// re-exported here for the existing importers.
export type { DownloadPlatformKey };
export { PLATFORM_LABELS, detectPrimaryPlatform, formatSizeMb };
export { desktopKeyFor } from '@/lib/download-platforms';

type PanelStatus = 'loading' | 'ready' | 'error';

interface DownloadPanelProps {
  brandDisplayName: string;
  /** Beacon label for this render surface. Defaults to the `/download` page. */
  beaconSource?: DownloadBeaconSource;
  /** Optional marketing-page heading override. */
  heading?: string;
  /** Optional marketing-page supporting-copy override. */
  description?: string;
}

interface LinuxDownloadLinksProps {
  platformKey: DownloadPlatformKey;
  platform: Pick<DesktopDownloadPlatform, 'checksumsUrl' | 'cliArchiveUrl'>;
}

/** Companion artifacts navigate directly; only installers report conversions. */
export function LinuxDownloadLinks({
  platformKey,
  platform,
}: LinuxDownloadLinksProps) {
  if (
    (platformKey !== 'linuxX64' && platformKey !== 'linuxArm64') ||
    (!platform.checksumsUrl && !platform.cliArchiveUrl)
  ) {
    return null;
  }
  return (
    <div className="inline-flex flex-wrap items-center gap-x-3 gap-y-1">
      {platform.checksumsUrl && (
        <a
          href={platform.checksumsUrl}
          className="focus-ring text-xs fg-secondary underline underline-offset-4 transition-colors hover:fg-primary"
          target="_self"
        >
          Checksums
        </a>
      )}
      {platform.cliArchiveUrl && (
        <a
          href={platform.cliArchiveUrl}
          className="focus-ring text-xs fg-secondary underline underline-offset-4 transition-colors hover:fg-primary"
          target="_self"
        >
          Command-line tool
        </a>
      )}
    </div>
  );
}

interface DownloadOptionProps {
  platformKey: DownloadPlatformKey;
  platform: DesktopDownloadPlatform;
  /** Attribution source carried through the confirmation page. */
  source: DownloadBeaconSource;
  onSelect?: (platformKey: DownloadPlatformKey) => void;
}

/**
 * Presentational secondary download link for one platform build. Kept as a
 * standalone export so it can be unit-tested without driving the metadata
 * fetch in {@link DownloadPanel}.
 */
export function DownloadOption({
  platformKey,
  platform,
  source,
  onSelect,
}: DownloadOptionProps) {
  const size = formatSizeMb(platform.sizeBytes);
  const details = PLATFORM_DETAILS[platformKey];
  return (
    <div className="inline-flex flex-col items-start gap-2">
      <Button
        data-testid={`download-option-${platformKey}`}
        data-dd-action-name={`Download for ${PLATFORM_LABELS[platformKey]}`}
        href={downloadStartedHref(platformKey, source)}
        onClick={() => onSelect?.(platformKey)}
        variant="secondary"
        multiline
        leadingIcon
      >
        <Download size={14} />
        {details !== undefined ? (
          <span className="text-left">
            <span className="block">{PLATFORM_LABELS[platformKey]}</span>
            <span className="block text-xs fg-secondary">{details}</span>
          </span>
        ) : (
          PLATFORM_LABELS[platformKey]
        )}
        {size && <span className="text-xs fg-secondary">{size}</span>}
      </Button>
      <LinuxDownloadLinks platformKey={platformKey} platform={platform} />
    </div>
  );
}

/**
 * Secondary option for Arch Linux, which installs from a pacman repository:
 * it opens the install guide instead of starting a download.
 */
export function ArchLinuxOption({
  guidePath,
}: {
  guidePath: string;
}): JSX.Element {
  return (
    <Button
      data-testid="download-option-archLinuxX64"
      data-dd-action-name="Open the Arch Linux install guide"
      href={guidePath}
      variant="secondary"
      multiline
      leadingIcon
    >
      <Terminal size={14} />
      <span className="text-left">
        <span className="block">{ARCH_LINUX_LABEL}</span>
        <span className="block text-xs fg-secondary">{ARCH_LINUX_DETAILS}</span>
      </span>
    </Button>
  );
}

interface DownloadPanelContentProps {
  brandDisplayName: string;
  info: DesktopDownloadInfo;
  primaryKey: DownloadPlatformKey;
  beaconSource?: DownloadBeaconSource;
}

/**
 * Presentational hero body: version line, primary CTA for the detected
 * platform, and secondary links for the remaining builds. Exported for unit
 * testing via renderToString.
 */
export function DownloadPanelContent({
  brandDisplayName,
  info,
  primaryKey,
  beaconSource = 'download-page',
}: DownloadPanelContentProps) {
  const available = PLATFORM_ORDER.filter(
    (key) => info.platforms[key] !== undefined,
  );
  // ARM64 must remain an explicit choice, never an automatic fallback.
  const resolvedPrimaryKey = available.includes(primaryKey)
    ? primaryKey
    : available.find((key) => key !== 'linuxArm64');
  const primary =
    resolvedPrimaryKey !== undefined
      ? info.platforms[resolvedPrimaryKey]
      : undefined;
  // A Mac visitor has already been offered the preferred Mac build in the
  // primary CTA, so surface Windows before the alternate Mac architecture.
  // Windows visitors still see both Mac builds in their natural order.
  const secondaryOrder: readonly DownloadPlatformKey[] =
    resolvedPrimaryKey === 'windowsX64'
      ? PLATFORM_ORDER
      : ['windowsX64', 'macArm64', 'macIntel', 'linuxX64', 'linuxArm64'];
  const secondaryKeys = secondaryOrder.filter(
    (key) => available.includes(key) && key !== resolvedPrimaryKey,
  );
  const archLinux = info.archLinuxX64;
  const primarySize = formatSizeMb(primary?.sizeBytes);
  const primaryDetails =
    resolvedPrimaryKey !== undefined
      ? PLATFORM_DETAILS[resolvedPrimaryKey]
      : undefined;
  const linuxIsPrimary =
    resolvedPrimaryKey === 'linuxX64' || resolvedPrimaryKey === 'linuxArm64';
  // The card's one Linux signing keys disclosure also covers the Arch option:
  // the shared key signs the APT and Arch pacman repositories.
  const showSigningDetails =
    beaconSource === 'download-page' &&
    (available.includes('linuxX64') ||
      available.includes('linuxArm64') ||
      archLinux !== undefined);

  return (
    <div>
      <Stack gap="page">
        <Stack gap="item">
          <div>
            <Stack gap="item">
              <div>
                {resolvedPrimaryKey !== undefined && primary !== undefined ? (
                  <div className="inline-flex flex-col items-center gap-2">
                    <Button
                      href={downloadStartedHref(
                        resolvedPrimaryKey,
                        beaconSource,
                      )}
                      data-testid="download-panel-primary-cta"
                      aria-label={`Download for ${PLATFORM_LABELS[resolvedPrimaryKey]}`}
                      data-dd-action-name={`Download for ${PLATFORM_LABELS[resolvedPrimaryKey]}`}
                      onClick={reportDownloadConversion}
                      variant="primary"
                      size="lg"
                      leadingIcon
                    >
                      <Download size={18} />
                      Download
                    </Button>
                    <p className="text-xs fg-secondary">
                      {PLATFORM_LABELS[resolvedPrimaryKey]}
                      {primarySize && ` · ${primarySize}`}
                    </p>
                    <LinuxDownloadLinks
                      platformKey={resolvedPrimaryKey}
                      platform={primary}
                    />
                  </div>
                ) : (
                  <p className="text-s fg-secondary">
                    {available.length > 0 || archLinux !== undefined
                      ? 'Choose a platform below.'
                      : 'No downloads are available right now. Please check back soon.'}
                  </p>
                )}
              </div>
              {primaryDetails !== undefined && (
                <p className="text-xs fg-secondary">{primaryDetails}</p>
              )}
            </Stack>
            {showSigningDetails && linuxIsPrimary && (
              <LinuxAptSigning centered />
            )}
          </div>
          <p className="text-xs fg-secondary">{`Version ${primary?.version ?? info.version}`}</p>
        </Stack>
        {(secondaryKeys.length > 0 || archLinux !== undefined) && (
          <Stack gap="item">
            {/* Distinct subheader styling (uppercase + tracked) so this label
              reads as a section header rather than blending into the plain
              "Version …" line directly above it. */}
            <p className="text-xs font-semibold fg-secondary">
              Also available for
            </p>
            {/* inline-flex (not flex) so the row inherits the panel's ambient
              text-align: centered on the /download page, left-aligned in the
              dashboard hero — matching the primary button's alignment in each. */}
            <div>
              <div className="inline-flex flex-wrap items-start gap-2">
                {secondaryKeys.map((key) => {
                  const platform = info.platforms[key];
                  if (platform === undefined) return null;
                  return (
                    <DownloadOption
                      key={key}
                      platformKey={key}
                      platform={platform}
                      source={beaconSource}
                      onSelect={reportDownloadConversion}
                    />
                  );
                })}
                {archLinux !== undefined && (
                  <ArchLinuxOption guidePath={archLinux.guidePath} />
                )}
              </div>
            </div>
          </Stack>
        )}
      </Stack>
      {showSigningDetails && !linuxIsPrimary && <LinuxAptSigning centered />}
      <p className="sr-only">{brandDisplayName} desktop downloads</p>
    </div>
  );
}

interface InternalDownloadContentProps {
  brandDisplayName: string;
  releasesUrl: string;
}

/**
 * Internal-stream body: a single CTA linking to the GitHub releases page.
 * Internal builds ship only as GitHub prereleases (not the update CDN), and the
 * audience is developers, so we let them pick the build they want rather than
 * resolving per-platform installers. Exported for unit testing.
 */
export function InternalDownloadContent({
  brandDisplayName,
  releasesUrl,
}: InternalDownloadContentProps) {
  return (
    <div>
      <Stack gap="item">
        <div>
          <Button
            href={releasesUrl}
            data-dd-action-name="View internal releases on GitHub"
            target="_blank"
            rel="noreferrer noopener"
            variant="primary"
            size="lg"
            leadingIcon
          >
            <Download size={18} />
            Internal releases
            <ExternalLink size={16} className="opacity-80" />
          </Button>
        </div>
        <p className="max-w-xl text-xs fg-secondary">
          Internal builds are published as prereleases on GitHub. Open the
          releases page and grab the latest build for your platform.
        </p>
      </Stack>
      <p className="sr-only">{brandDisplayName} internal desktop downloads</p>
    </div>
  );
}

/**
 * Hero download CTA for the dashboard. Fetches the current desktop release
 * metadata from `/api/download`, detects the visitor's platform, and
 * renders a prominent primary download button plus secondary platform links.
 * For the internal release stream it instead links out to GitHub releases.
 */
export function DownloadPanel({
  brandDisplayName,
  beaconSource = 'download-page',
  heading,
  description,
}: DownloadPanelProps) {
  const [status, setStatus] = useState<PanelStatus>('loading');
  const [info, setInfo] = useState<DesktopDownloadResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Lazy initializer: navigator exists in the browser; SSR falls back to the
  // Apple Silicon default (the loading markup does not depend on primaryKey,
  // so there is no hydration mismatch).
  const [primaryKey] = useState<DownloadPlatformKey>(() =>
    typeof navigator === 'undefined'
      ? 'macArm64'
      : detectPrimaryPlatform(navigator.userAgent),
  );

  const refresh = useCallback(async () => {
    try {
      setStatus('loading');
      setError(null);
      // `credentials: 'omit'` overrides the `fetchBackendUrl` default on
      // purpose: `/download` is anonymous release metadata, and keeping the
      // session cookie off it preserves the public, cacheable shape the
      // endpoint was given.
      const res = await fetchBackendUrl('/download', {
        method: 'GET',
        headers: { Accept: 'application/json' },
        credentials: 'omit',
      });
      if (!res.ok) {
        throw new Error(`Unexpected status ${res.status}`);
      }
      const data: DesktopDownloadResponse = await res.json();
      setInfo(data);
      setStatus('ready');
    } catch (err) {
      logger.error('Failed to load desktop downloads', { error: err });
      setStatus('error');
      setError('Unable to load desktop downloads right now.');
    }
  }, []);

  useEffect(() => {
    // Use the global timer rather than `window.*` so this stays safe under SSR
    // (e.g. `renderToString`), where `window` is undefined.
    const timeoutId = setTimeout(() => {
      void refresh();
    }, 0);
    return (): void => {
      clearTimeout(timeoutId);
    };
  }, [refresh]);

  return (
    <Surface
      as="section"
      variant="base"
      corner="16"
      data-testid="download-panel"
      className="w-full"
    >
      <div className="p-8">
        <Stack gap="block">
          <Stack gap="group">
            <Stack gap="inline">
              <h2 className="text-2xl font-semibold fg-primary">
                {heading ?? `Download ${brandDisplayName} Desktop`}
              </h2>
              <p className="max-w-xl text-s fg-secondary">
                {description ?? (
                  <>
                    The desktop app is where the work happens. Run AI coding
                    agents on your own machine, spin up parallel git worktrees
                    so agents stay in their own lane, and automate the routine
                    with workflows. All while staying in sync with your team.
                  </>
                )}
              </p>
            </Stack>

            <div className="empty:hidden">
              <ErrorBanner
                errorSource="download-panel"
                className=""
                error={error}
              />
            </div>
          </Stack>

          {status === 'loading' && (
            <p className="text-s fg-secondary">Loading downloads…</p>
          )}
          {status === 'ready' && info && info.stream === 'internal' && (
            <InternalDownloadContent
              brandDisplayName={brandDisplayName}
              releasesUrl={info.releasesUrl}
            />
          )}
          {status === 'ready' && info && info.stream === 'stable' && (
            <DownloadPanelContent
              brandDisplayName={brandDisplayName}
              info={info}
              primaryKey={primaryKey}
              beaconSource={beaconSource}
            />
          )}
        </Stack>
      </div>
    </Surface>
  );
}
