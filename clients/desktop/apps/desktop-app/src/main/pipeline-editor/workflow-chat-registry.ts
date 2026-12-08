import { isReadableLegacyWorkflowArchiveScopeId } from '@canopy/protocol/chat-targets';
// Sealed registry of workflow assistant chat scopes (workflow assistant
// history plan, phase 01a and phase 01h1). Each workflow, or unsaved draft,
// maps to an opaque `wf-<uuid>` scope whose owner is pinned when the scope is
// created. Draft staging, receipt-derived promotion (with immutable
// `promotedRevision`), post-promotion receipts, and `interruptedUpsertConflict`
// reconciliation state live only inside this sealed file, never in a path.

import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { WorkflowChatLocator } from '@canopy/desktop-shared/types';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import {
  parseWorkspaceContext,
  serializeWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import { writeFileAtomically } from '../lib/atomic-file';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getWorkflowChatRegistryFilePath } from '../lib/paths';
import { isErrnoException, isRecord } from '../lib/type-guards';
import {
  getWorkflowSealedStorage,
  type WorkflowSealedStorage,
} from './workflow-sealed-storage';
import { invalidateWorkflowScopeOwnerCache } from './workflow-scope-access';

export interface WorkflowChatScope {
  readonly scopeId: string;
  readonly owner: WorkspaceContext;
  /** `null` for an owner's legacy archive, which belongs to no one workflow. */
  readonly locator: WorkflowChatLocator | null;
}

export class WorkflowChatScopeOwnerError extends Error {
  constructor() {
    super('Workflow chat scope belongs to another owner');
    this.name = 'WorkflowChatScopeOwnerError';
    classifyError(this, 'external.state_changed');
  }
}

export class WorkflowDraftPromotionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkflowDraftPromotionError';
    classifyError(this, 'input.not_accepted');
  }
}

export interface DraftInterruptedUpsertConflict {
  readonly requestFingerprint: string;
  readonly baseRevision: number;
  readonly observedRevision: number;
}

export class WorkflowDraftInterruptedConflictError extends Error {
  readonly draftKey: string;
  readonly promotedDefinitionId: string;
  readonly promotedRevision: number;
  readonly conflict: DraftInterruptedUpsertConflict;

  constructor(details: {
    readonly draftKey: string;
    readonly promotedDefinitionId: string;
    readonly promotedRevision: number;
    readonly conflict: DraftInterruptedUpsertConflict;
  }) {
    super(
      'This workflow changed after an interrupted save. Reload and reconcile before saving again.',
    );
    this.name = 'WorkflowDraftInterruptedConflictError';
    this.draftKey = details.draftKey;
    this.promotedDefinitionId = details.promotedDefinitionId;
    this.promotedRevision = details.promotedRevision;
    this.conflict = { ...details.conflict };
    classifyError(this, 'external.state_changed');
  }
}

export class WorkflowDraftReconciliationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkflowDraftReconciliationError';
    classifyError(this, 'input.not_accepted');
  }
}

export interface StagedDraftWorkflowCreate {
  readonly createIdempotencyKey: string;
  readonly callerKey: string;
  readonly kind: 'upsert' | 'import';
  readonly stagedPayload: Readonly<Record<string, unknown>>;
  readonly requestFingerprint: string;
  readonly expectedRemoteVersion?: string | null;
}

export interface DraftPostPromotionReceipt {
  readonly definitionId: string;
  readonly revision: number;
  readonly checksum: string;
  readonly enabled: boolean;
  readonly requestFingerprint: string;
  readonly callerKey?: string;
}

export interface PromotedDraftWorkflowRecord {
  readonly draftKey: string;
  readonly scopeId: string;
  readonly owner: WorkspaceContext;
  readonly promotedDefinitionId: string;
  /** Strictly immutable once promotion commits. */
  readonly promotedRevision: number;
  readonly promotedChecksum: string;
  readonly promotedEnabled: boolean;
  readonly stagedCreate: StagedDraftWorkflowCreate;
  /** Keyed by `requestFingerprint`. */
  readonly postPromotionReceipts: Readonly<
    Record<string, DraftPostPromotionReceipt>
  >;
  readonly interruptedUpsertConflict?: DraftInterruptedUpsertConflict;
}

export type DraftWorkflowState =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'staged';
      readonly draftKey: string;
      readonly scopeId: string;
      readonly owner: WorkspaceContext;
      readonly stagedCreate: StagedDraftWorkflowCreate;
    }
  | ({ readonly kind: 'promoted' } & PromotedDraftWorkflowRecord);

type DraftReconciliationCandidates =
  | {
      readonly kind: 'conflict';
      readonly draftKey: string;
      readonly conflict: DraftInterruptedUpsertConflict;
    }
  | {
      readonly kind: 'staged';
      readonly drafts: readonly Extract<
        DraftWorkflowState,
        { kind: 'staged' }
      >[];
    };

export interface PromoteDraftWorkflowChatScopeInput {
  readonly draftKey: string;
  readonly owner: WorkspaceContext;
  readonly receipt: {
    readonly definitionId: string;
    readonly revision: number;
    readonly checksum: string;
    readonly enabled: boolean;
    readonly kind: 'upsert' | 'import';
  };
  /** Used when promotion runs directly from a recovered receipt without prior staging. */
  readonly stagedCreate?: StagedDraftWorkflowCreate;
  /** Reconciliation must still be adopting the staged save it verified. */
  readonly expectedStagedScopeId?: string;
  readonly beforeCommit?: () => void | Promise<void>;
}

export interface AcknowledgeWorkflowDraftReconciliationInput {
  readonly draftKey: string;
  readonly owner: WorkspaceContext;
  readonly definitionId: string;
  readonly reconciledRevision: number;
  /**
   * Main's live read of the stored definition's current revision (`null` when
   * missing or unreadable). Runs inside the registry's serialized mutation
   * queue so no newer conflict can race with clearing.
   */
  readonly readStoredRevision: (
    definitionId: string,
  ) => Promise<number | null> | number | null;
  /**
   * Optional commit-point guard checked right before the atomic registry
   * install (and before each rename retry). A throw aborts the commit and
   * leaves the on-disk conflict latch intact.
   */
  readonly beforeCommit?: () => void | Promise<void>;
}

export interface AcknowledgeWorkflowDraftReconciliationResult {
  readonly cleared: boolean;
  readonly record: PromotedDraftWorkflowRecord;
}

export interface WorkflowChatScopeResolveOptions {
  readonly admit?: () => void;
  readonly replaceOtherOwner?: boolean;
}

/** A resolved scope, and whether this call minted it. */
export interface ResolvedWorkflowChatScope extends WorkflowChatScope {
  readonly created: boolean;
}

export interface WorkflowChatRegistry {
  /**
   * The locator's active scope for `owner`, minting one when there is none.
   * `admit` runs only when a scope is about to be minted, before anything is
   * written: a throw leaves the registry unchanged. With `replaceOtherOwner`
   * an active scope pinned to another owner is retired and replaced in the
   * same write; otherwise it is refused.
   */
  resolveOrCreateWorkflowChatScope(
    locator: WorkflowChatLocator,
    owner: WorkspaceContext,
    options?: WorkflowChatScopeResolveOptions,
  ): Promise<ResolvedWorkflowChatScope>;
  resolveOrCreateLegacyWorkflowArchiveScope(
    owner: WorkspaceContext,
  ): Promise<WorkflowChatScope>;
  getLibraryAuditOwner(scopeId: string): Promise<WorkspaceContext | null>;
  listActiveWorkflowScopes(
    owner: WorkspaceContext,
  ): Promise<WorkflowChatScope[]>;
  getActiveLibraryScope(
    owner: WorkspaceContext,
  ): Promise<WorkflowChatScope | null>;
  getLegacyWorkflowArchiveScope(
    owner: WorkspaceContext,
  ): Promise<WorkflowChatScope | null>;
  /** `null` for an unknown or retired scope. */
  getWorkflowChatScope(scopeId: string): Promise<WorkflowChatScope | null>;
  retireWorkflowChatScope(scopeId: string): Promise<void>;
  /** Retires every scope of a definition, whichever owner each is pinned to. */
  retireWorkflowChatScopesForLocator(
    locator: WorkflowChatLocator,
  ): Promise<void>;
  /** Retires every active project workflow scope bound to `(projectId, worktreeId)`. */
  retireWorkflowChatScopesForWorktree(
    projectId: string,
    worktreeId: string,
  ): Promise<void>;
  /** Returns the active scope bound to `draft:<draftKey>` for `owner`, or `null`. */
  getActiveDraftScope(
    draftKey: string,
    owner: WorkspaceContext,
  ): Promise<WorkflowChatScope | null>;
  /** Reads the staged create or promoted draft record for `draftKey`, owner-checked. */
  getDraftWorkflowState(
    draftKey: string,
    owner: WorkspaceContext,
  ): Promise<DraftWorkflowState>;
  getDraftReconciliationCandidates(
    definitionId: string,
    owner: WorkspaceContext,
  ): Promise<DraftReconciliationCandidates>;
  /** Stages a draft's first save/import before sending it to the definition writer. */
  stageDraftWorkflowCreate(
    draftKey: string,
    owner: WorkspaceContext,
    stagedCreate: StagedDraftWorkflowCreate,
    options?: { readonly replaceExisting?: boolean },
  ): Promise<{
    readonly scopeId: string;
    readonly stagedCreate: StagedDraftWorkflowCreate;
  }>;
  /**
   * Promotes an active `draft:<draftKey>` scope to `user:<definitionId>` from
   * a committed receipt, keeping the same `scopeId` and immutable
   * `promotedRevision`.
   */
  promoteDraftWorkflowChatScope(
    input: PromoteDraftWorkflowChatScopeInput,
  ): Promise<PromotedDraftWorkflowRecord>;
  /** Records a post-promotion update receipt without changing `promotedRevision`. */
  recordDraftPostPromotionReceipt(
    draftKey: string,
    owner: WorkspaceContext,
    receipt: DraftPostPromotionReceipt,
  ): Promise<PromotedDraftWorkflowRecord>;
  /** Called under the promoted definition's write guard. Leaves `promotedRevision` intact. */
  recordDraftInterruptedUpsertConflict(
    draftKey: string,
    owner: WorkspaceContext,
    conflict: DraftInterruptedUpsertConflict,
  ): Promise<PromotedDraftWorkflowRecord>;
  /** Unconditionally refuses saves while `interruptedUpsertConflict` is latched. */
  assertDraftSaveNotBlockedByConflict(
    draftKey: string,
    owner: WorkspaceContext,
  ): Promise<void>;
  /**
   * Verifies `owner`, `promotedDefinitionId`, and live `storedRevision ===
   * reconciledRevision >= conflict.observedRevision`, then clears
   * `interruptedUpsertConflict` while keeping `promotedRevision` immutable.
   */
  acknowledgeWorkflowDraftReconciliation(
    input: AcknowledgeWorkflowDraftReconciliationInput,
  ): Promise<AcknowledgeWorkflowDraftReconciliationResult>;
}

interface RegistryEntry {
  scopeId: string;
  /** `serializeWorkspaceContext` form. */
  owner: string;
  locator: WorkflowChatLocator | null;
  state: 'active' | 'retired';
}

interface StoredStagedDraftCreate {
  draftKey: string;
  scopeId: string;
  owner: string;
  stagedCreate: StagedDraftWorkflowCreate;
}

interface StoredPromotedDraft {
  draftKey: string;
  scopeId: string;
  owner: string;
  promotedDefinitionId: string;
  promotedRevision: number;
  promotedChecksum: string;
  promotedEnabled: boolean;
  stagedCreate: StagedDraftWorkflowCreate;
  postPromotionReceipts: Record<string, DraftPostPromotionReceipt>;
  interruptedUpsertConflict?: DraftInterruptedUpsertConflict;
}

interface RegistryFile {
  version: 1;
  scopes: Record<string, RegistryEntry>;
  /** Active scope for each owner-qualified locator key. */
  scopeIdByLocatorKey: Record<string, string>;
  /** Active legacy archive scope for each serialized owner. */
  legacyArchiveScopeIdByOwner: Record<string, string>;
  /** Staged first creates/imports for unpromoted drafts, keyed by `draftKey`. */
  stagedDraftCreates: Record<string, StoredStagedDraftCreate>;
  /** Promoted draft aliases, keyed by `draftKey`. */
  promotedDrafts: Record<string, StoredPromotedDraft>;
}

const REGISTRY_AAD = { purpose: 'workflow-chat-registry' } as const;

function emptyRegistry(): RegistryFile {
  return {
    version: 1,
    scopes: {},
    scopeIdByLocatorKey: {},
    legacyArchiveScopeIdByOwner: {},
    stagedDraftCreates: {},
    promotedDrafts: {},
  };
}

function isString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isLocator(value: unknown): value is WorkflowChatLocator {
  if (!isRecord(value)) return false;
  switch (value.kind) {
    case 'user':
    case 'bundled':
    case 'curated':
      return isString(value.pipelineId);
    case 'shared':
      return isString(value.remoteId);
    case 'draft':
      return isString(value.draftKey);
    case 'library':
      return true;
    case 'project':
      return (
        isString(value.projectId) &&
        isString(value.worktreeId) &&
        isString(value.relativePath)
      );
    default:
      return false;
  }
}

function isEntry(value: unknown): value is RegistryEntry {
  return (
    isRecord(value) &&
    isString(value.scopeId) &&
    isString(value.owner) &&
    parseWorkspaceContext(value.owner) !== null &&
    (value.locator === null || isLocator(value.locator)) &&
    (value.state === 'active' || value.state === 'retired')
  );
}

function isStagedCreate(value: unknown): value is StagedDraftWorkflowCreate {
  return (
    isRecord(value) &&
    isString(value.createIdempotencyKey) &&
    isString(value.callerKey) &&
    (value.kind === 'upsert' || value.kind === 'import') &&
    isRecord(value.stagedPayload) &&
    isString(value.requestFingerprint) &&
    (value.expectedRemoteVersion === undefined ||
      value.expectedRemoteVersion === null ||
      typeof value.expectedRemoteVersion === 'string')
  );
}

function isPostPromotionReceipt(
  value: unknown,
): value is DraftPostPromotionReceipt {
  return (
    isRecord(value) &&
    isString(value.definitionId) &&
    isNonNegativeInt(value.revision) &&
    isString(value.checksum) &&
    typeof value.enabled === 'boolean' &&
    isString(value.requestFingerprint) &&
    (value.callerKey === undefined || isString(value.callerKey))
  );
}

function isInterruptedConflict(
  value: unknown,
): value is DraftInterruptedUpsertConflict {
  return (
    isRecord(value) &&
    isString(value.requestFingerprint) &&
    isNonNegativeInt(value.baseRevision) &&
    isNonNegativeInt(value.observedRevision)
  );
}

function isStringMap(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every(isString);
}

function parseScopes(value: unknown): Record<string, RegistryEntry> | null {
  if (!isRecord(value)) return null;
  const scopes: Record<string, RegistryEntry> = {};
  for (const [scopeId, entry] of Object.entries(value)) {
    if (!isEntry(entry) || entry.scopeId !== scopeId) return null;
    setOwn(scopes, scopeId, entry);
  }
  return scopes;
}

function draftStateKey(draftKey: string, owner: string): string {
  return locatorKey({ kind: 'draft', draftKey }, owner);
}

function parseStagedDraftCreates(
  value: unknown,
  scopes: Record<string, RegistryEntry>,
): Record<string, StoredStagedDraftCreate> | null {
  if (value === undefined) return {};
  if (!isRecord(value)) return null;
  const result: Record<string, StoredStagedDraftCreate> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (
      !isRecord(raw) ||
      !isString(raw.draftKey) ||
      !isString(raw.scopeId) ||
      !isString(raw.owner) ||
      parseWorkspaceContext(raw.owner) === null ||
      key !== draftStateKey(raw.draftKey, raw.owner) ||
      !isStagedCreate(raw.stagedCreate)
    ) {
      return null;
    }
    const scope = ownRecordValue(scopes, raw.scopeId);
    if (!scope || scope.owner !== raw.owner) return null;
    setOwn(result, key, {
      draftKey: raw.draftKey,
      scopeId: raw.scopeId,
      owner: raw.owner,
      stagedCreate: cloneStagedCreate(raw.stagedCreate),
    });
  }
  return result;
}

function parsePostPromotionReceipts(
  value: unknown,
): Record<string, DraftPostPromotionReceipt> | null {
  if (!isRecord(value)) return null;
  const result: Record<string, DraftPostPromotionReceipt> = {};
  for (const [fingerprint, raw] of Object.entries(value)) {
    if (
      !isPostPromotionReceipt(raw) ||
      raw.requestFingerprint !== fingerprint
    ) {
      return null;
    }
    setOwn(result, fingerprint, clonePostPromotionReceipt(raw));
  }
  return result;
}

function parsePromotedDrafts(
  value: unknown,
  scopes: Record<string, RegistryEntry>,
): Record<string, StoredPromotedDraft> | null {
  if (value === undefined) return {};
  if (!isRecord(value)) return null;
  const result: Record<string, StoredPromotedDraft> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (
      !isRecord(raw) ||
      !isString(raw.draftKey) ||
      !isString(raw.scopeId) ||
      !isString(raw.owner) ||
      parseWorkspaceContext(raw.owner) === null ||
      key !== draftStateKey(raw.draftKey, raw.owner) ||
      !isString(raw.promotedDefinitionId) ||
      !isNonNegativeInt(raw.promotedRevision) ||
      !isString(raw.promotedChecksum) ||
      typeof raw.promotedEnabled !== 'boolean' ||
      !isStagedCreate(raw.stagedCreate)
    ) {
      return null;
    }
    const scope = ownRecordValue(scopes, raw.scopeId);
    if (!scope || scope.owner !== raw.owner) return null;
    const receipts = parsePostPromotionReceipts(raw.postPromotionReceipts);
    if (!receipts) return null;
    if (
      raw.interruptedUpsertConflict !== undefined &&
      !isInterruptedConflict(raw.interruptedUpsertConflict)
    ) {
      return null;
    }
    setOwn(result, key, {
      draftKey: raw.draftKey,
      scopeId: raw.scopeId,
      owner: raw.owner,
      promotedDefinitionId: raw.promotedDefinitionId,
      promotedRevision: raw.promotedRevision,
      promotedChecksum: raw.promotedChecksum,
      promotedEnabled: raw.promotedEnabled,
      stagedCreate: cloneStagedCreate(raw.stagedCreate),
      postPromotionReceipts: receipts,
      ...(raw.interruptedUpsertConflict
        ? { interruptedUpsertConflict: { ...raw.interruptedUpsertConflict } }
        : {}),
    });
  }
  return result;
}

function parseRegistry(text: string): RegistryFile {
  const parsed: unknown = JSON.parse(text);
  const scopes = isRecord(parsed) ? parseScopes(parsed.scopes) : null;
  const stagedDraftCreates =
    isRecord(parsed) && scopes
      ? parseStagedDraftCreates(parsed.stagedDraftCreates, scopes)
      : null;
  const promotedDrafts =
    isRecord(parsed) && scopes
      ? parsePromotedDrafts(parsed.promotedDrafts, scopes)
      : null;
  if (
    !isRecord(parsed) ||
    parsed.version !== 1 ||
    !scopes ||
    !stagedDraftCreates ||
    !promotedDrafts ||
    !isStringMap(parsed.scopeIdByLocatorKey) ||
    !isStringMap(parsed.legacyArchiveScopeIdByOwner)
  ) {
    throw new Error('Workflow chat registry contains invalid data.');
  }
  const scopeIdByLocatorKey: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed.scopeIdByLocatorKey))
    setOwn(scopeIdByLocatorKey, k, v);
  const legacyArchiveScopeIdByOwner: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed.legacyArchiveScopeIdByOwner))
    setOwn(legacyArchiveScopeIdByOwner, k, v);
  return {
    version: 1,
    scopes,
    scopeIdByLocatorKey,
    legacyArchiveScopeIdByOwner,
    stagedDraftCreates,
    promotedDrafts,
  };
}

function serializeRegistry(file: RegistryFile): string {
  return JSON.stringify({
    version: 1,
    scopes: file.scopes,
    scopeIdByLocatorKey: file.scopeIdByLocatorKey,
    legacyArchiveScopeIdByOwner: file.legacyArchiveScopeIdByOwner,
    ...(Object.keys(file.stagedDraftCreates).length > 0
      ? { stagedDraftCreates: file.stagedDraftCreates }
      : {}),
    ...(Object.keys(file.promotedDrafts).length > 0
      ? { promotedDrafts: file.promotedDrafts }
      : {}),
  });
}

function normalizeRelativePath(relativePath: string): string {
  return relativePath.replace(/\\/g, '/').replace(/^(\.\/)+/, '');
}

/** The definition a locator names, whichever owner looks at it. */
function definitionKey(locator: WorkflowChatLocator): string {
  switch (locator.kind) {
    case 'user':
    case 'bundled':
    case 'curated':
      return JSON.stringify([locator.kind, locator.pipelineId]);
    case 'shared':
      return JSON.stringify([locator.kind, locator.remoteId]);
    case 'draft':
      return JSON.stringify([locator.kind, locator.draftKey]);
    case 'library':
      return JSON.stringify([locator.kind]);
    case 'project':
      return JSON.stringify([
        locator.kind,
        locator.projectId,
        locator.worktreeId,
        normalizeRelativePath(locator.relativePath),
      ]);
  }
}

/**
 * The workflow a locator names, whichever owner looks at it: the target key a
 * workflow assistant turn is bound to (phase 01f3). `null` for an owner's
 * Library drawer chat, which names no one workflow (phase 01g2).
 */
export function workflowChatTargetKey(
  locator: WorkflowChatLocator,
): string | null {
  return locator.kind === 'library' ? null : definitionKey(locator);
}

/**
 * A person's own saved workflow has one scope, whoever opens it. Everything
 * else has one per owner: a definition several owners can open (shared,
 * bundled, curated, project), and a draft, whose key the editor mints, so a
 * draft scope left pinned to one owner (a withdrawal that could not be
 * written) never keeps another owner from the draft (phase 01g1).
 */
function locatorKey(locator: WorkflowChatLocator, owner: string): string {
  return locator.kind === 'user'
    ? definitionKey(locator)
    : JSON.stringify([owner, definitionKey(locator)]);
}

function ownRecordValue<T>(map: Record<string, T>, key: string): T | null {
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null;
}

function ownEntry(file: RegistryFile, scopeId: string): RegistryEntry | null {
  return ownRecordValue(file.scopes, scopeId);
}

function ownValue(map: Record<string, string>, key: string): string | null {
  return ownRecordValue(map, key);
}

function setOwn<T>(map: Record<string, T>, key: string, value: T): void {
  // Define an own key even when `key` is `__proto__`.
  Object.defineProperty(map, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function cloneStagedCreate(
  staged: StagedDraftWorkflowCreate,
): StagedDraftWorkflowCreate {
  return {
    createIdempotencyKey: staged.createIdempotencyKey,
    callerKey: staged.callerKey,
    kind: staged.kind,
    stagedPayload: structuredClone(staged.stagedPayload),
    requestFingerprint: staged.requestFingerprint,
    ...(staged.expectedRemoteVersion !== undefined
      ? { expectedRemoteVersion: staged.expectedRemoteVersion }
      : {}),
  };
}

function clonePostPromotionReceipt(
  receipt: DraftPostPromotionReceipt,
): DraftPostPromotionReceipt {
  return {
    definitionId: receipt.definitionId,
    revision: receipt.revision,
    checksum: receipt.checksum,
    enabled: receipt.enabled,
    requestFingerprint: receipt.requestFingerprint,
    ...(receipt.callerKey !== undefined
      ? { callerKey: receipt.callerKey }
      : {}),
  };
}

function toScope(entry: RegistryEntry): WorkflowChatScope {
  const owner = parseWorkspaceContext(entry.owner);
  if (!owner) throw new Error('Workflow chat registry contains invalid data.');
  return {
    scopeId: entry.scopeId,
    owner,
    locator: entry.locator === null ? null : { ...entry.locator },
  };
}

function toPromotedRecord(
  stored: StoredPromotedDraft,
): PromotedDraftWorkflowRecord {
  const owner = parseWorkspaceContext(stored.owner);
  if (!owner) throw new Error('Workflow chat registry contains invalid data.');
  const receipts: Record<string, DraftPostPromotionReceipt> = {};
  for (const [k, v] of Object.entries(stored.postPromotionReceipts))
    setOwn(receipts, k, clonePostPromotionReceipt(v));
  return {
    draftKey: stored.draftKey,
    scopeId: stored.scopeId,
    owner,
    promotedDefinitionId: stored.promotedDefinitionId,
    promotedRevision: stored.promotedRevision,
    promotedChecksum: stored.promotedChecksum,
    promotedEnabled: stored.promotedEnabled,
    stagedCreate: cloneStagedCreate(stored.stagedCreate),
    postPromotionReceipts: receipts,
    ...(stored.interruptedUpsertConflict
      ? { interruptedUpsertConflict: { ...stored.interruptedUpsertConflict } }
      : {}),
  };
}

function retireEntry(file: RegistryFile, entry: RegistryEntry): string {
  entry.state = 'retired';
  for (const map of [
    file.scopeIdByLocatorKey,
    file.legacyArchiveScopeIdByOwner,
  ]) {
    for (const [key, scopeId] of Object.entries(map)) {
      if (scopeId === entry.scopeId) delete map[key];
    }
  }
  for (const [draftKey, staged] of Object.entries(file.stagedDraftCreates)) {
    if (staged.scopeId === entry.scopeId)
      delete file.stagedDraftCreates[draftKey];
  }
  for (const [draftKey, promoted] of Object.entries(file.promotedDrafts)) {
    if (promoted.scopeId === entry.scopeId)
      delete file.promotedDrafts[draftKey];
  }
  return entry.scopeId;
}

type MutationOutcome<T> = {
  result: T;
  changed: boolean;
  retiredScopeIds?: readonly string[];
  beforeCommit?: () => void | Promise<void>;
};
type Mutation<T> = (
  file: RegistryFile,
) => MutationOutcome<T> | Promise<MutationOutcome<T>>;

export function createWorkflowChatRegistry(options: {
  filePath: string;
  sealedStorage: WorkflowSealedStorage;
  /** Tests inject write and flush failures. */
  writeFile?: typeof writeFileAtomically;
  flushDirectory?: (directoryPath: string) => Promise<void>;
  /** Invoked after durable retirement commits so synchronous caches drop them. */
  onScopesRetired?: (scopeIds: readonly string[]) => void;
}): WorkflowChatRegistry {
  const { filePath, sealedStorage, onScopesRetired } = options;
  const writeRegistryFile = options.writeFile ?? writeFileAtomically;
  const flushRegistryDirectory =
    options.flushDirectory ??
    (async (directoryPath: string): Promise<void> => {
      await flushDirectory(directoryPath);
    });
  let mutationQueue: Promise<void> = Promise.resolve();
  // A write that may be visible but not yet durable: its rename can land
  // before the directory flush fails. Until a flush confirms it, a call that
  // finds what it wrote flushes first, so no scope is handed out that a crash
  // could still lose (phase 01g1). An earlier process may have left one, so a
  // registry starts unconfirmed and its first lookup flushes.
  let unconfirmedWrite = true;
  // Scope ids retired by a write whose flush did not confirm yet; evicted once
  // a retry or later durable commit confirms those entries are retired on disk.
  const pendingRetiredScopeIds = new Set<string>();

  function flushPendingRetirements(file: RegistryFile): void {
    if (pendingRetiredScopeIds.size === 0) return;
    const confirmed = Array.from(pendingRetiredScopeIds).filter(
      (scopeId) => ownEntry(file, scopeId)?.state === 'retired',
    );
    pendingRetiredScopeIds.clear();
    if (confirmed.length > 0) onScopesRetired?.(confirmed);
  }

  async function evictInstalledRetirementsAfterWriteFailure(): Promise<void> {
    if (pendingRetiredScopeIds.size === 0) return;
    let installed: RegistryFile | null;
    try {
      installed = await read();
    } catch {
      return;
    }
    if (!installed) return;
    const evicted: string[] = [];
    for (const scopeId of Array.from(pendingRetiredScopeIds)) {
      if (ownEntry(installed, scopeId)?.state === 'retired') {
        evicted.push(scopeId);
        pendingRetiredScopeIds.delete(scopeId);
      }
    }
    if (evicted.length > 0) onScopesRetired?.(evicted);
  }

  /** `null` when no registry has been written; reading it needs no keys. */
  async function read(): Promise<RegistryFile | null> {
    let envelope: Buffer;
    try {
      envelope = await readFile(filePath);
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') return null;
      throw error;
    }
    const plaintext = await sealedStorage.open(
      'metadata',
      REGISTRY_AAD,
      envelope,
    );
    return parseRegistry(plaintext.toString('utf8'));
  }

  function mutate<T>(update: Mutation<T>): Promise<T> {
    const operation = mutationQueue.then(async () => {
      const current = await read();
      const file = current ?? emptyRegistry();
      const { result, changed, retiredScopeIds, beforeCommit } =
        await update(file);
      if (!changed) {
        await beforeCommit?.();
        if (unconfirmedWrite && current !== null) {
          await flushRegistryDirectory(dirname(filePath));
          unconfirmedWrite = false;
        }
        if (!unconfirmedWrite) flushPendingRetirements(file);
        return result;
      }
      const envelope = await sealedStorage.seal(
        'metadata',
        REGISTRY_AAD,
        serializeRegistry(file),
      );
      await mkdir(dirname(filePath), { recursive: true });
      await beforeCommit?.();
      unconfirmedWrite = true;
      if (retiredScopeIds) {
        for (const scopeId of retiredScopeIds)
          pendingRetiredScopeIds.add(scopeId);
      }
      try {
        await writeRegistryFile(filePath, envelope, {
          durable: true,
          mode: 0o600,
          ...(beforeCommit
            ? {
                beforeInstall: async (): Promise<void> => {
                  await beforeCommit();
                },
              }
            : {}),
        });
      } catch (error) {
        await evictInstalledRetirementsAfterWriteFailure();
        throw error;
      }
      unconfirmedWrite = false;
      flushPendingRetirements(file);
      return result;
    });
    mutationQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  function mintScope(
    file: RegistryFile,
    prefix: 'wf' | 'wf-legacy',
    owner: string,
    locator: WorkflowChatLocator | null,
  ): RegistryEntry {
    const entry: RegistryEntry = {
      scopeId: `${prefix}-${randomUUID()}`,
      owner,
      locator,
      state: 'active',
    };
    setOwn(file.scopes, entry.scopeId, entry);
    return entry;
  }

  const registry: WorkflowChatRegistry = {
    resolveOrCreateWorkflowChatScope(locator, owner, resolveOptions = {}) {
      // Copy before waiting: the caller can't change what gets pinned.
      const pinnedOwner = serializeWorkspaceContext(owner);
      const pinnedLocator: WorkflowChatLocator =
        locator.kind === 'project'
          ? {
              ...locator,
              relativePath: normalizeRelativePath(locator.relativePath),
            }
          : { ...locator };
      const key = locatorKey(pinnedLocator, pinnedOwner);
      return mutate<ResolvedWorkflowChatScope>((file) => {
        const existingId = ownValue(file.scopeIdByLocatorKey, key);
        const existing = existingId ? ownEntry(file, existingId) : null;
        if (existing?.state === 'active') {
          if (existing.owner === pinnedOwner)
            return {
              result: { ...toScope(existing), created: false },
              changed: false,
            };
          if (!resolveOptions.replaceOtherOwner)
            throw new WorkflowChatScopeOwnerError();
        }
        resolveOptions.admit?.();
        const retiredScopeIds: string[] = [];
        if (existing?.state === 'active')
          retiredScopeIds.push(retireEntry(file, existing));
        const entry = mintScope(file, 'wf', pinnedOwner, pinnedLocator);
        setOwn(file.scopeIdByLocatorKey, key, entry.scopeId);
        return {
          result: { ...toScope(entry), created: true },
          changed: true,
          retiredScopeIds,
        };
      });
    },

    resolveOrCreateLegacyWorkflowArchiveScope(owner) {
      const pinnedOwner = serializeWorkspaceContext(owner);
      return mutate((file) => {
        const existingId = ownValue(
          file.legacyArchiveScopeIdByOwner,
          pinnedOwner,
        );
        const existing = existingId ? ownEntry(file, existingId) : null;
        if (existing?.state === 'active') {
          return { result: toScope(existing), changed: false };
        }
        const entry = mintScope(file, 'wf-legacy', pinnedOwner, null);
        setOwn(file.legacyArchiveScopeIdByOwner, pinnedOwner, entry.scopeId);
        return { result: toScope(entry), changed: true };
      });
    },

    async getLibraryAuditOwner(scopeId) {
      const file = await read();
      const entry = file ? ownEntry(file, scopeId) : null;
      return entry?.locator?.kind === 'library' ? toScope(entry).owner : null;
    },

    async listActiveWorkflowScopes(owner) {
      const ownerKey = serializeWorkspaceContext(owner);
      const file = await read();
      if (!file) return [];
      return Object.values(file.scopes)
        .filter(
          (entry) =>
            entry.owner === ownerKey &&
            entry.state === 'active' &&
            entry.locator !== null &&
            entry.locator.kind !== 'library',
        )
        .map(toScope);
    },

    getActiveLibraryScope(owner) {
      const pinnedOwner = serializeWorkspaceContext(owner);
      return mutate((file) => {
        const scopeId = ownValue(
          file.scopeIdByLocatorKey,
          locatorKey({ kind: 'library' }, pinnedOwner),
        );
        const entry = scopeId ? ownEntry(file, scopeId) : null;
        return {
          changed: false,
          result:
            entry?.state === 'active' &&
            entry.owner === pinnedOwner &&
            entry.locator?.kind === 'library'
              ? toScope(entry)
              : null,
        };
      });
    },

    getLegacyWorkflowArchiveScope(owner) {
      const pinnedOwner = serializeWorkspaceContext(owner);
      return mutate((file) => {
        const scopeId = ownValue(file.legacyArchiveScopeIdByOwner, pinnedOwner);
        const entry = scopeId ? ownEntry(file, scopeId) : null;
        return {
          changed: false,
          result:
            entry?.state === 'active' &&
            entry.owner === pinnedOwner &&
            entry.locator === null &&
            isReadableLegacyWorkflowArchiveScopeId(entry.scopeId)
              ? toScope(entry)
              : null,
        };
      });
    },

    async getWorkflowChatScope(scopeId) {
      const file = await read();
      const entry = file ? ownEntry(file, scopeId) : null;
      return entry?.state === 'active' ? toScope(entry) : null;
    },

    retireWorkflowChatScope(scopeId) {
      return mutate((file) => {
        const entry = ownEntry(file, scopeId);
        if (entry?.state !== 'active')
          return { result: undefined, changed: false };
        const retired = retireEntry(file, entry);
        return {
          result: undefined,
          changed: true,
          retiredScopeIds: [retired],
        };
      });
    },

    retireWorkflowChatScopesForLocator(locator) {
      const target = definitionKey(locator);
      return mutate((file) => {
        const retiredScopeIds: string[] = [];
        for (const entry of Object.values(file.scopes)) {
          if (
            entry.state === 'active' &&
            entry.locator !== null &&
            definitionKey(entry.locator) === target
          ) {
            retiredScopeIds.push(retireEntry(file, entry));
          }
        }
        return {
          result: undefined,
          changed: retiredScopeIds.length > 0,
          retiredScopeIds,
        };
      });
    },

    retireWorkflowChatScopesForWorktree(projectId, worktreeId) {
      return mutate((file) => {
        const retiredScopeIds: string[] = [];
        for (const entry of Object.values(file.scopes)) {
          if (
            entry.state === 'active' &&
            entry.locator?.kind === 'project' &&
            entry.locator.projectId === projectId &&
            entry.locator.worktreeId === worktreeId
          ) {
            retiredScopeIds.push(retireEntry(file, entry));
          }
        }
        return {
          result: undefined,
          changed: retiredScopeIds.length > 0,
          retiredScopeIds,
        };
      });
    },

    getActiveDraftScope(draftKey, owner) {
      if (!isString(draftKey))
        return Promise.reject(
          new WorkflowDraftPromotionError('Invalid draftKey.'),
        );
      const pinnedOwner = serializeWorkspaceContext(owner);
      const stateKey = draftStateKey(draftKey, pinnedOwner);
      return mutate<WorkflowChatScope | null>((file) => {
        const scopeId = ownValue(file.scopeIdByLocatorKey, stateKey);
        const entry = scopeId ? ownEntry(file, scopeId) : null;
        if (entry?.state !== 'active' || entry.owner !== pinnedOwner)
          return { result: null, changed: false };
        return { result: toScope(entry), changed: false };
      });
    },

    getDraftReconciliationCandidates(definitionId, owner) {
      const ownerKey = serializeWorkspaceContext(owner);
      return mutate<DraftReconciliationCandidates>((file) => {
        for (const record of Object.values(file.promotedDrafts)) {
          if (
            record.owner === ownerKey &&
            record.promotedDefinitionId === definitionId &&
            record.interruptedUpsertConflict &&
            ownEntry(file, record.scopeId)?.state === 'active'
          ) {
            return {
              result: {
                kind: 'conflict',
                draftKey: record.draftKey,
                conflict: { ...record.interruptedUpsertConflict },
              },
              changed: false,
            };
          }
        }
        const drafts: Extract<DraftWorkflowState, { kind: 'staged' }>[] = [];
        for (const staged of Object.values(file.stagedDraftCreates)) {
          const scope = ownEntry(file, staged.scopeId);
          if (
            staged.owner === ownerKey &&
            scope?.state === 'active' &&
            scope.owner === ownerKey
          ) {
            drafts.push({
              kind: 'staged',
              draftKey: staged.draftKey,
              scopeId: staged.scopeId,
              owner,
              stagedCreate: cloneStagedCreate(staged.stagedCreate),
            });
          }
        }
        return { result: { kind: 'staged', drafts }, changed: false };
      });
    },

    getDraftWorkflowState(draftKey, owner) {
      if (!isString(draftKey))
        return Promise.reject(
          new WorkflowDraftPromotionError('Invalid draftKey.'),
        );
      const pinnedOwner = serializeWorkspaceContext(owner);
      const stateKey = draftStateKey(draftKey, pinnedOwner);
      return mutate<DraftWorkflowState>((file) => {
        const promoted = ownRecordValue(file.promotedDrafts, stateKey);
        if (promoted) {
          if (ownEntry(file, promoted.scopeId)?.state !== 'active')
            return { result: { kind: 'none' }, changed: false };
          return {
            result: { kind: 'promoted', ...toPromotedRecord(promoted) },
            changed: false,
          };
        }
        const staged = ownRecordValue(file.stagedDraftCreates, stateKey);
        if (staged) {
          if (ownEntry(file, staged.scopeId)?.state !== 'active')
            return { result: { kind: 'none' }, changed: false };
          const parsedOwner = parseWorkspaceContext(staged.owner);
          if (!parsedOwner)
            throw new Error('Workflow chat registry contains invalid data.');
          return {
            result: {
              kind: 'staged',
              draftKey: staged.draftKey,
              scopeId: staged.scopeId,
              owner: parsedOwner,
              stagedCreate: cloneStagedCreate(staged.stagedCreate),
            },
            changed: false,
          };
        }
        return { result: { kind: 'none' }, changed: false };
      });
    },

    stageDraftWorkflowCreate(draftKey, owner, stagedCreate, stageOptions = {}) {
      if (!isString(draftKey))
        return Promise.reject(
          new WorkflowDraftPromotionError('Invalid draftKey.'),
        );
      if (!isStagedCreate(stagedCreate))
        return Promise.reject(
          new WorkflowDraftPromotionError('Invalid staged draft create.'),
        );
      const pinnedOwner = serializeWorkspaceContext(owner);
      const copy = cloneStagedCreate(stagedCreate);
      const stateKey = draftStateKey(draftKey, pinnedOwner);
      return mutate((file) => {
        const promoted = ownRecordValue(file.promotedDrafts, stateKey);
        if (promoted) {
          throw new WorkflowDraftPromotionError(
            'Draft is already promoted and cannot stage a new create.',
          );
        }
        const existingStaged = ownRecordValue(
          file.stagedDraftCreates,
          stateKey,
        );
        if (existingStaged && !stageOptions.replaceExisting) {
          throw new WorkflowDraftPromotionError(
            'Draft already has a staged create.',
          );
        }
        const scopeId = ownValue(file.scopeIdByLocatorKey, stateKey);
        const scope = scopeId ? ownEntry(file, scopeId) : null;
        if (scope?.state !== 'active') {
          throw new WorkflowDraftPromotionError(
            'No active draft workflow chat scope exists for this draft.',
          );
        }
        if (scope.owner !== pinnedOwner)
          throw new WorkflowChatScopeOwnerError();
        setOwn(file.stagedDraftCreates, stateKey, {
          draftKey,
          scopeId: scope.scopeId,
          owner: pinnedOwner,
          stagedCreate: copy,
        });
        return {
          result: {
            scopeId: scope.scopeId,
            stagedCreate: cloneStagedCreate(copy),
          },
          changed: true,
        };
      });
    },

    promoteDraftWorkflowChatScope(input) {
      const { draftKey, owner, receipt } = input;
      if (
        !isString(draftKey) ||
        !isString(receipt.definitionId) ||
        !isNonNegativeInt(receipt.revision) ||
        !isString(receipt.checksum) ||
        typeof receipt.enabled !== 'boolean'
      ) {
        return Promise.reject(
          new WorkflowDraftPromotionError(
            'Invalid draft promotion receipt parameters.',
          ),
        );
      }
      if (
        input.stagedCreate !== undefined &&
        !isStagedCreate(input.stagedCreate)
      ) {
        return Promise.reject(
          new WorkflowDraftPromotionError('Invalid staged draft create.'),
        );
      }
      const pinnedOwner = serializeWorkspaceContext(owner);
      const stateKey = draftStateKey(draftKey, pinnedOwner);
      const userLocator: WorkflowChatLocator = {
        kind: 'user',
        pipelineId: receipt.definitionId,
      };
      const userLocatorKey = locatorKey(userLocator, pinnedOwner);
      const fallbackStaged = input.stagedCreate
        ? cloneStagedCreate(input.stagedCreate)
        : undefined;
      return mutate((file) => {
        const existingPromoted = ownRecordValue(file.promotedDrafts, stateKey);
        if (existingPromoted) {
          if (existingPromoted.promotedDefinitionId !== receipt.definitionId) {
            throw new WorkflowDraftPromotionError(
              'Draft was already promoted to a different workflow definition.',
            );
          }
          if (existingPromoted.stagedCreate.kind !== receipt.kind) {
            throw new WorkflowDraftPromotionError(
              'Promotion receipt kind does not match the staged draft create.',
            );
          }
          if (ownEntry(file, existingPromoted.scopeId)?.state !== 'active') {
            throw new WorkflowDraftPromotionError(
              'Promoted workflow chat scope is no longer active.',
            );
          }
          // `promotedRevision` is strictly immutable once promotion commits.
          return {
            result: toPromotedRecord(existingPromoted),
            changed: false,
          };
        }
        const existingStaged = ownRecordValue(
          file.stagedDraftCreates,
          stateKey,
        );
        if (
          input.expectedStagedScopeId !== undefined &&
          (!existingStaged ||
            !fallbackStaged ||
            existingStaged.scopeId !== input.expectedStagedScopeId ||
            existingStaged.stagedCreate.callerKey !==
              fallbackStaged.callerKey ||
            existingStaged.stagedCreate.requestFingerprint !==
              fallbackStaged.requestFingerprint)
        ) {
          throw new WorkflowDraftPromotionError(
            'The staged save changed before the workflow was reloaded.',
          );
        }
        const stagedCreate = existingStaged?.stagedCreate ?? fallbackStaged;
        if (!stagedCreate) {
          throw new WorkflowDraftPromotionError(
            'Cannot promote a draft without a staged create or receipt context.',
          );
        }
        if (stagedCreate.kind !== receipt.kind) {
          throw new WorkflowDraftPromotionError(
            'Promotion receipt kind does not match the staged draft create.',
          );
        }
        const scopeId =
          existingStaged?.scopeId ??
          ownValue(file.scopeIdByLocatorKey, stateKey);
        const scope = scopeId ? ownEntry(file, scopeId) : null;
        if (scope?.state !== 'active') {
          throw new WorkflowDraftPromotionError(
            'No active draft workflow chat scope exists for this draft.',
          );
        }
        if (scope.owner !== pinnedOwner)
          throw new WorkflowChatScopeOwnerError();
        const existingUserScopeId = ownValue(
          file.scopeIdByLocatorKey,
          userLocatorKey,
        );
        const existingUserScope = existingUserScopeId
          ? ownEntry(file, existingUserScopeId)
          : null;
        if (
          existingUserScope?.state === 'active' &&
          existingUserScope.scopeId !== scope.scopeId
        ) {
          if (existingUserScope.owner !== pinnedOwner)
            throw new WorkflowChatScopeOwnerError();
          if (input.expectedStagedScopeId === undefined)
            throw new WorkflowDraftPromotionError(
              'Target workflow already has a different active chat scope.',
            );
          // Verified reconciliation redirects the saved locator to the
          // original draft. The other scope keeps its ID and history.
        }
        // Re-bind the live draft scope to the saved user workflow while
        // keeping the draft locator alias pointing at the same scopeId.
        scope.locator = userLocator;
        setOwn(file.scopeIdByLocatorKey, userLocatorKey, scope.scopeId);
        setOwn(file.scopeIdByLocatorKey, stateKey, scope.scopeId);
        delete file.stagedDraftCreates[stateKey];
        const promoted: StoredPromotedDraft = {
          draftKey,
          scopeId: scope.scopeId,
          owner: pinnedOwner,
          promotedDefinitionId: receipt.definitionId,
          promotedRevision: receipt.revision,
          promotedChecksum: receipt.checksum,
          promotedEnabled: receipt.enabled,
          stagedCreate: cloneStagedCreate(stagedCreate),
          postPromotionReceipts: {},
        };
        setOwn(file.promotedDrafts, stateKey, promoted);
        return {
          result: toPromotedRecord(promoted),
          changed: true,
          ...(input.beforeCommit ? { beforeCommit: input.beforeCommit } : {}),
        };
      });
    },

    recordDraftPostPromotionReceipt(draftKey, owner, receipt) {
      if (!isString(draftKey) || !isPostPromotionReceipt(receipt)) {
        return Promise.reject(
          new WorkflowDraftPromotionError('Invalid post-promotion receipt.'),
        );
      }
      const pinnedOwner = serializeWorkspaceContext(owner);
      const stateKey = draftStateKey(draftKey, pinnedOwner);
      const copy = clonePostPromotionReceipt(receipt);
      return mutate((file) => {
        const promoted = ownRecordValue(file.promotedDrafts, stateKey);
        if (!promoted || ownEntry(file, promoted.scopeId)?.state !== 'active') {
          throw new WorkflowDraftPromotionError(
            'No active promoted draft matches this key.',
          );
        }
        if (promoted.promotedDefinitionId !== copy.definitionId) {
          throw new WorkflowDraftPromotionError(
            'Receipt definition does not match the promoted workflow.',
          );
        }
        if (copy.revision < promoted.promotedRevision) {
          throw new WorkflowDraftPromotionError(
            'Post-promotion receipt revision cannot be older than promotedRevision.',
          );
        }
        if (promoted.interruptedUpsertConflict) {
          throw new WorkflowDraftInterruptedConflictError({
            draftKey,
            promotedDefinitionId: promoted.promotedDefinitionId,
            promotedRevision: promoted.promotedRevision,
            conflict: promoted.interruptedUpsertConflict,
          });
        }
        setOwn(promoted.postPromotionReceipts, copy.requestFingerprint, copy);
        return { result: toPromotedRecord(promoted), changed: true };
      });
    },

    recordDraftInterruptedUpsertConflict(draftKey, owner, conflict) {
      if (!isString(draftKey) || !isInterruptedConflict(conflict)) {
        return Promise.reject(
          new WorkflowDraftPromotionError(
            'Invalid interrupted upsert conflict.',
          ),
        );
      }
      const pinnedOwner = serializeWorkspaceContext(owner);
      const stateKey = draftStateKey(draftKey, pinnedOwner);
      const copy: DraftInterruptedUpsertConflict = { ...conflict };
      return mutate((file) => {
        const promoted = ownRecordValue(file.promotedDrafts, stateKey);
        if (!promoted || ownEntry(file, promoted.scopeId)?.state !== 'active') {
          throw new WorkflowDraftPromotionError(
            'No active promoted draft matches this key.',
          );
        }
        if (copy.observedRevision < promoted.promotedRevision) {
          throw new WorkflowDraftPromotionError(
            'Observed conflict revision cannot be older than promotedRevision.',
          );
        }
        // Keep `promotedRevision` strictly immutable when latching a conflict.
        promoted.interruptedUpsertConflict = copy;
        return { result: toPromotedRecord(promoted), changed: true };
      });
    },

    async assertDraftSaveNotBlockedByConflict(draftKey, owner) {
      if (!isString(draftKey))
        throw new WorkflowDraftPromotionError('Invalid draftKey.');
      const state = await registry.getDraftWorkflowState(draftKey, owner);
      if (state.kind === 'promoted' && state.interruptedUpsertConflict) {
        throw new WorkflowDraftInterruptedConflictError({
          draftKey: state.draftKey,
          promotedDefinitionId: state.promotedDefinitionId,
          promotedRevision: state.promotedRevision,
          conflict: state.interruptedUpsertConflict,
        });
      }
    },

    acknowledgeWorkflowDraftReconciliation(input) {
      const {
        draftKey,
        owner,
        definitionId,
        reconciledRevision,
        readStoredRevision,
        beforeCommit,
      } = input;
      if (
        !isString(draftKey) ||
        !isString(definitionId) ||
        !isNonNegativeInt(reconciledRevision)
      ) {
        return Promise.reject(
          new WorkflowDraftReconciliationError(
            'Invalid draft reconciliation parameters.',
          ),
        );
      }
      const pinnedOwner = serializeWorkspaceContext(owner);
      const stateKey = draftStateKey(draftKey, pinnedOwner);
      return mutate<{ cleared: boolean; record: PromotedDraftWorkflowRecord }>(
        async (file) => {
          const promoted = ownRecordValue(file.promotedDrafts, stateKey);
          if (
            !promoted ||
            ownEntry(file, promoted.scopeId)?.state !== 'active'
          ) {
            throw new WorkflowDraftReconciliationError(
              'No active promoted draft matches this key.',
            );
          }
          if (promoted.promotedDefinitionId !== definitionId) {
            throw new WorkflowDraftReconciliationError(
              'Reconciled workflow id does not match the promoted workflow.',
            );
          }
          const storedRevision = await readStoredRevision(definitionId);
          if (
            !isNonNegativeInt(storedRevision) ||
            storedRevision !== reconciledRevision
          ) {
            throw new WorkflowDraftReconciliationError(
              'Stored workflow revision does not match the reconciled revision.',
            );
          }
          const conflict = promoted.interruptedUpsertConflict;
          if (!conflict) {
            return {
              result: { cleared: false, record: toPromotedRecord(promoted) },
              changed: false,
              ...(beforeCommit ? { beforeCommit } : {}),
            };
          }
          if (reconciledRevision < conflict.observedRevision) {
            throw new WorkflowDraftReconciliationError(
              'Reconciled revision is older than the observed conflict revision.',
            );
          }
          // Clear only the conflict latch; `promotedRevision` stays strictly immutable.
          delete promoted.interruptedUpsertConflict;
          return {
            result: { cleared: true, record: toPromotedRecord(promoted) },
            changed: true,
            ...(beforeCommit ? { beforeCommit } : {}),
          };
        },
      );
    },
  };
  return Object.freeze(registry);
}

const registryByFilePath = new Map<string, WorkflowChatRegistry>();

/** The app's registry, keyed on the current data directory. */
export function getWorkflowChatRegistry(): WorkflowChatRegistry {
  const filePath = getWorkflowChatRegistryFilePath();
  let registry = registryByFilePath.get(filePath);
  if (!registry) {
    registry = createWorkflowChatRegistry({
      filePath,
      sealedStorage: getWorkflowSealedStorage(),
      onScopesRetired: invalidateWorkflowScopeOwnerCache,
    });
    registryByFilePath.set(filePath, registry);
  }
  return registry;
}

/**
 * A deleted workflow's assistant chats stop resolving. The definition is
 * already gone, so a failure here only leaves an unreachable scope behind.
 */
export function retireDeletedWorkflowChatScopesInBackground(
  locator: WorkflowChatLocator,
): void {
  void getWorkflowChatRegistry()
    .retireWorkflowChatScopesForLocator(locator)
    .catch((error: unknown) => {
      logMainProcessWarn(
        '[pipelines] Could not retire a deleted workflow assistant chat scope',
        error,
      );
    });
}

/** Convenience wrapper for deleted local user workflows (phase 01a). */
export function retireDeletedUserWorkflowChatScopesInBackground(
  pipelineId: string,
): void {
  retireDeletedWorkflowChatScopesInBackground({ kind: 'user', pipelineId });
}
