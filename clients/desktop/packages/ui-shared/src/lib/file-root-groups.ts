import { COWORK_WORKSPACE_FILE_ROOT_ID } from '@canopy/protocol/ui-labels';

export type FileRootGroupKind =
  | 'git-repo'
  | 'workspace-root'
  | 'attachments'
  | 'standalone';

export interface FileRootIdentity {
  readonly id: string;
  readonly kind?: FileRootGroupKind;
}

const COWORK_MANAGED_STANDALONE_ROOT_IDS: ReadonlySet<string> = new Set([
  'notes',
  'prompts',
]);

export interface FileRootGroups<Root> {
  readonly primary: readonly Root[];
  readonly appManaged: readonly Root[];
}

export function isCoworkWorkspaceFileRoot(root: FileRootIdentity): boolean {
  return (
    root.id === COWORK_WORKSPACE_FILE_ROOT_ID && root.kind === 'standalone'
  );
}

export function partitionFileRoots<Root>(
  roots: readonly Root[],
  identify: (root: Root) => FileRootIdentity,
): FileRootGroups<Root> {
  const identities = roots.map(identify);
  const coworkRoots = identities.filter(isCoworkWorkspaceFileRoot).length;
  if (coworkRoots !== 1) return { primary: roots, appManaged: [] };
  const primary: Root[] = [];
  const appManaged: Root[] = [];
  roots.forEach((root, index) => {
    const identity = identities[index];
    const managed =
      identity !== undefined &&
      (identity.kind === 'attachments' ||
        (identity.kind === 'standalone' &&
          COWORK_MANAGED_STANDALONE_ROOT_IDS.has(identity.id)));
    (managed ? appManaged : primary).push(root);
  });
  return { primary, appManaged };
}
