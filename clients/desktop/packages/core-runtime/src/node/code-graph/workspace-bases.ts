import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  readCodeGraphWorkspaceRepositories,
  type CodeGraphWorkspaceSourceOverlay,
} from './workspace-sources';

// A workspace's published base graphs, read from disk only (CAN-5621), with
// the build state of the host that builds them (CAN-9905). The structural types
// mirror `@canopy/code-graph`'s read service host, which this package may not
// import.

const FINGERPRINT = /^[a-f0-9]{64}$/;

/** One repository's base identity, as Electron main keys its variant. */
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
  /** The main repository root Git names for a configured source checkout. */
  canonicalRepoRoot(this: void, configured: string): Promise<string>;
  /**
   * The source checkout's config reads, so the bases are the workspace's
   * effective repositories, as main builds them: never a suppressed one.
   */
  readonly canopyJson: CodeGraphWorkspaceSourceOverlay['canopyJson'];
  /**
   * The base's build key and repo shadow, and its current compatible
   * published generation (manifest only), or null when none is published.
   */
  base(
    this: void,
    identity: CodeGraphWorkspaceBaseIdentity,
  ): Promise<{
    key: string;
    shadowDir: string;
    published: { dbPath: string; gitHead: string | null } | null;
  }>;
  /** The checkout's HEAD commit, or null when Git cannot say. */
  checkoutHead(this: void, directory: string): Promise<string | null>;
  /** The base's build state in this host's build scheduler, by build key. */
  buildState(this: void, key: string): 'idle' | 'queued' | 'running';
}

/** Mirrors the read service host's `CodeGraphWorkspaceBaseGraph`. */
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

/**
 * The custom-languages fingerprint Electron main stored when it last
 * prepared the workspace's bases, or null when it never did.
 */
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

/**
 * The workspace's repositories with their base graphs, or just their IDs
 * when no fingerprint is stored: the bases were never prepared, and this
 * read does not prepare them. Null for a project with no bases (cowork, or
 * no readable manifest). Reads without Electron main's variant lock, as a
 * first graph's seed does: published generations are immutable.
 */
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
