import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { hostOperatingSystem } from './host-platform';
import { registryQuery, windowsSystemRoot } from './user-environment/registry';

const READ_TIMEOUT_MS = 5_000;
const WINDOWS_BOOT_KEY =
  'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Memory Management\\PrefetchParameters';
const WINDOWS_BOOT_LINE = /^\s+BootId\s+REG_DWORD\s+0x([\da-f]{1,8})\s*$/im;
const IDENTITY = /^(?:[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}|windows-\d+)$/;

let known: string | null = null;

export function isBootIdentity(value: string | null): value is string {
  return value !== null && IDENTITY.test(value);
}

export function parseBootIdentity(
  os: PlatformOperatingSystem,
  text: string,
): string | null {
  const count = WINDOWS_BOOT_LINE.exec(text)?.[1];
  const windows =
    count === undefined ? null : `windows-${Number.parseInt(count, 16)}`;
  const identity = os === 'win32' ? windows : text.trim().toLowerCase();
  return isBootIdentity(identity) ? identity : null;
}

function readBootText(os: PlatformOperatingSystem): string {
  if (os === 'linux')
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8');
  if (os === 'darwin')
    return execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: READ_TIMEOUT_MS,
    });
  const { file, args, env, cwd } = registryQuery(
    windowsSystemRoot(process.env) ?? '',
    WINDOWS_BOOT_KEY,
  );
  return execFileSync(file, args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: READ_TIMEOUT_MS,
    windowsHide: true,
  });
}

export function readBootIdentity(): string | null {
  const os = hostOperatingSystem();
  if (known !== null || os === null) return known;
  try {
    known = parseBootIdentity(os, readBootText(os));
  } catch {
    return null;
  }
  return known;
}
