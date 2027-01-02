import { posix, sep, win32 } from 'node:path';
import { RemoteControlServiceError } from './remote-control-service-error';

export function normalizeFileTreeRelativePath(value: string): string {
  if (win32.isAbsolute(value) || /^[a-zA-Z]:/.test(value)) {
    throw new RemoteControlServiceError(
      'invalid_target',
      'Path must be relative.',
    );
  }
  const normalizedInput = sep === '\\' ? value.replace(/\\/g, '/') : value;
  if (posix.isAbsolute(normalizedInput)) {
    throw new RemoteControlServiceError(
      'invalid_target',
      'Path must be relative.',
    );
  }
  if (
    normalizedInput.split('/').some((segment) => segment === '..') ||
    value.split('\\').includes('..')
  ) {
    throw new RemoteControlServiceError(
      'invalid_target',
      'Path cannot traverse outside the worktree.',
    );
  }
  const normalized = posix.normalize(normalizedInput);
  if (normalized === '.') {
    return '';
  }
  const segments = normalized.split('/').filter(Boolean);
  return segments.join('/');
}
