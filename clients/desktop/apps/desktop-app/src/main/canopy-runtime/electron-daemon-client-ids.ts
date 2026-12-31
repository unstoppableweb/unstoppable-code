export type ElectronMainClientLane =
  | 'shared'
  | 'shared-events'
  | 'dedicated'
  | 'pinned'
  | 'owner';

interface ElectronMainClientEntry {
  readonly lane: ElectronMainClientLane;
  readonly reason: string;
}

const CALLS = 'unary calls; daemon state keyed by random idempotency keys only';
const READS = 'reads only';
const STREAMS = 'long-lived streams; no lease-bound state of its own';

const shared = (reason: string = CALLS): ElectronMainClientEntry => ({
  lane: 'shared',
  reason,
});
const events = (reason: string = STREAMS): ElectronMainClientEntry => ({
  lane: 'shared-events',
  reason,
});

export const ELECTRON_MAIN_CLIENT_IDS: Readonly<
  Record<string, ElectronMainClientEntry>
> = {
  'electron-main:agent-chat-creation': {
    lane: 'dedicated',
    reason:
      "CAN-9908: the daemon treats this exact id as an agent's chat create or a thread's restore (CAN-9910), which keeps the scope's active tab (chat-host-lifecycle.ts)",
  },
  'electron-main:agent-providers': shared(READS),
  'electron-main:codex-speed': shared('page-scoped speed decisions'),
  'electron-main:provider-list': shared(),
  'electron-main:session-snapshot': shared(
    'session reads and transient stale signals',
  ),
  'electron-main:activity-output-polling': shared(),
  'electron-main:activity-output-polling-events': events(),
  'electron-main:activity-bg-tasks': {
    lane: 'pinned',
    reason: 'the background task host subscribes and responds by client id',
  },
  'electron-main:clone-jobs': shared(),
  'electron-main:clone-jobs-events': events(),
  'electron-main:foreign-activity': shared(),
  'electron-main:foreign-activity-events': events(),
  'electron-main:worktree-discard': shared(),
  'electron-main:provider-usage': shared(),
  'electron-main:copilot-connection': shared(),
  'electron-main:copilot-service-repair': {
    lane: 'dedicated',
    reason:
      'closes its own session: only one opened after a claim is offered the stop',
  },
  'electron-main:copilot-vault': {
    lane: 'pinned',
    reason: 'channels, policies and setup belong to the lease',
  },
  'electron-main:usage-limits': shared(),
  'electron-main:usage-lock': shared(
    'usage probes are keyed by worker-issued tokens',
  ),
  'electron-main:bots-gmail': shared(
    'host replies are keyed by one-time poll tickets',
  ),
  'electron-main:annotation-reads': shared(),
  'electron-main:app-advisor-file-writes': shared(),
  'electron-main:annotation-writes': shared(),
  'electron-main:archive-storage': shared(),
  'electron-main:approval-rules': shared(),
  'electron-main:automation-shared': shared(),
  'electron-main:catalog-blueprints': shared(),
  'electron-main:catalog-cache': shared(),
  'electron-main:share-resolve': shared(READS),
  'electron-main:cloud-endpoint': shared(READS),
  'electron-main:cloud-key-validate': shared(),
  'electron-main:cloud-sign-in': shared(),
  'electron-main:catalog-claude-mods': shared(),
  'electron-main:catalog-plugin-writes': shared(),
  'electron-main:catalog-source-list': shared(READS),
  'electron-main:chat-attachment-preview': shared(READS),
  'electron-main:chat-plugins': shared(),
  'electron-main:chat-ingest': shared(),
  'electron-main:chat-turn-origin': shared(),
  'electron-main:chat-lifecycle': shared(),
  'electron-main:chat-live-turns': shared(),
  'electron-main:chat-messaging': shared(),
  'electron-main:trusted-sends': shared(
    "main's own sends and their starts, each checked before it leaves",
  ),
  'electron-main:chat-portal-answers': shared(),
  'electron-main:chat-paired': shared(),
  'electron-main:chat-queue': shared(),
  'electron-main:chat-transfer': shared(),
  'electron-main:chat-busy-checks': shared(READS),
  'electron-main:chat-reads': shared(READS),
  'electron-main:chat-reset': shared(),
  'electron-main:chat-retries': shared(),
  'electron-main:chat-sessions': shared(),
  'electron-main:chat-turn-cancel': shared(),
  'electron-main:chat-title': shared(),
  'electron-main:chat-turn-audit': shared(),
  'electron-main:chat-turn-audit-events': events(),
  'electron-main:chat-turn-records': shared(READS),
  'electron-main:chat-handoff-summary': shared(),
  'electron-main:chat-codex-thread-fork': shared(),
  'electron-main:code-graph': shared(),
  'electron-main:review': shared(),
  'electron-main:plan-diagram': shared(),
  'electron-main:plan-file-sync': shared(),
  'electron-main:plan-file-sync-events': events(),
  'electron-main:collection-store': shared(),
  'electron-main:collection-shared-read': shared(),
  'electron-main:collection-shared-write': shared(),
  'electron-main:plugin-shared-read': shared(),
  'electron-main:plugin-shared-write': shared(),
  'electron-main:skill-shared-read': shared(),
  'electron-main:skill-shared-write': shared(),
  'electron-main:config-reads': shared(READS),
  'electron-main:config-updates': shared(),
  'electron-main:cost-reads': shared(READS),
  'electron-main:delegation-control': shared(),
  'electron-main:feedback': shared(),
  'electron-main:hooks-config': shared(),
  'electron-main:hook-source-reads': shared(READS),
  'electron-main:integration-credential': shared(),
  'electron-main:invocable-inventory': shared(),
  'electron-main:package-analysis': shared(),
  'electron-main:ledger': shared(),
  'electron-main:installed-items': shared(),
  'electron-main:linear-token-validate': shared(),
  'electron-main:org-member-multi-repo-create': shared(),
  'electron-main:ledger-store': shared(),
  'electron-main:local-repositories': shared(READS),
  'electron-main:shared-multi-repo-creations': shared(READS),
  'electron-main:split-temporary-preview': shared(READS),
  'electron-main:split-temporary-approval': shared(),
  'electron-main:existing-worktree-join-options': shared(READS),
  'electron-main:mcp-account': shared(),
  'electron-main:mcp-harness-installs': shared(),
  'electron-main:mcp-servers': shared(),
  'electron-main:memory-chats': shared(READS),
  'electron-main:memory-consolidation-run': shared(),
  'electron-main:summary-writes': shared(),
  'electron-main:memory-explorer': shared(),
  'electron-main:memory-import': shared(),
  'electron-main:memory-reads': shared(READS),
  'electron-main:local-model-gateway': shared(),
  'electron-main:model-gateway-device-use': shared(),
  'electron-main:model-gateway-custody': shared(),
  'electron-main:model-gateway-custody-events': events(),
  'electron-main:model-harness-overrides': shared(),
  'electron-main:observability-audit-publish': shared(),
  'electron-main:observability-audit-events': events(),
  'electron-main:observability-diagnostics': shared(),
  'electron-main:observability-reads': shared(READS),
  'electron-main:opencode': shared(),
  'electron-main:file-preview': shared(READS),
  'electron-main:pr-watch-ledger': shared(),
  'electron-main:pr-foreground': shared(),
  'electron-main:pr-poller-events': events(
    'the stream that makes core-daemon poll pull requests, and the calls only its owner may make',
  ),
  'electron-main:pr-split-map': shared(READS),
  'electron-main:commit-messages': shared(),
  'electron-main:branch-naming': shared(),
  'electron-main:pr-split-workflow': shared(),
  'electron-main:account-proxy-session-accounts': shared(),
  'electron-main:account-proxy': shared(),
  'electron-main:pr-worktree-status': shared(READS),
  'electron-main:worktree-removal-admission': shared(READS),
  'electron-main:external-project-ledger': shared(),
  'electron-main:external-project-discovery': shared(READS),
  'electron-main:operation-cancel': shared(),
  'electron-main:operation-list': shared(READS),
  'electron-main:pipeline-executions': shared(),
  'electron-main:pipeline-projects': shared(),
  'electron-main:pipeline-reads': shared(READS),
  'electron-main:pipeline-shared': shared(),
  'electron-main:plan-reads': shared(READS),
  'electron-main:pull-request-reads': shared(READS),
  'electron-main:pull-request-writes': shared(),
  'electron-main:search-index': shared(),
  'electron-main:search-reads': shared(READS),
  'electron-main:source-repository-star': shared(),
  'electron-main:speech-models': shared(),
  'electron-main:voice': shared(
    'voice sessions are keyed by session id, independent of the lease',
  ),
  'electron-main:terminal-profiles': shared(READS),
  'electron-main:personal-upgrade-list': shared(READS),
  'electron-main:adhoc-join-options': shared(READS),
  'electron-main:terminal-settings': shared(),
  'electron-main:work-entry-auto-delete': shared(),
  'electron-main:workspace-hook-settings': shared(),
  'electron-main:workspace-instruction-reads': shared(READS),
  'electron-main:workspace-instruction-writes': shared(),
  'electron-main:workspace-metadata': shared(),
  'electron-main:cowork-derived-dir': shared(),
  'electron-main:cowork-folder-check': shared(READS),
  'electron-main:workspace-plugins': shared(),
  'electron-main:workspace-repo-rules': shared(),
  'electron-main:workspace-scripts': shared(),
  'electron-main:workspace-source-repo-init': shared(),
  'electron-main:workspace-type-convert': shared(),
  'electron-main:workspace-composition': shared(),
  'electron-main:workspace-import': shared(),
  'electron-main:cowork-chat-project': shared(),
  'electron-main:worktree-activity': shared(READS),
  'electron-main:destructive-journal-read': shared(READS),
  'electron-main:worktree-branch-rename': shared(),
  'electron-main:worktree-create': shared(),
  'electron-main:worktree-hook-pauses': shared(),
  'electron-main:worktree-repair': shared(),
  'electron-main:worktree-repo-membership': shared(),
  'electron-main:worktree-settings': shared(),
  'electron-main:personal-upgrade-conversion': shared(),
  'electron-main:worktree-recovery': shared(),
  'electron-main:workspace-bound-create': shared(),
  'electron-main:catalog-selection': shared(),
  'electron-main:process-pids': shared(),
  'electron-main:claude-terminal': shared(),
  'electron-main:codex-seeds': shared(),
  'electron-main:claude-worker-runtime': shared(),
  'electron-main:command-spools': shared(),
  'electron-main:automation-runs': shared(),
  'electron-main:pipeline-packages': shared(),
  'electron-main:automation-store': shared(),
  'electron-main:automation-manage': shared(),
  'electron-main:watcher-store': events(
    'unary watcher store calls plus live admission confirmation stream',
  ),
  'electron-main:watcher-control': shared(),
  'electron-main:chat-live-turns-reads': shared(READS),
  'electron-main:cursor-connection': shared(),
  'electron-main:collection-entries': {
    lane: 'pinned',
    reason:
      'Collection receipt reservations and replies belong to the same lease',
  },
  'electron-main:pipeline-preferences': shared(),
  'electron-main:skill-catalog-list': shared(),
  'electron-main:panel-layout': shared(),
  'electron-main:agent-secrets': {
    lane: 'pinned',
    reason:
      'The daemon binds pending secret requests and managed launches to this lease.',
  },
  'electron-main:usage-limited-chats': shared(),
  'electron-main:resume-queue': shared(),
  'electron-main:script-actions': shared(),
  'electron-main:script-actions-events': events(),
  'electron-main:provider-auth': events(),

  'electron-main:agent-definitions': events(),
  'electron-main:antigravity-runtime': events(),
  'electron-main:bots': events(),
  'electron-main:catalog-mcp-curated': events(),
  'electron-main:catalog-plugin-reads': events(),
  'electron-main:delegation-reads': events(),
  'electron-main:hook-runs': events(),
  'electron-main:memory-tools': events(),
  'electron-main:ollama': events(),
  'electron-main:org-project-catalog': events(),
  'electron-main:skill-share-nudge': events(),
  'electron-main:skill-suggestions': events(),
  'electron-main:org-project-links': shared(
    'unary list and decide calls; lease-bound, like the other shared reads',
  ),
  'electron-main:slack-interest-block-list': shared(
    'unary read and add calls; lease-bound, like the other shared reads',
  ),
  'electron-main:app-advisor-workspace': shared(
    'unary scaffold, load, and keyed save calls on the shared desktop peer session',
  ),
  'electron-main:external-provider-presence': shared(READS),
  'electron-main:shared-multi-repo-prepare': shared(READS),
  'electron-main:shared-multi-repo-create': shared(
    'unary create/retry calls; lease-bound, like the other shared peer sessions',
  ),
  'electron-main:github-repositories': shared(READS),
  'electron-main:integration-connections': shared(
    'unary reads; lease-bound, like the other shared reads',
  ),
  'electron-main:slack-interest-terms': shared(
    'unary list, remove and current-terms calls; lease-bound, like the other shared reads',
  ),
  'electron-main:github-cli-status': shared(READS),
  'electron-main:operation-reads': events(),
  'electron-main:space-notifications': events(),
  'electron-main:remote-control-name': events(),
  'electron-main:search-updates': events(),
  'electron-main:plan-share-events': events(),

  'desktop-cloud-account-custody': {
    lane: 'pinned',
    reason:
      'CAN-11200: carries sign-in changes to a daemon this app did not start, and reopens itself whenever it closes (daemon-account-route.ts)',
  },
  'electron-main:workspace-preflight': {
    lane: 'pinned',
    reason:
      'the daemon treats this exact id as a window preflight (local-repositories.ts)',
  },
  'electron-main:approval-host': {
    lane: 'pinned',
    reason:
      'approval host/responder identity; closes and reauthenticates after owner takeover',
  },
  'electron-main:approval-events': {
    lane: 'pinned',
    reason: 'approval events lane apart from the ordered control socket',
  },
  'electron-main:deferred-tools': {
    lane: 'pinned',
    reason: 'host bridge subscribes and responds by client id',
  },
  'electron-main:agent-sharing': {
    lane: 'pinned',
    reason: 'host bridge subscribes and responds by client id',
  },
  'electron-main:skill-write': {
    lane: 'pinned',
    reason: 'skill host bridge subscribes and responds by client id',
  },
  'electron-main:chat-scope': {
    lane: 'pinned',
    reason:
      'chat scope fences are held by caller plus lease; a lease end aborts them',
  },
  'electron-main:terminals': {
    lane: 'pinned',
    reason:
      "window terminal sockets close when their issuer's lease ends (window-admission.ts)",
  },
  'electron-main:mcp-proxy': {
    lane: 'pinned',
    reason: 'MCP proxy host bridge subscribes and responds by client id',
  },
  'electron-main:live-artifacts': {
    lane: 'pinned',
    reason: 'live artifact host bridge subscribes and responds by client id',
  },
  'electron-main:workspace-items': {
    lane: 'pinned',
    reason: 'lease registration replayed on reconnect',
  },
  'electron-main:scripts': {
    lane: 'pinned',
    reason: 'lease registration replayed on reconnect',
  },
  'electron-main:worktree-setup-cancel': {
    lane: 'pinned',
    reason: 'cancels runs held by the scripts lease',
  },
  'electron-main:pipelines': {
    lane: 'pinned',
    reason: 'lease registration replayed on reconnect',
  },
  'electron-main:pipeline-definitions': {
    lane: 'pinned',
    reason: '#12123: declares lease-bound client capabilities under this id',
  },
  'electron-main:chat-events': {
    lane: 'dedicated',
    reason:
      'one stream per chat subscriber: keeps its own stream and request limits apart from the shared events session',
  },
  'electron-main:plan-detected-reads': {
    lane: 'dedicated',
    reason: 'closes its own session to recover a lapsed lease',
  },
  'electron-main:plan-detected-writes': {
    lane: 'dedicated',
    reason: 'closes its own session to reopen one that serves the writes',
  },
  'electron-main:archive-list-reads': {
    lane: 'dedicated',
    reason: 'read cursors keyed by client id',
  },
  'electron-main:worktree-reads': {
    lane: 'dedicated',
    reason: 'read cursors keyed by client id',
  },
  'electron-main:feature-flags': {
    lane: 'dedicated',
    reason:
      '#13637: closes its probe session when a CLI-launched daemon denies the grant, so the daemon can idle out',
  },
  'electron-main:model-gateway-catalog': {
    lane: 'dedicated',
    reason:
      'CAN-9905: closes its probe session before any lease when a daemon does not offer the catalog, so a CLI-launched daemon can idle out',
  },
  'electron-main:feature-flags-relay': {
    lane: 'dedicated',
    reason: '#13637: relay-style route, kept apart like other relays',
  },
  'electron-main:telemetry-sharing': {
    lane: 'dedicated',
    reason: '#13600: closes its own session after a failed connect',
  },
  'electron-main:telemetry-sync': {
    lane: 'dedicated',
    reason: 'CAN-9905: telemetry sync proven-peer session + status stream',
  },
  'electron-main:pipeline-owner': {
    lane: 'owner',
    reason: 'owner-proof session; owner and peer are exclusive',
  },
  'electron-main:in-process-approvals': {
    lane: 'owner',
    reason: 'an in-process authority id, never a daemon session',
  },
  'electron-main:live-share-host': shared(),
  'electron-main:live-share-watch': events(),
  'electron-main:live-share-comments': shared(),
  'electron-main:live-share-comment-events': events(),
  'electron-main:linear-issue-search': shared(),
  'electron-main:issue-tracker-search': shared(READS),
  'electron-main:issue-tracker-connection': shared(),
  'electron-main:mcp-server-secrets': shared(READS),
};

export const ELECTRON_MAIN_CLIENT_ID_FAMILIES: Readonly<
  Record<string, ElectronMainClientEntry>
> = {
  'electron-main:archive-execution-reads-': {
    lane: 'dedicated',
    reason: 'closes its transport on a timed-out read',
  },
  'electron-main:worktree-reads:': {
    lane: 'dedicated',
    reason:
      "per-window read cursors and snapshot quota keyed by the id's digest",
  },
  'electron-main:workspace-reads:': {
    lane: 'dedicated',
    reason:
      "per-window read cursors and snapshot quota keyed by the id's digest",
  },
  'electron-main:w5-records:': {
    lane: 'pinned',
    reason: 'W5 commit-origin suppression by this per-process id',
  },
  'electron-main:recovery-probe:': {
    lane: 'pinned',
    reason: 'W5 recovery probe, opened and closed per attempt',
  },
  'electron-main:preferences:': {
    lane: 'pinned',
    reason: 'preferences echo suppression compares publishedBy to this id',
  },
};

export function electronMainClientLane(
  clientInstanceId: string,
): ElectronMainClientLane | null {
  const exact = ELECTRON_MAIN_CLIENT_IDS[clientInstanceId];
  if (exact) return exact.lane;
  for (const [prefix, entry] of Object.entries(
    ELECTRON_MAIN_CLIENT_ID_FAMILIES,
  ))
    if (clientInstanceId.startsWith(prefix)) return entry.lane;
  return null;
}
