import { app } from 'electron';
import { createLocalSandboxStore } from '@canopy/core-platform/local-sandbox/store';

export function createDesktopLocalSandboxStore(
  dataRoot: string,
): ReturnType<typeof createLocalSandboxStore> {
  return createLocalSandboxStore({
    dataRoot,
    sessionDataDir: () => app.getPath('sessionData'),
    userDataDir: () => app.getPath('userData'),
  });
}
