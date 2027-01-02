import { AppErrorErrnoSchema } from '@canopy/protocol/app-errors';
import { isErrnoException } from '../w5/maintenance-guards';

export function isUnreadablePathError(error: unknown): boolean {
  if (!isErrnoException(error)) return false;
  const { code } = error;
  return (
    AppErrorErrnoSchema.safeParse(code).success &&
    code !== 'ENOENT' &&
    code !== 'ENOTDIR' &&
    code !== 'ENAMETOOLONG'
  );
}
