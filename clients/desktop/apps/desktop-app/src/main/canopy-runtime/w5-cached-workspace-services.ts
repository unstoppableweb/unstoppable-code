import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { isW5DaemonFlipCompiled } from '../lib/w5-flip-gate';
import {
  defaultCoreWorkspaceReadServices,
  type CoreWorkspaceReadServices,
} from './core-workspace-adapter';
import { runDesktopW5CachedReadView } from './w5-read-cache-server';

export {
  registerDesktopW5ReadCacheServer,
  runDesktopW5CachedReadView,
} from './w5-read-cache-server';

export function isDesktopW5ReadCacheSelected(): boolean {
  return hostPlatformOperatingSystem() !== 'win32' && isW5DaemonFlipCompiled();
}

export function createDesktopW5CachedWorkspaceServices():
  | CoreWorkspaceReadServices
  | undefined {
  if (!isDesktopW5ReadCacheSelected()) return undefined;
  return {
    ...defaultCoreWorkspaceReadServices(),
    readView: runDesktopW5CachedReadView,
  };
}
