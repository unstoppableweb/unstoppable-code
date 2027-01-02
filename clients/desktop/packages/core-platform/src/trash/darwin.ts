import type { PlatformExecutionProcessServices } from '@canopy/core-runtime';
import { runTrashHelper, type TrashHelperLimits } from './helper';
import type { TrashAttempt } from './trash';

const SCRIPT = String.raw`
ObjC.import('Foundation');
function run(argv) {
  if (argv.length !== 1) return 'usage';
  const url = $.NSURL.fileURLWithPathIsDirectory(decodeURIComponent(argv[0]), false);
  const moved = $(), error = $();
  if ($.NSFileManager.defaultManager.trashItemAtURLResultingItemURLError(url, moved, error)) {
    let location = '';
    try { location = moved.path.js; } catch (e) {}
    return 'moved ' + encodeURIComponent(location);
  }
  return 'refused ' + error.code + ' ' + encodeURIComponent(error.domain.js);
}
`;

const OSASCRIPT = '/usr/bin/osascript';
const ENVIRONMENT: Readonly<Record<string, string>> = { LC_ALL: 'C' };
const COCOA = 'NSCocoaErrorDomain';
const FEATURE_UNSUPPORTED = 3328;

const NO_TRASH = 'This volume has no trash.';
const REFUSED = 'macOS refused to move the entry to the trash.';
const UNREPORTED = 'The trash helper ended without a report.';

export type DarwinTrashAttempt =
  | Exclude<TrashAttempt, { readonly kind: 'moved' }>
  | { readonly kind: 'moved'; readonly location?: string };

export function darwinTrashCommand(entry: string): readonly string[] {
  return ['-l', 'JavaScript', '-e', SCRIPT, encodeURIComponent(entry)];
}

function decoded(text: string): string | null {
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
}

export function parseDarwinTrashReport(stdout: string): DarwinTrashAttempt {
  const moved = /^moved (\S*)\n?$/.exec(stdout);
  const location = moved?.[1] === undefined ? null : decoded(moved[1]);
  if (location === '') return { kind: 'moved' };
  if (location !== null && location.startsWith('/'))
    return { kind: 'moved', location };
  const refused = /^refused (-?\d+) (\S+)\n?$/.exec(stdout);
  if (refused?.[1] !== undefined && refused[2] !== undefined) {
    const unsupported =
      Number(refused[1]) === FEATURE_UNSUPPORTED &&
      decoded(refused[2]) === COCOA;
    return unsupported
      ? { kind: 'refused', code: 'unavailable', reason: NO_TRASH }
      : { kind: 'refused', code: 'failed', reason: REFUSED };
  }
  return { kind: 'unfinished', reason: UNREPORTED };
}

export async function darwinTrashAttempt(
  processes: PlatformExecutionProcessServices,
  entry: string,
  limits?: TrashHelperLimits,
): Promise<DarwinTrashAttempt> {
  const report = await runTrashHelper(
    processes,
    {
      executable: OSASCRIPT,
      args: darwinTrashCommand(entry),
      environment: ENVIRONMENT,
    },
    limits,
  );
  if (report.kind !== 'exited' || report.code !== 0)
    return { kind: 'unfinished', reason: UNREPORTED };
  return parseDarwinTrashReport(report.stdout);
}
