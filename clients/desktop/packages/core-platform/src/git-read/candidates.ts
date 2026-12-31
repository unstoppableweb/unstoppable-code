import type { PlatformOperatingSystem } from '@canopy/core-runtime';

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
