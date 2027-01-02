import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { delegationHostOperatingSystem as hostOperatingSystem } from './delegation-host-ports';

const BROAD_PRINCIPALS = new Set([
  'WD',
  'S-1-1-0',
  'AN',
  'S-1-5-7',
  'IU',
  'S-1-5-4',
  'AU',
  'S-1-5-11',
  'BU',
  'S-1-5-32-545',
  'BG',
  'S-1-5-32-546',
]);

const ALLOW_TYPES = new Set(['A', 'OA', 'XA', 'ZA']);

const DACL_HEADER =
  /^(?:O:(?:S-[0-9-]+|[A-Z]{2}))?(?:G:(?:S-[0-9-]+|[A-Z]{2}))?D:([A-Z_]*?)(?=\(|S:|$)/;

function malformed(): Error {
  return new Error('Unreadable Windows security descriptor');
}

function daclEntries(sddl: string): { flags: string; entries: string[] } {
  const header = DACL_HEADER.exec(sddl);
  if (!header) throw malformed();
  const entries: string[] = [];
  let index = header[0].length;
  while (sddl[index] === '(') {
    let depth = 0;
    let end = index;
    for (; end < sddl.length; end += 1) {
      if (sddl[end] === '(') depth += 1;
      else if (sddl[end] === ')' && --depth === 0) break;
    }
    if (depth !== 0) throw malformed();
    entries.push(sddl.slice(index + 1, end));
    index = end + 1;
  }
  if (index !== sddl.length && !sddl.startsWith('S:', index)) throw malformed();
  return { flags: header[1], entries };
}

export function broadAllowEntries(sddl: string): string[] {
  const { flags, entries } = daclEntries(sddl);
  if (flags.includes('NO_ACCESS_CONTROL')) return ['NO_ACCESS_CONTROL'];
  const broad: string[] = [];
  for (const entry of entries) {
    const fields = entry.split(';');
    if (fields.length < 6) throw malformed();
    if (ALLOW_TYPES.has(fields[0]) && BROAD_PRINCIPALS.has(fields[5]))
      broad.push(entry);
  }
  return broad;
}

export type WindowsAclReader = (directory: string) => Promise<string>;

export const readWindowsDirectorySddl: WindowsAclReader = async (directory) => {
  const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT;
  if (!systemRoot || !path.win32.isAbsolute(systemRoot))
    throw new Error('Windows system directory is unavailable');
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'delegation-acl-'));
  try {
    const saved = path.join(scratch, 'acl');
    await promisify(execFile)(
      path.win32.join(systemRoot, 'System32', 'icacls.exe'),
      [directory, '/save', saved, '/q'],
      { timeout: 10_000, windowsHide: true },
    );
    const lines = (await fs.readFile(saved))
      .toString('utf16le')
      .replace(/^\uFEFF/, '')
      .split(/\r?\n/);
    const sddl = lines.find((line) => /^[OGDS]:/.test(line));
    if (!sddl) throw new Error('Unreadable Windows security descriptor');
    return sddl;
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
};

const verified = new Set<string>();

export async function assertPrivateDirectoryAcl(
  directory: string,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly readSddl?: WindowsAclReader;
  } = {},
): Promise<void> {
  if ((options.platform ?? hostOperatingSystem()) !== 'win32') return;
  const before = await fs.lstat(directory, { bigint: true });
  const key = `${path.win32.resolve(directory).toLowerCase()}|${String(before.dev)}:${String(before.ino)}`;
  if (verified.has(key)) return;
  const sddl = await (options.readSddl ?? readWindowsDirectorySddl)(directory);
  if (broadAllowEntries(sddl).length)
    throw new Error('Delegation storage directory is not private');
  const after = await fs.lstat(directory, { bigint: true });
  if (
    !after.isDirectory() ||
    after.dev !== before.dev ||
    after.ino !== before.ino
  )
    throw new Error('Delegation storage directory changed during the scan');
  verified.add(key);
}

export const WINDOWS_RENAME_ATTEMPTS = 10;

export async function renameWithRetry(
  from: string,
  to: string,
  attempts = hostOperatingSystem() === 'win32' ? WINDOWS_RENAME_ATTEMPTS : 1,
  rename: (from: string, to: string) => Promise<void> = fs.rename,
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? error.code
          : undefined;
      if (
        attempt >= attempts ||
        (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')
      )
        throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
    }
  }
}
