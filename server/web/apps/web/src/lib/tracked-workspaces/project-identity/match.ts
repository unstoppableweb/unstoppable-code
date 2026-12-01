import {
  isSameRepository,
  type CloudProjectMatchRequest,
  type CloudProjectMatchResponse,
  type RepoFingerprint,
} from '@canopy/protocol/memory-sync';
import type { Prisma } from '../../../../generated/client';
import { resolveTrackedWorkspaceAccess } from '../tracked-workspace-authorizer';
import { heldByAnotherCheckout, resolveRedirect } from './duplicates';
import { repositoryFingerprint } from './repositories';

/*
 * Find the cloud project a local workspace already is (contract section
 * 21.3, D7). Only the caller's own Personal projects are searched;
 * organization projects keep their own linking flows and are reached only
 * through a Personal project that redirects to one, which is why candidates
 * carry an owner type. With the request's checkout, a project another
 * checkout of that device installation holds is left out: one project holds
 * one binding per installation, so this checkout could not claim it.
 */

const CANDIDATES_MAX = 20;

interface ProjectStats {
  id: number;
  externalId: string;
  name: string;
  revision: number;
  ownerType: 'user' | 'organization';
  organizationId: string | null;
  redirected: boolean;
  matched: number;
  total: number;
  exact: boolean;
  rootMatch: boolean;
}

function score(stats: ProjectStats): number[] {
  return [
    stats.rootMatch ? 0 : 1,
    stats.exact ? 0 : 1,
    -stats.matched,
    stats.total - stats.matched,
  ];
}

function compare(left: ProjectStats, right: ProjectStats): number {
  const a = score(left);
  const b = score(right);
  for (let index = 0; index < a.length; index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return left.name.localeCompare(right.name);
}

async function destination(
  tx: Prisma.TransactionClient,
  actor: { id: number },
  project: { id: number; redirectToId: number | null },
): Promise<Omit<
  ProjectStats,
  'matched' | 'total' | 'exact' | 'rootMatch' | 'redirected'
> | null> {
  const target =
    project.redirectToId === null
      ? { id: project.id }
      : await resolveRedirect(tx, project.id);
  if (target === null) return null;
  const row = await tx.trackedWorkspace.findUnique({
    where: { id: target.id },
    select: {
      id: true,
      externalId: true,
      name: true,
      revision: true,
      ownerType: true,
      ownerUserId: true,
      state: true,
      ownerOrganization: { select: { externalId: true } },
    },
  });
  if (row === null || row.state !== 'ACTIVE' || row.name.length === 0)
    return null;
  if (row.ownerType === 'USER') {
    if (row.ownerUserId !== actor.id) return null;
    return {
      id: row.id,
      externalId: row.externalId,
      name: row.name,
      revision: row.revision,
      ownerType: 'user',
      organizationId: null,
    };
  }
  const access = await resolveTrackedWorkspaceAccess(
    actor,
    row.externalId,
    'USE',
    tx,
  );
  if (!access.ok || row.ownerOrganization === null) return null;
  return {
    id: row.id,
    externalId: row.externalId,
    name: row.name,
    revision: row.revision,
    ownerType: 'organization',
    organizationId: row.ownerOrganization.externalId,
  };
}

function uniqueFingerprints(
  fingerprints: readonly RepoFingerprint[],
): RepoFingerprint[] {
  const unique: RepoFingerprint[] = [];
  for (const fingerprint of fingerprints) {
    if (!unique.some((other) => isSameRepository(other, fingerprint)))
      unique.push(fingerprint);
  }
  return unique;
}

interface CandidateProject {
  id: number;
  redirectToId: number | null;
  repositories: Array<{
    remoteKey: string | null;
    host: string;
    ownerLogin: string;
    repoName: string;
    providerRepoId: string | null;
    isRoot: boolean;
  }>;
}

/** The caller's Personal projects holding any of the local repositories. */
async function candidateProjects(
  tx: Prisma.TransactionClient,
  actor: { id: number },
  local: readonly RepoFingerprint[],
): Promise<CandidateProject[]> {
  const providerIds = local.flatMap((fingerprint) =>
    fingerprint.providerRepoId === null ? [] : [fingerprint.providerRepoId],
  );
  const hits = await tx.trackedWorkspaceRepository.findMany({
    where: {
      removedAt: null,
      trackedWorkspace: {
        ownerType: 'USER',
        ownerUserId: actor.id,
        OR: [{ state: 'ACTIVE' }, { redirectToId: { not: null } }],
      },
      OR: [
        {
          remoteKey: { in: local.map((fingerprint) => fingerprint.remoteKey) },
        },
        ...(providerIds.length > 0
          ? [{ providerRepoId: { in: providerIds } }]
          : []),
      ],
    },
    select: { trackedWorkspaceId: true },
    distinct: ['trackedWorkspaceId'],
    take: 200,
  });
  if (hits.length === 0) return [];
  return tx.trackedWorkspace.findMany({
    where: { id: { in: hits.map((hit) => hit.trackedWorkspaceId) } },
    select: {
      id: true,
      redirectToId: true,
      repositories: {
        where: { removedAt: null },
        select: {
          remoteKey: true,
          host: true,
          ownerLogin: true,
          repoName: true,
          providerRepoId: true,
          isRoot: true,
        },
      },
    },
  });
}

function overlap(
  project: CandidateProject,
  local: readonly RepoFingerprint[],
  rootFingerprint: RepoFingerprint | null,
): Pick<ProjectStats, 'matched' | 'total' | 'exact' | 'rootMatch'> {
  const fingerprints = project.repositories.flatMap((repository) => {
    const fingerprint = repositoryFingerprint(repository);
    return fingerprint === null
      ? []
      : [{ fingerprint, isRoot: repository.isRoot }];
  });
  const matched = local.filter((fingerprint) =>
    fingerprints.some((entry) =>
      isSameRepository(entry.fingerprint, fingerprint),
    ),
  ).length;
  const root = fingerprints.find((entry) => entry.isRoot);
  return {
    matched,
    total: fingerprints.length,
    exact: matched === local.length && fingerprints.length === local.length,
    rootMatch:
      rootFingerprint !== null &&
      root !== undefined &&
      isSameRepository(root.fingerprint, rootFingerprint),
  };
}

/** The one Personal project of `pool` to bind without asking, if any. */
function soleMatch(
  pool: readonly ProjectStats[],
): CloudProjectMatchResponse | null {
  const direct = pool.filter((stats) => !stats.redirected);
  const [only, second] = direct.length > 0 ? direct : pool;
  return only !== undefined && second === undefined && only.ownerType === 'user'
    ? {
        decision: 'matched',
        projectId: only.externalId,
        manifestRevision: only.revision,
      }
    : null;
}

function decide(
  request: CloudProjectMatchRequest,
  ranked: readonly ProjectStats[],
): CloudProjectMatchResponse {
  if (request.topology === 'single_repo') {
    const exact = ranked.filter((stats) => stats.exact);
    return (
      soleMatch(exact) ??
      (exact.length > 0 ? candidates(exact) : { decision: 'none' })
    );
  }
  const rooted =
    request.rootFingerprint === null
      ? null
      : soleMatch(ranked.filter((stats) => stats.rootMatch));
  return (
    rooted ?? (ranked.length > 0 ? candidates(ranked) : { decision: 'none' })
  );
}

export async function matchPersonalProject(
  tx: Prisma.TransactionClient,
  actor: { id: number },
  request: CloudProjectMatchRequest,
): Promise<CloudProjectMatchResponse> {
  const local = uniqueFingerprints(
    request.rootFingerprint === null
      ? request.repositories
      : [request.rootFingerprint, ...request.repositories],
  );
  if (local.length === 0) return { decision: 'none' };
  const checkout = request.checkout;
  const held = new Map<number, boolean>();
  const heldElsewhere = async (projectId: number): Promise<boolean> => {
    if (checkout === undefined) return false;
    const known = held.get(projectId);
    if (known !== undefined) return known;
    const answer = await heldByAnotherCheckout(tx, projectId, {
      actorUserId: actor.id,
      ...checkout,
    });
    held.set(projectId, answer);
    return answer;
  };
  const byDestination = new Map<number, ProjectStats>();
  for (const project of await candidateProjects(tx, actor, local)) {
    const shared = overlap(project, local, request.rootFingerprint);
    if (shared.matched === 0) continue;
    const target = await destination(tx, actor, project);
    if (target === null || (await heldElsewhere(target.id))) continue;
    const stats: ProjectStats = {
      ...target,
      ...shared,
      redirected: project.redirectToId !== null,
    };
    const known = byDestination.get(target.id);
    if (known === undefined || compare(stats, known) < 0)
      byDestination.set(target.id, stats);
  }
  return decide(request, [...byDestination.values()].sort(compare));
}

function candidates(
  ranked: readonly ProjectStats[],
): CloudProjectMatchResponse {
  return {
    decision: 'candidates',
    candidates: ranked.slice(0, CANDIDATES_MAX).map((stats) => ({
      projectId: stats.externalId,
      name: stats.name,
      ownerType: stats.ownerType,
      organizationId: stats.organizationId,
      matchedRepositories: stats.matched,
      totalRepositories: stats.total,
    })),
  };
}
