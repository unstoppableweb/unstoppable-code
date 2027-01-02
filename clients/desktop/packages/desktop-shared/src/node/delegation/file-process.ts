import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  DELEGATION_FILE_DEFAULT_BYTES,
  NativeDelegationFiles,
  validDelegationFileBytes,
  type DelegationFileLimits,
} from './file-access';
import { delegationWorkspaceHost } from './workspace-host';

export const DELEGATION_FILE_HELPER_MISSING_MESSAGE =
  'The bundled delegated file helper is missing or invalid. Reinstall the app to restore it.';

export function delegationFileBinary(): string {
  return delegationWorkspaceHost().fileHelper();
}

export async function delegationFileBoundaryAvailable(): Promise<boolean> {
  const hostOs = hostOperatingSystem();
  if (!hostOs) return false;
  try {
    const stat = await fs.lstat(delegationFileBinary());
    if (!stat.isFile() || stat.nlink !== 1 || stat.size <= 0) return false;
    return hostOs === 'win32' || (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

export async function canonicalDelegationRoot(
  directory: string,
): Promise<string> {
  const platform = hostPlatformOperatingSystem();
  const canonical = await fs.realpath(directory);
  const absolute = path.resolve(directory);
  if (platform === 'win32') {
    for (let current = absolute; ; current = path.dirname(current)) {
      if ((await fs.lstat(current)).isSymbolicLink())
        throw new Error('Delegation roots cannot traverse symbolic links');
      if (path.dirname(current) === current) break;
    }
    return canonical;
  }
  const expected =
    platform === 'darwin'
      ? absolute.replace(/^\/(var|tmp)(?=\/|$)/, '/private/$1')
      : absolute;
  if (canonical !== expected)
    throw new Error('Delegation roots cannot traverse symbolic links');
  return canonical;
}

export async function openDelegationFiles(
  directory: string,
  signal: AbortSignal,
  limits: DelegationFileLimits = {},
): Promise<NativeDelegationFiles> {
  if (!validDelegationFileBytes(limits.fileBytes))
    throw new Error('Invalid delegated file bound.');
  return openNativeFiles(directory, signal, limits);
}

async function openNativeFiles(
  directory: string,
  signal: AbortSignal,
  limits: DelegationFileLimits,
): Promise<NativeDelegationFiles> {
  const canonical = await canonicalDelegationRoot(directory);
  if (signal.aborted)
    throw new Error('The delegated file boundary is unavailable');
  if (!(await delegationFileBoundaryAvailable()))
    throw new Error(DELEGATION_FILE_HELPER_MISSING_MESSAGE);
  const hostOs = hostPlatformOperatingSystem();
  const environment: Record<string, string> = {
    PATH: '',
    LANG: 'en_US.UTF-8',
    TMPDIR: os.tmpdir(),
    TMP: os.tmpdir(),
    TEMP: os.tmpdir(),
  };
  if (hostOs === 'win32') {
    const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT;
    if (!systemRoot || !path.isAbsolute(systemRoot))
      throw new Error('Windows system directory is unavailable');
    environment.SystemRoot = systemRoot;
    environment.WINDIR = systemRoot;
  }
  const child = delegationWorkspaceHost().spawn({
    command: delegationFileBinary(),
    args:
      limits.fileBytes === undefined ||
      limits.fileBytes === DELEGATION_FILE_DEFAULT_BYTES
        ? [canonical]
        : [canonical, String(limits.fileBytes)],
    cwd: canonical,
    env: environment,
    signal,
  });
  child.stdin.on('error', () => undefined);
  child.on('error', () => undefined);
  const exited = new Promise<void>((resolve) =>
    child.once('exit', () => resolve()),
  );
  return NativeDelegationFiles.open(
    {
      stdin: child.stdin,
      stdout: child.stdout,
      exited,
      terminate: () => {
        child.kill(hostOs === 'win32' ? 'SIGKILL' : 'SIGTERM');
      },
    },
    signal,
    limits,
    hostOs,
  );
}
