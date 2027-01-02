const GITHUB_PR_STATUS_EVENT_CHANNEL = 'github:pr-status-event';

export async function injectGithubPrStatus(electronApp, payload) {
  if (!electronApp) {
    throw new Error('injectGithubPrStatus requires an electronApp');
  }
  if (!payload || typeof payload !== 'object') {
    throw new Error('injectGithubPrStatus requires a PrStatusEvent payload');
  }
  if (
    typeof payload.projectId !== 'string' ||
    typeof payload.worktreeId !== 'string'
  ) {
    throw new Error(
      'injectGithubPrStatus payload requires string projectId and worktreeId',
    );
  }
  if (!('status' in payload)) {
    throw new Error(
      'injectGithubPrStatus payload requires a `status` (WorktreePrStatus | null)',
    );
  }

  await electronApp.evaluate(
    ({ BrowserWindow }, { channel, event }) => {
      const windows = BrowserWindow.getAllWindows();
      if (windows.length === 0) {
        throw new Error('No BrowserWindow available to receive the PR status');
      }
      windows[0].webContents.send(channel, event);
    },
    { channel: GITHUB_PR_STATUS_EVENT_CHANNEL, event: payload },
  );
}

export function buildPrStatusData(options) {
  const {
    prNumber,
    state = 'open',
    checkStatus = 'passing',
    title = `PR #${prNumber}`,
    prUrl = `https://github.com/canopy-e2e/repo/pull/${prNumber}`,
    hasConflicts = false,
  } = options ?? {};

  if (typeof prNumber !== 'number') {
    throw new Error('buildPrStatusData requires a numeric prNumber');
  }

  return {
    prNumber,
    prUrl,
    state,
    title,
    checkStatus,
    checkDetails: [],
    reviewStatus: 'none',
    reviewers: [],
    hasConflicts,
    commentCount: 0,
    updatedAt: '2026-04-10T12:00:00.000Z',
  };
}
