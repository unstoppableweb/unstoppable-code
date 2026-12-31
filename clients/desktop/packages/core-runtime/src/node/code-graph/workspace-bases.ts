import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  readCodeGraphWorkspaceRepositories,
  type CodeGraphWorkspaceSourceOverlay,
} from './workspace-sources';

const FINGERPRINT = /^[a-f0-9]{64}$/;

export interface CodeGraphWorkspaceBaseIdentity {
  readonly repoId: string;
  readonly canonicalRepoRoot: string;
  readonly customLanguagesFingerprint: string;
}

export interface CodeGraphWorkspaceBaseReadPorts {
  readonly dataRoot: string;
  readonly paths: {
    join(this: void, ...parts: string[]): string;
    isAbsolute(this: void, value: string): boolean;
  };
  canonicalRepoRoot(this: void, configured: string): Promise<string>;
  readonly canopyJson: CodeGraphWorkspaceSourceOverlay['canopyJson'];
  base(
    this: void,
    identity: CodeGraphWorkspaceBaseIdentity,
  ): Promise<{
    key: string;
    shadowDir: string;
    published: { dbPath: string; gitHead: string | null } | null;
  }>;
  checkoutHead(this: void, directory: string): Promise<string | null>;
  buildState(this: void, key: string): 'idle' | 'queued' | 'running';
}

export interface CodeGraphWorkspaceBaseGraphRead {
  key: string;
  buildState: 'idle' | 'queued' | 'running';
  published: {
    dbPath: string;
    behindCheckout(): Promise<boolean>;
  } | null;
}

export type CodeGraphWorkspaceBasesRead =
  | {
      prepared: true;
      repositories: readonly {
        repoId: string;
        graph(): Promise<CodeGraphWorkspaceBaseGraphRead>;
      }[];
    }
  | { prepared: false; repoIds: readonly string[] };

export async function readCodeGraphWorkspaceFingerprint(
  dataRoot: string,
  workspaceId: string,
  join: (this: void, ...parts: string[]) => string,
): Promise<string | null> {
  const fingerprint = await readFile(
    join(
      dataRoot,
      'code-graph-workspace-fingerprints',
      createHash('sha256').update(workspaceId).digest('hex'),
    ),
    'utf8',
  )
    .then((value) => value.trim())
    .catch(() => null);
  return fingerprint !== null && FINGERPRINT.test(fingerprint)
    ? fingerprint
    : null;
}

export async function readCodeGraphWorkspaceBases(
  ports: CodeGraphWorkspaceBaseReadPorts,
  workspaceId: string,
): Promise<CodeGraphWorkspaceBasesRead | null> {
  const repositories = await readCodeGraphWorkspaceRepositories({
    dataRoot: ports.dataRoot,
    workspaceId,
    paths: ports.paths,
    overlay: {
      canopyJson: ports.canopyJson,
      repoRoot: ports.canonicalRepoRoot,
    },
  });
  if (repositories === null) return null;
  const fingerprint = await readCodeGraphWorkspaceFingerprint(
    ports.dataRoot,
    workspaceId,
    ports.paths.join,
  );
  if (fingerprint === null)
    return {
      prepared: false,
      repoIds: repositories.map(({ repoId }) => repoId),
    };
  return {
    prepared: true,
    repositories: repositories.map(({ repoId, repoPath }) => ({
      repoId,
      graph: async (): Promise<CodeGraphWorkspaceBaseGraphRead> => {
        if (repoPath === null)
          throw new Error('The repository has no source checkout.');
        const base = await ports.base({
          repoId,
          canonicalRepoRoot: await ports.canonicalRepoRoot(repoPath),
          customLanguagesFingerprint: fingerprint,
        });
        const { published } = base;
        return {
          key: base.key,
          buildState: ports.buildState(base.key),
          published: published && {
            dbPath: published.dbPath,
            behindCheckout: async () => {
              const head = await ports.checkoutHead(
                ports.paths.join(base.shadowDir, 'checkout'),
              );
              return (
                head !== null &&
                published.gitHead !== null &&
                head !== published.gitHead
              );
            },
          },
        };
      },
    })),
  };
}
