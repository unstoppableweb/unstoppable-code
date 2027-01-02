import type { DiffFileStatus } from '@canopy/ui-shared/components';

export function toDiffFileStatus(status: string): DiffFileStatus {
  const code = status.trim();
  const word = code.toLowerCase();
  switch (word) {
    case 'added':
    case 'modified':
    case 'deleted':
    case 'renamed':
    case 'copied':
    case 'unmerged':
    case 'type-changed':
    case 'untracked':
      return word;
  }
  if (code === '??') {
    return 'untracked';
  }
  switch (code) {
    case 'DD':
    case 'AU':
    case 'UD':
    case 'UA':
    case 'DU':
    case 'AA':
    case 'UU':
      return 'unmerged';
  }
  switch (code.charAt(0)) {
    case 'A':
      return 'added';
    case 'M':
      return 'modified';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    case 'C':
      return 'copied';
    case 'U':
      return 'unmerged';
    case 'T':
      return 'type-changed';
    case '?':
      return 'untracked';
    default:
      return 'unknown';
  }
}
