export * from '@canopy/core-runtime/node/path-safety';

export function isWindowsNetworkOrDevicePath(pathValue: string): boolean {
  const windowsPath = pathValue.replace(/\//g, '\\');
  return (
    windowsPath.startsWith('\\\\') ||
    windowsPath.startsWith('\\??\\') ||
    windowsPath.toUpperCase().startsWith('\\GLOBALROOT\\')
  );
}
