import { win32 } from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';

export function encodeCursorProjectDir(cwd: string): string {
  return cwd
    .replace(/[^a-zA-Z0-9]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function assertCursorHookPathBudget(
  profile: string,
  cwd: string,
  platform: NodeJS.Platform | null = hostOperatingSystem(),
): void {
  if (platform !== 'win32') return;
  const length = win32.join(
    profile,
    'projects',
    encodeCursorProjectDir(cwd),
  ).length;
  if (length >= 248) {
    throw new Error(
      `Couldn't start Cursor because its approval folder path is too long for Windows (${length} characters, maximum 247). Use a shorter data folder or workspace path, or choose another model.`,
    );
  }
}
