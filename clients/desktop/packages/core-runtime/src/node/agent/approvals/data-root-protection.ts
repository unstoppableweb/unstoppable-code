import { isAbsolute, join, relative, sep } from 'node:path';
import { WORKTREE_CHECKOUT_ROOT_DIRS } from '../../workspace/worktree-checkout-location';

export function managedWorkingFolders(root: string): string[] {
  return [
    ...WORKTREE_CHECKOUT_ROOT_DIRS.map((checkouts) =>
      join(root, 'workspaces', '*', checkouts, '*'),
    ),
    join(root, 'workspaces', '*', 'home'),
    join(root, 'app-workspaces', '*', 'home'),
    join(root, 'repos', '*'),
  ];
}

function isAtOrBelow(path: string, folder: string): boolean {
  const rest = relative(folder, path);
  return (
    rest === '' ||
    (rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest))
  );
}

export function mayExemptSessionFolder(folder: string, root: string): boolean {
  if (folder.includes('*') || isAtOrBelow(root, folder)) return false;
  return (
    !isAtOrBelow(folder, root) || relative(root, folder).split(sep).length >= 3
  );
}
