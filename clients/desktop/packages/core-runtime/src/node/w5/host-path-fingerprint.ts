import { createHash } from 'node:crypto';
import { win32 } from 'node:path';

export type W5HostPathFlavor = 'posix' | 'win32';

const TOKEN_PREFIX = 'host-path:v1:sha256:';
const DRIVE_ROOTED = /^[A-Za-z]:[\\/]/;
const UNC_ROOTED = /^[\\/]{2}[^\\/]+[\\/]+[^\\/]+/;
const DEVICE_NAMESPACE = /^[\\/]{2}[?.][\\/]/;

export class W5HostPathProjectionError extends Error {
  constructor(readonly flavor: W5HostPathFlavor) {
    super(`A trusted ${flavor} host path must be an ordinary absolute path.`);
    this.name = 'W5HostPathProjectionError';
  }
}

function withoutTrailingSeparator(path: string, root: string): string {
  let end = path.length;
  while (end > root.length && (path[end - 1] === '/' || path[end - 1] === '\\'))
    end -= 1;
  return path.slice(0, end);
}

function normalizePosix(path: string): string {
  if (!path.startsWith('/') || path.includes('\0'))
    throw new W5HostPathProjectionError('posix');
  const segments = path
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.');
  return `/${segments.join('/')}`;
}

function normalizeWin32(path: string): string {
  if (
    (!DRIVE_ROOTED.test(path) && !UNC_ROOTED.test(path)) ||
    DEVICE_NAMESPACE.test(path) ||
    path.includes('\0')
  )
    throw new W5HostPathProjectionError('win32');
  const normalized = win32.normalize(path);
  const drive = /^[a-z]:/.test(normalized)
    ? `${normalized.charAt(0).toUpperCase()}${normalized.slice(1)}`
    : normalized;
  return withoutTrailingSeparator(drive, win32.parse(drive).root);
}

export function normalizeW5HostPath(
  path: string,
  flavor: W5HostPathFlavor,
): string {
  return flavor === 'posix' ? normalizePosix(path) : normalizeWin32(path);
}

export function projectW5HostPathFingerprint(
  path: string,
  flavor: W5HostPathFlavor,
): string {
  const normalized = normalizeW5HostPath(path, flavor);
  return `${TOKEN_PREFIX}${createHash('sha256')
    .update(`canopy.w5.host-path.v1\0${flavor}\0${normalized}`, 'utf8')
    .digest('hex')}`;
}
