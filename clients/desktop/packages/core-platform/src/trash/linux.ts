import type { PlatformExecutionProcessServices } from '@canopy/core-runtime';
import { runTrashHelper, type TrashHelperLimits } from './helper';
import type { TrashAttempt, TrashAttempter } from './trash';

const GIO = ['/usr/bin/gio', '/bin/gio'];
const HOST_VARIABLES = ['HOME', 'XDG_DATA_HOME'] as const;

const MISSING = 'Trash needs gio, which is missing.';
const NO_TRASH = 'This location has no trash.';
const REFUSED = 'gio refused to move the entry to the trash.';
const UNREPORTED = 'The trash helper ended without a report.';

const NO_TRASH_MESSAGE =
  /trash directory|not supported|across filesystem boundaries/i;

export function linuxTrashCommand(
  executable: string,
  entry: string,
  host: Readonly<Record<string, string | undefined>>,
): {
  readonly executable: string;
  readonly args: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
} {
  const environment: Record<string, string> = {
    PATH: '/usr/bin:/bin',
    LC_ALL: 'C',
    GIO_USE_VFS: 'local',
  };
  for (const name of HOST_VARIABLES) {
    const value = host[name];
    if (value !== undefined && value !== '' && !value.includes('\0'))
      environment[name] = value;
  }
  return { executable, args: ['trash', entry], environment };
}

export function parseLinuxTrashReport(
  code: number | null,
  stderr: string,
  entry: string,
): TrashAttempt {
  if (code === 0) return { kind: 'moved' };
  if (code === null) return { kind: 'unfinished', reason: UNREPORTED };
  return NO_TRASH_MESSAGE.test(stderr.split(entry).join(''))
    ? { kind: 'refused', code: 'unavailable', reason: NO_TRASH }
    : { kind: 'refused', code: 'failed', reason: REFUSED };
}

export function linuxTrashBackend(options: {
  readonly exists: (path: string) => boolean;
  readonly processes: () => PlatformExecutionProcessServices;
  readonly environment: () => Readonly<Record<string, string | undefined>>;
  readonly limits?: TrashHelperLimits;
}): () => TrashAttempter | string {
  let executable: string | undefined;
  return () => {
    executable ??= GIO.find(options.exists);
    const gio = executable;
    if (gio === undefined) return MISSING;
    return async (entry) => {
      const report = await runTrashHelper(
        options.processes(),
        linuxTrashCommand(gio, entry, options.environment()),
        options.limits,
      );
      if (report.kind !== 'exited')
        return { kind: 'unfinished', reason: UNREPORTED };
      return parseLinuxTrashReport(report.code, report.stderr, entry);
    };
  };
}
