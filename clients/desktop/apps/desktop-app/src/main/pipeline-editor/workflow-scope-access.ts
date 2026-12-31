import { AsyncLocalStorage } from 'node:async_hooks';
import { realpath } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { workflowAssistantChatsRoot } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import {
  getDataDir,
  getPipelineUpsertIntentsDir,
  getWorkflowAssistantAttachmentsDir,
  getWorkflowAssistantHomesDir,
  getWorkflowChatRegistryFilePath,
  getWorkflowVaultKeysFilePath,
} from '../lib/paths';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import type {
  AgentObservabilityUpdateEvent,
  ChatCommandResult,
  ChatGetStateRequest,
  ChatStateCommandPort,
  ChatStateSnapshot,
  ChatToolOutputResponse,
  ChatTranscriptBlocksPage,
  ChatTranscriptContentResponse,
  ChatTranscriptSearchResult,
  ChatVisualReadResponse,
  PersistedCommandReceipt,
  RemoteControlChatSendReceiptProbe,
} from '@canopy/desktop-shared/types';
import type { TranscriptPage } from '@canopy/agent-transcript/transcript-storage';
import {
  parseWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { isSealedChatScopeId } from '../lib/chat-scope-file-codec';

export class WorkflowChatScopeAccessError extends Error {
  override readonly name = 'WorkflowChatScopeAccessError';
  constructor() {
    super('This workflow assistant chat is not available.');
    classifyError(this, 'external.state_changed');
  }
}

export class WorkflowTurnOwnerChangedError extends Error {
  override readonly name = 'WorkflowTurnOwnerChangedError';
  constructor() {
    super(
      'Another owner was selected while this turn ran, so its tools no longer act.',
    );
    classifyError(this, 'external.state_changed');
  }
}

export interface WorkflowScopeOwnerSources {
  pinnedOwner(scopeId: string): Promise<WorkspaceContext | null>;
  selectedOwner(): Promise<WorkspaceContext | null>;
  workflowTargetKey?(scopeId: string): Promise<string | null>;
}

async function registryPinnedOwner(
  scopeId: string,
): Promise<WorkspaceContext | null> {
  const { getWorkflowChatRegistry } = await import('./workflow-chat-registry');
  const scope = await getWorkflowChatRegistry().getWorkflowChatScope(scopeId);
  return scope?.locator?.kind === 'library' ? null : (scope?.owner ?? null);
}

async function navigationSelectedOwner(): Promise<WorkspaceContext | null> {
  const {
    backgroundExecutionContextEnabled,
    captureBackgroundExecutionContext,
  } = await import('../services/background-execution-context');
  if (!backgroundExecutionContextEnabled()) return { kind: 'personal' };
  const selected = await captureBackgroundExecutionContext();
  return selected === undefined
    ? { kind: 'personal' }
    : parseWorkspaceContext(selected);
}

async function registryWorkflowTargetKey(
  scopeId: string,
): Promise<string | null> {
  const { getWorkflowChatRegistry, workflowChatTargetKey } =
    await import('./workflow-chat-registry');
  const scope = await getWorkflowChatRegistry().getWorkflowChatScope(scopeId);
  return scope?.locator ? workflowChatTargetKey(scope.locator) : null;
}

const appSources: WorkflowScopeOwnerSources = {
  pinnedOwner: registryPinnedOwner,
  selectedOwner: navigationSelectedOwner,
  workflowTargetKey: registryWorkflowTargetKey,
};
let sources: WorkflowScopeOwnerSources = appSources;

export function setWorkflowScopeOwnerSourcesForTesting(
  next: WorkflowScopeOwnerSources | null,
): void {
  sources = next ?? appSources;
  sourcesGeneration += 1;
  pinnedOwnerCache.clear();
  unknownScopes.clear();
  scopeInvalidationGeneration.clear();
  invalidationFloor = invalidationGeneration;
  lastSelectedOwner = null;
}

const pinnedOwnerCache = new Map<string, WorkspaceContext>();
const unknownScopes = new Set<string>();
const MAX_UNKNOWN_SCOPES = 256;
const scopeInvalidationGeneration = new Map<string, number>();
const MAX_INVALIDATED_SCOPE_GENERATIONS = 4096;
let invalidationGeneration = 0;
let invalidationFloor = 0;
let sourcesGeneration = 0;
let lastSelectedOwner: WorkspaceContext | null = null;
let selectedOwnerReader: (() => WorkspaceContext | null) | null = null;
let selectionRevisionReader: (() => number) | null = null;
let selectionLockRunner: (<T>(run: () => Promise<T>) => Promise<T>) | null =
  null;

function currentScopeInvalidationGeneration(scopeId: string): number {
  return Math.max(
    invalidationFloor,
    scopeInvalidationGeneration.get(scopeId) ?? 0,
  );
}

function recordScopeInvalidation(scopeId: string): void {
  invalidationGeneration += 1;
  scopeInvalidationGeneration.delete(scopeId);
  scopeInvalidationGeneration.set(scopeId, invalidationGeneration);
  while (scopeInvalidationGeneration.size > MAX_INVALIDATED_SCOPE_GENERATIONS) {
    const oldest = scopeInvalidationGeneration.entries().next();
    if (oldest.done) break;
    scopeInvalidationGeneration.delete(oldest.value[0]);
    invalidationFloor = Math.max(invalidationFloor, oldest.value[1]);
  }
}

function markUnknownScope(scopeId: string): void {
  pinnedOwnerCache.delete(scopeId);
  unknownScopes.delete(scopeId);
  unknownScopes.add(scopeId);
  while (unknownScopes.size > MAX_UNKNOWN_SCOPES) {
    const oldest = unknownScopes.values().next();
    if (oldest.done) break;
    unknownScopes.delete(oldest.value);
  }
}

export function invalidateWorkflowScopeOwnerCache(
  scopeIds: readonly string[],
): void {
  for (const scopeId of scopeIds) {
    recordScopeInvalidation(scopeId);
    markUnknownScope(scopeId);
  }
}

async function lookupPinnedOwner(
  scopeId: string,
): Promise<WorkspaceContext | null> {
  const startSourcesGeneration = sourcesGeneration;
  const startScopeGeneration = currentScopeInvalidationGeneration(scopeId);
  const owner = await sources.pinnedOwner(scopeId);
  if (sourcesGeneration !== startSourcesGeneration) return null;
  if (currentScopeInvalidationGeneration(scopeId) !== startScopeGeneration) {
    markUnknownScope(scopeId);
    return null;
  }
  if (owner) {
    pinnedOwnerCache.set(scopeId, owner);
    unknownScopes.delete(scopeId);
  } else {
    markUnknownScope(scopeId);
  }
  return owner;
}

async function lookupSelectedOwner(): Promise<WorkspaceContext | null> {
  const selected = await sources.selectedOwner();
  lastSelectedOwner = selected;
  return selected;
}

export function selectedWorkflowOwnerNow(): WorkspaceContext | null {
  return selectedOwnerReader?.() ?? lastSelectedOwner;
}

export function selectedWorkflowSelectionRevisionNow(): number | null {
  return selectionRevisionReader?.() ?? null;
}

export function withWorkflowScopeSelectionLock<T>(
  run: () => Promise<T>,
): Promise<T> {
  return selectionLockRunner ? selectionLockRunner(run) : run();
}

export function setWorkflowScopeSelectedOwnerReader(
  reader: (() => WorkspaceContext | null) | null,
  revisionReader: (() => number) | null = null,
  selectionLock: (<T>(run: () => Promise<T>) => Promise<T>) | null = null,
): void {
  selectedOwnerReader = reader;
  selectionRevisionReader = reader ? revisionReader : null;
  selectionLockRunner = reader ? selectionLock : null;
}

export function isWorkflowScopeVisibleNow(
  projectId: string,
  worktreeId: string | null | undefined,
): boolean {
  if (!isWorkflowChatScope(projectId, worktreeId)) return true;
  const pinned = pinnedOwnerCache.get(worktreeId);
  if (pinned === undefined) {
    if (unknownScopes.has(worktreeId)) return false;
    void lookupPinnedOwner(worktreeId).catch(() => undefined);
    return false;
  }
  const selected = selectedOwnerReader?.() ?? lastSelectedOwner;
  return selected !== null && isSameWorkspaceContext(pinned, selected);
}

export function selectedWorkflowOwnerKeyNow(): string {
  const selected = selectedOwnerReader?.() ?? lastSelectedOwner;
  if (!selected) return 'unknown';
  return selected.kind === 'personal'
    ? 'personal'
    : `org:${selected.organizationId.toLowerCase()}`;
}

export function isWorkflowScopedMessageBlocked(
  _channel: string,
  args: readonly unknown[],
): boolean {
  const scope = workflowScopeOfRequest(args[0]);
  return (
    scope !== null &&
    !isWorkflowScopeVisibleNow(scope.projectId, scope.worktreeId)
  );
}

export async function resolveWorkflowScopeOwners(
  entries: readonly { projectId?: string; worktreeId?: string }[],
): Promise<void> {
  const unknown = new Set<string>();
  for (const entry of entries)
    if (
      entry.projectId !== undefined &&
      isWorkflowChatScope(entry.projectId, entry.worktreeId) &&
      !pinnedOwnerCache.has(entry.worktreeId) &&
      !unknownScopes.has(entry.worktreeId)
    )
      unknown.add(entry.worktreeId);
  await Promise.all(
    Array.from(unknown, (scopeId) =>
      lookupPinnedOwner(scopeId).catch(() => null),
    ),
  );
}

export async function assertRetainedLibraryAuditAccess(
  projectId: string,
  worktreeId: string | undefined,
): Promise<void> {
  if (!isWorkflowChatScope(projectId, worktreeId))
    throw new WorkflowChatScopeAccessError();
  const revision = selectedWorkflowSelectionRevisionNow();
  const before = await lookupSelectedOwner();
  const { getWorkflowChatRegistry } = await import('./workflow-chat-registry');
  let pinned: WorkspaceContext | null;
  try {
    pinned = await getWorkflowChatRegistry().getLibraryAuditOwner(worktreeId);
  } catch {
    throw new WorkflowChatScopeAccessError();
  }
  const selected = await lookupSelectedOwner();
  if (
    !before ||
    !pinned ||
    !selected ||
    !isSameWorkspaceContext(before, selected) ||
    !isSameWorkspaceContext(pinned, selected) ||
    selectedWorkflowSelectionRevisionNow() !== revision
  ) {
    throw new WorkflowChatScopeAccessError();
  }
}

export async function visibleWorkflowEntries<
  Entry extends { projectId?: string; worktreeId?: string },
>(entries: readonly Entry[]): Promise<Entry[]> {
  const scopes = new Set<string>();
  for (const entry of entries)
    if (
      entry.projectId !== undefined &&
      isWorkflowChatScope(entry.projectId, entry.worktreeId)
    )
      scopes.add(entry.worktreeId);
  if (scopes.size > 0) {
    await Promise.all(
      Array.from(scopes, (scopeId) =>
        lookupPinnedOwner(scopeId).catch(() => null),
      ),
    );
    await lookupSelectedOwner().catch(() => null);
  }
  const owner = selectedWorkflowOwnerKeyNow();
  const revision = selectedWorkflowSelectionRevisionNow();
  const retained = new Set<string>();
  for (const scopeId of scopes) {
    if (isWorkflowScopeVisibleNow(PIPELINE_EDITOR_PROJECT_ID, scopeId))
      continue;
    try {
      await assertRetainedLibraryAuditAccess(
        PIPELINE_EDITOR_PROJECT_ID,
        scopeId,
      );
      retained.add(scopeId);
    } catch (error) {
      if (!(error instanceof WorkflowChatScopeAccessError)) throw error;
    }
  }
  if (
    selectedWorkflowOwnerKeyNow() !== owner ||
    selectedWorkflowSelectionRevisionNow() !== revision
  )
    throw new WorkflowChatScopeAccessError();
  return entries.filter(
    (entry) =>
      entry.projectId === undefined ||
      isWorkflowScopeVisibleNow(entry.projectId, entry.worktreeId) ||
      (isWorkflowChatScope(entry.projectId, entry.worktreeId) &&
        retained.has(entry.worktreeId)),
  );
}

export function withoutHiddenWorkflowRows(
  event: AgentObservabilityUpdateEvent,
): AgentObservabilityUpdateEvent | null {
  if (event.type === 'entries') {
    const entries = withoutHiddenWorkflowEntries(event.entries);
    return entries.length > 0 ? { ...event, entries } : null;
  }
  if (event.type === 'snapshot')
    return {
      ...event,
      snapshot: {
        ...event.snapshot,
        recentEntries: withoutHiddenWorkflowEntries(
          event.snapshot.recentEntries,
        ),
      },
    };
  return event;
}

function isInsidePath(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}${sep}`);
}

async function canonicalRoot(path: string): Promise<string> {
  return realpath(path).catch(() => resolve(path));
}

const LEGACY_REPLAY_SIDECAR_FILENAME =
  'pipeline-definition-replay-sidecar-v1.cwfenc';

export async function assertWorkflowDataPathReadable(
  canonicalPath: string,
): Promise<void> {
  const [homes, ...sealed] = await Promise.all(
    [
      getWorkflowAssistantHomesDir(),
      workflowAssistantChatsRoot(getDataDir()),
      getWorkflowAssistantAttachmentsDir(),
      getWorkflowChatRegistryFilePath(),
      getWorkflowVaultKeysFilePath(),
      join(getDataDir(), LEGACY_REPLAY_SIDECAR_FILENAME),
      getPipelineUpsertIntentsDir(),
    ].map(canonicalRoot),
  );
  if (sealed.some((root) => isInsidePath(canonicalPath, root)))
    throw new WorkflowChatScopeAccessError();
  if (!isInsidePath(canonicalPath, homes)) return;
  const scopeId = canonicalPath.slice(homes.length + 1).split(sep)[0] ?? '';
  if (!isWorkflowChatScope(PIPELINE_EDITOR_PROJECT_ID, scopeId))
    throw new WorkflowChatScopeAccessError();
  await assertWorkflowChatScopeAccess(PIPELINE_EDITOR_PROJECT_ID, scopeId);
}

export function withoutHiddenWorkflowEntries<
  Entry extends { projectId?: string; worktreeId?: string },
>(entries: readonly Entry[]): Entry[] {
  return entries.filter((entry) =>
    entry.projectId === undefined
      ? true
      : isWorkflowScopeVisibleNow(entry.projectId, entry.worktreeId),
  );
}

export function isWorkflowChatScope(
  projectId: string,
  worktreeId: string | null | undefined,
): worktreeId is string {
  return (
    projectId === PIPELINE_EDITOR_PROJECT_ID &&
    typeof worktreeId === 'string' &&
    isSealedChatScopeId(worktreeId)
  );
}

export function workflowScopePinnedOwner(
  scopeId: string,
): Promise<WorkspaceContext | null> {
  return lookupPinnedOwner(scopeId);
}

export function isSameWorkspaceContext(
  left: WorkspaceContext,
  right: WorkspaceContext,
): boolean {
  if (left.kind === 'personal' || right.kind === 'personal')
    return left.kind === right.kind;
  return (
    left.organizationId.toLowerCase() === right.organizationId.toLowerCase()
  );
}

export async function assertWorkflowChatScopeAccess(
  projectId: string,
  worktreeId: string | null | undefined,
): Promise<void> {
  if (!isWorkflowChatScope(projectId, worktreeId)) return;
  const startSourcesGeneration = sourcesGeneration;
  const startScopeGeneration = currentScopeInvalidationGeneration(worktreeId);
  const pinned = await lookupPinnedOwner(worktreeId);
  if (!pinned) throw new WorkflowChatScopeAccessError();
  const selected = await lookupSelectedOwner();
  if (
    sourcesGeneration !== startSourcesGeneration ||
    currentScopeInvalidationGeneration(worktreeId) !== startScopeGeneration ||
    !selected ||
    !isSameWorkspaceContext(pinned, selected)
  )
    throw new WorkflowChatScopeAccessError();
}

export function guardWorkflowChatStatePort(
  port: ChatStateCommandPort,
): ChatStateCommandPort {
  if (guardedPorts.has(port)) return port;
  const existing = guardByPort.get(port);
  if (existing) return existing;
  const commandTails = new Map<string, Promise<void>>();
  const checked = async <Result>(
    request: ChatGetStateRequest,
    read: () => Promise<Result>,
  ): Promise<Result> => {
    await assertWorkflowChatScopeAccess(request.projectId, request.worktreeId);
    const result = await read();
    await assertWorkflowChatScopeAccess(request.projectId, request.worktreeId);
    return result;
  };
  const getRemoteControlSendReceipt =
    port.getRemoteControlSendReceipt?.bind(port);
  const getCommandReceipt = port.getCommandReceipt?.bind(port);
  const readTranscriptContent = port.readTranscriptContent?.bind(port);
  const getTranscriptBlocks = port.getTranscriptBlocks?.bind(port);
  const readMessageAttachmentPaths =
    port.readMessageAttachmentPaths?.bind(port);
  const guarded: ChatStateCommandPort = {
    searchTranscript: (request, ...rest): Promise<ChatTranscriptSearchResult> =>
      checked(request, () => port.searchTranscript(request, ...rest)),
    getState: (request): Promise<ChatStateSnapshot> =>
      checked(request, () => port.getState(request)),
    getTranscriptPage: (request): Promise<TranscriptPage> =>
      checked(request, () => port.getTranscriptPage(request)),
    readToolOutput: (request, ...rest): Promise<ChatToolOutputResponse> =>
      checked(request, () => port.readToolOutput(request, ...rest)),
    readVisual: (request, ...rest): Promise<ChatVisualReadResponse> =>
      checked(request, () => port.readVisual(request, ...rest)),
    command: (request, ...rest): Promise<ChatCommandResult> => {
      if (!isWorkflowChatScope(request.projectId, request.worktreeId))
        return port.command(request, ...rest);
      const key = `${request.projectId}\u0000${request.worktreeId}`;
      const previous = commandTails.get(key) ?? Promise.resolve();
      const issued = previous.then(async () => {
        await assertWorkflowChatScopeAccess(
          request.projectId,
          request.worktreeId,
        );
        return { result: port.command(request, ...rest) };
      });
      const tail = issued.then(
        () => undefined,
        () => undefined,
      );
      commandTails.set(key, tail);
      void tail.then(() => {
        if (commandTails.get(key) === tail) commandTails.delete(key);
      });
      return issued.then(({ result }) => result);
    },
    subscribe: (listener): (() => void) => port.subscribe(listener),
  };
  if (getRemoteControlSendReceipt)
    guarded.getRemoteControlSendReceipt = (
      request,
    ): Promise<RemoteControlChatSendReceiptProbe> =>
      checked(request, () => getRemoteControlSendReceipt(request));
  if (getCommandReceipt)
    guarded.getCommandReceipt = (
      request,
    ): Promise<PersistedCommandReceipt | null> =>
      checked(request, () => getCommandReceipt(request));
  if (readTranscriptContent)
    guarded.readTranscriptContent = (
      request,
      ...rest
    ): Promise<ChatTranscriptContentResponse> =>
      checked(request, () => readTranscriptContent(request, ...rest));
  if (getTranscriptBlocks)
    guarded.getTranscriptBlocks = (
      request,
      ...rest
    ): Promise<ChatTranscriptBlocksPage> =>
      checked(request, () => getTranscriptBlocks(request, ...rest));
  if (readMessageAttachmentPaths)
    guarded.readMessageAttachmentPaths = (
      request,
    ): ReturnType<typeof readMessageAttachmentPaths> =>
      checked(request, () => readMessageAttachmentPaths(request));
  guardedPorts.add(guarded);
  guardByPort.set(port, guarded);
  return guarded;
}

const guardedPorts = new WeakSet<ChatStateCommandPort>();
const guardByPort = new WeakMap<ChatStateCommandPort, ChatStateCommandPort>();

export function workflowScopeOfRequest(
  request: unknown,
): { projectId: string; worktreeId: string } | null {
  if (typeof request !== 'object' || request === null) return null;
  const projectId: unknown =
    Reflect.get(request, 'projectId') ?? Reflect.get(request, 'workspaceId');
  const worktreeId: unknown = Reflect.get(request, 'worktreeId');
  return typeof projectId === 'string' &&
    typeof worktreeId === 'string' &&
    isWorkflowChatScope(projectId, worktreeId)
    ? { projectId, worktreeId }
    : null;
}

export interface WorkflowTurnIdentity {
  readonly originScopeId: string;
  readonly originWorkflowTargetKey: string | null;
  readonly originOwner: WorkspaceContext;
  readonly originTurnId: string;
}

export async function resolveWorkflowTurnIdentity(
  scope: { projectId: string; worktreeId: string },
  turnId: string,
): Promise<WorkflowTurnIdentity> {
  if (isWorkflowChatScope(scope.projectId, scope.worktreeId)) {
    const startSourcesGeneration = sourcesGeneration;
    const startScopeGeneration = currentScopeInvalidationGeneration(
      scope.worktreeId,
    );
    const pinned = await lookupPinnedOwner(scope.worktreeId);
    if (!pinned) throw new WorkflowChatScopeAccessError();
    const targetKey = sources.workflowTargetKey
      ? await sources.workflowTargetKey(scope.worktreeId)
      : null;
    if (
      sourcesGeneration !== startSourcesGeneration ||
      currentScopeInvalidationGeneration(scope.worktreeId) !==
        startScopeGeneration
    )
      throw new WorkflowChatScopeAccessError();
    return {
      originScopeId: scope.worktreeId,
      originWorkflowTargetKey: targetKey,
      originOwner: pinned,
      originTurnId: turnId,
    };
  }
  const selected = await lookupSelectedOwner();
  if (!selected) throw new WorkflowTurnOwnerChangedError();
  return {
    originScopeId: scope.worktreeId,
    originWorkflowTargetKey: null,
    originOwner: selected,
    originTurnId: turnId,
  };
}

function isWorkflowScopeTurn(identity: WorkflowTurnIdentity): boolean {
  return isWorkflowChatScope(
    PIPELINE_EDITOR_PROJECT_ID,
    identity.originScopeId,
  );
}

export function isWorkflowBoundTurn(identity: WorkflowTurnIdentity): boolean {
  return (
    isWorkflowScopeTurn(identity) && identity.originWorkflowTargetKey !== null
  );
}

export async function assertWorkflowTurnOwner(
  identity: WorkflowTurnIdentity,
): Promise<void> {
  if (isWorkflowScopeTurn(identity)) {
    await assertWorkflowChatScopeAccess(
      PIPELINE_EDITOR_PROJECT_ID,
      identity.originScopeId,
    );
    return;
  }
  const selected = await lookupSelectedOwner();
  if (!selected || !isSameWorkspaceContext(identity.originOwner, selected))
    throw new WorkflowTurnOwnerChangedError();
}

export async function runWithWorkflowTurnOwner<Result>(
  identity: WorkflowTurnIdentity,
  run: () => Result | Promise<Result>,
): Promise<Result> {
  await assertWorkflowTurnOwner(identity);
  const result = await run();
  await assertWorkflowTurnOwner(identity);
  return result;
}

const requestSelection = new AsyncLocalStorage<{ revision: number | null }>();

export function workflowRequestSelectionRevision(): number | null | undefined {
  return requestSelection.getStore()?.revision;
}

export async function runWithWorkflowScopeAccess<Result>(
  scope: { projectId: string; worktreeId: string },
  run: () => Result | Promise<Result>,
  onEntryDenied?: (error: WorkflowChatScopeAccessError) => Result,
): Promise<Result> {
  if (
    isWorkflowChatScope(scope.projectId, scope.worktreeId) &&
    requestSelection.getStore() === undefined
  )
    return requestSelection.run(
      { revision: selectedWorkflowSelectionRevisionNow() },
      () => runWithWorkflowScopeAccess(scope, run, onEntryDenied),
    );
  try {
    await assertWorkflowChatScopeAccess(scope.projectId, scope.worktreeId);
  } catch (error: unknown) {
    if (onEntryDenied && error instanceof WorkflowChatScopeAccessError)
      return onEntryDenied(error);
    throw error;
  }
  const result = await run();
  await assertWorkflowChatScopeAccess(scope.projectId, scope.worktreeId);
  return result;
}
