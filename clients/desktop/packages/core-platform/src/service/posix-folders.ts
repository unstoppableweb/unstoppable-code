import * as fs from 'node:fs/promises';
import { userInfo } from 'node:os';
import * as path from 'node:path';
import {
  lstatIfPresent,
  ServiceLayoutError,
} from '@canopy/core-runtime/node/service/layout';

export interface PosixFolderLookups {
  readonly groupMembers: (gid: number) => Promise<readonly string[] | null>;
  readonly primaryUsers: (gid: number) => Promise<readonly number[] | null>;
  readonly extendedAcl: (folder: string) => Promise<boolean>;
}

interface FolderUser {
  readonly uid: number;
  readonly gid: number;
  readonly name: string;
}

async function isOwnPrivateGroup(
  gid: number,
  user: FolderUser,
  lookups: PosixFolderLookups,
): Promise<boolean> {
  if (gid !== user.gid) return false;
  const members = await lookups.groupMembers(gid);
  if (members === null || members.some((member) => member !== user.name))
    return false;
  const primary = await lookups.primaryUsers(gid);
  return primary !== null && primary.every((uid) => uid === user.uid);
}

interface FolderWalk {
  readonly user: FolderUser;
  readonly realHome: string | null;
  readonly lookups: PosixFolderLookups;
}

function isWithin(folder: string, parent: string): boolean {
  return folder === parent || folder.startsWith(`${parent}${path.sep}`);
}

async function assertFoldersPrivate(
  leaf: string,
  leafExists: boolean,
  walk: FolderWalk,
): Promise<void> {
  const { user, realHome, lookups } = walk;
  const stop =
    realHome !== null && isWithin(leaf, realHome)
      ? realHome
      : path.parse(leaf).root;
  for (let at = leaf; ; at = path.dirname(at)) {
    const stat = await fs.stat(at);
    const sticky = (stat.mode & 0o1000) !== 0 && !(at === leaf && leafExists);
    const othersWrite =
      !sticky &&
      ((stat.mode & 0o002) !== 0 ||
        ((stat.mode & 0o020) !== 0 &&
          !(
            (await isOwnPrivateGroup(stat.gid, user, lookups)) &&
            !(await lookups.extendedAcl(at))
          )));
    if ((stat.uid !== user.uid && stat.uid !== 0) || othersWrite)
      throw new ServiceLayoutError(
        `Other accounts can change ${at}, so the service could be made to run their program. Make it writable only by you, then try again.`,
      );
    if (at === stop || path.dirname(at) === at) return;
  }
}

const MAX_LINKS = 40;

function pathNames(relative: string): string[] {
  return relative.split(path.sep).filter((name) => name !== '' && name !== '.');
}

async function resolveCheckedFolder(
  folder: string,
  home: string,
  walk: FolderWalk,
): Promise<{ readonly real: string; readonly exists: boolean }> {
  const wanted = path.resolve(folder);
  const { realHome } = walk;
  const spelledHome = path.resolve(home);
  let at = path.parse(wanted).root;
  let pending = pathNames(path.relative(at, wanted));
  if (realHome !== null && isWithin(wanted, spelledHome)) {
    at = realHome;
    pending = pathNames(path.relative(spelledHome, wanted));
  } else if (realHome !== null && isWithin(wanted, realHome)) {
    at = realHome;
    pending = pathNames(path.relative(realHome, wanted));
  }
  let linked = 0;
  for (let links = 0; pending.length > 0;) {
    const name = pending.shift() ?? '.';
    const fromLink = linked > 0;
    if (fromLink) linked -= 1;
    if (name === '..') {
      at = path.dirname(at);
      continue;
    }
    const next = path.join(at, name);
    const stat = await lstatIfPresent(next);
    if (stat === null && fromLink)
      throw new ServiceLayoutError(
        `A link on the way to ${folder} points at ${next}, which doesn't exist. Create that folder or change the link, then try again.`,
      );
    if (stat === null) return { real: at, exists: false };
    if (!stat.isSymbolicLink()) {
      at = next;
      continue;
    }
    links += 1;
    if (links > MAX_LINKS)
      throw new ServiceLayoutError(`Too many links in ${folder}`);
    await assertFoldersPrivate(at, true, walk);
    const target = await fs.readlink(next);
    if (path.isAbsolute(target)) at = path.parse(target).root;
    const names = pathNames(target);
    pending = [...names, ...pending];
    linked += names.length;
  }
  return { real: at, exists: true };
}

export async function assertPosixFolderPrivate(
  folder: string,
  home: string,
  lookups: PosixFolderLookups,
): Promise<string> {
  if (process.getuid === undefined || process.getgid === undefined)
    throw new ServiceLayoutError(
      `This system doesn't say which account runs this CLI, so ${folder} can't be checked.`,
    );
  const walk: FolderWalk = {
    user: {
      uid: process.getuid(),
      gid: process.getgid(),
      name: userInfo().username,
    },
    realHome: await fs.realpath(home).catch(() => null),
    lookups,
  };
  const { real, exists } = await resolveCheckedFolder(folder, home, walk);
  await assertFoldersPrivate(real, exists, walk);
  return real;
}
