import {
  getBrandUpdateChannelFilename,
  getBrandUpdateChannelName,
} from '@canopy/protocol/brand';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import { load } from 'js-yaml';
import { downloads } from '@/hosted/registry';
import { getLinuxDownloadCompanions } from './linux-download-companions';
import {
  ARCH_LINUX_INSTALL_GUIDE_PATH,
  isArchLinuxInstallGuidePublished,
} from '@/lib/arch-linux-install-guide';

/** The brand fields the download resolver actually needs. */
export type DesktopDownloadBrand = Pick<
  WebBrandRuntime,
  'id' | 'release' | 'cliName'
>;

export class DesktopDownloadServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'DesktopDownloadServiceError';
  }
}

export interface DesktopDownloadPlatform {
  /** Absolute download URL on the release host. */
  url: string;
  /** Artifact filename, e.g. `Canopy-1.2.3-arm64.dmg`. */
  filename: string;
  /** Artifact size in bytes when the release metadata provides it. */
  sizeBytes?: number;
  /** Checksum manifest for a canonical version-scoped Linux package, when known. */
  checksumsUrl?: string;
  /** Matching CLI archive for a canonical version-scoped Linux package, when known. */
  cliArchiveUrl?: string;
  /**
   * Release this build belongs to. A partial release leaves other platforms on
   * their previous version, so it can differ from the top-level `version`.
   */
  version: string;
}

/** A package repository users install from by following a guide. */
export interface DesktopPackageRepository {
  /** Site-relative path of the install guide. */
  guidePath: string;
}

export interface DesktopDownloadInfo {
  /** Newest desktop app version among the offered platforms. */
  version: string;
  /**
   * Present only when the brand's stable Arch Linux repository is published
   * and its install guide is public. Not a download: it links to the guide.
   */
  archLinuxX64?: DesktopPackageRepository;
  platforms: {
    macArm64?: DesktopDownloadPlatform;
    macIntel?: DesktopDownloadPlatform;
    windowsX64?: DesktopDownloadPlatform;
    /** Present only when matching Linux metadata provides an x64 Debian build. */
    linuxX64?: DesktopDownloadPlatform;
    /** Present only when matching ARM64 metadata provides an ARM64 Debian build. */
    linuxArm64?: DesktopDownloadPlatform;
  };
}

/**
 * Which desktop release stream the web surface should point users at.
 *
 * - `stable`: resolve per-platform download builds from the public update CDN.
 * - `internal`: internal builds ship only as GitHub prereleases (tags like
 *   `internal-49`), never to the CDN, so the web surface just links developers
 *   to the releases page and lets them pick a build.
 */
export type DesktopReleaseStream = 'stable' | 'internal';

/** Stable-stream wire response: fully resolved per-platform download builds. */
export interface StableDesktopDownloadResponse extends DesktopDownloadInfo {
  stream: 'stable';
}

/** Internal-stream wire response: a single link to the GitHub releases page. */
export interface InternalDesktopDownloadResponse {
  stream: 'internal';
  releasesUrl: string;
}

/** Discriminated wire shape returned by `GET /api/download`. */
export type DesktopDownloadResponse =
  | StableDesktopDownloadResponse
  | InternalDesktopDownloadResponse;

const CACHE_TTL_MS = 5 * 60 * 1000;
const METADATA_TIMEOUT_MS = 5_000;

/**
 * Releases page for the internal desktop stream. Internal builds are published
 * as GitHub prereleases, not to the update CDN, so the internal stream links
 * developers straight here. The deployment supplies the default (CAN-7961);
 * `CANOPY_INTERNAL_RELEASES_URL` overrides it for whitelabel forks.
 */
const DEFAULT_INTERNAL_RELEASES_URL = downloads.internalReleasesUrl;

/**
 * Resolve the configured desktop release stream. Defaults to `stable`; set
 * `CANOPY_RELEASE_STREAM=internal` (e.g. in staging) to point users at the
 * internal GitHub prereleases instead of the CDN download builds. The value is
 * trimmed before comparison so incidental whitespace from a Helm/env config
 * doesn't silently fall back to `stable`. With no releases page to link (no
 * valid override and no deployment default) the stream stays `stable`.
 */
export function getConfiguredReleaseStream(): DesktopReleaseStream {
  return process.env.CANOPY_RELEASE_STREAM?.trim() === 'internal' &&
    resolveInternalReleasesUrl() !== null
    ? 'internal'
    : 'stable';
}

/**
 * Releases page URL used by the internal stream. Overridable per deployment via
 * `CANOPY_INTERNAL_RELEASES_URL`; falls back to the deployment's default.
 *
 * The override is validated as a well-formed `http(s)` URL before use. This
 * value ends up as an `<a href>` in the client, so an operator misconfiguration
 * (e.g. a `javascript:` scheme or a malformed value) must not produce an unsafe
 * or broken outbound link — anything that fails validation falls back to the
 * default, matching the `new URL(...)` guard pattern used elsewhere here.
 */
function resolveInternalReleasesUrl(): string | null {
  const configured = process.env.CANOPY_INTERNAL_RELEASES_URL?.trim();
  if (configured === undefined || configured.length === 0) {
    return DEFAULT_INTERNAL_RELEASES_URL;
  }
  let parsed: URL;
  try {
    parsed = new URL(configured);
  } catch {
    return DEFAULT_INTERNAL_RELEASES_URL;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return DEFAULT_INTERNAL_RELEASES_URL;
  }
  return configured;
}

/**
 * The internal stream's releases page. Empty only when there is none, in
 * which case {@link getConfiguredReleaseStream} never answers `internal`, so
 * no caller links it.
 */
export function getInternalReleasesUrl(): string {
  return resolveInternalReleasesUrl() ?? '';
}

interface ReleaseFileEntry {
  /**
   * Absolute download URL. The published `latest-*.yml` files rewrite each
   * `url:` to a fully-qualified CDN URL, so this is resolved against the
   * metadata document URL (electron-updater semantics): absolute values pass
   * through unchanged, relative filenames resolve against the metadata path.
   */
  url: string;
  /** Bare artifact filename — the last path segment of the resolved URL. */
  filename: string;
  sizeBytes?: number;
}

interface ReleaseMetadata {
  version: string;
  files: ReleaseFileEntry[];
}

interface CacheEntry {
  value: DesktopDownloadInfo;
  expiresAt: number;
}

/** Short-lived per-brand cache keyed by release base URL. */
const downloadCache = new Map<string, CacheEntry>();

export function clearDesktopDownloadCache(): void {
  downloadCache.clear();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Resolve a release `url:` value against the metadata document URL.
 *
 * Absolute URLs (the production format, where the publish pipeline rewrites
 * each filename to a fully-qualified CDN URL) pass through unchanged. Relative
 * filenames resolve against the metadata document's location. Returns `null`
 * for values that cannot form a valid URL.
 */
function resolveArtifactUrl(rawUrl: string, metadataUrl: string): URL | null {
  try {
    const url = new URL(rawUrl, metadataUrl);
    return (url.protocol === 'https:' || url.protocol === 'http:') &&
      url.username === '' &&
      url.password === ''
      ? url
      : null;
  } catch {
    return null;
  }
}

/** Last path segment of a resolved URL, percent-decoded. */
function artifactFilename(url: URL): string {
  const segments = url.pathname.split('/');
  const last = segments[segments.length - 1] ?? '';
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

function parseReleaseMetadata(
  yamlText: string,
  metadataUrl: string,
): ReleaseMetadata | null {
  let parsed: unknown;
  try {
    parsed = load(yamlText);
  } catch {
    return null;
  }

  if (!isRecord(parsed)) {
    return null;
  }

  const version = parsed.version;
  if (typeof version !== 'string' || version.trim().length === 0) {
    return null;
  }

  const files = parsed.files;
  if (!Array.isArray(files)) {
    return null;
  }

  const entries: ReleaseFileEntry[] = [];
  for (const file of files) {
    if (!isRecord(file)) {
      continue;
    }
    const url = file.url;
    if (typeof url !== 'string' || url.length === 0) {
      continue;
    }
    const resolved = resolveArtifactUrl(url, metadataUrl);
    if (resolved === null) {
      continue;
    }
    const entry: ReleaseFileEntry = {
      url: resolved.toString(),
      filename: artifactFilename(resolved),
    };
    if (
      typeof file.size === 'number' &&
      Number.isFinite(file.size) &&
      file.size > 0
    ) {
      entry.sizeBytes = file.size;
    }
    entries.push(entry);
  }

  if (entries.length === 0) {
    return null;
  }

  return { version, files: entries };
}

async function fetchReleaseMetadata(
  url: string,
): Promise<ReleaseMetadata | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), METADATA_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      headers: { Accept: 'text/yaml, text/plain, */*' },
      signal: controller.signal,
    });
    if (!response.ok) return null;
    return parseReleaseMetadata(await response.text(), url);
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

function toDownloadPlatform(
  file: ReleaseFileEntry,
  version: string,
): DesktopDownloadPlatform {
  const platform: DesktopDownloadPlatform = {
    url: file.url,
    filename: file.filename,
    version,
  };
  if (file.sizeBytes !== undefined) {
    platform.sizeBytes = file.sizeBytes;
  }
  return platform;
}

/** Stable channels carry plain `x.y.z`, so a numeric collation orders them. */
function newestVersion(
  platforms: DesktopDownloadInfo['platforms'],
): string | undefined {
  return Object.values(platforms)
    .map((platform) => platform.version)
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0];
}

function isArm64File(file: ReleaseFileEntry): boolean {
  return file.filename.toLowerCase().includes('arm64');
}

/** Prefer the user-facing `.dmg` over the updater `.zip` for mac downloads. */
function pickPreferredMacFile(
  files: ReleaseFileEntry[],
): ReleaseFileEntry | undefined {
  return (
    files.find((file) => file.filename.toLowerCase().endsWith('.dmg')) ??
    files.find((file) => file.filename.toLowerCase().endsWith('.zip'))
  );
}

/** Linux metadata may list updater formats and other architectures as well. */
function isLinuxDebFile(
  file: ReleaseFileEntry,
  architecture: 'x64' | 'arm64',
): boolean {
  const filename = file.filename.toLowerCase();
  // Current releases use <brand>-<version|internal>-linux-<arch>.deb, which
  // matches the builder suffix below. Retain builder aliases and the legacy
  // SHA-stamped format for already-published releases. Every accepted format
  // explicitly names the architecture; the metadata channel alone is never
  // architecture evidence.
  const builderPattern =
    architecture === 'x64'
      ? /(?:^|[-_.])(?:x64|amd64)\.deb$/
      : /(?:^|[-_.])arm64\.deb$/;
  const stampedPattern =
    architecture === 'x64'
      ? /^desktop--[a-z0-9-]+--[^/]+--(?:stable|rc|internal)--linux-x64--[a-f0-9]{40}\.deb$/
      : /^desktop--[a-z0-9-]+--[^/]+--(?:stable|rc|internal)--linux-arm64--[a-f0-9]{40}\.deb$/;
  if (!builderPattern.test(filename) && !stampedPattern.test(filename)) {
    return false;
  }
  const architectureTokens = filename
    .split(/[-_.]/)
    .filter((token) =>
      /^(?:x64|amd64|arm\d*|armv\d+l?|aarch64|armhf|ia32|i[3-6]86|x86|riscv64|ppc64(?:le)?|s390x|universal)$/.test(
        token,
      ),
    );
  // Reject misleading multi-architecture names, even aliases like x64-amd64.
  if (architectureTokens.length !== 1) {
    return false;
  }
  const url = new URL(file.url);
  return (
    (url.protocol === 'https:' || url.protocol === 'http:') &&
    url.username === '' &&
    url.password === ''
  );
}

/**
 * The release artifact host (`CANOPY_UPDATE_BASE_URL`). No code default
 * (CAN-7958): Helm sets it per environment. Unset means downloads resolve to
 * the existing unavailable answer.
 */
function getReleaseHost(): string {
  const host = process.env.CANOPY_UPDATE_BASE_URL?.trim() ?? '';
  if (host === '') {
    throw new DesktopDownloadServiceError(
      503,
      'Desktop downloads are not configured.',
    );
  }
  return host.replace(/\/+$/, '');
}

function getReleaseBaseUrl(brand: DesktopDownloadBrand): string {
  return `${getReleaseHost()}/desktop/${brand.release.artifactPrefix}`;
}

/** The database pacman reads; it exists only once a release was published. */
function getArchRepositoryDatabaseUrl(brand: DesktopDownloadBrand): string {
  return `${getReleaseHost()}/arch/${brand.id}/stable/x86_64/${brand.cliName}.db`;
}

/** Fails closed: any error or non-2xx response means not published. */
async function isPublished(url: string): Promise<boolean> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), METADATA_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: 'HEAD',
      signal: controller.signal,
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

async function resolveArchLinuxRepository(
  brand: DesktopDownloadBrand,
): Promise<DesktopPackageRepository | undefined> {
  if (!isArchLinuxInstallGuidePublished()) return undefined;
  return (await isPublished(getArchRepositoryDatabaseUrl(brand)))
    ? { guidePath: ARCH_LINUX_INSTALL_GUIDE_PATH }
    : undefined;
}

/** Options controlling which platforms appear in the resolved download info. */
export interface ResolveDesktopDownloadsOptions {
  /**
   * When `false`, the Windows (x64) installer is omitted from the result even
   * if release metadata provides one. Gated behind the
   * `canopy-windows-download-enabled` feature flag. Defaults to `true`.
   */
  includeWindowsX64?: boolean;
}

/**
 * Apply platform gating to fully-resolved download info. The shared per-brand
 * cache always stores the complete platform set, so gating must produce a copy
 * here — never mutate the cached value, or a gated response would leak to other
 * users whose flag evaluation differs.
 */
function applyPlatformGating(
  info: DesktopDownloadInfo,
  includeWindowsX64: boolean,
): DesktopDownloadInfo {
  if (includeWindowsX64 || info.platforms.windowsX64 === undefined) {
    return info;
  }
  // Shallow-copy the cached platforms and drop only windowsX64. Copying (rather
  // than enumerating known keys) preserves any other current/future platforms
  // automatically, and never mutates the shared cached value.
  const platforms: DesktopDownloadInfo['platforms'] = { ...info.platforms };
  delete platforms.windowsX64;
  return {
    ...info,
    version: newestVersion(platforms) ?? info.version,
    platforms,
  };
}

export async function resolveDesktopDownloads(
  brand: DesktopDownloadBrand,
  options?: ResolveDesktopDownloadsOptions,
): Promise<DesktopDownloadInfo> {
  const includeWindowsX64 = options?.includeWindowsX64 ?? true;
  const base = getReleaseBaseUrl(brand);
  const channel = getBrandUpdateChannelName(brand);
  const cacheKey = JSON.stringify([brand.id, base, channel]);

  const cached = downloadCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return applyPlatformGating(cached.value, includeWindowsX64);
  }

  const [mac, win, linux, linuxArm64, archLinuxX64] = await Promise.all([
    fetchReleaseMetadata(
      `${base}/${getBrandUpdateChannelFilename(channel, 'darwin')}`,
    ),
    fetchReleaseMetadata(
      `${base}/${getBrandUpdateChannelFilename(channel, 'win32')}`,
    ),
    fetchReleaseMetadata(
      `${base}/${getBrandUpdateChannelFilename(channel, 'linux', 'x64')}`,
    ),
    fetchReleaseMetadata(
      `${base}/${getBrandUpdateChannelFilename(channel, 'linux', 'arm64')}`,
    ),
    resolveArchLinuxRepository(brand),
  ]);

  const linuxDeb = linux?.files.find((file) => isLinuxDebFile(file, 'x64'));
  const linuxArm64Deb = linuxArm64?.files.find((file) =>
    isLinuxDebFile(file, 'arm64'),
  );
  const arm64File = pickPreferredMacFile(mac?.files.filter(isArm64File) ?? []);
  const intelFile = pickPreferredMacFile(
    mac?.files.filter((file) => !isArm64File(file)) ?? [],
  );
  const installer = win?.files.find(
    (file) =>
      file.filename.toLowerCase().endsWith('.exe') &&
      !/(?:^|[-_.])(?:arm64|aarch64|ia32|x86)(?:[-_.]|$)/i.test(file.filename),
  );
  // Each channel names its own platform's newest build: a release can skip a
  // platform, and that platform's previous build stays the right download.
  const platforms: DesktopDownloadInfo['platforms'] = {};

  if (mac) {
    if (arm64File) {
      platforms.macArm64 = toDownloadPlatform(arm64File, mac.version);
    }
    if (intelFile) {
      platforms.macIntel = toDownloadPlatform(intelFile, mac.version);
    }
  }

  if (win && installer) {
    platforms.windowsX64 = toDownloadPlatform(installer, win.version);
  }

  if (linux && linuxDeb) {
    platforms.linuxX64 = {
      ...toDownloadPlatform(linuxDeb, linux.version),
      ...getLinuxDownloadCompanions(linuxDeb.url, linuxDeb.filename),
    };
  }

  // ARM64 is advisory, so a failed build leaves its channel behind x64 rather
  // than failing the release. Hide that leftover build instead of offering it.
  if (
    linuxArm64 &&
    linuxArm64Deb &&
    (!linuxDeb || linuxArm64.version === linux?.version)
  ) {
    platforms.linuxArm64 = {
      ...toDownloadPlatform(linuxArm64Deb, linuxArm64.version),
      ...getLinuxDownloadCompanions(linuxArm64Deb.url, linuxArm64Deb.filename),
    };
  }

  const version = newestVersion(platforms);
  if (version === undefined) {
    throw new DesktopDownloadServiceError(
      502,
      'Unable to resolve desktop release metadata.',
    );
  }

  const value: DesktopDownloadInfo = { version, platforms };
  if (archLinuxX64 !== undefined) {
    value.archLinuxX64 = archLinuxX64;
  }
  downloadCache.set(cacheKey, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  return applyPlatformGating(value, includeWindowsX64);
}
