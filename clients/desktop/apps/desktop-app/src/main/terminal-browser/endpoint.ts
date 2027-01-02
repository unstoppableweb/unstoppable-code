import { constants } from 'node:fs';
import { lstat, mkdir, open, unlink } from 'node:fs/promises';
import { verifyDarwinDirectoryAcls } from '@canopy/core-platform';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { dirname } from 'node:path';
import type {
  PlatformEndpointListener,
  PlatformSocketEndpointServices,
  PlatformUnixSocketAddress,
} from '@canopy/core-runtime';

export async function ensureOwnerOnlyDirectory(
  directory: string,
): Promise<boolean> {
  let existing = directory;
  while (!(await exists(existing))) {
    const parent = dirname(existing);
    if (parent === existing) return false;
    existing = parent;
  }
  if (!(await hasSafeAncestors(existing))) return false;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const handle = await open(
    directory,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  ).catch(() => null);
  if (handle === null) return false;
  try {
    const stat = await handle.stat();
    if (!stat.isDirectory() || stat.uid !== process.getuid?.()) return false;
    if ((stat.mode & 0o077) !== 0) await handle.chmod(0o700);
    return true;
  } finally {
    await handle.close();
  }
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false,
  );
}

export async function hasSafeAncestors(path: string): Promise<boolean> {
  const uid = process.getuid?.();
  let child = path;
  let parent = dirname(child);
  while (parent !== child) {
    const [parentInfo, childInfo] = await Promise.all([
      lstat(parent),
      lstat(child),
    ]);
    if (parentInfo.uid !== uid && parentInfo.uid !== 0) return false;
    if (
      (parentInfo.mode & 0o022) !== 0 &&
      ((parentInfo.mode & 0o1000) === 0 || childInfo.uid !== uid)
    )
      return false;
    child = parent;
    parent = dirname(child);
  }
  return hostOperatingSystem() !== 'darwin' || (await hasNoGrantingAcls(path));
}

async function hasNoGrantingAcls(path: string): Promise<boolean> {
  const folders = [path];
  while (dirname(folders[folders.length - 1]) !== folders[folders.length - 1])
    folders.push(dirname(folders[folders.length - 1]));
  const opened = await Promise.all(
    folders.map((folder) =>
      open(folder, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null),
    ),
  );
  try {
    const entries = [];
    for (const handle of opened) {
      if (handle === null) return false;
      entries.push({ handle, observed: await handle.stat({ bigint: true }) });
    }
    return await verifyDarwinDirectoryAcls(entries);
  } finally {
    await Promise.all(
      opened.flatMap((handle) => (handle === null ? [] : [handle.close()])),
    );
  }
}

export async function bindEndpoint(
  endpoints: PlatformSocketEndpointServices,
  address: PlatformUnixSocketAddress,
  warn: (message: string) => void,
): Promise<PlatformEndpointListener<PlatformUnixSocketAddress> | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const bound = await endpoints.bind(address);
    if (bound.kind === 'bound') return bound.listener;
    const probe = await endpoints.probe(address);
    if (probe.state === 'absent') continue;
    if (probe.state !== 'refused') {
      warn(`socket address is ${probe.state}; terminal pages stay external`);
      return null;
    }
    if ((await endpoints.verifyIdentity(address, probe.identity)) !== 'match') {
      warn('leftover socket changed during recovery; not removed');
      return null;
    }
    await unlink(address.path);
  }
  warn('socket address is still in use; terminal pages stay external');
  return null;
}
