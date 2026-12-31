import type { BigIntStats } from 'node:fs';
import { lstat, statfs } from 'node:fs/promises';
import type { PlatformPermissionResult } from '@canopy/core-runtime';

export interface PrivateDirectoryMemory {
  isPrivate(
    path: string,
    verify: () => Promise<PlatformPermissionResult>,
  ): Promise<boolean>;
}

const sameOwnerAndMode = (a: BigIntStats, b: BigIntStats): boolean =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.uid === b.uid &&
  a.gid === b.gid &&
  a.mode === b.mode;

const unchanged = (a: BigIntStats, b: BigIntStats): boolean =>
  sameOwnerAndMode(a, b) && a.ctimeNs === b.ctimeNs;

async function isOnApfs(path: string): Promise<boolean> {
  const [volume, system] = await Promise.all([statfs(path), statfs('/')]);
  return volume.type === system.type;
}

export function createPrivateDirectoryMemory(): PrivateDirectoryMemory {
  const remembered = new Map<string, BigIntStats>();
  return {
    async isPrivate(path, verify): Promise<boolean> {
      try {
        const before = await lstat(path, { bigint: true });
        const known = remembered.get(path);
        if (known && unchanged(known, before)) return true;
        remembered.delete(path);
        const result = await verify();
        if (result.state !== 'private' || result.accepted) return false;
        const reliable = await isOnApfs(path).catch(() => false);
        const after = await lstat(path, { bigint: true });
        if (!sameOwnerAndMode(before, after)) return false;
        if (reliable && unchanged(before, after)) remembered.set(path, after);
        return true;
      } catch {
        remembered.delete(path);
        return false;
      }
    },
  };
}
