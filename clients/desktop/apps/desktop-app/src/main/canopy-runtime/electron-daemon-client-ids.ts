/**
 * CAN-10106: every Electron main daemon client instance id, reviewed. The
 * daemon closes a control client past its live-client cap before the
 * handshake, and one socket plus lease per id exhausted it, so an id rides
 * one of main's two shared sessions unless the daemon keys state by it.
 *
 * Every session the connection service opens is the same proven, window-less
 * peer: the daemon assigns its grants per connection (`connectionCaller`),
 * and a lease sends only the id, kind and label, so pooling widens no daemon
 * grant. An id stays on its own session when the daemon keys state by the
 * id or its lease, or when its route closes its own session to recover.
 *
 * `scripts/check-daemon-client-ids.mjs` fails on any `electron-main:*` id in
 * production main code that is not listed here. A new route reuses `shared`;
 * a new dedicated id needs the reason the daemon needs it apart.
 */

/**
 * - `shared`: unary calls on the shared session.
 * - `shared-events`: long-lived streams on the shared streams session, so
 *   stream backpressure and slots never delay unary calls.
 * - `dedicated`: its own session; closed when idle only under budget
 *   pressure, never while busy.
 * - `pinned`: its own session the daemon ties lease-bound state to; never
 *   closed by the budget.
 * - `owner`: never a session the connection service opens: the owner-proof
 *   session (`electron-daemon-owner.ts`), or an in-process authority id.
 */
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

/** Exact ids. */
export const ELECTRON_MAIN_CLIENT_IDS: Readonly<
  Record<string, ElectronMainClientEntry>
> = {
  'electron-main:agent-providers': shared(READS),
  'electron-main:codex-speed': shared('page-scoped speed decisions'),
  // CAN-9909: the provider registry's facts are keyed by main's publisher
  // id, never by the lease, so they ride the shared session.
  'electron-main:provider-list': shared(),
  'electron-main:session-snapshot': shared(
    'session reads and transient stale signals',
  ),
  // CAN-9912: activity output polling, background tasks, and clone jobs.
  'electron-main:activity-output-polling': shared(),
  'electron-main:activity-output-polling-events': events(),
  'electron-main:activity-bg-tasks': {
    lane: 'pinned',
    reason: 'the background task host subscribes and responds by client id',
  },
  'electron-main:clone-jobs': shared(),
  'electron-main:clone-jobs-events': events(),
  // CAN-9912 L6: foreign activity carryover ledger and projection stream.
  'electron-main:foreign-activity': shared(),
  'electron-main:foreign-activity-events': events(),
  // CAN-9912 L6: user-only worktree discard describe/execute and project
  // deletion discard describe, proven desktop peer only.
  'electron-main:worktree-discard': shared(),
  // CAN-9909: the provider usage snapshot is keyed by main's publisher id,
  // never by the lease, so it rides the shared session.
  'electron-main:provider-usage': shared(),
  // CAN-9909: Copilot connection attempts are keyed by main's window key and
  // ticket, never by the lease, so they ride the shared session.
  'electron-main:copilot-connection': shared(),
  // CAN-9909: the passive usage-limits snapshot is keyed by main's publisher
  // id, never by the lease, so it rides the shared session.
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
  // CAN-9912: archived container lock update and restore; keyed per request.
  'electron-main:archive-writes': shared(),
  'electron-main:archive-storage': shared(),
  'electron-main:approval-rules': shared(),
  // CAN-9910: shared automation list and public links.
  'electron-main:automation-shared': shared(),
  'electron-main:catalog-blueprints': shared(),
  'electron-main:catalog-cache': shared(),
  'electron-main:share-resolve': shared(READS),
  'electron-main:cloud-endpoint': shared(READS),
  // CAN-9905: candidate Cloud key probes; the daemon stores nothing.
  'electron-main:cloud-key-validate': shared(),
  // CAN-9905: the sign-in's Cloud requests; the daemon keys its attempts by
  // random ids it issues and keeps one pending second factor, never by lease.
  'electron-main:cloud-sign-in': shared(),
  'electron-main:catalog-claude-mods': shared(),
  'electron-main:catalog-plugin-writes': shared(),
  'electron-main:catalog-source-list': shared(READS),
  'electron-main:chat-attachment-preview': shared(READS),
  'electron-main:chat-plugins': shared(),
  // CAN-9909 Z-ING-b: Electron main's host turn pauses, keyed per pause.
  'electron-main:chat-ingest': shared(),
  'electron-main:chat-lifecycle': shared(),
  'electron-main:chat-live-turns': shared(),
  'electron-main:chat-messaging': shared(),
  'electron-main:chat-queue': shared(),
  // CAN-9199 L2 T1: the chat transfer list, Cloud only.
  'electron-main:chat-transfer': shared(),
  'electron-main:chat-reads': shared(READS),
  'electron-main:chat-reset': shared(),
  'electron-main:chat-sessions': shared(),
  'electron-main:chat-turn-cancel': shared(),
  'electron-main:code-graph': shared(),
  // CAN-9910: code-review manual generation and open-view polling on core-daemon.
  'electron-main:review': shared(),
  // CAN-9910: plan diagram generation routed through core-daemon.
  'electron-main:plan-diagram': shared(),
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
  // CAN-9905 / CAN-4171: turn ratings, outbox and org-memory feedback on core-daemon.
  'electron-main:feedback': shared(),
  'electron-main:hooks-config': shared(),
  'electron-main:hook-source-reads': shared(READS),
  'electron-main:integration-credential': shared(),
  'electron-main:invocable-inventory': shared(),
  // CAN-9911: sole-owner capability & pipeline package analysis registry.
  'electron-main:package-analysis': shared(),
  // CAN-9905 LG-3a: forwarded Ledger calls and the host channel; nothing
  // keyed by the id or its lease.
  'electron-main:ledger': shared(),
  // CAN-9911 L5: installed-item uninstall and its host channel; nothing
  // keyed by the id or its lease (the daemon holds its own slot ticket).
  'electron-main:installed-items': shared(),
  'electron-main:linear-token-validate': shared(),
  // CAN-9912 L6 Path C: member multi-repo organization project create.
  'electron-main:org-member-multi-repo-create': shared(),
  // CAN-9905 LG-2a: the Agent Ledger store calls and journals; nothing
  // keyed by the id or its lease.
  'electron-main:ledger-store': shared(),
  'electron-main:local-repositories': shared(READS),
  'electron-main:shared-multi-repo-creations': shared(READS),
  'electron-main:split-temporary-preview': shared(READS),
  // CAN-9912 L6: temporary-workspace split destructive approval mint & consume,
  // launching desktop proven peer only.
  'electron-main:split-temporary-approval': shared(),
  'electron-main:existing-worktree-join-options': shared(READS),
  'electron-main:mcp-account': shared(),
  'electron-main:mcp-harness-installs': shared(),
  'electron-main:mcp-servers': shared(),
  'electron-main:memory-chats': shared(READS),
  'electron-main:memory-consolidation-run': shared(),
  // CAN-9910: summary regeneration and manual refresh keyed instructions.
  'electron-main:summary-writes': shared(),
  'electron-main:memory-explorer': shared(),
  'electron-main:memory-import': shared(),
  'electron-main:memory-reads': shared(READS),
  // CAN-9913: Personal AI gateway per-computer opt-outs; nothing keyed by the id.
  'electron-main:local-model-gateway': shared(),
  'electron-main:model-gateway-device-use': shared(),
  // CAN-10598 G-2b: AI gateway key custody calls (the save keyed by a random
  // idempotency key) and its family change events.
  'electron-main:model-gateway-custody': shared(),
  'electron-main:model-gateway-custody-events': events(),
  'electron-main:model-harness-overrides': shared(),
  // CAN-9905: main publishes its audit changes to the daemon's feed, in order
  // per publisher id carried in each batch, not keyed by the client id.
  'electron-main:observability-audit-publish': shared(),
  'electron-main:observability-audit-events': events(),
  'electron-main:observability-diagnostics': shared(),
  'electron-main:observability-reads': shared(READS),
  'electron-main:opencode': shared(),
  // CAN-9912: the PR watcher refresh ledger; nothing keyed by the id.
  'electron-main:pr-watch-ledger': shared(),
  'electron-main:pr-foreground': shared(),
  // CAN-9912 row 21: the legacy PR split map read; nothing keyed by the id.
  'electron-main:pr-split-map': shared(READS),
  // CAN-9912 L6: commit message generation and task branch naming; nothing keyed by the id.
  'electron-main:commit-messages': shared(),
  'electron-main:branch-naming': shared(),
  // CAN-9912 L6: PR split workflow lock & lifecycle coordination; nothing keyed by the id.
  'electron-main:pr-split-workflow': shared(),
  // CAN-9912 row 33: account proxy session attribution; nothing keyed by the id.
  'electron-main:account-proxy-session-accounts': shared(),
  'electron-main:account-proxy': shared(),
  // CAN-9912 row 16: live read-only worktree PR status; nothing keyed by the id.
  'electron-main:pr-worktree-status': shared(READS),
  // CAN-9912 L6 row 67: read-only worktree removal source admission; nothing keyed by the id.
  'electron-main:worktree-removal-admission': shared(READS),
  // CAN-9912 L6: the external project imports ledger; nothing keyed by the id.
  'electron-main:external-project-ledger': shared(),
  'electron-main:operation-cancel': shared(),
  'electron-main:operation-list': shared(READS),
  'electron-main:pipeline-executions': shared(),
  // CAN-9910 S1: project discovery and share-link get/set/clear.
  'electron-main:pipeline-projects': shared(),
  'electron-main:pipeline-reads': shared(READS),
  'electron-main:pipeline-shared': shared(),
  'electron-main:plan-reads': shared(READS),
  'electron-main:pull-request-reads': shared(READS),
  'electron-main:pull-request-writes': shared(),
  // CAN-9199 B1: core.search.index.refresh/delete, inherently idempotent.
  'electron-main:search-index': shared(),
  'electron-main:search-reads': shared(READS),
  'electron-main:source-repository-star': shared(),
  'electron-main:speech-models': shared(),
  'electron-main:terminal-profiles': shared(READS),
  'electron-main:personal-upgrade-list': shared(READS),
  'electron-main:adhoc-join-options': shared(READS),
  'electron-main:terminal-settings': shared(),
  // CAN-9905: work entry auto-delete arm and archive-on-merge store; nothing keyed by id.
  'electron-main:work-entry-auto-delete': shared(),
  'electron-main:workspace-hook-settings': shared(),
  'electron-main:workspace-instruction-reads': shared(READS),
  'electron-main:workspace-instruction-writes': shared(),
  'electron-main:workspace-metadata': shared(),
  // CAN-9912 L6: core.workspace.cowork.derived.ensure, inherently idempotent.
  'electron-main:cowork-derived-dir': shared(),
  'electron-main:workspace-plugins': shared(),
  'electron-main:workspace-repo-rules': shared(),
  'electron-main:workspace-scripts': shared(),
  // CAN-9912: multi-repo source repository initialization, keyed per request.
  'electron-main:workspace-source-repo-init': shared(),
  'electron-main:workspace-type-convert': shared(),
  'electron-main:workspace-composition': shared(),
  // CAN-9912: wire workspace imports, refused on core-daemon as on the desktop host.
  'electron-main:workspace-import': shared(),
  // CAN-9912 L6: Cowork (chat project) instructions, template share, and provisioning.
  'electron-main:cowork-chat-project': shared(),
  'electron-main:worktree-activity': shared(READS),
  // CAN-9912: destructive lifecycle journal inspection over the proven peer.
  'electron-main:destructive-journal-read': shared(READS),
  'electron-main:worktree-branch-rename': shared(),
  'electron-main:worktree-create': shared(),
  'electron-main:worktree-hook-pauses': shared(),
  // CAN-9912: multi-repo worktree repo membership add/remove over the proven peer.
  'electron-main:worktree-repair': shared(),
  'electron-main:worktree-repo-membership': shared(),
  'electron-main:worktree-settings': shared(),
  // CAN-9912: Work Entry lifecycle writes (create, full update, delete); keyed per request.
  'electron-main:work-entry-lifecycle': shared(),
  // CAN-9912 L6: personal-to-organization project conversion & status; keyed by operationId.
  'electron-main:personal-upgrade-conversion': shared(),
  // CAN-9912: worktree archive recovery operations (list, resolve, finish, setAside).
  'electron-main:worktree-recovery': shared(),
  // CAN-9907 L0 D1: the organization project setup's bound workspace creates.
  'electron-main:workspace-bound-create': shared(),
  // Held PRs (Ruling 21:34-B and follow-ups), reviewed on their heads.
  'electron-main:catalog-selection': shared(), // #13305
  'electron-main:process-pids': shared(), // #13641
  'electron-main:claude-terminal': shared(), // Per-process peer owns interactive sessions.
  'electron-main:codex-seeds': shared(), // CAN-9909 P4a
  'electron-main:claude-worker-runtime': shared(), // CAN-9909 W-a1'
  'electron-main:command-spools': shared(), // CAN-9909 spools
  'electron-main:automation-runs': shared(), // #12847, #13618
  'electron-main:pipeline-packages': shared(), // #12847
  'electron-main:automation-store': shared(), // #13618
  'electron-main:automation-manage': shared(), // CAN-9910 W611
  'electron-main:watcher-store': events(
    'unary watcher store calls plus live admission confirmation stream',
  ), // CAN-9910 advwatch S2
  'electron-main:watcher-control': shared(), // CAN-9910 watcher control & agent ops
  'electron-main:chat-live-turns-reads': shared(READS), // #13662
  'electron-main:cursor-connection': shared(), // #13620
  'electron-main:collection-entries': {
    lane: 'pinned',
    reason:
      'Collection receipt reservations and replies belong to the same lease',
  },
  'electron-main:pipeline-preferences': shared(), // #12893
  'electron-main:skill-catalog-list': shared(), // #12549
  'electron-main:panel-layout': shared(), // #13219
  'electron-main:agent-secrets': {
    lane: 'pinned',
    reason:
      'The daemon binds pending secret requests and managed launches to this lease.',
  },
  'electron-main:usage-limited-chats': shared(), // CAN-9909
  'electron-main:resume-queue': shared(), // CAN-9908: own route id, apart from usage-limited-chats
  // CAN-9910: script actions sole writer & scanner unary calls (shared) and
  // push events stream (shared-events).
  'electron-main:script-actions': shared(),
  'electron-main:script-actions-events': events(),
  'electron-main:provider-auth': events(), // #13287: provider auth events

  'electron-main:agent-definitions': events(),
  'electron-main:antigravity-runtime': events(),
  'electron-main:bots': events(),
  'electron-main:catalog-mcp-curated': events(),
  'electron-main:catalog-plugin-reads': events(),
  'electron-main:delegation-reads': events(),
  'electron-main:hook-runs': events(),
  'electron-main:memory-tools': events(),
  'electron-main:ollama': events(),
  // CAN-9912 L6 A1: catalog calls plus its events stream, reopened on reconnect.
  'electron-main:org-project-catalog': events(),
  // CAN-9911: skill share nudge calls plus its events stream, reopened on reconnect.
  'electron-main:skill-share-nudge': events(),
  // CAN-9911: skill suggestion calls plus its events stream, reopened on reconnect.
  'electron-main:skill-suggestions': events(),
  // CAN-10302: org project links reads and decisions.
  'electron-main:org-project-links': shared(
    'unary list and decide calls; lease-bound, like the other shared reads',
  ),
  // CAN-9910: the Slack interest block list's read and add.
  'electron-main:slack-interest-block-list': shared(
    'unary read and add calls; lease-bound, like the other shared reads',
  ),
  // CAN-9910: Orchestrator managed instructions and workspace settings.
  'electron-main:app-advisor-workspace': shared(
    'unary scaffold, load, and keyed save calls on the shared desktop peer session',
  ),
  // CAN-9912 L6: the external project import's provider presence query.
  'electron-main:external-provider-presence': shared(READS),
  // CAN-9912 L6: the Create shared project dialog's preview.
  'electron-main:shared-multi-repo-prepare': shared(READS),
  // CAN-9912 L6: shared multi-repo project creation coordinator.
  'electron-main:shared-multi-repo-create': shared(
    'unary create/retry calls; lease-bound, like the other shared peer sessions',
  ),
  // CAN-9912 L6: github:list-user-repos and the resource.list GitHub port.
  'electron-main:github-repositories': shared(READS),
  // CAN-9907 L0: core.integration.get, list, resource.list and resource.get.
  'electron-main:integration-connections': shared(
    'unary reads; lease-bound, like the other shared reads',
  ),
  // CAN-9910: the Slack interest terms tab list/remove and relevance snapshot.
  'electron-main:slack-interest-terms': shared(
    'unary list, remove and current-terms calls; lease-bound, like the other shared reads',
  ),
  // CAN-9912 L6: settings:github-cli-status, the daemon's `gh` status read.
  'electron-main:github-cli-status': shared(READS),
  'electron-main:operation-reads': events(),
  // CAN-9905 S2: the space notification policy and campaign config mirrors
  // (streams) plus the spaces publish, refresh and set it relays (unary).
  'electron-main:space-notifications': events(),
  'electron-main:search-updates': events(), // CAN-9199 B2: core.search.indexChanged
  // CAN-9910: core.plan.share.events long-lived stream, kept apart from plan writes.
  'electron-main:plan-share-events': events(),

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
  // CAN-9911: sole `<data>/skills` writer peer bridge + mutations on one pinned connection.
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
  // CAN-9911: the MCP proxy host responder and the proxy port ops on one connection.
  'electron-main:mcp-proxy': {
    lane: 'pinned',
    reason: 'MCP proxy host bridge subscribes and responds by client id',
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
  // CAN-10120: the live-share host's grant list writes, admissions and a
  // viewer's file reads (unary), and its change notices (streams).
  'electron-main:live-share-host': shared(),
  'electron-main:live-share-watch': events(),
  // CAN-10119: live share comments (unary) and a viewer's comment events.
  'electron-main:live-share-comments': shared(),
  'electron-main:live-share-comment-events': events(),
  // CAN-9905: Linear issue search over the daemon's mirrored Linear token.
  'electron-main:linear-issue-search': shared(),
  'electron-main:live-share-transcript': {
    lane: 'owner',
    reason:
      "an in-process caller of the owner's own chat reads for live-share viewers, never a daemon session",
  },
};

/** Id families built at runtime, by prefix. */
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

/** The reviewed lane of `clientInstanceId`, or `null` for an unlisted id. */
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
