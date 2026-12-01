import type {
  OrgProjectRepositoryRefreshStatus,
  RefreshOrgProjectRepositoriesResponse,
} from '@canopy/protocol/org-projects';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { seedOrganizationProjects } from './organization-project-seeding';
import { requireOrganizationMembership } from './tracked-workspace-service';

/**
 * Member-triggered repository refresh (CAN-3489). Opening the desktop Add
 * project dialog asks the server to re-read the organization's repositories
 * from GitHub, so a repository created a minute ago can be added without an
 * administrator pressing "Refresh from GitHub".
 *
 * It runs the same seeding pass as linking the app, the scheduled refresh,
 * and the admin refresh ({@link seedOrganizationProjects}): it only adds
 * projects through the system creation path (archived and admin-hidden
 * repositories skipped, `SEEDED`, everyone grant) and refreshes repository
 * metadata. It never hides a project; access reconciliation stays with the
 * scheduled refresh.
 *
 * Authorization is the catalog's: a current member of the live organization
 * (anyone else gets the same 404 as the other organization project routes).
 * The route gates the
 * org-projects rollout flag for the member first, as it does for claims.
 *
 * Bounded three ways:
 * - Throttle: the organization's `tracked_workspace_repository_refreshes`
 *   row is claimed only when the previous refresh started at least
 *   {@link MEMBER_REPOSITORY_REFRESH_WINDOW_MS} ago, so every web replica
 *   together calls GitHub at most once a minute per organization after a
 *   successful refresh. A failed refresh (GitHub failed, or any repository
 *   could not be written) holds the row only
 *   {@link MEMBER_REPOSITORY_REFRESH_RETRY_AFTER_FAILURE_MS} after it
 *   finished, so the next open retries soon instead of serving a stale list
 *   for a minute, while a burst of reopenings during a GitHub outage still
 *   calls GitHub at most once per pause. A request the row turns away gets
 *   `recent`, or `failed` while that failed refresh is still holding it.
 * - Single flight: concurrent requests on one replica join the running
 *   refresh and get its answer.
 * - Time box: a request waits at most {@link MEMBER_REPOSITORY_REFRESH_TIME_BOX_MS}
 *   and then answers `timed-out`; the refresh itself runs to completion and
 *   the next catalog read carries its result.
 */

/** A refresh that started less than this long ago is reused, not repeated. */
export const MEMBER_REPOSITORY_REFRESH_WINDOW_MS = 60_000;
/**
 * After a failed refresh, how long the row still turns requests away. Short,
 * so a member reopening the dialog gets a real retry, but not zero, so an
 * outage or rate limit does not turn every open into a GitHub call.
 */
export const MEMBER_REPOSITORY_REFRESH_RETRY_AFTER_FAILURE_MS = 10_000;
/** How long a request waits for the refresh before answering `timed-out`. */
export const MEMBER_REPOSITORY_REFRESH_TIME_BOX_MS = 8_000;

const log = loggerFor('organization-project-member-refresh');

type RunOutcome = Extract<
  OrgProjectRepositoryRefreshStatus,
  'refreshed' | 'recent' | 'failed'
>;

/** The running refresh per internal organization id, on this replica. */
const inFlight = new Map<number, Promise<RunOutcome>>();

export interface MemberRepositoryRefreshOptions {
  /** Test seam; defaults to {@link MEMBER_REPOSITORY_REFRESH_TIME_BOX_MS}. */
  timeBoxMs?: number;
  /** Test seam; defaults to `Date.now`. */
  now?: () => number;
}

/**
 * Claim the organization's throttle row. True when, on any replica, no
 * refresh started within the window, or the last one failed and its short
 * retry pause is over. The conditional update and the insert that skips an
 * existing row are each atomic (a racing update re-evaluates the condition
 * after the winner commits), so two replicas never both claim.
 */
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

/** Record the outcome, unless a newer refresh has claimed the row since. */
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

/** What a request inside the window answers: the last refresh's outcome. */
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
    // Seeding counts a repository it could not write instead of throwing.
    // That run may have missed a new repository, so it is a failure: the
    // member sees the note and the next open retries after the short pause.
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
    // GitHub failures keep their typed codes in the log; the member sees the
    // cached list with a note.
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

/**
 * Refresh the organization's repositories from GitHub for a member who opened
 * the Add project dialog. Throws the catalog's 404 for a non-member; every
 * other outcome is a
 * status, so the dialog always keeps showing the cached list.
 */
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
