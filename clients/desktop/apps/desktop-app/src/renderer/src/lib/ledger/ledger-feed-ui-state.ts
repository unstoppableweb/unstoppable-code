import type { LedgerFeedState } from '@canopy/app-state';
import type { LedgerFeedWorkState } from '@canopy/app-state/ledger-feed';
import type { AppAdvisorJson } from '@canopy/desktop-shared/types';
import {
  isLedgerTaskViewScope,
  type LedgerViewScope,
} from '@canopy/protocol/ledger-view';
import { isLedgerFeedFiltered } from '@canopy/ui-shared/components';

interface FeedComposerUiState {
  readonly addingEntry: true;
  readonly draftProjectId?: string;
  readonly draftWorktreeId?: string;
}

type FeedWorkUiState = Pick<
  LedgerFeedWorkState,
  'statusFilter' | 'sort' | 'openIds' | 'olderShown'
>;

function composerUiState(
  composer: LedgerFeedState['composer'],
): FeedComposerUiState {
  return {
    addingEntry: true,
    ...(composer.projectId === null
      ? {}
      : { draftProjectId: composer.projectId }),
    ...(composer.scope === null
      ? {}
      : { draftWorktreeId: composer.scope.worktreeId }),
  };
}

function selectedScopeUiState(
  scope: LedgerViewScope,
): Readonly<Record<string, string>> {
  return isLedgerTaskViewScope(scope)
    ? {
        selectedProjectId: scope.projectId,
        selectedWorktreeId: scope.worktreeId,
      }
    : { selectedScopeKind: 'global', selectedLedgerId: scope.ledgerId };
}

export function ledgerFeedUiState(
  state: LedgerFeedState,
  work: FeedWorkUiState,
  needsYouCount: number,
): AppAdvisorJson {
  return {
    audience: state.audience,
    statusFilter: work.statusFilter,
    sort: `${work.sort.column}:${work.sort.direction}`,
    openRowCount: work.openIds.length,
    olderShown: work.olderShown,
    showTeammates: state.showTeammates,
    onlyThisDevice: state.onlyThisDevice,
    live: state.live,
    activityShownCount: state.activityShownCount,
    needsYouCount,
    listStatus: state.list.status,
    rowCount: state.list.rows.length,
    hasMore: state.list.hasMore,
    searching: state.queryText.trim().length > 0,
    filtered: isLedgerFeedFiltered(state.filters),
    newActivity: state.newActivity,
    ...(state.list.notice === null ? {} : { notice: state.list.notice }),
    ...(state.selectedEntryId === null
      ? {}
      : { selectedEntryId: state.selectedEntryId }),
    ...(state.selectedScope === null
      ? {}
      : selectedScopeUiState(state.selectedScope)),
    ...(state.composer.shown ? composerUiState(state.composer) : {}),
  };
}
