import { basename, dirname, normalize, parse, sep } from 'node:path';

const TRAILING_SEPARATORS = sep === '\\' ? /[\\/]+$/ : /\/+$/;

export function normalizeDestinationRoot(raw: string): string {
  const normalized = normalize(raw);
  return normalized === parse(normalized).root
    ? normalized
    : normalized.replace(TRAILING_SEPARATORS, '');
}

export function isDestinationEntry(root: string, path: string): boolean {
  return (
    path !== root &&
    normalize(path) === path &&
    dirname(path) === root &&
    basename(path) !== ''
  );
}
