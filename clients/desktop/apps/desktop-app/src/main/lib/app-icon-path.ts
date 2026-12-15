import { join, resolve } from 'node:path';

export interface ResolveDevResourcesPathOptions {
  baseDir: string;
  cwd?: string;
  pathExists: (path: string) => boolean;
}

export interface ResolveAppIconPathOptions {
  isDev: boolean;
  platform: NodeJS.Platform | null;
  resourcesPath: string;
  baseDir: string;
  cwd?: string;
  pathExists: (path: string) => boolean;
}

export function resolveDevResourcesPath(
  options: ResolveDevResourcesPathOptions,
): string {
  const cwd = options.cwd ?? process.cwd();
  const candidates = [
    resolve(cwd, 'apps/desktop-app/dev-resources'),
    resolve(cwd, 'dev-resources'),
    resolve(options.baseDir, '../../dev-resources'),
    resolve(options.baseDir, '../../apps/desktop-app/dev-resources'),
  ];
  return (
    candidates.find((candidate) => options.pathExists(candidate)) ??
    candidates[0]
  );
}

export function resolveAppIconPath(options: ResolveAppIconPathOptions): string {
  if (options.isDev) {
    const devResourcesPath = resolveDevResourcesPath({
      baseDir: options.baseDir,
      cwd: options.cwd,
      pathExists: options.pathExists,
    });
    switch (options.platform) {
      case 'darwin':
        return join(devResourcesPath, 'icon-dev-256.png');
      case 'win32':
        return join(devResourcesPath, 'icon-dev-full.ico');
      default:
        return join(devResourcesPath, 'icon-dev.png');
    }
  }

  const resourcesPath = options.resourcesPath;

  switch (options.platform) {
    case 'darwin':
      return join(resourcesPath, 'icon.icns');
    case 'win32':
      return join(resourcesPath, 'icon-full.ico');
    default:
      return join(resourcesPath, 'icon.png');
  }
}
