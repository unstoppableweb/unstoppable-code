import { createHash } from 'node:crypto';
import {
  RepoRemoteKeySchema,
  cloudProjectDirectoryNames,
  cloudProjectFingerprintMaterial,
  normalizeRepoRemote,
  type CloudProjectRepository,
  type RepoFingerprint,
} from '@canopy/protocol/project-identity';
import { Prisma } from '../../../../generated/client';
import { TrackedWorkspaceServiceError } from '../errors';

export const PROJECT_REPOSITORY_SELECT = {
  id: true,
  externalId: true,
  provider: true,
  host: true,
  ownerLogin: true,
  repoName: true,
  providerRepoId: true,
  defaultBranch: true,
  ordinal: true,
  remoteKey: true,
  directoryName: true,
  sourceKey: true,
  isRoot: true,
  removedAt: true,
} satisfies Prisma.TrackedWorkspaceRepositorySelect;

export type ProjectRepositoryRow = Prisma.TrackedWorkspaceRepositoryGetPayload<{
  select: typeof PROJECT_REPOSITORY_SELECT;
}>;

const PROVIDER_REPO_ID = /^[1-9][0-9]{0,19}$/;
const ORDINAL_SHIFT = 100_000;

export function remoteKeyFromCoordinates(coordinates: {
  host: string;
  ownerLogin: string;
  repoName: string;
}): string | null {
  return (
    normalizeRepoRemote(
      `https://${coordinates.host}/${coordinates.ownerLogin}/${coordinates.repoName}`,
    )?.remoteKey ?? null
  );
}

export function repositoryRemoteKey(
  row: Pick<
    ProjectRepositoryRow,
    'remoteKey' | 'host' | 'ownerLogin' | 'repoName'
  >,
): string | null {
  if (
    row.remoteKey !== null &&
    RepoRemoteKeySchema.safeParse(row.remoteKey).success
  ) {
    return row.remoteKey;
  }
  return remoteKeyFromCoordinates(row);
}

function providerForKey(remoteKey: string): RepoFingerprint['provider'] {
  return remoteKey.startsWith('github.com/') ? 'github' : 'generic';
}

export function repositoryFingerprint(
  row: Pick<
    ProjectRepositoryRow,
    'remoteKey' | 'host' | 'ownerLogin' | 'repoName' | 'providerRepoId'
  >,
): RepoFingerprint | null {
  const remoteKey = repositoryRemoteKey(row);
  if (remoteKey === null) return null;
  return {
    remoteKey,
    provider: providerForKey(remoteKey),
    providerRepoId:
      row.providerRepoId !== null && PROVIDER_REPO_ID.test(row.providerRepoId)
        ? row.providerRepoId
        : null,
  };
}

export function fingerprintDigest(
  remoteKeys: readonly string[],
): string | null {
  const material = cloudProjectFingerprintMaterial(remoteKeys);
  return material === null
    ? null
    : createHash('sha256').update(material).digest('hex');
}

export function directoryNamesFor(
  rows: readonly Pick<
    ProjectRepositoryRow,
    'directoryName' | 'repoName' | 'remoteKey'
  >[],
): string[] {
  return cloudProjectDirectoryNames(
    rows.map((row) => ({
      preferred: row.directoryName,
      fallback: row.repoName,
      ...(row.remoteKey === null ? {} : { key: row.remoteKey }),
    })),
  );
}

export function manifestRepositories(
  liveRows: readonly ProjectRepositoryRow[],
): { repositories: CloudProjectRepository[]; rootRepositoryId: string | null } {
  const ordered = [...liveRows].sort((a, b) => a.ordinal - b.ordinal);
  const directories = directoryNamesFor(ordered);
  const seenKeys = new Set<string>();
  const repositories: CloudProjectRepository[] = [];
  let rootRepositoryId: string | null = null;
  ordered.forEach((row, index) => {
    const fingerprint = repositoryFingerprint(row);
    const directoryName = directories[index];
    if (
      fingerprint === null ||
      directoryName === undefined ||
      seenKeys.has(fingerprint.remoteKey)
    ) {
      return;
    }
    seenKeys.add(fingerprint.remoteKey);
    if (row.isRoot && rootRepositoryId === null)
      rootRepositoryId = row.externalId;
    repositories.push({
      repositoryId: row.externalId,
      sourceKey: row.sourceKey,
      fingerprint,
      defaultBranch: row.defaultBranch,
      directoryName,
      ordinal: repositories.length,
    });
  });
  return { repositories, rootRepositoryId };
}

export interface RepositoryEntry {
  repositoryId: string | null;
  remoteKey: string | null;
  host: string;
  ownerLogin: string;
  repoName: string;
  providerRepoId: string | null;
  defaultBranch: string | null;
  directoryName: string | null;
  sourceKey: string | null;
  isRoot: boolean;
}

export function coordinatesFromRemoteKey(remoteKey: string): {
  host: string;
  ownerLogin: string;
  repoName: string;
} {
  const segments = remoteKey.split('/');
  const host = segments[0] ?? '';
  const repoName = segments.at(-1) ?? '';
  return { host, ownerLogin: segments.slice(1, -1).join('/'), repoName };
}

export interface RemoteKeyChange {
  repositoryId: string;
  previousRemoteKey: string;
  remoteKey: string;
}

export interface RepositoryWriteResult {
  rows: ProjectRepositoryRow[];
  remoteChanges: RemoteKeyChange[];
}

function providerColumn(
  entry: Pick<RepositoryEntry, 'remoteKey' | 'host'>,
): 'GITHUB' | 'GENERIC' {
  const host = entry.remoteKey?.split('/')[0] ?? entry.host.toLowerCase();
  return host === 'github.com' ? 'GITHUB' : 'GENERIC';
}

function invalid(message: string): TrackedWorkspaceServiceError {
  return new TrackedWorkspaceServiceError(400, message, 'invalid_request');
}

function sameCoordinates(
  row: Pick<ProjectRepositoryRow, 'host' | 'ownerLogin' | 'repoName'>,
  entry: Pick<RepositoryEntry, 'host' | 'ownerLogin' | 'repoName'>,
): boolean {
  return (
    row.host.toLowerCase() === entry.host.toLowerCase() &&
    row.ownerLogin.toLowerCase() === entry.ownerLogin.toLowerCase() &&
    row.repoName.toLowerCase() === entry.repoName.toLowerCase()
  );
}

function findMatch(
  rows: readonly ProjectRepositoryRow[],
  used: ReadonlySet<number>,
  entry: RepositoryEntry,
): ProjectRepositoryRow | undefined {
  const free = rows.filter((row) => !used.has(row.id));
  if (entry.repositoryId !== null) {
    const named = rows.find((row) => row.externalId === entry.repositoryId);
    if (named === undefined || used.has(named.id))
      throw invalid('Unknown repository in the project');
    return named;
  }
  const provider = providerColumn(entry);
  return (
    (entry.providerRepoId !== null
      ? free.find(
          (row) =>
            row.providerRepoId === entry.providerRepoId &&
            row.provider === provider,
        )
      : undefined) ??
    (entry.remoteKey !== null
      ? free.find((row) => repositoryRemoteKey(row) === entry.remoteKey)
      : undefined) ??
    free.find(
      (row) => repositoryRemoteKey(row) === null && sameCoordinates(row, entry),
    )
  );
}

export async function writeProjectRepositories(
  tx: Prisma.TransactionClient,
  trackedWorkspaceId: number,
  entries: readonly RepositoryEntry[],
  now: Date,
): Promise<RepositoryWriteResult> {
  const rows = await tx.trackedWorkspaceRepository.findMany({
    where: { trackedWorkspaceId },
    select: PROJECT_REPOSITORY_SELECT,
    orderBy: { id: 'asc' },
  });
  const used = new Set<number>();
  const matches = entries.map((entry) => {
    const match = findMatch(rows, used, entry);
    if (match !== undefined) used.add(match.id);
    return match;
  });
  const remoteChanges: RemoteKeyChange[] = [];
  entries.forEach((entry, index) => {
    const match = matches[index];
    if (match === undefined) return;
    if (
      entry.providerRepoId !== null &&
      match.providerRepoId !== null &&
      entry.providerRepoId !== match.providerRepoId
    ) {
      throw invalid('A fork is a new repository, not a changed remote');
    }
    if (entry.remoteKey === null) return;
    const previous = repositoryRemoteKey(match);
    if (previous === null || previous === entry.remoteKey) return;
    remoteChanges.push({
      repositoryId: match.externalId,
      previousRemoteKey: previous,
      remoteKey: entry.remoteKey,
    });
  });

  await tx.$executeRaw(Prisma.sql`
    UPDATE "tracked_workspace_repositories"
    SET "ordinal" = "ordinal" + ${ORDINAL_SHIFT}, "is_root" = false
    WHERE "tracked_workspace_id" = ${trackedWorkspaceId}
      AND "removed_at" IS NULL
  `);
  const removed = rows.filter(
    (row) => row.removedAt === null && !used.has(row.id),
  );
  if (removed.length > 0) {
    await tx.trackedWorkspaceRepository.updateMany({
      where: { id: { in: removed.map((row) => row.id) } },
      data: { removedAt: now },
    });
  }
  const directories = directoryNamesFor(entries);
  for (const [ordinal, entry] of entries.entries()) {
    const match = matches[ordinal];
    const data = {
      host: entry.host,
      ownerLogin: entry.ownerLogin,
      repoName: entry.repoName,
      provider: providerColumn(entry),
      remoteKey: entry.remoteKey,
      directoryName: directories[ordinal] ?? null,
      sourceKey: entry.sourceKey,
      isRoot: entry.isRoot,
      defaultBranch: entry.defaultBranch,
      ordinal,
      removedAt: null,
    };
    if (match === undefined) {
      await tx.trackedWorkspaceRepository.create({
        data: {
          ...data,
          trackedWorkspaceId,
          providerRepoId: entry.providerRepoId,
          verificationState: 'UNVERIFIED',
        },
      });
    } else {
      await tx.trackedWorkspaceRepository.update({
        where: { id: match.id },
        data: {
          ...data,
          ...(entry.providerRepoId === null
            ? {}
            : { providerRepoId: entry.providerRepoId }),
        },
      });
    }
  }
  const live = await tx.trackedWorkspaceRepository.findMany({
    where: { trackedWorkspaceId, removedAt: null },
    select: PROJECT_REPOSITORY_SELECT,
    orderBy: { ordinal: 'asc' },
  });
  return { rows: live, remoteChanges };
}

export async function refreshFingerprintDigest(
  tx: Prisma.TransactionClient,
  trackedWorkspaceId: number,
): Promise<string | null> {
  const live = await tx.trackedWorkspaceRepository.findMany({
    where: { trackedWorkspaceId, removedAt: null },
    select: { remoteKey: true, host: true, ownerLogin: true, repoName: true },
  });
  const keys = live.flatMap((row) => {
    const key = repositoryRemoteKey(row);
    return key === null ? [] : [key];
  });
  const digest = fingerprintDigest(keys);
  await tx.trackedWorkspace.update({
    where: { id: trackedWorkspaceId },
    data: { fingerprintDigest: digest },
  });
  return digest;
}
