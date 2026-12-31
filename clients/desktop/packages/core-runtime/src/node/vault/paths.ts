import { isAbsolute, join } from 'node:path';

export function resolveDaemonVaultFolder(secureDataRoot: string): string {
  if (!isAbsolute(secureDataRoot))
    throw new TypeError('The vault secure root must be absolute.');
  return join(secureDataRoot, 'vault');
}
