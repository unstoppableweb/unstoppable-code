import { loadRequiredNodeModule } from '@canopy/desktop-shared/node/lib/packaged-module-loader';

interface ElectronShellModule {
  shell?: {
    openExternal(url: string): Promise<void>;
  };
}

function isElectronShellModule(value: unknown): value is ElectronShellModule {
  if (typeof value !== 'object' || value === null || !('shell' in value)) {
    return false;
  }

  const { shell } = value;
  return (
    typeof shell === 'object' &&
    shell !== null &&
    'openExternal' in shell &&
    typeof shell.openExternal === 'function'
  );
}

export async function openExternalUrl(url: string): Promise<void> {
  const electronModule = loadRequiredNodeModule<ElectronShellModule>({
    moduleId: 'electron',
    requireFrom: __filename,
    validate: isElectronShellModule,
  });
  const electronShell = electronModule.shell;
  if (!electronShell) {
    throw new Error('Electron shell API is unavailable.');
  }
  const { markExternalOpenLoopGuard } = await import('../lib/open-external');
  const rollbackLoopGuard = markExternalOpenLoopGuard(url);
  try {
    await electronShell.openExternal(url);
  } catch (error) {
    rollbackLoopGuard?.();
    throw error;
  }
}
