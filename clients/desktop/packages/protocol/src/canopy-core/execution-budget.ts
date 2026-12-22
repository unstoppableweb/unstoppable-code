/**
 * How long one call of an operation may legitimately stay open when its
 * caller sets no `deadlineAt` (CAN-9910 drain D1).
 *
 * - `exempt`: a healthy call can stay open for many minutes (a whole agent
 *   turn, a person's decision, a download, a clone, a user's script), so a
 *   default execution ceiling must never apply to it.
 * - `bounded`: a healthy call answers quickly, so a default ceiling of minutes
 *   never fires on it. This is also the answer for every unlisted operation.
 *
 * The table lists the queries and instructions whose names suggest long work,
 * each checked against its handler. Streams are long-lived by kind and are
 * never listed. Nothing enforces these budgets yet: this table only declares
 * them, for the dispatcher's later default ceiling to read.
 */
export type CanopyExecutionBudget = 'exempt' | 'bounded';

export interface CanopyExecutionBudgetEntry {
  readonly budget: CanopyExecutionBudget;
  readonly reason: string;
}

const exempt = (reason: string): CanopyExecutionBudgetEntry =>
  Object.freeze({ budget: 'exempt', reason });
const bounded = (reason: string): CanopyExecutionBudgetEntry =>
  Object.freeze({ budget: 'bounded', reason });

/**
 * A map, not an object, so `__proto__`, `constructor` or another inherited
 * name never finds an entry.
 */
export const CANOPY_EXECUTION_BUDGET: ReadonlyMap<
  string,
  CanopyExecutionBudgetEntry
> = new Map(
  Object.entries({
    'core.agentSharing.import': exempt(
      "Can download the shared Agent's package and install its plugins and MCP servers.",
    ),
    'core.agentSharing.organizationCopy.import': bounded(
      'Resolves plugin selections and saves a local copy; nothing is downloaded.',
    ),
    'core.agentSharing.package.analyze': exempt(
      "Maps the Agent's portable plugins inside the call; it has its own cancel operation.",
    ),
    'core.agentSharing.package.commit': exempt(
      'Uploads the package blobs inside the call.',
    ),
    'core.approval.pending.open': exempt(
      'Stays open until a person answers the approval, it expires, or it is cancelled.',
    ),
    'core.archive.container.restore': exempt(
      'Recreates the worktrees and fetches origin inside the call.',
    ),
    'core.bots.legacyMigration.run': bounded(
      'A few journaled local steps: create the Bot, save instructions, archive the task.',
    ),
    'core.bots.monitors.start': bounded(
      'Creates or reuses one monitor record and returns.',
    ),
    'core.catalog.collection.package.install': exempt(
      "Downloads and verifies the shared Collection's capability package and materializes its skills inside the call.",
    ),
    'core.catalog.collection.sharedUpdate.apply': exempt(
      'Downloads the live shared Collection, installs its package, skills and plugins, and saves the Collection inside the call.',
    ),
    'core.catalog.entry.import': exempt(
      'Analyzes, uploads and installs the entry inside the call.',
    ),
    'core.catalog.entry.publish': exempt(
      'A skill or packaged plugin publish uploads its package inside the call.',
    ),
    'core.catalog.entry.upsert': exempt(
      'In commit mode it uploads the shared package inside the call.',
    ),
    'core.catalog.invocableInventory.refresh': bounded(
      'Rebuilds from local skill and plugin caches only.',
    ),
    'core.catalog.mcpServer.connection.test': bounded(
      'One MCP initialize and tools/list probe under its own timeouts.',
    ),
    'core.catalog.mcpServer.harnessInstall.commit': bounded(
      'Writes the already-staged install record under a file lock.',
    ),
    'core.catalog.mcpServer.harnessInstall.install': bounded(
      'Merges caller-staged harness states into the install record.',
    ),
    'core.catalog.mcpServer.harnessInstall.resync': bounded(
      'Merges fresh harness states into the install record.',
    ),
    'core.catalog.mcpServer.harnessInstall.retry': bounded(
      'Updates one harness entry in the install record.',
    ),
    'core.catalog.plugin.install': exempt(
      'Installs the plugin inside the call, which can clone an external source.',
    ),
    'core.catalog.plugin.installBuiltIn': exempt(
      'Runs the CLI plugin install on the shared install queue inside the call.',
    ),
    'core.catalog.plugin.installExternal': exempt(
      'Clones or fetches the plugin source with git inside the call.',
    ),
    'core.catalog.plugin.installForHarnesses': exempt(
      'Installs companion plugins inside the call, as plugin install does.',
    ),
    'core.catalog.plugin.retryHarnessInstall': exempt(
      'Can fetch the plugin source again inside the call.',
    ),
    'core.catalog.pluginMarketplace.add': exempt(
      'Runs the marketplace CLIs under the install lock, behind any long install.',
    ),
    'core.catalog.pluginMarketplace.refresh': exempt(
      'Updates the marketplace repositories inside the call.',
    ),
    'core.catalog.pluginMarketplace.update': exempt(
      'Runs the marketplace CLIs under the install lock, behind any long install.',
    ),
    'core.catalog.recommendedPlugins.apply': exempt(
      'Installs each selected skill or plugin over the network, one after another.',
    ),
    'core.catalog.skill.install': exempt(
      'Downloads and installs every selected skill before it returns.',
    ),
    'core.catalog.skill.package.install': exempt(
      'Verifies and publishes the skill package and its dependencies before returning.',
    ),
    'core.catalog.source.refresh': bounded(
      'Records a durable operation and returns; the refresh runs in the background.',
    ),
    'core.chat.message.send': bounded(
      'Saves the message and hands off or queues the turn; never waits for it.',
    ),
    'core.chat.scope.import': bounded(
      'Imports already-staged local chat storage within host size limits.',
    ),
    'core.chat.transfer.export': exempt(
      'Bundles the chat with its patches and attachments and uploads it.',
    ),
    'core.chat.transfer.import': exempt(
      'Creates a worktree, applies patches, copies attachments and can install plugins.',
    ),
    'core.chat.turn.launch': bounded(
      'Hands the turn to the worker and returns; the turn ends separately.',
    ),
    'core.chat.turn.resume': bounded(
      'Hands the stopped turn back to the runner and returns.',
    ),
    'core.cost.index.refresh': bounded(
      "Re-derives one scope's cost view from local records.",
    ),
    'core.dictation.model.install': bounded(
      'Starts the model download in the background and returns its status.',
    ),
    'core.featureFlag.context.refresh': bounded(
      'One flag-service identify; failures back off and retry later.',
    ),
    'core.initiatedWork.hookRun.start': exempt(
      "Waits for the whole hook run, including the user's shell commands.",
    ),
    'core.initiatedWork.queue.resume': bounded(
      "Records the owner's answer to a pending step and returns.",
    ),
    'core.integration.cloudAccount.refresh': bounded(
      'One cloud account refresh and a local custody read.',
    ),
    'core.integration.cloudAccount.signIn.start': exempt(
      'Waits for the person to finish browser sign-in.',
    ),
    'core.integration.cloudAccount.signIn.step': bounded(
      'One sign-in request and, for a code, its exchange, each under a deadline.',
    ),
    'core.managedDelegation.message': bounded(
      'Posts or queues the follow-up and returns; never waits for the run.',
    ),
    'core.managedDelegation.spawn': bounded(
      'Starts the delegate and returns its snapshot.',
    ),
    'core.memory.chats.learn': exempt(
      'Runs the memory model extraction inside the call.',
    ),
    'core.memory.consolidation.rebuild': exempt(
      'Snapshots memory and reruns the consolidation model passes.',
    ),
    'core.memory.consolidation.run': exempt(
      'Runs one full consolidation model pass.',
    ),
    'core.memory.sync.refresh': bounded(
      'Rechecks project bindings and asks the sync engine to pull.',
    ),
    'core.notification.spacePolicy.refresh': bounded(
      'One cloud policy read; a failed read keeps the snapshot.',
    ),
    'core.ollama.connection.test': bounded(
      'One version probe with a short timeout.',
    ),
    'core.ollama.environment.refresh': bounded(
      'Detects the installation again and stops the managed server.',
    ),
    'core.ollama.install': exempt(
      'Waits for the whole Ollama download and install.',
    ),
    'core.ollama.model.install': exempt('Waits for the whole model pull.'),
    'core.ollama.models.refresh': bounded(
      'A probe, a capped server start and a model list read.',
    ),
    'core.orgProject.catalog.refresh': bounded(
      'One conditional catalog read; a failure keeps the cached copy.',
    ),
    'core.pipeline.definition.import': bounded(
      'Writes an already-fetched definition locally.',
    ),
    'core.plan.diagram.generate': bounded(
      'Returns started or queued; diagrams arrive later as plan events.',
    ),
    'core.plan.import': bounded(
      'Reads one plan file and creates a plan record.',
    ),
    'core.pullRequest.merge': bounded(
      'A few GitHub requests; merge queues are refused, not waited on.',
    ),
    'core.pullRequest.mergeQueue.get': bounded(
      'One cached GitHub read with its own timeout.',
    ),
    'core.search.index.refresh': bounded(
      "Re-indexes one scope's plans or archives; the rest waits for the next sync.",
    ),
    'core.update.download': bounded(
      'Starts the download and returns while it runs.',
    ),
    'core.voice.model.install': bounded(
      'Starts the model download and returns its status.',
    ),
    'core.workspace.import': exempt(
      'Adding a workspace from a remote clones it inside the call.',
    ),
    'core.workspace.item.import': bounded(
      'Copies a few picked files or small inline payloads into the store.',
    ),
    'core.workspace.referenceRepo.refresh': bounded(
      'Requests a background refresh and returns.',
    ),
    'core.workspace.sourceChanges.apply': exempt(
      'Can create the target worktree, a full checkout, inside the call.',
    ),
    'core.workspaceRecovery.execute': exempt(
      'Can restore a whole data-root backup before it returns.',
    ),
    'core.worktree.create': exempt(
      'Runs git worktree setup, a full checkout, before it answers.',
    ),
    'worker.agent.helper.run': exempt('Waits for the whole helper model call.'),
    'worker.agent.provider.antigravityRuntime.discoverModels': exempt(
      'Spawns a disposable Antigravity ACP session and probes per-model thinking levels within a 60s deadline.',
    ),
    'worker.agent.provider.antigravityRuntime.install': exempt(
      'Waits until the runtime archive is downloaded and verified.',
    ),
    'worker.agent.signIn.run': exempt(
      "Stays open while the person finishes the provider's sign-in.",
    ),
    'worker.agent.subagent.run': exempt(
      'Runs a whole subagent generation before it returns.',
    ),
    'worker.agent.turn.control': bounded(
      'Delivers one control to a running turn and returns the acknowledgment.',
    ),
    'worker.agent.turn.run': exempt(
      'Runs the whole agent turn, including waits for the person.',
    ),
    'worker.agent.turn.steer': bounded(
      'Delivers one steer; an unconfirmed one answers at its delivery deadline.',
    ),
    'worker.codeGraph.build': exempt('Waits for the whole code graph build.'),
    'worker.codeGraph.snapshot.export': exempt(
      'Exports the whole graph database; may queue behind other reads.',
    ),
    'worker.codeGraph.snapshot.import': exempt(
      'Validates and imports a whole graph snapshot; may queue behind other reads.',
    ),
    'worker.git.checkout': exempt(
      'Can fetch a remote-only branch, then runs checkout hooks and LFS smudge.',
    ),
    'worker.git.commit': exempt(
      "Runs the repository's own commit hooks, which can take minutes.",
    ),
    'worker.git.fetch': exempt('Waits for the whole fetch over the network.'),
    'worker.git.merge': exempt(
      'Can check out a temporary worktree and run hooks; its Git commands have no timeout.',
    ),
    'worker.git.pull': exempt(
      'Waits for the fetch over the network, then the merge or rebase.',
    ),
    'worker.git.push': exempt(
      'Waits for the push over the network, and may wait for a credential prompt.',
    ),
    'worker.git.remote.attach': exempt(
      'Adds the remote, then fetches, pulls and pushes over the network.',
    ),
    'worker.git.repository.clone': exempt(
      'Waits for the whole clone and checkout.',
    ),
    'worker.git.worktree.add': exempt(
      'Runs git worktree add, a full checkout, inside the call.',
    ),
    'worker.pipeline.capabilities.import': bounded(
      'Moves one bounded chunk; the last chunk also verifies and writes locally.',
    ),
    'worker.pipeline.data.export': bounded('Reads one bounded chunk.'),
    'worker.pipeline.data.import': bounded('Writes one bounded chunk.'),
    'worker.pipeline.execution.handoff.export': bounded(
      "Reads one chunk of a paused run's handoff.",
    ),
    'worker.pipeline.execution.handoff.import': bounded(
      "Restores one chunk of a run's handoff.",
    ),
    'worker.pipeline.execution.resume': bounded(
      'Applies the resume and returns; jobs continue in the background.',
    ),
    'worker.pipeline.execution.start': bounded(
      'Starts the run and returns its first state.',
    ),
    'worker.pipeline.execution.transcript.export': bounded(
      "Reads one chunk of a finished step's transcript.",
    ),
    'worker.script.execute': exempt(
      "Runs the user's command and returns only when it exits or is stopped.",
    ),
    'worker.terminal.create': bounded(
      'Starts a terminal process and returns; the terminal outlives the call.',
    ),
    'worker.terminal.record.open': bounded(
      "Loads or creates a worktree's terminal record locally.",
    ),
    'worker.terminal.restore': bounded(
      'Resizes a live terminal or restarts an exited shell.',
    ),
  }),
);

/** The execution budget of an operation; unlisted operations are bounded. */
export function canopyOperationExecutionBudget(
  name: string,
): CanopyExecutionBudget {
  return CANOPY_EXECUTION_BUDGET.get(name)?.budget ?? 'bounded';
}
