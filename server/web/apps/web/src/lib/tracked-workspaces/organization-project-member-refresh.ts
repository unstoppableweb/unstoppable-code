import type {
  OrgProjectRepositoryRefreshStatus,
  RefreshOrgProjectRepositoriesResponse,
} from '@canopy/protocol/org-projects';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { seedOrganizationProjects } from './organization-project-seeding';
import { requireOrganizationMembership } from './tracked-workspace-service';

export const MEMBER_REPOSITORY_REFRESH_WINDOW_MS = 60_000;
export const MEMBER_REPOSITORY_REFRESH_RETRY_AFTER_FAILURE_MS = 10_000;
export const MEMBER_REPOSITORY_REFRESH_TIME_BOX_MS = 8_000;

const log = loggerFor('organization-project-member-refresh');

type RunOutcome = Extract<
  OrgProjectRepositoryRefreshStatus,
  'refreshed' | 'recent' | 'failed'
>;

const inFlight = new Map<number, Promise<RunOutcome>>();

export interface MemberRepositoryRefreshOptions {
  timeBoxMs?: number;
  now?: () => number;
}

async function claimRefresh(
  organizationId: number,
  startedAt: Date,
): Promise<boolean> {
  const windowCutoff = new Date(
    startedAt.getTime() - MEMBER_REPOSITORY_REFRESH_WINDOW_MS,
  );
  const retryCutoff = new Date(
    startedAt.getTime() - MEMBER_REPOSITORY_REFRESH_RETRY_AFTER_FAILURE_MS,
  );
  const updated = await prisma.trackedWorkspaceRepositoryRefresh.updateMany({
    where: {
      organizationId,
      OR: [
        { startedAt: { lte: windowCutoff } },
        { succeeded: false, finishedAt: { lte: retryCutoff } },
      ],
    },
    data: { startedAt, finishedAt: null, succeeded: null },
  });
  if (updated.count > 0) {
    return true;
  }
  const created = await prisma.trackedWorkspaceRepositoryRefresh.createMany({
    data: [{ organizationId, startedAt }],
    skipDuplicates: true,
  });
  return created.count > 0;
}

async function recordOutcome(
  organizationId: number,
  startedAt: Date,
  succeeded: boolean,
  now: () => number,
): Promise<void> {
  try {
    await prisma.trackedWorkspaceRepositoryRefresh.updateMany({
      where: { organizationId, startedAt },
      data: { finishedAt: new Date(now()), succeeded },
    });
  } catch (error) {
    log.warn('Recording a member repository refresh failed', {
      organizationId,
      error,
    });
  }
}

async function recentOutcome(organizationId: number): Promise<RunOutcome> {
  const row = await prisma.trackedWorkspaceRepositoryRefresh.findUnique({
    where: { organizationId },
    select: { succeeded: true },
  });
  return row?.succeeded === false ? 'failed' : 'recent';
}

async function runRefresh(
  organizationId: number,
  now: () => number,
): Promise<RunOutcome> {
  const startedAt = new Date(now());
  if (!(await claimRefresh(organizationId, startedAt))) {
    return recentOutcome(organizationId);
  }
  try {
    const result = await seedOrganizationProjects(organizationId, {
      trigger: 'member-refresh',
    });
    if (result.failed > 0) {
      log.warn('Member repository refresh left repositories unwritten', {
        organizationId,
        failed: result.failed,
      });
      await recordOutcome(organizationId, startedAt, false, now);
      return 'failed';
    }
    await recordOutcome(organizationId, startedAt, true, now);
    return 'refreshed';
  } catch (error) {
    log.warn('Member repository refresh failed', { organizationId, error });
    await recordOutcome(organizationId, startedAt, false, now);
    return 'failed';
  }
}

function joinOrStart(
  organizationId: number,
  now: () => number,
): Promise<RunOutcome> {
  const running = inFlight.get(organizationId);
  if (running) {
    return running;
  }
  const run = runRefresh(organizationId, now).finally((): void => {
    if (inFlight.get(organizationId) === run) {
      inFlight.delete(organizationId);
    }
  });
  inFlight.set(organizationId, run);
  return run;
}

function withinTimeBox(
  run: Promise<RunOutcome>,
  timeBoxMs: number,
): Promise<OrgProjectRepositoryRefreshStatus> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<'timed-out'>((resolve): void => {
    timer = setTimeout((): void => resolve('timed-out'), timeBoxMs);
    timer.unref?.();
  });
  return Promise.race([run, timedOut]).finally((): void => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export async function refreshOrganizationRepositoriesForMember(
  actor: { id: number },
  organizationExternalId: string,
  options: MemberRepositoryRefreshOptions = {},
): Promise<RefreshOrgProjectRepositoriesResponse> {
  const now = options.now ?? Date.now;
  const membership = await requireOrganizationMembership(
    actor,
    organizationExternalId,
  );
  const connection = await prisma.organizationGitHubConnection.findUnique({
    where: { organizationId: membership.organizationId },
    select: { status: true },
  });
  if (connection?.status !== 'ACTIVE') {
    return { status: 'not-connected' };
  }
  const status = await withinTimeBox(
    joinOrStart(membership.organizationId, now),
    options.timeBoxMs ?? MEMBER_REPOSITORY_REFRESH_TIME_BOX_MS,
  );
  log.info('Member refreshed organization repositories', {
    organizationId: membership.organizationId,
    actorUserId: actor.id,
    status,
  });
  return { status };
}
