import type { PlatformOperatingSystem } from '@canopy/core-runtime';

/**
 * libuv's per-directory candidates: on Windows the name itself when it has an
 * extension, then `.com` and `.exe` (libuv ignores PATHEXT; `.cmd` and `.bat`
 * need a shell, which spawn refuses). libuv's extension test is its first dot
 * followed by any character, so `a.b.` is tried as-is but `git.` is not, and
 * it adds the dot before an extension only when the name lacks a trailing one
 * (`git.` gives `git.com`). A directory ending in `\`, `/` or `:` gets no
 * separator. On POSIX, the name. Joined literally, as libuv and execvp do:
 * normalizing `..` could pass a different file.
 */
export function candidatesIn(
  os: PlatformOperatingSystem,
  directory: string,
  name: string,
): string[] {
  const separator = os === 'win32' ? '\\' : '/';
  const trailing = os === 'win32' ? /[\\/:]$/ : /\/$/;
  const prefix = trailing.test(directory) ? directory : `${directory}${separator}`; // prettier-ignore
  if (os !== 'win32') return [`${prefix}${name}`];
  const dot = name.indexOf('.');
  const stem = name.endsWith('.') ? name : `${name}.`;
  const names = [
    ...(dot >= 0 && dot < name.length - 1 ? [name] : []),
    `${stem}com`,
    `${stem}exe`,
  ];
  return names.map((candidate) => `${prefix}${candidate}`);
}
