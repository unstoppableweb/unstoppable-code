// Workflow assistant scope authorization (workflow assistant history plan,
// phase 01f1). A workflow scope (`wf-<uuid>` or `wf-legacy-<uuid>`) belongs
// to the owner pinned in the sealed registry when it was created. Main serves
// its chats only while that owner is the selected one; every other scope is
// unaffected.

import { realpath } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import {
  getDataDir,
  getPipelineUpsertIntentsDir,
  getWorkflowAssistantAttachmentsDir,
  getWorkflowAssistantChatsDir,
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
  serializeWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { isSealedChatScopeId } from '../lib/chat-scope-file-codec';

/** Refused the same way whether the scope is unknown, retired or another owner's. */
export class WorkflowChatScopeAccessError extends Error {
  override readonly name = 'WorkflowChatScopeAccessError';
  constructor() {
    super('This workflow assistant chat is not available.');
    // The selected owner changed or never matched; refreshing shows the
    // owner's own chats. Not a defect.
    classifyError(this, 'external.state_changed');
  }
}

/** A Pipeline Editor turn's tool acting after another owner was selected. */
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
  /** The scope's pinned owner, or `null` for an unknown or retired scope. */
  pinnedOwner(scopeId: string): Promise<WorkspaceContext | null>;
  /** The selected owner, or `null` when it can't be read. */
  selectedOwner(): Promise<WorkspaceContext | null>;
  /**
   * The workflow a scope belongs to, as `workflowChatTargetKey`; `null` for a
   * legacy archive or an unknown scope. Absent in tests that pin no workflow.
   */
  workflowTargetKey?(scopeId: string): Promise<string | null>;
}

async function registryPinnedOwner(
  scopeId: string,
): Promise<WorkspaceContext | null> {
  // Deferred: the registry pulls in the vault and its OS secure storage.
  const { getWorkflowChatRegistry } = await import('./workflow-chat-registry');
  const scope = await getWorkflowChatRegistry().getWorkflowChatScope(scopeId);
  return scope?.locator?.kind === 'library' ? null : (scope?.owner ?? null);
}

/**
 * The selected navigation context, the owner the workflow list shows. With
 * background execution contexts off every scope is Personal, as for the
 * shared editor chat (`project-owner.ts`).
 */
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

/** Tests pin owners without the OS-secured registry or navigation. */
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

// Phase 01f2: outbound deliveries are decided synchronously. A scope's pinned
// owner never changes once pinned, so every registry answer is kept; the
// selected owner is read through the reader main installs at startup, or the
// last one an access check read.
const pinnedOwnerCache = new Map<string, WorkspaceContext>();
// Scopes the registry does not know, most recent last and bounded, so ids a
// caller makes up cannot grow main's heap; a pinned owner is kept for good.
const unknownScopes = new Set<string>();
const MAX_UNKNOWN_SCOPES = 256;
// Per-scope invalidation generations prevent an in-flight lookup started before
// retirement from re-populating `pinnedOwnerCache` after invalidation.
const scopeInvalidationGeneration = new Map<string, number>();
const MAX_INVALIDATED_SCOPE_GENERATIONS = 4096;
let invalidationGeneration = 0;
let invalidationFloor = 0;
let sourcesGeneration = 0;
let lastSelectedOwner: WorkspaceContext | null = null;
let selectedOwnerReader: (() => WorkspaceContext | null) | null = null;
/** The selection's revision, bumped by every switch, even back to an owner. */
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

/**
 * Evicts retired scopes from the synchronous visibility cache immediately so
 * outbound deliveries hide them without waiting for another async lookup.
 */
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

/**
 * The owner selected now, read synchronously from the committed selection, so
 * a caller can snapshot it as a request starts and check it again as its
 * write commits. `null` before main installs its reader and none was read.
 */
export function selectedWorkflowOwnerNow(): WorkspaceContext | null {
  return selectedOwnerReader?.() ?? lastSelectedOwner;
}

/**
 * The selection's revision now, when main installed a reader for it: a
 * request that snapshots it can tell a switch away and back, which the owner
 * alone can't.
 */
export function selectedWorkflowSelectionRevisionNow(): number | null {
  return selectionRevisionReader?.() ?? null;
}

/**
 * Runs `run` serialized against workspace selection changes when main has
 * installed a selection lock, so a check-and-commit cannot race a switch.
 */
export function withWorkflowScopeSelectionLock<T>(
  run: () => Promise<T>,
): Promise<T> {
  return selectionLockRunner ? selectionLockRunner(run) : run();
}

/** Main installs a synchronous reader of the selected owner at startup. */
export function setWorkflowScopeSelectedOwnerReader(
  reader: (() => WorkspaceContext | null) | null,
  revisionReader: (() => number) | null = null,
  selectionLock: (<T>(run: () => Promise<T>) => Promise<T>) | null = null,
): void {
  selectedOwnerReader = reader;
  selectionRevisionReader = reader ? revisionReader : null;
  selectionLockRunner = reader ? selectionLock : null;
}

/**
 * Whether a workflow scope's data may leave main now: its pinned owner is
 * known and is the selected owner. Every other scope is always visible. A
 * scope whose owner is not known yet is hidden, and its registry entry is
 * read so a later delivery can be decided.
 */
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

/**
 * A key for the owner selected now, so a stream opened under one owner can
 * tell when another is selected: `personal`, `org:<id>` or `unknown`.
 */
export function selectedWorkflowOwnerKeyNow(): string {
  const selected = selectedOwnerReader?.() ?? lastSelectedOwner;
  if (!selected) return 'unknown';
  return selected.kind === 'personal'
    ? 'personal'
    : `org:${selected.organizationId.toLowerCase()}`;
}

/**
 * The outbound message gate main installs (`web-contents-send.ts`): a
 * message whose payload names a workflow scope the selected owner may not
 * see is neither delivered nor mirrored to a paired controller.
 */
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

/**
 * Looks up the pinned owner of each workflow scope the entries name that is
 * not known yet, so a synchronous visibility check can decide it.
 */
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

/** The Library's sealed audit sidecars outlive the retired chat scope. */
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
    // A registry that cannot be read cannot authorize a Library audit row.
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

/**
 * The entries the selected owner may see, after every workflow scope they
 * name has been looked up, so none is hidden only because it was not yet.
 */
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

/**
 * An observability update without the rows of workflow scopes the selected
 * owner may not see; null when no row is left to send.
 */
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

/**
 * The sealed receipts sidecar earlier builds of Electron main wrote beside
 * `pipeline-definition-replays.json` (CAN-8244). The daemon keeps the
 * receipts with no sidecar (CAN-9910) and main writes none, but an older
 * build's file may remain, so it stays unreadable to these previews.
 */
const LEGACY_REPLAY_SIDECAR_FILENAME =
  'pipeline-definition-replay-sidecar-v1.cwfenc';

/**
 * Refuses a host path inside workflow assistant storage: the sealed chats
 * and attachments, the registry and the vault keys. A scope's provider home
 * is readable only while the scope's pinned owner is selected. Previews,
 * Remote Control `file.read` and directory listings check every path they
 * open here (phase 01f2). `canonicalPath` is already resolved.
 */
export async function assertWorkflowDataPathReadable(
  canonicalPath: string,
): Promise<void> {
  const [homes, ...sealed] = await Promise.all(
    [
      getWorkflowAssistantHomesDir(),
      getWorkflowAssistantChatsDir(),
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

/** The entries whose workflow scope, if any, the selected owner may see now. */
export function withoutHiddenWorkflowEntries<
  Entry extends { projectId?: string; worktreeId?: string },
>(entries: readonly Entry[]): Entry[] {
  return entries.filter((entry) =>
    entry.projectId === undefined
      ? true
      : isWorkflowScopeVisibleNow(entry.projectId, entry.worktreeId),
  );
}

/** A workflow assistant scope: the editor project with a sealed scope id. */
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

/** A workflow scope's pinned owner from the registry; `null` when unknown or retired. */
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

/**
 * Refuses a workflow scope whose pinned owner is not the selected owner, or
 * that has no pinned owner. A no-op for every other scope. Callers re-check
 * after each `await` that could let the selected owner change.
 */
export async function assertWorkflowChatScopeAccess(
  projectId: string,
  worktreeId: string | null | undefined,
): Promise<void> {
  if (!isWorkflowChatScope(projectId, worktreeId)) return;
  const startSourcesGeneration = sourcesGeneration;
  const startScopeGeneration = currentScopeInvalidationGeneration(worktreeId);
  // The selection is read last, after the registry's file read, so it is
  // the one in effect when the caller acts.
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

/**
 * The chat state port every chat IPC handler, `core.chat.*` adapter and
 * agent-to-chat orchestration reads and writes through, guarded per request.
 * A read is checked before it runs and again before its result is returned,
 * so an owner switch during the read returns nothing; a command is checked
 * before it runs. Subscriptions pass through; their outbound filtering is
 * phase 01f2.
 */
export function guardWorkflowChatStatePort(
  port: ChatStateCommandPort,
): ChatStateCommandPort {
  // Guarding is idempotent and memoized per port, so every caller of one
  // port shares one guard object and one command order.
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
  // Arguments are forwarded exactly as received.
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
      // Commands of one workflow scope reach the port in the order they
      // were admitted, whichever owner check finishes first.
      const key = `${request.projectId}\u0000${request.worktreeId}`;
      const previous = commandTails.get(key) ?? Promise.resolve();
      const issued = previous.then(async () => {
        await assertWorkflowChatScopeAccess(
          request.projectId,
          request.worktreeId,
        );
        // Boxed, so the next command waits for this one's call, not its result.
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
    // Forwarded at call time; outbound event filtering is phase 01f2.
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

/** The workflow scope a renderer request names at its top level, if any. */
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

/**
 * The workflow and owner a Pipeline Editor turn started on (phase 01f3). Its
 * tools act only while that owner is selected, and a workflow scope's turn
 * only on its own workflow.
 */
export interface WorkflowTurnIdentity {
  readonly originScopeId: string;
  /**
   * The workflow a `wf-*` scope belongs to (`workflowChatTargetKey`); `null`
   * for the shared editor chat and a legacy archive, which have none.
   */
  readonly originWorkflowTargetKey: string | null;
  readonly originOwner: WorkspaceContext;
  readonly originTurnId: string;
}

/**
 * A turn's identity when it is dispatched: a workflow scope's pinned owner
 * and workflow, or, for the shared editor chat, the owner selected now.
 */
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

/** Whether a turn belongs to a workflow assistant scope. */
export function isWorkflowScopeTurn(identity: WorkflowTurnIdentity): boolean {
  return isWorkflowChatScope(
    PIPELINE_EDITOR_PROJECT_ID,
    identity.originScopeId,
  );
}

/**
 * Whether a turn's scope belongs to one workflow, so its tools act only on
 * that workflow's editor and cannot open or create another. An owner's
 * Library drawer scope names none (phase 01g2): like the shared editor chat,
 * its turns open and create workflows, still only for its pinned owner.
 */
export function isWorkflowBoundTurn(identity: WorkflowTurnIdentity): boolean {
  return (
    isWorkflowScopeTurn(identity) && identity.originWorkflowTargetKey !== null
  );
}

/**
 * Refuses once the turn's owner is no longer the selected one: a workflow
 * scope's turn through its scope's access check, the shared editor chat's
 * turn against the owner it started for.
 */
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

/**
 * Whether a turn's owner is the one selected now, read synchronously so a
 * write can check it in the tick it commits: a workflow scope's turn through
 * its scope's visibility, the shared editor chat's against the owner it
 * started for.
 */
export function isWorkflowTurnOwnerSelectedNow(
  identity: WorkflowTurnIdentity,
): boolean {
  if (isWorkflowScopeTurn(identity))
    return isWorkflowScopeVisibleNow(
      PIPELINE_EDITOR_PROJECT_ID,
      identity.originScopeId,
    );
  return (
    selectedWorkflowOwnerKeyNow() ===
    serializeWorkspaceContext(identity.originOwner)
  );
}

/**
 * Runs a turn's tool only for the turn's owner: checked before it acts and
 * again before its result is returned.
 */
export async function runWithWorkflowTurnOwner<Result>(
  identity: WorkflowTurnIdentity,
  run: () => Result | Promise<Result>,
): Promise<Result> {
  await assertWorkflowTurnOwner(identity);
  const result = await run();
  await assertWorkflowTurnOwner(identity);
  return result;
}

/**
 * Runs a renderer request that names a workflow scope only for the scope's
 * pinned owner: checked before it runs and again before its result is
 * returned. Every IPC handler goes through this (`ipc/register.ts`).
 */
export async function runWithWorkflowScopeAccess<Result>(
  scope: { projectId: string; worktreeId: string },
  run: () => Result | Promise<Result>,
  onEntryDenied?: (error: WorkflowChatScopeAccessError) => Result,
): Promise<Result> {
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
