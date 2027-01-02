import { dirname, join } from 'node:path';
import {
  managedWorkingFolders,
  mayExemptSessionFolder,
} from '@canopy/core-runtime/node/agent/approvals/data-root-protection';
import type { ApprovalCheck } from '../../types';
import {
  createApprovalCanonicalizer,
  type CanonicalApprovalCheck,
} from './canonicalize';
import { resolveExistingAncestorPath } from './paths';

export interface DataRootApprovalProtection {
  canonicalizeCheck(check: ApprovalCheck): Promise<CanonicalApprovalCheck>;
  protectedFileWritePaths(): Promise<string[]>;
  canonicalFileNames(files: readonly string[]): Promise<string[]>;
  exemptFolders(folders: readonly (string | undefined)[]): Promise<string[]>;
}

export function createDataRootApprovalProtection(options: {
  readonly dataRoot: string;
  readonly cwd: string;
  readonly projectPath?: string;
}): DataRootApprovalProtection {
  const { dataRoot, cwd, projectPath } = options;
  let canonicalDataRoot: Promise<string> | undefined;
  function canonicalRoot(): Promise<string> {
    canonicalDataRoot ??= resolveExistingAncestorPath(dataRoot, cwd).then(
      (root) => {
        if (!root) throw new Error('Approval policy paths are unreadable.');
        return root;
      },
    );
    return canonicalDataRoot;
  }
  const { canonicalizeCheck, canonicalProtectedFileWritePaths } =
    createApprovalCanonicalizer(
      cwd,
      async () => {
        const root = await canonicalRoot();
        return [root, join(root, '**')];
      },
      undefined,
      undefined,
      undefined,
      {
        fileWrite: () => [
          join(dataRoot, 'preferences.json'),
          ...(projectPath === undefined
            ? []
            : [
                projectPath,
                join(dirname(projectPath), 'CLAUDE.md'),
                join(dirname(projectPath), 'AGENTS.md'),
              ]),
        ],
        writeOnly: () => [],
      },
    );
  return {
    canonicalizeCheck,
    protectedFileWritePaths: canonicalProtectedFileWritePaths,
    canonicalFileNames: (files) =>
      createApprovalCanonicalizer(
        cwd,
        () => Promise.resolve([]),
        undefined,
        undefined,
        undefined,
        { fileWrite: () => [...files], writeOnly: () => [] },
      ).canonicalProtectedFileWritePaths(),
    async exemptFolders(folders): Promise<string[]> {
      const root = await canonicalRoot();
      const sessionFolders = await Promise.all(
        [cwd, ...folders]
          .filter((path): path is string => path !== undefined)
          .map((path) => resolveExistingAncestorPath(path, cwd)),
      );
      return [
        ...managedWorkingFolders(root),
        ...sessionFolders.filter(
          (folder): folder is string =>
            folder !== undefined && mayExemptSessionFolder(folder, root),
        ),
      ];
    },
  };
}
