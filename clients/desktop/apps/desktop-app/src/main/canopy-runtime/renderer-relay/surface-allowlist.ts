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

const ADMIN_METHODS: ReadonlySet<string> = new Set([
  'core.archive.container.setLocked',
  'core.archive.container.purge',
  'core.runtime.initialize',
  'worker.runtime.initialize',
  'core.catalog.providerConnector.list',
  'worker.catalog.materialize',
  'worker.catalog.materialization.get',
  'worker.catalog.materialization.release',
  'core.summary.regenerate',
  'core.worktree.summary.refresh',
  'core.worktree.summary.schedule',
  'core.worktree.summary.cancel',
  'core.workspace.sharedMultiRepo.create',
  'core.workspace.sharedMultiRepo.resumePending',
  'core.orgProject.memberMultiRepo.create',
  'core.plan.diagram.generate',
  'core.workspace.personalUpgrade.status',
  'core.workspace.personalUpgrade.convert',
  'core.workspace.personalUpgrade.hostRequests',
  'core.workspace.personalUpgrade.hostRespond',
  'core.workspace.bound.create',
  'core.integration.cloudAccount.signIn.step',
  'core.chat.attachmentPreview.bytes',
]);
const ADMIN_PREFIXES: readonly string[] = [
  'core.client.lease.',
  'core.workspaceRecords.',
  'core.catalog.mcpServer.harnessInstall.',
  'core.catalog.mcpAccount.',
  'core.catalog.organizationLayer.',
  'core.catalog.connectorScope.',
  'core.catalog.invocableInventory.',
  'core.catalog.skillShareNudge.',
  'core.catalog.skillSuggestion.',
  'core.automation.',
  'core.automation.manage.',
  'core.initiatedWork.watcher.',
  'core.catalog.chatPlugin.',
  'core.model.harnessAssignments.',
  'core.model.catalog.',
  'core.ollama.',
  'core.providerAuth.',
  'core.cursor.connection.',
  'core.slack.interestTerms.',
  'core.opencode.',
  'core.chat.scope.',
  'core.chat.authorizationFacts.',
  'core.chat.copySources.',
  'core.chat.codexThread.',
  'core.chat.handoffSummary.',
  'core.chat.turn.run.audit.',
  'core.plan.file.',
  'core.plan.fileSystemInstruction.',
  'core.panelLayout.',
  'core.config.telemetrySync.',
  'core.scriptActions.',
  'core.agent.deferredTools.',
  'core.agent.secretRequest.',
  'core.agent.managedSecrets.',
  'core.agent.processPids.',
  'core.agent.claudeTerminal.',
  'core.agent.codexReconstructionSeed.',
  'core.agent.codexSpeed.',
  'core.agent.usageLimit.',
  'core.agent.claudeWorkerRuntime.',
  'core.agent.commandSpool.',
  'core.agent.claudeWorker.',
  'core.pullRequest.watchLedger.',
  'core.workspace.externalProjectLedger.',
  'core.workspace.externalProjectDiscovery.',
  'core.workspace.foreignActivity.',
  'worker.catalog.cache.',
  'worker.agent.provider.antigravityRuntime.',
  'worker.agent.providerUsage.',
  'worker.agent.usageLimits.',
  'worker.agent.provider.facts.',
  'core.liveShareHost.',
  'core.liveShareTranscript.',
  'core.liveArtifactHost.',
  'core.liveShareComment.',
  'core.sidebar.group.',
  'core.workEntry.',
  'core.chat.botDecision.',
  'core.chat.tabs.',
  'core.terminal.claude.',
  'core.orgProject.',
  'core.share.',
  'worker.sharedArtifact.',
  'worker.filesystem.pathPreview.',
  'core.workspace.promptFile.',
];

export function isAdminMethod(method: string): boolean {
  return (
    ADMIN_METHODS.has(method) ||
    ADMIN_PREFIXES.some((prefix) => method.startsWith(prefix))
  );
}

const SURFACE_NARROWING: Readonly<
  Record<
    RendererRelaySurface,
    Readonly<Record<InterfaceRelayOperationKind, readonly string[]>> | null
  >
> = {
  main: null,
  'app-advisor': {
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
