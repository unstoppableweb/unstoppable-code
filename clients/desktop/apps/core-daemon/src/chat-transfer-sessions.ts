import {
  inferDaemonLegacyExecutionHarness,
  isEmptyStarterTab,
} from './chat-host-ports';
import type { W5WorkEntryHost } from '@canopy/core-runtime/node/work-entries/daemon-host';
import { randomUUID } from 'node:crypto';
import {
  extname,
  join,
  relative,
  isAbsolute,
  resolve,
  sep,
  posix,
  win32,
} from 'node:path';
import { lstat, unlink, writeFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import { CHAT_SCOPE_DELETING_REASON } from '@canopy/core-runtime/node/chat/state/lib/chat-set-model-reducer';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { isInputLedger } from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import {
  portableSessionTab,
  type SessionManifest,
  type SessionRepo,
  type TransferTab,
} from '@canopy/core-runtime/node/chat/session-transfer';
import { withWorktreeDestination } from '@canopy/core-runtime/node/w5/workspace-metadata/worktree-create-module';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import {
  CoreWorktreeCreateUnservedDetailsSchema,
  type CORE_CHAT_TRANSFER_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import type { DaemonDirectoryInputs } from './directory-inputs';
import {
  readFilesystemScope,
  type FilesystemScopeResolver,
} from '@canopy/core-runtime/node';
import type { AgentSharingHostPort } from '@canopy/core-runtime/node/agent/sharing';
import { SessionCapabilities } from './chat-transfer-plugins';
import {
  captureHistory,
  restoreHistory,
  setProviderSession,
} from './chat-transfer-history';
import {
  captureRepos,
  ensureDirectory,
  readBounded,
  confined,
  createdBranches,
  deleteCreatedBranches,
  existingBranch,
  readIndexFileModes,
  reposAtOtherCommits,
  transferWorkspace,
  type TransferWorkspace,
} from './chat-transfer-workspace';
import { transferRefusal, type SessionBundle } from './chat-transfer-archive';
import type { HasLiveTerminals } from './terminals';
import {
  ImportDestination,
  type AppliedPatch,
} from './chat-transfer-destination';
import {
  applyLargePatch,
  largePatchTime,
  type LargePatchTime,
} from './chat-transfer-large-patch';
import {
  leftOutWarning,
  patchBudget,
  patchGroups,
  planForCheckout,
  planPatch,
  type PatchGroup,
  type PatchPlan,
} from './chat-transfer-patch';

type Definitions = typeof CORE_CHAT_TRANSFER_INSTRUCTION_DEFINITIONS;
type ExportParams = ReturnType<
  Definitions['core.chat.transfer.export']['params']['parse']
>;
type ImportParams = ReturnType<
  Definitions['core.chat.transfer.import']['params']['parse']
>;
type Inspection = ReturnType<
  Definitions['core.chat.transfer.import.inspect']['result']['parse']
>;
type Imported = ReturnType<
  Definitions['core.chat.transfer.import']['result']['parse']
>;
type Scope = { projectId: string; worktreeId: string };
const ATTACHMENTS_MAX_BYTES = 32 * 1024 * 1024;
const REPO_NAME_SHOWN = 512;
const SAVED_PATH_SHOWN = 1400;
const ATTACHMENT_SKIPPED = 'Some attachments could not be exported.';
interface Options {
  dataRoot: string;
  version: string;
  resolveScope: FilesystemScopeResolver;
  plugins: AgentSharingHostPort;
  entries: () => W5WorkEntryHost | undefined;
  hasLiveTerminals: HasLiveTerminals;
  environment: Readonly<Record<string, string | undefined>>;
  directory: () => DaemonDirectoryInputs | undefined;
  repository: () => ChatStateV2Repository | undefined;
  admitWrite: <T>(scope: Scope, run: () => Promise<T>) => Promise<T>;
  query: (
    operation: string,
    params: unknown,
    context: CanopyHandlerContext,
  ) => Promise<unknown>;
  instruction: (
    operation: string,
    params: unknown,
    context: CanopyHandlerContext,
  ) => Promise<unknown>;
}

function extension(path: string): string {
  const ext = extname(path);
  return /^\.[a-zA-Z0-9]{1,12}$/.test(ext) ? ext : '';
}

type InputAttachments = NonNullable<SessionManifest['inputAttachments']>;
const hostPath = (path: string): boolean =>
  posix.isAbsolute(path) || win32.isAbsolute(path) || /^file:/i.test(path);

export function withoutHostPaths(
  tab: TransferTab,
  attachments: InputAttachments,
  repos: readonly { name: string; checkout?: string }[],
): { tab: TransferTab; inputAttachments: InputAttachments } {
  const names = new Map<string, string>();
  for (const { sourcePath, file } of attachments) names.set(sourcePath, file);
  const named = (path: string): string => {
    if (!hostPath(path)) return path;
    let name = names.get(path);
    if (!name) {
      name = 'unexported/' + randomUUID() + extension(path);
      names.set(path, name);
    }
    return name;
  };
  const inRepo = (path: string): string | undefined => {
    for (const { name, checkout } of repos) {
      if (!checkout) continue;
      const rel = relative(checkout, path);
      if (rel && !isAbsolute(rel) && !rel.split(sep).includes('..'))
        return [name, ...rel.split(sep)].join('/');
    }
    return undefined;
  };
  const inputAttachments = attachments.map(({ sourcePath, file }) => ({
    sourcePath: named(sourcePath),
    file,
  }));
  if (!isInputLedger(tab.inputDelivery)) {
    const unread: TransferTab = { ...tab };
    delete unread.inputDelivery;
    return { tab: unread, inputAttachments };
  }
  const attached = new Set(
    tab.inputDelivery.rows.flatMap(({ payload }) => [
      ...(payload.attachmentPaths ?? []),
      ...(payload.attachmentPromptContexts ?? []).map((c) => c.attachmentPath),
    ]),
  );
  const reference = <T extends { absolutePath: string; displayPath: string }>(
    ref: T,
  ): T => {
    if (!hostPath(ref.absolutePath) && !hostPath(ref.displayPath)) return ref;
    const local =
      hostPath(ref.absolutePath) && !attached.has(ref.absolutePath)
        ? inRepo(ref.absolutePath)
        : undefined;
    return {
      ...ref,
      absolutePath: local ?? named(ref.absolutePath),
      displayPath: hostPath(ref.displayPath)
        ? (local ?? inRepo(ref.displayPath) ?? win32.basename(ref.displayPath))
        : ref.displayPath,
    };
  };
  return {
    inputAttachments,
    tab: {
      ...tab,
      inputDelivery: {
        ...tab.inputDelivery,
        rows: tab.inputDelivery.rows.map((row) => {
          const { payload } = row;
          return {
            ...row,
            payload: {
              ...payload,
              ...(payload.attachmentPaths && {
                attachmentPaths: payload.attachmentPaths.map(named),
              }),
              ...(payload.attachmentPromptContexts && {
                attachmentPromptContexts: payload.attachmentPromptContexts.map(
                  (c) => ({ ...c, attachmentPath: named(c.attachmentPath) }),
                ),
              }),
              ...(payload.fileReferences && {
                fileReferences: payload.fileReferences.map(reference),
              }),
            },
          };
        }),
      },
    },
  };
}

function summary(
  workspace: TransferWorkspace,
  manifest: SessionManifest,
  transferId: string,
): Inspection {
  const workspaceTypeCompatible =
    (workspace.type === 'cowork') === (manifest.workspaceType === 'cowork');
  const missingRepos = manifest.repos
    .filter(
      (r) =>
        !workspace.repos.some((item) => r.identityKey === item.identityKey),
    )
    .map(({ name }) => ({ name: name.slice(0, 1024) }));
  const match =
    !workspaceTypeCompatible || missingRepos.length
      ? 'mismatch'
      : workspace.repos.length === manifest.repos.length
        ? 'exact'
        : 'superset';
  const warnings: string[] = [];
  if (match === 'superset')
    warnings.push('Only repositories in the session will receive changes.');
  return {
    transferId,
    workspaceTypeCompatible,
    missingRepos,
    match,
    warnings,
    workspaceSummary: {
      workspaceId: workspace.id,
      workspaceName: workspace.name.slice(0, 1024),
      workspaceType: workspace.type,
      repoCount: workspace.repos.length,
      repos: workspace.repos.map(({ name, remoteUrl }) => ({
        name: name.slice(0, 1024),
        remoteUrl: remoteUrl.slice(0, 4096),
      })),
    },
    manifestSummary: {
      title: manifest.tab.title.slice(0, 4096),
      exportedAt: manifest.exportedAt,
      workspaceType: manifest.workspaceType,
      repoCount: manifest.repos.length,
      ...(manifest.tab.providerType && { provider: manifest.tab.providerType }),
      repos: manifest.repos.map(({ name, branchName }) => ({
        name: name.slice(0, 1024),
        branchName: branchName.slice(0, 1024),
      })),
    },
  };
}

function createUnserved(error: unknown): boolean {
  if (
    !(error instanceof CanopyOperationError) ||
    error.payload.kind !== 'capability_unavailable'
  )
    return false;
  return CoreWorktreeCreateUnservedDetailsSchema.safeParse(
    error.payload.details,
  ).success;
}
function unusedDestination({
  tabsFile,
  archivesFile,
  runtimeByChatId,
}: Awaited<ReturnType<ChatStateV2Repository['getState']>>): boolean {
  const [starter, ...others] = tabsFile.tabs;
  if (others.length || archivesFile.archived.length) return false;
  if (!starter) return true;
  const runtime = runtimeByChatId[starter.id];
  const { inputDelivery } = starter;
  return (
    isEmptyStarterTab(starter) &&
    (runtime === undefined ||
      (runtime.status === 'idle' && !runtime.queuedMessageIds.length)) &&
    (inputDelivery === undefined ||
      (isInputLedger(inputDelivery) && !inputDelivery.rows.length)) &&
    !starter.scheduledSendDraft &&
    !starter.pendingSystemInstructions?.length &&
    !starter.pendingRevertAttachmentPath
  );
}
function destinationInUse(
  message = 'Someone used a chat there before the session was imported.',
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: 'core.chat.transfer.failed',
      message,
      details: { reason: 'destination-in-use' },
      retry: { kind: 'never' },
    },
    cause,
  );
}
function keptDestination(
  error: unknown,
  { keptAs }: ImportDestination,
): CanopyOperationError {
  const payload =
    error instanceof CanopyOperationError ? error.payload : undefined;
  const reason =
    payload?.code === undefined || payload.code === 'core.chat.transfer.failed'
      ? payload?.message
      : undefined;
  return destinationInUse(
    `${reason ?? 'The session could not be imported.'} ${keptAs}`,
    error,
  );
}
function isBeingDeleted(error: unknown): boolean {
  return error instanceof CanopyOperationError
    ? error.payload.code === 'core.chat.scope.deleting'
    : error instanceof Error && error.message === CHAT_SCOPE_DELETING_REASON;
}
function deletedDestination(
  error: unknown,
  { type }: TransferWorkspace,
): CanopyOperationError {
  return destinationInUse(
    `The session was not imported, because its new ${type === 'cowork' ? 'Task' : 'worktree'} was archived or deleted. The exported session is unchanged, so you can import it again.`,
    error,
  );
}
function desktopDestinationRequired(
  existing: string | undefined,
  warnings: string[],
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: 'core.chat.transfer.failed',
    message: 'The desktop app must create the worktree for this project.',
    details: {
      reason: 'desktop-destination-required',
      ...(existing && { existingBranch: existing }),
      warnings,
    },
    retry: { kind: 'never' },
  });
}

export class DaemonSessionTransfers {
  constructor(private readonly options: Options) {}
  private capabilities(context: CanopyHandlerContext): SessionCapabilities {
    return new SessionCapabilities(
      this.options.plugins,
      (): Promise<unknown> =>
        this.options.query('core.catalog.mcpServer.index.list', {}, context),
      context.signal,
    );
  }
  private async paths(
    { projectId, worktreeId }: Scope,
    selectedRepoId?: string,
  ): Promise<{ cwd: string; root: string; boundary: string }> {
    const scope = { workspaceId: projectId, worktreeId };
    const catalog = await readFilesystemScope(
      scope,
      await this.options.resolveScope(scope, 'roots'),
    );
    const primary = catalog.roots[0];
    if (!primary) throw transferRefusal('The workspace folder is unavailable.');
    const selected = selectedRepoId
      ? catalog.byId.get(selectedRepoId)
      : undefined;
    const cwd =
      selected?.kind === 'git-repo'
        ? selected.absolutePath
        : primary.absolutePath;
    return {
      cwd,
      root: catalog.attachmentSource.absolutePath,
      boundary:
        primary.kind === 'standalone'
          ? primary.absolutePath
          : this.options.dataRoot,
    };
  }
  private git(): DaemonDirectoryInputs['writes'] {
    const directory = this.options.directory();
    if (!directory)
      throw transferRefusal('The workspace service is unavailable.');
    return directory.writes;
  }
  private repository(): ChatStateV2Repository {
    const repository = this.options.repository();
    if (!repository) throw transferRefusal('The chat service is unavailable.');
    return repository;
  }
  private async idle(
    scope: Scope,
    chatId: string,
    context: CanopyHandlerContext,
  ): Promise<void> {
    const live = await this.options.query(
      'core.chat.sessions.active.list',
      { scope: { workspaceId: scope.projectId, worktreeId: scope.worktreeId } },
      context,
    );
    if (
      !live ||
      typeof live !== 'object' ||
      !('activeChatIds' in live) ||
      !Array.isArray(live.activeChatIds) ||
      live.activeChatIds.includes(chatId)
    )
      throw transferRefusal('Wait for the chat to finish before exporting it.');
  }
  public async capture(
    { projectId, worktreeId, chatId }: ExportParams,
    context: CanopyHandlerContext,
  ): Promise<{ bundle: SessionBundle; warnings: string[] }> {
    if (!isValidId(chatId)) throw transferRefusal('Invalid chat identifier.');
    const scope = { projectId, worktreeId };
    const workspace = await transferWorkspace(
      this.options.dataRoot,
      this.git(),
      projectId,
      worktreeId,
    );
    const repository = this.repository();
    await this.idle(scope, chatId, context);
    await repository.flushScope(scope);
    const state = await repository.getState(
      scope,
      { chatIds: [] },
      { initializeIfMissing: false },
    );
    const source = state.tabsFile.tabs.find((t) => t.id === chatId);
    if (
      !source ||
      source.kind === 'file' ||
      source.interfaceMode === 'claude-code' ||
      source.interfaceMode === 'auto'
    )
      throw transferRefusal('This chat cannot be exported.');
    const messages = await repository.consumeTranscript(
      scope,
      chatId,
      true,
      async (rows): Promise<TransferTab['messages']> => {
        const hydrated: TransferTab['messages'] = [];
        for await (const row of rows) hydrated.push(row);
        return hydrated;
      },
      { inlineDelegationChildren: true },
    );
    const tab = portableSessionTab(
      { ...source, messages },
      {
        projectId: '',
        worktreeId: '',
        chatId,
      },
    );
    const warnings: string[] = [];
    const files = new Map<string, Buffer>();
    const portable = await this.capabilities(context).capture(source);
    if (portable) tab.portablePluginSelections = portable;
    const history = await captureHistory(
      this.options.environment,
      source,
      (await this.paths(scope, source.selectedRepoId)).cwd,
      files,
      warnings,
      inferDaemonLegacyExecutionHarness,
    );
    setProviderSession(tab, source, history, warnings);
    const repos = await captureRepos(workspace, this.git(), files, warnings);
    const stripped = withoutHostPaths(
      tab,
      await this.attachments(scope, tab, files, warnings),
      workspace.repos,
    );
    const { inputAttachments } = stripped;
    const manifest: SessionManifest = {
      ...history,
      version: 1,
      appVersion: this.options.version,
      exportedAt: new Date().toISOString(),
      source: { projectId, worktreeId, chatId, workspaceName: workspace.name },
      workspaceType: workspace.type,
      tab: stripped.tab,
      repos,
      ...(inputAttachments.length && { inputAttachments }),
    };
    await this.idle(scope, chatId, context);
    return { bundle: { manifest, files }, warnings };
  }
  private async attachments(
    scope: Scope,
    tab: TransferTab,
    files: Map<string, Buffer>,
    warnings: string[],
  ): Promise<NonNullable<SessionManifest['inputAttachments']>> {
    const entries: NonNullable<SessionManifest['inputAttachments']> = [];
    if (!isInputLedger(tab.inputDelivery)) return entries;
    const paths = new Set(
      tab.inputDelivery.rows.flatMap(
        (row) => row.payload.attachmentPaths ?? [],
      ),
    );
    if (paths.size === 0) return entries;
    const { root, boundary } = await this.paths(scope);
    let total = 0;
    for (const sourcePath of paths) {
      if (
        !root ||
        !isAbsolute(sourcePath) ||
        !(await confined(boundary, root, true)
          .then(() => confined(root, sourcePath))
          .then(
            () => true,
            () => false,
          ))
      ) {
        if (!warnings.includes(ATTACHMENT_SKIPPED))
          warnings.push(ATTACHMENT_SKIPPED);
        continue;
      }
      const size = await lstat(sourcePath).then(
        (stat) => stat.size,
        () => Infinity,
      );
      if (size > ATTACHMENTS_MAX_BYTES - total) {
        if (!warnings.includes(ATTACHMENT_SKIPPED))
          warnings.push(ATTACHMENT_SKIPPED);
        continue;
      }
      const file = 'input-attachments/' + randomUUID() + extension(sourcePath);
      const data = await readBounded(
        root,
        sourcePath,
        ATTACHMENTS_MAX_BYTES - total,
      );
      total += data.length;
      files.set(file, data);
      entries.push({ sourcePath, file });
    }
    return entries;
  }
  public async inspect(
    bundle: SessionBundle,
    workspaceId: string,
    transferId: string,
    context: CanopyHandlerContext,
  ): Promise<Inspection> {
    return (await this.examine(bundle, workspaceId, transferId, context))
      .result;
  }
  private async examine(
    bundle: SessionBundle,
    workspaceId: string,
    transferId: string,
    context: CanopyHandlerContext,
  ): Promise<{ result: Inspection; plans: Map<SessionRepo, PatchPlan> }> {
    context.signal.throwIfAborted();
    const plans = new Map<SessionRepo, PatchPlan>();
    const budget = patchBudget();
    for (const repo of bundle.manifest.repos) {
      if (!repo.diffFile) continue;
      const patch = bundle.files.get(repo.diffFile)?.toString() ?? '';
      plans.set(repo, planPatch(patch, budget));
      await setImmediate();
      context.signal.throwIfAborted();
    }
    const workspace = await transferWorkspace(
      this.options.dataRoot,
      this.git(),
      workspaceId,
    );
    const result = summary(workspace, bundle.manifest, transferId);
    for (const [{ name }, plan] of plans) {
      const warning = leftOutWarning(name, plan);
      if (warning) result.warnings.push(warning);
    }
    const portable = bundle.manifest.tab.portablePluginSelections;
    if (portable)
      result.capabilityReadiness = (
        await this.capabilities(context).resolve(portable, 'preview')
      ).readiness;
    else if (bundle.manifest.tab.pluginSelections)
      result.warnings.push(
        'This older session does not include portable plugin settings.',
      );
    return { result, plans };
  }
  public async install(
    bundle: SessionBundle,
    params: ImportParams,
    context: CanopyHandlerContext,
    confirm: () => Promise<void>,
  ): Promise<Imported> {
    const { workspaceId, transferId } = params;
    const { manifest } = bundle;
    const { result: inspected, plans } = await this.examine(
      bundle,
      workspaceId,
      transferId,
      context,
    );
    const workspace = await transferWorkspace(
      this.options.dataRoot,
      this.git(),
      workspaceId,
    );
    if (
      inspected.match === 'mismatch' ||
      summary(workspace, manifest, transferId).match === 'mismatch'
    )
      throw transferRefusal('The session does not match this project.');
    const repository = this.repository();
    const chatId = 'chat-import-' + randomUUID();
    const warnings = [...inspected.warnings];
    const tab = portableSessionTab(manifest.tab, {
      projectId: workspaceId,
      worktreeId: '',
      chatId,
    });
    const source = manifest.repos.find((r) => r.repoId === tab.selectedRepoId);
    const selected = workspace.repos.find(
      (r) => r.identityKey === source?.identityKey,
    );
    if (selected) tab.selectedRepoId = selected.repoId;
    else delete tab.selectedRepoId;
    const portable = manifest.tab.portablePluginSelections;
    if (portable) {
      await confirm();
      const resolved = await this.capabilities(context).resolve(
        portable,
        params.installMissing ? 'install' : 'select',
      );
      tab.pluginSelections = resolved.selections;
      if (resolved.readiness.some((r) => r.status === 'missing'))
        warnings.push('Some plugins or servers still need setup.');
    }
    const key = 'session-transfer-' + randomUUID();
    const effect = (name: string, input: object): Promise<unknown> =>
      this.options.instruction(name, input, {
        ...context,
        metadata: { idempotencyKey: key },
      });
    let completed: Imported | undefined;
    const written: string[] = [];
    const discard = async (): Promise<void> => {
      for (const path of written.splice(0)) await unlink(path).catch(() => {});
    };
    const save = async (
      worktreeId: string,
      destination: ImportDestination,
    ): Promise<void> => {
      const scope = { projectId: workspace.id, worktreeId };
      const current = await transferWorkspace(
        this.options.dataRoot,
        this.git(),
        workspace.id,
        worktreeId,
      );
      await destination.start(current);
      if (summary(current, manifest, transferId).match === 'mismatch')
        throw transferRefusal('The destination has changed.');
      if (!(await repository.scopeStorageMissing(scope))) {
        if (
          (await repository.scopeReadOnlyReason(scope)) === 'unreadable' ||
          !unusedDestination(
            await repository.getState(
              scope,
              { chatIds: [] },
              { initializeIfMissing: false },
            ),
          )
        )
          throw destinationInUse();
      }
      const moved = await reposAtOtherCommits(current, manifest, this.git());
      if (moved.length)
        warnings.push(
          (
            "The new worktree is not at the session's commit in: " +
            moved.join(', ')
          ).slice(0, 1900) + '. Committed changes may be missing or different.',
        );
      const changes: {
        repo: SessionRepo;
        cwd: string;
        patches: PatchGroup[];
      }[] = [];
      const incomplete = new Set(
        [...plans]
          .filter(([{ name }, plan]) => leftOutWarning(name, plan))
          .map(([repo]) => repo),
      );
      for (const [repo, planned] of plans) {
        const cwd = current.repos.find(
          (r) => r.identityKey === repo.identityKey,
        )?.checkout;
        if (!cwd)
          throw transferRefusal('The destination repository is unavailable.');
        const plan = await planForCheckout(planned, cwd, (paths) =>
          readIndexFileModes(this.git(), cwd, paths),
        );
        const warning = leftOutWarning(repo.name, plan);
        if (warning) {
          incomplete.add(repo);
          warnings.push(warning);
        }
        changes.push({ repo, cwd, patches: patchGroups(plan) });
      }
      await confirm();
      const applied: AppliedPatch[] = [];
      const largeTime = largePatchTime();
      try {
        for (const { repo, cwd, patches } of changes) {
          const failed = await this.applyPatches(
            repo.name,
            cwd,
            patches,
            applied,
            largeTime,
            context.signal,
          );
          if (failed.length) incomplete.add(repo);
          warnings.push(...failed);
        }
      } finally {
        await destination.applied(applied);
      }
      await this.saveOriginals(scope, bundle, incomplete, warnings, written);
      await this.restoreAttachments(
        scope,
        tab,
        bundle,
        current,
        warnings,
        written,
      );
      await restoreHistory(
        this.options.environment,
        this.options.dataRoot,
        bundle,
        tab,
        async () => (await this.paths(scope, tab.selectedRepoId)).cwd,
        warnings,
        written,
      );
      await confirm();
      const mutations: Parameters<
        ChatStateV2Repository['transact']
      >[1][number][] = [
        { type: 'tab.created', tab },
        { type: 'tab.active_changed', activeTabId: chatId },
      ];
      const options = {
        source: 'renderer-command' as const,
        mutationId: key,
        chatIds: [chatId],
      };
      const { revision } = await this.options.admitWrite(scope, () =>
        repository.transactWith(
          scope,
          (state) => {
            if (!unusedDestination(state)) throw destinationInUse();
            return mutations;
          },
          options,
        ),
      );
      completed = {
        ...scope,
        chatId,
        warnings,
        stagingRetained: incomplete.size > 0,
        revision,
      };
    };
    let kept = false;
    let left: ImportDestination | undefined;
    const commit = async (
      worktreeId: string,
      newBranch = false,
    ): Promise<void> => {
      const scope = { projectId: workspace.id, worktreeId };
      const destination = new ImportDestination(
        this.git(),
        repository,
        scope,
        workspace.type !== 'cowork',
        newBranch,
        this.options.hasLiveTerminals,
      );
      try {
        await save(worktreeId, destination);
      } catch (error) {
        let deleted = isBeingDeleted(error);
        const undone =
          !deleted &&
          (await this.options
            .admitWrite(scope, () => destination.undoUnlessUsed())
            .catch((refusal: unknown) => {
              deleted = isBeingDeleted(refusal);
              return false;
            }));
        if (undone) {
          left = destination;
          throw error;
        }
        kept = true;
        throw deleted
          ? deletedDestination(error, workspace)
          : keptDestination(error, destination);
      }
    };
    if (workspace.type === 'cowork') {
      const entryId = randomUUID();
      await confirm();
      const entries = this.options.entries();
      if (!entries)
        throw transferRefusal('The Work Entry service is unavailable.');
      const created = await entries.createTransferEntry(
        { workspaceId, entryId, title: tab.description?.trim() || tab.title },
        { ...context, metadata: { idempotencyKey: key } },
      );
      if (created.entryId !== entryId || created.reusedExistingEmpty)
        throw transferRefusal('The Work Entry could not be created.');
      try {
        await commit(entryId);
      } catch (error) {
        try {
          const scope = { projectId: workspaceId, worktreeId: entryId };
          await this.options.admitWrite(scope, () =>
            entries.removeIfUnstarted(workspaceId, entryId, created.createdAt, {
              isEmpty: async (): Promise<boolean> => {
                const state = await repository.getState(
                  scope,
                  { chatIds: [] },
                  { initializeIfMissing: false },
                );
                return (
                  state.tabsFile.tabs.length === 0 &&
                  state.archivesFile.archived.length === 0
                );
              },
            }),
          );
        } catch {
        } finally {
          await discard();
        }
        throw error;
      }
    } else if (params.worktreeId !== undefined) {
      try {
        await commit(params.worktreeId);
      } catch (error) {
        await discard();
        throw error;
      }
    } else {
      const branch = await existingBranch(
        workspace,
        manifest,
        this.git(),
        context,
        warnings,
      );
      await confirm();
      let failed: { error: unknown } | undefined;
      let made: Awaited<ReturnType<typeof createdBranches>> = [];
      const install = async (worktreeId: string): Promise<void> => {
        try {
          if (!branch)
            made = await transferWorkspace(
              this.options.dataRoot,
              this.git(),
              workspaceId,
              worktreeId,
            )
              .then((created) => createdBranches(created, this.git()))
              .catch(() => []);
          await commit(worktreeId, !branch);
        } catch (error) {
          failed = { error };
          if (!kept) throw error;
        }
      };
      const undo = async (): Promise<unknown> => {
        await discard();
        if (left && (await left.isPresent()))
          return keptDestination(failed?.error, left);
        if (!kept) await deleteCreatedBranches(made, this.git());
        return failed?.error;
      };
      try {
        await withWorktreeDestination({ workspaceId, key, install }, () =>
          effect('core.worktree.create', {
            workspaceId,
            ...(branch && { existingBranch: branch }),
            _meta: { idempotencyKey: key },
          }),
        );
      } catch (error) {
        if (!failed) {
          if (workspace.type === 'multi-repo' && createUnserved(error))
            throw desktopDestinationRequired(branch, warnings);
          if (
            error instanceof CanopyOperationError &&
            error.payload.code === 'core.worktree.recoveryRequired'
          )
            throw destinationInUse(
              'The new worktree could not be finished. It was kept in this project, where it says what went wrong.',
              error,
            );
          throw error;
        }
        throw await undo();
      }
      if (failed) throw await undo();
    }
    if (!completed)
      throw transferRefusal('The destination could not be created.');
    return completed;
  }

  private async applyPatches(
    repo: string,
    cwd: string,
    patches: readonly PatchGroup[],
    applied: AppliedPatch[],
    largeTime: LargePatchTime,
    signal: AbortSignal,
  ): Promise<string[]> {
    const name = repo.slice(0, REPO_NAME_SHOWN);
    const readUnmerged = async (): Promise<string | undefined> => {
      const read = await this.git().run({ kind: 'unmerged-files' }, cwd);
      return read.exitCode === 0 ? read.stdout : undefined;
    };
    let unmerged = patches.length ? await readUnmerged() : undefined;
    let conflicted = false;
    let refused = 0;
    let stopped = false;
    for (const { patch, large } of patches) {
      if (large) {
        signal.throwIfAborted();
        const outcome = await applyLargePatch(
          this.git(),
          cwd,
          patch,
          largeTime,
        );
        if (outcome === 'applied') {
          applied.push({ cwd, patch });
          continue;
        }
        if (outcome === 'stopped') {
          stopped = true;
          continue;
        }
      } else {
        const { exitCode } = await this.git().run(
          { kind: 'apply-patch', patch, mode: 'three-way' },
          cwd,
        );
        if (exitCode === 0) {
          applied.push({ cwd, patch });
          continue;
        }
      }
      const now = await readUnmerged();
      if (unmerged === undefined || now === undefined || now === unmerged) {
        refused++;
        continue;
      }
      conflicted = true;
      unmerged = now;
    }
    const warnings: string[] = [];
    if (conflicted)
      warnings.push(
        `The uncommitted changes in "${name}" were applied with conflict markers. Resolve the conflicts in the new worktree before continuing.`,
      );
    if (stopped)
      warnings.push(
        `Applying a large file change in "${name}" was stopped before it finished. Check the changed files in the new worktree before continuing.`,
      );
    if (refused)
      warnings.push(
        `${refused === patches.length ? 'The' : 'Some'} uncommitted changes in "${name}" could not be applied.`,
      );
    return warnings;
  }

  private async saveOriginals(
    scope: Scope,
    bundle: SessionBundle,
    repos: ReadonlySet<SessionRepo>,
    warnings: string[],
    written: string[],
  ): Promise<void> {
    for (const { name, diffFile } of repos) {
      const patch = diffFile && bundle.files.get(diffFile);
      if (!patch) continue;
      const shown = name.slice(0, REPO_NAME_SHOWN);
      const saved = await this.saveOriginal(scope, patch, written);
      warnings.push(
        saved
          ? `The original changes for "${shown}" are saved in ${saved}`
          : `The original changes for "${shown}" could not be saved on this computer. They are still in the exported session.`,
      );
    }
  }

  private async saveOriginal(
    scope: Scope,
    patch: Buffer,
    written: string[],
  ): Promise<string | undefined> {
    let path: string | undefined;
    try {
      const { root, boundary } = await this.paths(scope);
      const file = join(root, randomUUID() + '.patch');
      if (file.length > SAVED_PATH_SHOWN) return undefined;
      await ensureDirectory(boundary, root);
      path = file;
      await writeFile(file, patch, { flag: 'wx', mode: 0o600 });
      written.push(file);
      return file;
    } catch {
      if (path) await unlink(path).catch(() => {});
      return undefined;
    }
  }

  private async restoreAttachments(
    scope: Scope,
    tab: TransferTab,
    bundle: SessionBundle,
    workspace: TransferWorkspace,
    warnings: string[],
    written: string[],
  ): Promise<void> {
    if (!isInputLedger(tab.inputDelivery)) return;
    const { root, boundary } = await this.paths(scope);
    if (!root) throw transferRefusal('The attachments folder is unavailable.');
    const paths = new Map<string, string>();
    const referenced = new Set(
      tab.inputDelivery.rows.flatMap(
        (row) => row.payload.attachmentPaths ?? [],
      ),
    );
    for (const { file, sourcePath } of bundle.manifest.inputAttachments ?? []) {
      if (!referenced.has(sourcePath)) continue;
      const bytes = bundle.files.get(file);
      if (!bytes) throw transferRefusal('A session attachment is missing.');
      await ensureDirectory(boundary, root);
      const path = join(root, randomUUID() + extension(file));
      await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
      written.push(path);
      paths.set(sourcePath, path);
    }
    let missing = false;
    const mapped = (source: string): string => {
      const found = paths.get(source);
      if (found) return found;
      missing = true;
      const dest = join(root, randomUUID() + extension(source));
      paths.set(source, dest);
      return dest;
    };
    const remap = (ref: {
      absolutePath: string;
      displayPath: string;
      repoName?: string;
    }): string => {
      if (referenced.has(ref.absolutePath)) return mapped(ref.absolutePath);
      const matching = bundle.manifest.repos.filter(
        (repo) => !ref.repoName || repo.name === ref.repoName,
      );
      const source = matching.length === 1 ? matching[0] : undefined;
      const checkout = workspace.repos.find(
        (r) => r.identityKey === source?.identityKey,
      )?.checkout;
      if (source && checkout) {
        const parts = ref.displayPath.split(/[\\/]/);
        if (parts[0] === source.name) parts.shift();
        const dest = resolve(checkout, ...parts);
        const rel = relative(checkout, dest);
        if (rel && !isAbsolute(rel) && !rel.split(sep).includes('..'))
          return dest;
      }
      return mapped(ref.absolutePath);
    };
    tab.inputDelivery = {
      ...tab.inputDelivery,
      rows: tab.inputDelivery.rows.map((row) => {
        const payload = row.payload;
        return {
          ...row,
          payload: {
            ...payload,
            ...scope,
            chatId: tab.id,
            ...(payload.attachmentPaths && {
              attachmentPaths: payload.attachmentPaths.map(mapped),
            }),
            ...(payload.attachmentPromptContexts && {
              attachmentPromptContexts: payload.attachmentPromptContexts.map(
                (c) => ({ ...c, attachmentPath: mapped(c.attachmentPath) }),
              ),
            }),
            ...(payload.fileReferences && {
              fileReferences: payload.fileReferences.map((ref) => ({
                ...ref,
                absolutePath: remap(ref),
              })),
            }),
          },
        };
      }),
    };
    if (missing)
      warnings.push(
        'Some attachment references need to be restored before resending.',
      );
  }
}
