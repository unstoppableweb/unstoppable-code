import {
  INTERFACE_RELAY_ALLOWLIST,
  type InterfaceRelayAccessMode,
  type InterfaceRelayOperationKind,
} from './interface-allowlist.generated';

export type RendererRelaySurface = 'main' | 'app-advisor';
export const RENDERER_RELAY_SURFACES: readonly RendererRelaySurface[] = [
  'main',
  'app-advisor',
];

// Connection setup, lease ownership and host stores stay with the relay's
// host, never a renderer.
const ADMIN_METHODS: ReadonlySet<string> = new Set([
  // Archive storage commits require the desktop archive operation lock.
  'core.archive.container.setLocked',
  'core.archive.container.purge',
  'core.runtime.initialize',
  'worker.runtime.initialize',
  // Electron main's own provider-connector read (CAN-3166 S14).
  'core.catalog.providerConnector.list',
  // Catalog materialization runs on core-daemon under Electron main's owner
  // session only; a window never reads, makes or releases one (CAN-9911).
  'worker.catalog.materialize',
  'worker.catalog.materialization.get',
  'worker.catalog.materialization.release',
  // CAN-9910: summary regeneration and refresh trigger charged model calls;
  // only Electron main's proven peer sends them to core-daemon.
  'core.summary.regenerate',
  'core.worktree.summary.refresh',
  'core.worktree.summary.schedule',
  'core.worktree.summary.cancel',
  // CAN-9912 L6: shared multi-repo creation posts to Canopy Cloud and owns the
  // creation journal; only Electron main's proven peer sends it to core-daemon.
  'core.workspace.sharedMultiRepo.create',
  'core.workspace.sharedMultiRepo.resumePending',
  'core.orgProject.memberMultiRepo.create',
  // CAN-4167 / CAN-9910: plan diagram generation decides AI Credits fallback
  // from its caller principal; only Electron main's proven peer reaches it.
  'core.plan.diagram.generate',
  // CAN-9912 L6: personal-to-organization project conversion, status, and host
  // callbacks write personal-organization-upgrade.json and use daemon Cloud
  // custody; proven peer only.
  'core.workspace.personalUpgrade.status',
  'core.workspace.personalUpgrade.convert',
  'core.workspace.personalUpgrade.hostRequests',
  'core.workspace.personalUpgrade.hostRespond',
  // CAN-9907 L0 D1: bound workspace creates write organization bindings;
  // proven peer only.
  'core.workspace.bound.create',
  // CAN-9905: the sign-in's Cloud requests carry passwords, codes and keys,
  // and a signed-in answer the new credential; only Electron main sends them.
  'core.integration.cloudAccount.signIn.step',
]);
const ADMIN_PREFIXES: readonly string[] = [
  'core.client.lease.',
  // The trusted W5 record port is Electron main's own store (W6g, CAN-5498).
  'core.workspaceRecords.',
  // Electron main's own MCP harness-install record writer and read (CAN-3166 S14).
  'core.catalog.mcpServer.harnessInstall.',
  // Electron main's own MCP account reads and writes under the daemon's cloud credential (CAN-9913).
  'core.catalog.mcpAccount.',
  'core.catalog.organizationLayer.',
  'core.catalog.connectorScope.',
  // Electron main's own desktop invocable inventory cache and resolver (CAN-9911).
  'core.catalog.invocableInventory.',
  // Electron main's own skill share nudges and use counts (CAN-9911).
  'core.catalog.skillShareNudge.',
  // Electron main's own skill suggestion state and banners (CAN-9911).
  'core.catalog.skillSuggestion.',
  // Scheduler records and unprojected run history require the verified desktop peer.
  'core.automation.',
  // The Automations page's list and writes are Electron main's own (CAN-9910 W611).
  'core.automation.manage.',
  // Electron main's own App Advisor watcher store, control and agent tool ports (CAN-9910).
  'core.initiatedWork.watcher.',
  // Electron main's own generated chat plugin folders (CAN-9911).
  'core.catalog.chatPlugin.',
  // Electron main's own harness assignments and catalog facts (CAN-5092).
  'core.model.harnessAssignments.',
  'core.model.catalog.',
  // Electron main's own local Ollama server (CAN-9909 P1).
  'core.ollama.',
  // Electron main's own native provider auth state owner (CAN-9909 A3).
  'core.providerAuth.',
  // Electron main's own Cursor connection (CAN-9909).
  'core.cursor.connection.',
  // Electron main's own Slack interest terms and relevance reads (CAN-9910).
  'core.slack.interestTerms.',
  // Electron main's own managed OpenCode connection (CAN-9909).
  'core.opencode.',
  // Chat scope lifecycle serves Electron main only (CAN-9176).
  'core.chat.scope.',
  // Default panel layout templates and layout modes serve Electron main only (CAN-9905).
  'core.panelLayout.',
  // Telemetry sync single-writer operations serve Electron main's proven peer only (CAN-9905).
  'core.config.telemetrySync.',
  // Script actions preferences and scanning serve Electron main's proven peer only (CAN-9910).
  'core.scriptActions.',
  // Deferred tools serve desktop agent tools through Electron main only (CAN-9909).
  'core.agent.deferredTools.',
  // Only the leased desktop peer may answer a secret request or restart a
  // managed launch (CAN-9909).
  'core.agent.secretRequest.',
  'core.agent.managedSecrets.',
  // Electron main's own Claude CLI and Codex app-server PID records (CAN-9909).
  'core.agent.processPids.',
  'core.agent.claudeTerminal.',
  // Electron main's own Codex reconstruction seed publishes (CAN-9909 P4a).
  'core.agent.codexReconstructionSeed.',
  'core.agent.codexSpeed.',
  // Electron main's own usage-limited chats registry (CAN-9909).
  'core.agent.usageLimit.',
  // Electron main's own Claude worker runtime folders (CAN-9909 W-a1').
  'core.agent.claudeWorkerRuntime.',
  // Electron main's own delegated command output spools (CAN-9909).
  'core.agent.commandSpool.',
  // Electron main's own daemon Claude worker runner control plane (CAN-9909 B4).
  'core.agent.claudeWorker.',
  // Electron main's own PR watcher refresh ledger (CAN-9912).
  'core.pullRequest.watchLedger.',
  // Electron main's own external project imports ledger (CAN-9912 L6).
  'core.workspace.externalProjectLedger.',
  // Electron main's own foreign activity carryover ledger (CAN-9912 L6).
  'core.workspace.foreignActivity.',
  // Electron main's own plugin catalog and cache publication (CAN-9911 T03).
  'worker.catalog.cache.',
  // Only the desktop adapter can bind a request to its initiating window.
  'worker.agent.provider.antigravityRuntime.',
  // Electron main's own provider usage snapshot (CAN-9909).
  'worker.agent.providerUsage.',
  // Electron main's own passive usage-limits snapshot (CAN-9909).
  'worker.agent.usageLimits.',
  // Electron main's own provider facts for the provider registry (CAN-9909).
  'worker.agent.provider.facts.',
  // The live-share host's grant list and a viewer's reads serve Electron
  // main's relay transport adapter only: a renderer must never name a
  // viewer attestation (CAN-10120).
  'core.liveShareHost.',
  'core.liveShareTranscript.',
  // A viewer's comments and the owner's quote: only main's relay transport
  // and send path call them (CAN-10119).
  'core.liveShareComment.',
  // A code project's sidebar group writes go to the daemon from Electron main
  // only, after its own window and pairing checks (CAN-9912 B-1).
  'core.sidebar.group.',
  // A Cowork or Bot project's Work Entry reorder, pin and registry list go to
  // the daemon from Electron main only (CAN-9912 L6 W5).
  'core.workEntry.',
  // Bot decision Overrides: main's IPC only, after its Bot modes check.
  'core.chat.botDecision.',
  // Claude Code terminal launch & settlement: main's IPC only (CAN-9905).
  'core.terminal.claude.',
  // The organization project catalog acts under the daemon's Cloud account
  // and serves Electron main's catalog client only (CAN-9912 L6 A1).
  'core.orgProject.',
  // The landing's share read acts under the daemon's Cloud account and serves
  // only main's deep-link:resolve-share handler (CAN-9913 L7).
  'core.share.',
  // Shared artifact source reads serve Electron main's proven peer only (CAN-9907).
  'worker.sharedArtifact.',
];

export function isAdminMethod(method: string): boolean {
  return (
    ADMIN_METHODS.has(method) ||
    ADMIN_PREFIXES.some((prefix) => method.startsWith(prefix))
  );
}

// Narrowing per surface; `null` keeps the full generated interface set.
const SURFACE_NARROWING: Readonly<
  Record<
    RendererRelaySurface,
    Readonly<Record<InterfaceRelayOperationKind, readonly string[]>> | null
  >
> = {
  main: null,
  'app-advisor': {
    // The Bot registry reads name a Bot sender in agent-sent titles (BOTS-10).
    // A Bot's chats and its Workflows panel list that Bot's active monitors
    // and the person's Stop monitoring (BOTS-21, CAN-8332). A Bot's activity
    // Memory section asks which Bots main lists (CAN-8681); main refuses that
    // read to agents and lists no Bot with Bots off in Labs. A shared Bot's
    // copy shows Update available, Review update, Not now and Update
    // (CAN-9529). A held Bot task's chat and rows read Waiting (CAN-10290).
    // The flags core owns or shares are read from core, as in the main
    // window (CAN-4181).
    query: [
      'core.bots.get',
      'core.bots.heldTasks.list',
      'core.bots.list',
      'core.bots.monitors.list',
      'core.bots.sharedUpdates.check',
      'core.bots.sharedUpdates.review',
      'core.featureFlag.snapshot.get',
      'core.memory.scopes.list',
      'core.runtime.health.get',
    ],
    instruction: [
      'core.bots.monitors.stop',
      'core.bots.sharedUpdates.apply',
      'core.bots.sharedUpdates.dismiss',
      'core.client.capabilities.register',
      'core.client.tools.register',
      'core.client.tools.unregister',
    ],
    stream: ['core.featureFlag.events', 'core.runtime.events'],
  },
};

// The generated set also admits trusted main's core.config.document.update
// (CAN-8422, q-3); it does not install a renderer handler or grant. Neither
// RELAY_DEFINITIONS nor WEB_CORE_RELAY_DEFINITIONS exposes document operations.
// Before adding one, review the CAN-8422 inventory and its relay grants:
// doing so could open renderer writes to the whole preferences document.
/** Whether `surface` may call `method` as `kind` in `mode`: generated set, minus admin, narrowed per surface. */
export function relayAllows(
  surface: RendererRelaySurface,
  kind: InterfaceRelayOperationKind,
  method: string,
  mode: InterfaceRelayAccessMode = 'authority',
): boolean {
  if (isAdminMethod(method)) return false;
  if (!INTERFACE_RELAY_ALLOWLIST[mode][kind].includes(method)) return false;
  const narrowed = SURFACE_NARROWING[surface];
  return narrowed === null || narrowed[kind].includes(method);
}
