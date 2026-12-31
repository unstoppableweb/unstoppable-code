import { sep } from 'node:path';

export function isSafeFilesystemRelativePath(
  value: string,
  maxLength = 4096,
): boolean {
  return (
    value.length > 0 &&
    value.length <= maxLength &&
    !value.startsWith('/') &&
    (sep !== '\\' || !value.includes('\\')) &&
    !value.includes('\0') &&
    !value.split('\\').includes('..') &&
    !/^[A-Za-z]:/.test(value) &&
    value
      .split('/')
      .every((segment) => segment !== '' && segment !== '.' && segment !== '..')
  );
}
