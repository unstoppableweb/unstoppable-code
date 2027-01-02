import { constants } from 'node:fs';
import { open, realpath, stat as statPath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import {
  BOT_DECISION_LIMITS,
  botDecisionArtifactFormat,
  type BotDecisionsReadArtifactResult,
} from '@canopy/protocol/canopy-core';

function inside(root: string, target: string): boolean {
  const between = relative(root, target);
  return (
    between.length > 0 &&
    !isAbsolute(between) &&
    between !== '..' &&
    !between.startsWith(`..${sep}`)
  );
}

async function stillAt(
  realRoot: string,
  path: string,
  realTarget: string,
  opened: { readonly dev: number; readonly ino: number },
): Promise<boolean> {
  const again = await realpath(join(realRoot, path)).catch(() => null);
  if (again !== realTarget) return false;
  const seen = await statPath(again).catch(() => null);
  return seen !== null && seen.dev === opened.dev && seen.ino === opened.ino;
}

export async function readBotDecisionArtifactFile(
  roots: readonly string[],
  path: string,
): Promise<BotDecisionsReadArtifactResult> {
  const format = botDecisionArtifactFormat(path);
  if (format === null) return { status: 'unreadable', reason: 'unsupported' };
  const limit = BOT_DECISION_LIMITS.artifactReadBytes;
  for (const root of roots) {
    let realRoot: string;
    let realTarget: string;
    try {
      realRoot = await realpath(root);
      realTarget = await realpath(join(realRoot, path));
    } catch {
      continue;
    }
    if (!inside(realRoot, realTarget)) continue;
    const handle = await open(
      realTarget,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    ).catch(() => null);
    if (handle === null) continue;
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) continue;
      if (!(await stillAt(realRoot, path, realTarget, stat))) continue;
      if (stat.size > limit)
        return { status: 'unreadable', reason: 'too_large' };
      const size = Math.min(stat.size, limit) + 1;
      const buffer = Buffer.alloc(size);
      const { bytesRead } = await handle.read(buffer, 0, size, 0);
      if (bytesRead > limit)
        return { status: 'unreadable', reason: 'too_large' };
      return {
        status: 'ok',
        format,
        content: buffer.toString('utf8', 0, bytesRead),
      };
    } finally {
      await handle.close();
    }
  }
  return { status: 'unreadable', reason: 'not_found' };
}
