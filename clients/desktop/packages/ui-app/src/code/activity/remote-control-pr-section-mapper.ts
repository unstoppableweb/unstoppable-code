import type {
  RemoteControlPrCreationProgress,
  RemoteControlPrStatus,
  RemoteControlPullRequestCheckDetail,
  RemoteControlPullRequestRepoStatus,
} from '@canopy/protocol/remote-control/shell';
import type { PullRequestCreationPhase } from '@canopy/ui-shared/lib';
import type {
  PullRequestSectionCheckDetail,
  PullRequestSectionCreationProgress,
  PullRequestSectionCreationStep,
  PullRequestSectionPrState,
  PullRequestSectionPrStatus,
  PullRequestSectionRepo,
  PullRequestSectionReviewStatus,
} from './PullRequestSectionBody';

export interface RemoteControlPullRequestSectionModel {
  readonly repos?: readonly PullRequestSectionRepo[];
  readonly isCreating: boolean;
  readonly creationProgress?: PullRequestSectionCreationProgress;
}

type RemoteControlPrStatusFields = Pick<
  RemoteControlPullRequestRepoStatus,
  | 'additions'
  | 'deletions'
  | 'relatedPullRequests'
  | 'number'
  | 'url'
  | 'state'
  | 'title'
  | 'checkStatus'
  | 'checkDetails'
  | 'reviewStatus'
  | 'labels'
  | 'hasConflicts'
  | 'commentCount'
  | 'mergeReady'
>;

function toSectionPrState(
  value: string | undefined,
): PullRequestSectionPrState {
  return value === 'open' ||
    value === 'merged' ||
    value === 'closed' ||
    value === 'draft'
    ? value
    : 'open';
}

function toSectionCheckDetails(
  details: readonly RemoteControlPullRequestCheckDetail[] | undefined,
): PullRequestSectionCheckDetail[] {
  if (!details) return [];
  const mapped: PullRequestSectionCheckDetail[] = [];
  for (const detail of details) {
    const detailsUrl = detail.detailsUrl ?? null;
    switch (detail.status) {
      case 'success':
        mapped.push({ name: detail.name, status: 'passing', detailsUrl });
        break;
      case 'failure':
        mapped.push({ name: detail.name, status: 'failing', detailsUrl });
        break;
      case 'pending':
      case 'neutral':
        mapped.push({ name: detail.name, status: detail.status, detailsUrl });
        break;
    }
  }
  return mapped;
}

function aggregateFallbackCheckDetails(
  checkStatus: RemoteControlPrStatusFields['checkStatus'],
): PullRequestSectionCheckDetail[] {
  switch (checkStatus) {
    case 'passing':
    case 'failing':
    case 'pending':
    case 'neutral':
      return [{ name: 'CI checks', status: checkStatus, detailsUrl: null }];
    default:
      return [];
  }
}

function toSectionReviewStatus(
  value: string | undefined,
): PullRequestSectionReviewStatus {
  if (value === 'approved' || value === 'pending') return value;
  if (value === 'changes-requested') return 'changes_requested';
  return 'none';
}

const KNOWN_CREATION_PHASES: ReadonlySet<string> = new Set<string>([
  'gathering_changes',
  'summarizing',
  'pushing',
  'creating_pr',
  'skipped',
  'done',
  'error',
]);

function isKnownCreationPhase(
  value: string,
): value is PullRequestCreationPhase {
  return KNOWN_CREATION_PHASES.has(value);
}

const LEGACY_CREATION_PHASE_MAP: Partial<
  Record<string, PullRequestCreationPhase>
> = {
  gathering: 'gathering_changes',
  summarizing: 'summarizing',
  pushing: 'pushing',
  creating: 'creating_pr',
};

function toSectionCreationProgress(
  progress: RemoteControlPrCreationProgress,
): PullRequestSectionCreationProgress | undefined {
  if (!isKnownCreationPhase(progress.currentPhase)) return undefined;
  const steps: PullRequestSectionCreationStep[] = [];
  for (const step of progress.steps) {
    if (!isKnownCreationPhase(step.phase)) continue;
    steps.push({
      phase: step.phase,
      ...(step.repoName !== undefined ? { repoName: step.repoName } : {}),
      ...(step.error !== undefined ? { error: step.error } : {}),
    });
  }
  return { steps, currentPhase: progress.currentPhase };
}

function toSectionStatus(
  fields: RemoteControlPrStatusFields,
): PullRequestSectionPrStatus | null {
  if (fields.number === undefined || fields.number === null) {
    return null;
  }
  const checkDetails = toSectionCheckDetails(fields.checkDetails);
  return {
    prNumber: fields.number,
    additions: fields.additions,
    deletions: fields.deletions,
    relatedPullRequests: fields.relatedPullRequests,
    prUrl: fields.url ?? '',
    state: toSectionPrState(fields.state),
    title: fields.title ?? '',
    checkDetails:
      checkDetails.length > 0
        ? checkDetails
        : aggregateFallbackCheckDetails(fields.checkStatus),
    reviewStatus: toSectionReviewStatus(fields.reviewStatus),
    labels: fields.labels,
    hasConflicts: fields.hasConflicts === true,
    commentCount: fields.commentCount ?? 0,
    isMergeReady: fields.mergeReady === true,
  };
}

export function remoteControlPrStatusToSectionModel(
  prStatus: RemoteControlPrStatus | undefined,
): RemoteControlPullRequestSectionModel {
  if (!prStatus) {
    return { isCreating: false };
  }

  const repos: PullRequestSectionRepo[] | undefined =
    prStatus.repos !== undefined && prStatus.repos.length > 0
      ? prStatus.repos.map((repo) => ({
          repoId: repo.repoId,
          repoName: repo.repoName,
          status: repo.status ? toSectionStatus(repo.status) : null,
        }))
      : ((): PullRequestSectionRepo[] | undefined => {
          const status = toSectionStatus(prStatus);
          return status !== null
            ? [{ repoId: 'primary', repoName: '', status }]
            : undefined;
        })();

  const legacyPhase =
    prStatus.creationPhase != null
      ? LEGACY_CREATION_PHASE_MAP[prStatus.creationPhase]
      : undefined;
  const creationProgress: PullRequestSectionCreationProgress | undefined =
    prStatus.creationProgress === null
      ? undefined
      : prStatus.creationProgress !== undefined
        ? toSectionCreationProgress(prStatus.creationProgress)
        : legacyPhase !== undefined
          ? { steps: [], currentPhase: legacyPhase }
          : undefined;

  const isCreating =
    creationProgress !== undefined &&
    creationProgress.currentPhase !== 'done' &&
    creationProgress.currentPhase !== 'error';

  return {
    repos,
    isCreating,
    creationProgress,
  };
}
