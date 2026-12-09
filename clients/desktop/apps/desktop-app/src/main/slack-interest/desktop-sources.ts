// ---------------------------------------------------------------------------
// Where this computer's Slack interest terms come from (CAN-9803): the
// person's projects and their repos, the open pull requests the desktop
// already tracks for their worktrees (no GitHub call), the Linear issues
// assigned to them when Linear is connected, and their custom Bots. Only
// names, numbers, identifiers, titles and descriptions; nothing else is read.
// ---------------------------------------------------------------------------

import type { SlackInterestSources } from './interest-terms';

/** The most open pull requests read. */
const OPEN_PULL_REQUESTS_MAX = 100;

export const DESKTOP_SLACK_INTEREST_SOURCES: SlackInterestSources = {
  projects: async () => {
    const { readWorkspaceIndexEntries } = await import('../lib/sidebar-items');
    const { readWorkspaceConfig } =
      await import('../lib/workspace-persistence');
    const entries = await readWorkspaceIndexEntries();
    return Promise.all(
      entries.map(async (entry) => {
        if (entry.type !== 'multi-repo') return { name: entry.name, repos: [] };
        try {
          const config = await readWorkspaceConfig(entry.id);
          return {
            name: entry.name,
            repos: config.repos.map((repo) => repo.name),
          };
        } catch {
          return { name: entry.name, repos: [] };
        }
      }),
    );
  },
  openPullRequests: async () => {
    const { readWorkspaceIndexEntries } = await import('../lib/sidebar-items');
    const { readWorkspaceWorktrees } =
      await import('../lib/workspace-persistence');
    const open: { number: number; title: string }[] = [];
    for (const entry of await readWorkspaceIndexEntries()) {
      if (entry.type === 'cowork') continue;
      let worktrees: Awaited<ReturnType<typeof readWorkspaceWorktrees>>;
      try {
        worktrees = await readWorkspaceWorktrees(entry.id);
      } catch {
        continue;
      }
      for (const worktree of worktrees) {
        for (const repo of worktree.lastKnownPrStatus?.repos ?? []) {
          const status = repo.status;
          if (
            status === null ||
            (status.state !== 'open' && status.state !== 'draft')
          )
            continue;
          open.push({ number: status.prNumber, title: status.title });
          if (open.length === OPEN_PULL_REQUESTS_MAX) return open;
        }
      }
    }
    return open;
  },
  assignedIssues: async () => {
    const { resolveLinearToken } = await import('../lib/linear-auth');
    const token = (await resolveLinearToken()).trim();
    // Linear isn't connected: nothing from it.
    if (token === '') return [];
    const { readLinearAssignedIssues } = await import('../lib/linear-api');
    return readLinearAssignedIssues(token, {
      signal: AbortSignal.timeout(20_000),
    });
  },
  bots: async () => {
    const { readRoutingBots } =
      await import('../remote-control/host/slack-agent-routing-desktop');
    return readRoutingBots();
  },
};
