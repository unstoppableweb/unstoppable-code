import { constants } from 'node:fs';
import { access, lstat, readlink, realpath } from 'node:fs/promises';
import { posix } from 'node:path';
import {
  decodeDesktopString,
  hasDesktopControlCharacters,
  parseDesktopExec,
} from './linux-desktop-exec';
import {
  desktopFileIndex,
  desktopValues,
  linuxDataRoots,
  linuxExecutable,
  readDesktopText,
} from './linux-desktop-files';

export interface LinuxSnapBrowserOptions {
  readonly desktopDir: string;
  readonly binDir: string;
  readonly launcherLink: string;
  readonly launcherTargets: readonly string[];
  readonly trustedUid: number;
}

export const DEFAULT_LINUX_SNAP_BROWSER_OPTIONS: LinuxSnapBrowserOptions = {
  desktopDir: '/var/lib/snapd/desktop/applications',
  binDir: '/snap/bin',
  launcherLink: '/usr/bin/snap',
  launcherTargets: ['/usr/bin/snap', '/usr/lib/snapd/snapd'],
  trustedUid: 0,
};

interface SnapBrowserTarget {
  readonly kind: 'snap';
  readonly snapName: string;
  readonly command: string;
  readonly exec: string;
  readonly context: {
    readonly name: string;
    readonly icon: string;
    readonly file: string;
  };
}
type LinuxBrowserTarget =
  | {
      readonly kind: 'native';
      readonly command: string;
      readonly canonical: string;
      readonly args: string[];
    }
  | SnapBrowserTarget;

function unavailable(): Error {
  return new Error('The selected Linux browser entry is unavailable.');
}

async function trustedSnapTarget(
  desktopId: string,
  file: string,
  exec: string,
  context: SnapBrowserTarget['context'],
  tryExec: string | undefined,
  options: LinuxSnapBrowserOptions,
): Promise<SnapBrowserTarget> {
  const match =
    /^([a-z0-9](?:-?[a-z0-9])*)_([A-Za-z0-9](?:-?[A-Za-z0-9])*)\.desktop$/.exec(
      desktopId,
    );
  if (!match || match[1].length > 40) throw unavailable();
  const [, snapName, appName] = match;
  const command = posix.join(
    options.binDir,
    snapName === appName ? snapName : `${snapName}.${appName}`,
  );
  const prefix = `env BAMF_DESKTOP_FILE_HINT=${file} `;
  const stripped = exec.startsWith(prefix) ? exec.slice(prefix.length) : exec;
  const parsed = parseDesktopExec(stripped, context, {
    requireStandaloneTarget: true,
    urlTargetOnly: true,
  });
  if (
    !parsed ||
    parsed.command !== command ||
    (tryExec !== undefined && tryExec !== command)
  )
    throw unavailable();
  const link = await lstat(command);
  if (
    !link.isSymbolicLink() ||
    link.uid !== options.trustedUid ||
    (await readlink(command)) !== options.launcherLink
  )
    throw unavailable();
  const canonical = await realpath(command);
  if (!options.launcherTargets.includes(canonical)) throw unavailable();
  const binary = await lstat(canonical);
  if (
    !binary.isFile() ||
    binary.uid !== options.trustedUid ||
    (binary.mode & 0o111) === 0
  )
    throw unavailable();
  await access(canonical, constants.X_OK);
  return { kind: 'snap', snapName, command, exec: stripped, context };
}

export async function resolveLinuxBrowserTarget(
  input: {
    readonly desktopId: string;
    readonly ownDesktopId: string;
    readonly absolutePath: string;
  },
  options: LinuxSnapBrowserOptions = DEFAULT_LINUX_SNAP_BROWSER_OPTIONS,
): Promise<LinuxBrowserTarget> {
  if (input.desktopId === input.ownDesktopId) throw unavailable();
  const file = (await desktopFileIndex(linuxDataRoots())).get(input.desktopId);
  if (!file) throw unavailable();
  const snapEntry = posix.dirname(file) === options.desktopDir;
  if (snapEntry) {
    const directory = await lstat(options.desktopDir);
    const entry = await lstat(file);
    if (
      !directory.isDirectory() ||
      !entry.isFile() ||
      [directory, entry].some(
        (info) => info.uid !== options.trustedUid || (info.mode & 0o022) !== 0,
      )
    )
      throw unavailable();
  }
  const raw = await readDesktopText(file);
  if (raw === undefined) throw unavailable();
  const values = desktopValues(raw);
  const exec = values.get('Exec');
  const mimeTypes = (values.get('MimeType') ?? '').split(';');
  const name = decodeDesktopString(values.get('Name') ?? '');
  const icon = decodeDesktopString(values.get('Icon') ?? '');
  if (
    values.get('Type') !== 'Application' ||
    !exec ||
    values.get('Hidden') === 'true' ||
    values.get('Terminal') === 'true' ||
    !mimeTypes.some((type) =>
      ['x-scheme-handler/http', 'x-scheme-handler/https'].includes(type),
    ) ||
    name === undefined ||
    icon === undefined ||
    hasDesktopControlCharacters(name) ||
    hasDesktopControlCharacters(icon)
  )
    throw unavailable();
  const context = { name, icon, file };
  const tryExec = values.get('TryExec');
  if (snapEntry)
    return trustedSnapTarget(
      input.desktopId,
      file,
      exec,
      context,
      tryExec,
      options,
    );
  const parsed = parseDesktopExec(
    exec,
    { ...context, target: input.absolutePath },
    { requireStandaloneTarget: true },
  );
  if (!parsed) throw unavailable();
  const executable = await linuxExecutable(parsed.command);
  if (
    !executable ||
    executable.command.startsWith(`${options.binDir}/`) ||
    executable.canonical.startsWith(`${options.binDir}/`) ||
    /^(snap|snapd)$/.test(posix.basename(executable.canonical)) ||
    executable.canonical === (await realpath(process.execPath))
  )
    throw unavailable();
  if (tryExec !== undefined) {
    const decoded = decodeDesktopString(tryExec);
    if (!decoded || !(await linuxExecutable(decoded))) throw unavailable();
  }
  return { kind: 'native', ...executable, args: parsed.args };
}

export function snapLaunchArgs(
  target: SnapBrowserTarget,
  stagedPath: string,
): string[] {
  const parsed = parseDesktopExec(
    target.exec,
    { ...target.context, target: stagedPath },
    { requireStandaloneTarget: true, urlTargetOnly: true },
  );
  if (!parsed) throw unavailable();
  return parsed.args;
}
