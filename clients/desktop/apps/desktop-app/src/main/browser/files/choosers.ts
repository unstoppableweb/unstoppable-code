import type { OpenDialogOptions } from 'electron';

export const FILE_CHOOSER_LIFETIME_MS = 10 * 60_000;

export function chooserDialogOptions(input: {
  multiple: boolean;
  directory?: boolean;
  accept?: string;
  title?: string;
}): OpenDialogOptions {
  const entries = (input.accept ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
  const extensions = entries.every((entry) => /^\.[a-z0-9]+$/.test(entry))
    ? Array.from(new Set(entries.map((entry) => entry.slice(1))))
    : [];
  return {
    ...(input.title ? { title: input.title } : {}),
    properties: input.directory
      ? ['openDirectory']
      : input.multiple
        ? ['openFile', 'multiSelections']
        : ['openFile'],
    ...(extensions.length > 0
      ? { filters: [{ name: 'Files', extensions }] }
      : {}),
  };
}
