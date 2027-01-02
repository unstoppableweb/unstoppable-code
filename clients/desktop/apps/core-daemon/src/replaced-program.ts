import { readlinkSync } from 'node:fs';

export function ownProgramReplaced(
  os: NodeJS.Platform = process.platform,
  link = '/proc/self/exe',
): boolean {
  if (os !== 'linux') return false;
  try {
    return readlinkSync(link).endsWith(' (deleted)');
  } catch {
    return false;
  }
}
