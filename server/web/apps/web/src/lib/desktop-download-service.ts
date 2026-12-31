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
  url: string;
  filename: string;
  sizeBytes?: number;
  checksumsUrl?: string;
  cliArchiveUrl?: string;
  version: string;
}

export interface DesktopPackageRepository {
  guidePath: string;
}

export interface DesktopDownloadInfo {
  version: string;
  archLinuxX64?: DesktopPackageRepository;
  platforms: {
    macArm64?: DesktopDownloadPlatform;
    macIntel?: DesktopDownloadPlatform;
    windowsX64?: DesktopDownloadPlatform;
    linuxX64?: DesktopDownloadPlatform;
    linuxArm64?: DesktopDownloadPlatform;
  };
}

export type DesktopReleaseStream = 'stable' | 'internal';

export interface StableDesktopDownloadResponse extends DesktopDownloadInfo {
  stream: 'stable';
}

export interface InternalDesktopDownloadResponse {
  stream: 'internal';
  releasesUrl: string;
}

export type DesktopDownloadResponse =
  | StableDesktopDownloadResponse
  | InternalDesktopDownloadResponse;

const CACHE_TTL_MS = 5 * 60 * 1000;
const METADATA_TIMEOUT_MS = 5_000;

const DEFAULT_INTERNAL_RELEASES_URL = downloads.internalReleasesUrl;

export function getConfiguredReleaseStream(): DesktopReleaseStream {
  return process.env.CANOPY_RELEASE_STREAM?.trim() === 'internal' &&
    resolveInternalReleasesUrl() !== null
    ? 'internal'
    : 'stable';
}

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

export function getInternalReleasesUrl(): string {
  return resolveInternalReleasesUrl() ?? '';
}

interface ReleaseFileEntry {
  url: string;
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

const downloadCache = new Map<string, CacheEntry>();

export function clearDesktopDownloadCache(): void {
  downloadCache.clear();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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

function pickPreferredMacFile(
  files: ReleaseFileEntry[],
): ReleaseFileEntry | undefined {
  return (
    files.find((file) => file.filename.toLowerCase().endsWith('.dmg')) ??
    files.find((file) => file.filename.toLowerCase().endsWith('.zip'))
  );
}

function isLinuxDebFile(
  file: ReleaseFileEntry,
  architecture: 'x64' | 'arm64',
): boolean {
  const filename = file.filename.toLowerCase();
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

function getArchRepositoryDatabaseUrl(brand: DesktopDownloadBrand): string {
  return `${getReleaseHost()}/arch/${brand.id}/stable/x86_64/${brand.cliName}.db`;
}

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

export interface ResolveDesktopDownloadsOptions {
  includeWindowsX64?: boolean;
}

function applyPlatformGating(
  info: DesktopDownloadInfo,
  includeWindowsX64: boolean,
): DesktopDownloadInfo {
  if (includeWindowsX64 || info.platforms.windowsX64 === undefined) {
    return info;
  }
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
