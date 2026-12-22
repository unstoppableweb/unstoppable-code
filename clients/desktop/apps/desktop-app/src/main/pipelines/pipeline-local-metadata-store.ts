import { AsyncLocalStorage } from 'node:async_hooks';
import { unionStoredBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import { isDeepStrictEqual } from 'node:util';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { flushDirectorySync } from '@canopy/core-platform/directory-flush';
import {
  createPipelineLocalMetadataStore,
  type PipelineLocalMetadataCodec,
  type PipelineLocalMetadataWriteOutcome,
  type StoredPipelineWriteOptions,
} from '@canopy/core-runtime/node/pipeline/store';
import { writeFileAtomicallySync } from '@canopy/execution-engine/node/lib/atomic-file';
import type {
  ChatPluginDefault,
  ChatPluginSelection,
} from '@canopy/desktop-shared/lib/chat-automation-conversion';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { serializePipelinePreferenceLocator } from '@canopy/execution-engine/pipelines/plugin-collections';
import { withStoredPipelineDefinitionLock } from '@canopy/execution-engine/pipelines/store';
import {
  inspectStoredPipelineDocument,
  readStoredPipelineIndexStatus,
  readStoredPipelinePresence,
} from '@canopy/execution-engine/pipelines/store-read';
import {
  isShareablePluginRef,
  type ShareablePluginRef,
} from '@canopy/execution-engine/plugin-refs';
import {
  APPROVAL_MODES,
  type ApprovalMode,
} from '@canopy/execution-engine/types/approvals';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import type {
  PipelineAgentAuthor,
  PipelineAgentChatAddress,
  PipelinePreferenceLocator,
} from '@canopy/execution-engine/types/pipeline';
import {
  CanopyJsonValueSchema,
  PIPELINE_DEFINITION_METADATA_READ_MAX_IDS,
  type CanopyJsonValue,
  type PipelineDefinitionMetadataPatch,
} from '@canopy/protocol/canopy-core';
import {
  appendWorkflowProvenanceEvent,
  normalizeWorkflowProvenanceLog,
  workflowProvenanceEvent,
  type WorkflowProvenanceAuthor,
  type WorkflowProvenanceEvent,
  type WorkflowProvenanceLog,
  type WorkflowProvenanceVia,
  type WorkflowScheduleTarget,
  type WorkflowScheduleValues,
} from '@canopy/protocol/pipelines';
import {
  parseWorkspaceContext,
  serializeWorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { getPipelineLocalMetadataFilePath } from '../lib/paths';
import { workflowAuthorForAgentChat } from '../lib/workflow-provenance-author';
import {
  metadataUpdateLanded,
  queryUserPipelineMetadata,
  updateUserPipelineMetadata,
  type UserPipelineMetadataUpdate,
} from './pipeline-local-metadata-client';

/**
 * Main-only facts about a user pipeline that never travel with its content:
 * the owner it was created in and the agent chat that last wrote it.
 */
export interface PipelineLocalMetadata {
  /** Serialized owner (`personal` / `org:<uuid>`). */
  owner?: string;
  agentAuthor?: PipelineAgentAuthor;
  workflowProvenance?: WorkflowProvenanceLog;
  /** Highest committed install marker receipt applied to this definition. */
  workflowInstallRevision?: number;
  markerWritePending?: true;
  /**
   * The automation this pipeline was generated for, which deletes it with
   * itself (CAN-4551, the Workflows plan's `workflow.owner`). A marker whose
   * automation is gone, or no longer runs this pipeline, is stale and ignored.
   */
  ownerAutomationId?: string;
  /**
   * CAN-5479: the authority the chat action of the automation that owns this
   * pipeline set when main last generated it. An agent-originated run of
   * exactly that revision keeps it, where D11 would refuse it; an agent's
   * update keeps it only while the content is the same (CAN-9959).
   * Written by main alone, never from a request body; a person's own save
   * of the pipeline clears it.
   */
  nativeGrant?: PipelineNativeGrant;
  /**
   * CAN-5479: the selection each `chat_plugins` default of the automation's
   * pipeline stood for when main last generated it, so converting back needs
   * no plugin catalog. Written by main alone.
   */
  chatPluginDefaults?: ChatPluginDefault[];
  /**
   * CAN-5782: the pipeline is a workflow page although no live automation
   * owns it: a second schedule targets it, or its owner marker was cleared
   * while the pipeline stayed.
   */
  workflowPage?: true;
  /**
   * CAN-5782: the pipeline holds an Orchestrator prompt whose owner marker
   * was cleared. Agents denied Orchestrator access don't see it, and a
   * schedule on it counts as an Orchestrator automation.
   */
  agentHidden?: true;
  /** CAN-5782: the removed last schedule's run values, for the next one. */
  lastScheduleValues?: WorkflowScheduleValues;
  /**
   * CAN-5782: the content a person last approved for timed fires of a
   * `workflow`-only definition, named by its digest. Written by main alone,
   * after a person's write commits; an agent's write clears it.
   */
  personApprovedDigest?: PipelinePersonApproval;
  /**
   * CAN-7228: when a person last saved the pipeline in the editor or took
   * an agent's content over. A schedule an agent wrote before then runs as
   * the person's; an agent's write clears it. Written by main alone.
   */
  personAuthoredAt?: string;
  /**
   * CAN-7228: the `nativeGrantContentHash` digest of the content the person
   * saved at `personAuthoredAt`. A run holds their takeover only while it
   * admits exactly that content.
   */
  personAuthoredContentHash?: string;
}

/**
 * A person's approval of a user pipeline's content (CAN-5782): the
 * `nativeGrantContentHash` digest of the content they committed, and the
 * revision it was committed at. A fire matches the digest, never
 * the revision.
 */
export interface PipelinePersonApproval {
  contentHash: string;
  revision: number;
  /**
   * The installed package the content ran with when the person approved
   * it; absent when it ran with none. A fire with any other package, or
   * with a package where none was approved, isn't approved.
   */
  packageDigest?: string;
}

/**
 * The authority a converted automation's native action set: what D11
 * refuses an agent-originated run that creates a chat.
 */
export interface PipelineNativeGrantAuthority {
  approvalMode?: ApprovalMode;
  plugins?: ShareablePluginRef[];
  /** An Orchestrator prompt's model. */
  model?: string;
  /**
   * Local plugin selections. They reach the send step through the
   * automation's inputs, which the content hash doesn't cover.
   */
  pluginSelections?: ChatTabPluginSelections;
}

/**
 * A native grant, bound to the automation it was minted for and to the
 * pipeline's revision and content as saved: any later write fails it closed.
 */
export interface PipelineNativeGrant extends PipelineNativeGrantAuthority {
  automationId: string;
  pipelineRevision: number;
  contentHash: string;
}

function warn(message: string): void {
  process.stderr.write(`[pipeline-local-metadata] ${message}\n`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function normalizeChatAddress(
  value: unknown,
): PipelineAgentChatAddress | undefined {
  if (!isRecord(value)) return undefined;
  const projectId = nonEmptyString(value.projectId);
  const worktreeId = nonEmptyString(value.worktreeId);
  const chatId = nonEmptyString(value.chatId);
  return projectId && worktreeId && chatId
    ? { projectId, worktreeId, chatId }
    : undefined;
}

function normalizeEntry(value: unknown): PipelineLocalMetadata {
  if (!isRecord(value)) return {};
  const entry: PipelineLocalMetadata = {};
  if (
    typeof value.owner === 'string' &&
    parseWorkspaceContext(value.owner) !== null
  ) {
    entry.owner = value.owner;
  }
  if (isRecord(value.agentAuthor)) {
    const chat = normalizeChatAddress(value.agentAuthor.chat);
    const recordedAt = nonEmptyString(value.agentAuthor.recordedAt);
    // CAN-10162: kept as stored; garbled reads as the floor marker.
    const botModeOrigins = unionStoredBotModeOrigins(
      value.agentAuthor.botModeOrigins,
    );
    if (chat && recordedAt)
      entry.agentAuthor = {
        chat,
        recordedAt,
        ...(botModeOrigins === undefined ? {} : { botModeOrigins }),
      };
  }
  const provenance = normalizeWorkflowProvenanceLog(value.workflowProvenance);
  if (provenance !== undefined) entry.workflowProvenance = provenance;
  const installRevision = value.workflowInstallRevision;
  if (
    typeof installRevision === 'number' &&
    Number.isSafeInteger(installRevision) &&
    installRevision > 0
  )
    entry.workflowInstallRevision = installRevision;
  if (value.markerWritePending === true) entry.markerWritePending = true;
  const ownerAutomationId = nonEmptyString(value.ownerAutomationId);
  if (ownerAutomationId) entry.ownerAutomationId = ownerAutomationId;
  const nativeGrant = normalizeNativeGrant(value.nativeGrant);
  if (nativeGrant) entry.nativeGrant = nativeGrant;
  const chatPluginDefaults = normalizeChatPluginDefaults(
    value.chatPluginDefaults,
  );
  if (chatPluginDefaults) entry.chatPluginDefaults = chatPluginDefaults;
  if (value.workflowPage === true) entry.workflowPage = true;
  if (value.agentHidden === true) entry.agentHidden = true;
  const lastScheduleValues = normalizeScheduleValues(value.lastScheduleValues);
  if (lastScheduleValues) entry.lastScheduleValues = lastScheduleValues;
  const personApprovedDigest = normalizePersonApproval(
    value.personApprovedDigest,
  );
  if (personApprovedDigest) entry.personApprovedDigest = personApprovedDigest;
  const personAuthoredAt = nonEmptyString(value.personAuthoredAt);
  const personAuthoredContentHash = nonEmptyString(
    value.personAuthoredContentHash,
  );
  // The stamp counts only with the content it was made for.
  if (
    personAuthoredAt &&
    Number.isFinite(Date.parse(personAuthoredAt)) &&
    personAuthoredContentHash
  ) {
    entry.personAuthoredAt = personAuthoredAt;
    entry.personAuthoredContentHash = personAuthoredContentHash;
  }
  return entry;
}

/** An approval with a field it can't trust is dropped: it fails closed. */
function normalizePersonApproval(
  value: unknown,
): PipelinePersonApproval | undefined {
  if (!isRecord(value)) return undefined;
  const contentHash = nonEmptyString(value.contentHash);
  const { revision } = value;
  if (
    !contentHash ||
    typeof revision !== 'number' ||
    !Number.isInteger(revision) ||
    revision < 0
  )
    return undefined;
  if (value.packageDigest === undefined) return { contentHash, revision };
  const packageDigest = nonEmptyString(value.packageDigest);
  return packageDigest ? { contentHash, revision, packageDigest } : undefined;
}

function normalizeStringRecord(
  value: unknown,
): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string',
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function normalizeScheduleTarget(
  value: unknown,
): WorkflowScheduleTarget | undefined {
  if (!isRecord(value)) return undefined;
  if (
    value.kind === 'global' ||
    value.kind === 'new_worktree' ||
    value.kind === 'project'
  )
    return { kind: value.kind };
  const taskId = nonEmptyString(value.taskId);
  return value.kind === 'task' && taskId ? { kind: 'task', taskId } : undefined;
}

/** Values it can't read are dropped; the next schedule fills them in. */
function normalizeScheduleValues(
  value: unknown,
): WorkflowScheduleValues | undefined {
  if (!isRecord(value)) return undefined;
  const inputs = normalizeStringRecord(value.inputs);
  const target = normalizeScheduleTarget(value.target);
  const workspaceId = nonEmptyString(value.workspaceId);
  const repoId = nonEmptyString(value.repoId);
  const values: WorkflowScheduleValues = {
    ...(inputs ? { inputs } : {}),
    ...(target ? { target } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(repoId ? { repoId } : {}),
    ...(isRecord(value.modelAliasPreferences)
      ? { modelAliasPreferences: value.modelAliasPreferences }
      : {}),
    ...(isRecord(value.pluginCollectionPreferences)
      ? { pluginCollectionPreferences: value.pluginCollectionPreferences }
      : {}),
  };
  return Object.keys(values).length > 0 ? values : undefined;
}

function normalizeChatPluginSelection(
  value: unknown,
): ChatPluginSelection | undefined {
  if (!isRecord(value)) return undefined;
  if (value.kind === 'skill') {
    const sourceId = nonEmptyString(value.sourceId);
    const skillName = nonEmptyString(value.skillName);
    return sourceId && skillName
      ? { kind: 'skill', sourceId, skillName }
      : undefined;
  }
  if (value.kind === 'plugin') {
    const marketplaceId = nonEmptyString(value.marketplaceId);
    const pluginName = nonEmptyString(value.pluginName);
    return marketplaceId && pluginName
      ? { kind: 'plugin', marketplaceId, pluginName }
      : undefined;
  }
  return undefined;
}

/**
 * A list with an entry it can't read is dropped whole: converting back then
 * finds a default with no selection and leaves the pipeline as it is.
 */
function normalizeChatPluginDefaults(
  value: unknown,
): ChatPluginDefault[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const defaults: ChatPluginDefault[] = [];
  for (const raw of value) {
    if (!isRecord(raw)) return undefined;
    const defaultKey = nonEmptyString(raw.defaultKey);
    const selection = normalizeChatPluginSelection(raw.selection);
    if (!defaultKey || !selection) return undefined;
    defaults.push({ defaultKey, selection });
  }
  return defaults;
}

/** A grant with any field it can't trust is dropped whole: it fails closed. */
function normalizeNativeGrant(value: unknown): PipelineNativeGrant | undefined {
  if (!isRecord(value)) return undefined;
  const automationId = nonEmptyString(value.automationId);
  const contentHash = nonEmptyString(value.contentHash);
  const { pipelineRevision, approvalMode, plugins, model, pluginSelections } =
    value;
  if (
    !automationId ||
    !contentHash ||
    typeof pipelineRevision !== 'number' ||
    !Number.isInteger(pipelineRevision)
  )
    return undefined;
  const mode =
    approvalMode === undefined
      ? undefined
      : APPROVAL_MODES.find((candidate) => candidate === approvalMode);
  if (approvalMode !== undefined && mode === undefined) return undefined;
  const refs: ShareablePluginRef[] | null | undefined =
    plugins === undefined
      ? undefined
      : Array.isArray(plugins) && plugins.every(isShareablePluginRef)
        ? plugins
        : null;
  if (refs === null) return undefined;
  const grantModel = model === undefined ? undefined : nonEmptyString(model);
  if (model !== undefined && grantModel === undefined) return undefined;
  if (pluginSelections !== undefined && !isRecord(pluginSelections))
    return undefined;
  return {
    automationId,
    pipelineRevision,
    contentHash,
    ...(mode !== undefined ? { approvalMode: mode } : {}),
    ...(refs !== undefined ? { plugins: refs } : {}),
    ...(grantModel !== undefined ? { model: grantModel } : {}),
    ...(pluginSelections !== undefined
      ? { pluginSelections: normalizePluginSelections(pluginSelections) }
      : {}),
  };
}

function userPipelineKey(pipelineId: string): string {
  return serializePipelinePreferenceLocator({
    type: 'stored',
    source: 'user',
    value: pipelineId,
  });
}

/*
 * CAN-9910 O3a: the daemon writes the standalone markers below through
 * `core.pipeline.definition.metadata.update`. Standalone reads use the same
 * owner session (O3a-R). The synchronous projection and definition-coupled
 * writes remain TRANSITIONAL. Remaining writes take the shared writer.lock.
 * O3b moved the legacy first-use owner bindings (owner policy, first
 * authorized run) to the daemon's `bindOwnerIfAbsent` patch.
 */

/**
 * How Electron main reads a stored entry and names a user pipeline's, for a
 * trusted composition of the same file over another host (CAN-7057).
 */
export const pipelineLocalMetadataCodec: PipelineLocalMetadataCodec<PipelineLocalMetadata> =
  { normalizeEntry, userPipelineKey };

/**
 * The file over Electron main's data root (CAN-5092): the portable store
 * keeps its read, write and recovery policy, and this module keeps its path
 * and its atomic, durable write. Synchronous read-modify-write keeps writes
 * ordered on the main event loop.
 */
const metadataStore = createPipelineLocalMetadataStore<PipelineLocalMetadata>(
  {
    location: () => getPipelineLocalMetadataFilePath(),
    stat: () => fs.statSync(getPipelineLocalMetadataFilePath()),
    readText: () => fs.readFileSync(getPipelineLocalMetadataFilePath(), 'utf8'),
    install: (data) => {
      const filePath = getPipelineLocalMetadataFilePath();
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      writeFileAtomicallySync(filePath, data, {
        encoding: 'utf8',
        mode: 0o600,
        durable: true,
        admittedWriter: {
          namespace: 'pipeline_local_metadata',
          writer: 'electron_main',
          module: 'main/pipelines/pipeline-local-metadata-store',
        },
      });
    },
    warn,
  },
  pipelineLocalMetadataCodec,
);

/** Confirms the metadata directory after a successful or replayed write. */
function confirmPipelineLocalMetadataDurability(): void {
  flushDirectorySync(path.dirname(getPipelineLocalMetadataFilePath()));
}

function readMetadataFile(): ReturnType<typeof metadataStore.read> {
  return metadataStore.read();
}

/**
 * TRANSITIONAL (CAN-9910 O3a, Ruling 23:11): main writes the file beside
 * the daemon only under the definitions writer.lock, as the daemon does, so
 * neither read-modify-write loses the other's entry. Reentrant under a
 * write that already holds it; a lock that can't be taken writes nothing.
 */
function underWriterLock(
  write: () => PipelineLocalMetadataWriteOutcome,
): PipelineLocalMetadataWriteOutcome {
  const locked = withStoredPipelineDefinitionLock(() => ({
    ok: true,
    value: write(),
  }));
  if (locked.ok) return locked.value;
  warn(`Metadata write skipped: ${locked.message}`);
  return 'failed';
}

function writeUnderLock(
  file: ReturnType<typeof metadataStore.read>,
): PipelineLocalMetadataWriteOutcome {
  return underWriterLock(() => metadataStore.write(file));
}

/**
 * One owner query per pass. For a list beyond the wire limit, ask for the
 * whole snapshot so the rows still come from one version of the file.
 * An absent map means unreadable. A missing key in a map means no entry.
 */
export async function readUserPipelineMetadataEntries(
  definitionIds: readonly string[],
  projection?: 'ownership' | 'provenance',
): Promise<ReadonlyMap<string, PipelineLocalMetadata> | undefined> {
  if (definitionIds.length === 0) return new Map();
  const result = await queryUserPipelineMetadata(
    definitionIds.length <= PIPELINE_DEFINITION_METADATA_READ_MAX_IDS
      ? definitionIds
      : undefined,
    projection,
  );
  if (!result.readable) return undefined;
  const entries = new Map<string, PipelineLocalMetadata>();
  for (const [id, entry] of Object.entries(result.entries))
    entries.set(id, pipelineLocalMetadataCodec.normalizeEntry(entry));
  return entries;
}

/** Only an unreadable owner query returns undefined. */
export async function readUserPipelineMetadata(
  definitionId: string,
  projection?: 'ownership' | 'provenance',
): Promise<PipelineLocalMetadata | undefined> {
  const entries = await readUserPipelineMetadataEntries(
    [definitionId],
    projection,
  );
  return entries && (entries.get(definitionId) ?? {});
}

/** Whether stored owners can be read; a missing file counts as readable. */
export function isPipelineLocalMetadataReadable(): boolean {
  return readMetadataFile().unreadable !== true;
}

export function readPipelineLocalMetadata(
  locator: PipelinePreferenceLocator,
): PipelineLocalMetadata {
  return (
    readMetadataFile().entries[serializePipelinePreferenceLocator(locator)] ??
    {}
  );
}

/**
 * One read of the file for many user pipelines' entries (CAN-7409): a list
 * resolves every row from this snapshot instead of reading the file per row.
 */
export function userPipelineLocalMetadataSnapshot(): (
  pipelineId: string,
) => PipelineLocalMetadata {
  const { entries } = readMetadataFile();
  return (pipelineId) => entries[userPipelineKey(pipelineId)] ?? {};
}

/**
 * TRANSITIONAL (CAN-9910 O3b, before 2026-12-24). Save, import and install
 * still need this until daemon import preparation lands. The synchronous
 * scope binding in pipeline-editor/workflow-scope-resolution.ts (CAN-4737)
 * remains separate. The admission qualification pins the caller count.
 */
export function recordUserPipelineOwner(
  pipelineId: string,
  owner: string,
): void {
  // A scope read can precede a daemon bind. Check again under the same
  // lock so the resolver's read-back sees the winner.
  const locked = withStoredPipelineDefinitionLock(() => {
    const file = readMetadataFile();
    const key = userPipelineKey(pipelineId);
    const previous = file.entries[key];
    if (!file.unreadable && previous?.owner === undefined) {
      file.entries[key] = { ...previous, owner };
      metadataStore.write(file);
    }
    return { ok: true, value: undefined };
  });
  if (!locked.ok) warn(`Metadata write skipped: ${locked.message}`);
}

/**
 * Confirms that stored owners written so far have reached disk: a write can
 * become visible before its directory is flushed. Throws when the flush fails.
 */
export function confirmUserPipelineOwnersDurable(): void {
  confirmPipelineLocalMetadataDurability();
}

function canonicalOwnerToken(owner: string): string | null {
  const parsed = parseWorkspaceContext(owner);
  return parsed ? serializeWorkspaceContext(parsed) : null;
}

export type DurableUserPipelineOwnerFailureReason =
  | 'unreadable'
  | 'invalid_owner'
  | 'owner_conflict'
  | 'write_failed';

export type PrecommitUserPipelineOwnerResult =
  | { readonly ok: true; readonly restore: () => void }
  | {
      readonly ok: false;
      readonly reason: DurableUserPipelineOwnerFailureReason;
      readonly message: string;
    };

export type ConfirmCommittedUserPipelineOwnerResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: DurableUserPipelineOwnerFailureReason;
      readonly message: string;
    };

/**
 * Durably stamps and flushes `PipelineLocalMetadata.owner` BEFORE a newly
 * created user definition is exposed on disk (CAN-8244 phase 01h3). Refuses
 * if metadata is unreadable, the owner token is invalid, or an existing
 * entry already belongs to another owner.
 */
export function recordPrecommitUserPipelineOwnerDurable(
  pipelineId: string,
  owner: string,
): PrecommitUserPipelineOwnerResult {
  const normalizedOwner = canonicalOwnerToken(owner);
  if (normalizedOwner === null) {
    return {
      ok: false,
      reason: 'invalid_owner',
      message: 'Invalid workflow owner context.',
    };
  }
  // The sidecar holds every definition. Reading it before taking the lock
  // would let an import erase a concurrent first-use binding on another ID.
  const locked =
    withStoredPipelineDefinitionLock<PrecommitUserPipelineOwnerResult>(() => ({
      ok: true,
      value: prepareOwnerUnderLock(pipelineId, normalizedOwner),
    }));
  return locked.ok
    ? locked.value
    : { ok: false, reason: 'write_failed', message: locked.message };
}

function prepareOwnerUnderLock(
  pipelineId: string,
  normalizedOwner: string,
): PrecommitUserPipelineOwnerResult {
  const metadata = readMetadataFile();
  if (metadata.unreadable === true) {
    return {
      ok: false,
      reason: 'unreadable',
      message: PIPELINE_METADATA_UNREADABLE_MESSAGE,
    };
  }
  const key = userPipelineKey(pipelineId);
  const previous = metadata.entries[key];
  if (previous?.owner !== undefined && previous.owner !== normalizedOwner) {
    return {
      ok: false,
      reason: 'owner_conflict',
      message: 'The workflow already belongs to another owner.',
    };
  }
  if (previous?.owner === normalizedOwner) {
    return confirmRequiredMetadataWrite('unchanged')
      ? { ok: true, restore: (): void => undefined }
      : {
          ok: false,
          reason: 'write_failed',
          message: 'The workflow owner could not be confirmed on disk.',
        };
  }
  metadata.entries[key] = { ...previous, owner: normalizedOwner };
  const outcome = metadataStore.write(metadata);
  const restore = (): void => {
    const restored = underWriterLock(() => {
      const current = readMetadataFile();
      if (current.unreadable === true) return 'unreadable';
      if (previous === undefined) delete current.entries[key];
      else current.entries[key] = previous;
      return metadataStore.write(current);
    });
    if (restored === 'unreadable')
      throw new Error(PIPELINE_METADATA_UNREADABLE_MESSAGE);
    if (!confirmRequiredMetadataWrite(restored))
      throw new Error('The previous workflow metadata could not be confirmed.');
  };
  if (confirmRequiredMetadataWrite(outcome)) return { ok: true, restore };
  if (outcome === 'unflushed') {
    try {
      restore();
    } catch {
      // Best-effort undo when the flush already failed.
    }
  }
  return {
    ok: false,
    reason: 'write_failed',
    message: 'The workflow owner could not be recorded.',
  };
}

/**
 * Revision-independent durable owner confirmation for committed install and
 * upsert recovery (CAN-8244 phase 01h3). Survives downgrades and older-build
 * edits at newer revisions without overwriting a different existing owner.
 */
export function confirmCommittedUserPipelineOwnerDurable(
  pipelineId: string,
  owner: string,
): ConfirmCommittedUserPipelineOwnerResult {
  const normalizedOwner = canonicalOwnerToken(owner);
  if (normalizedOwner === null) {
    return {
      ok: false,
      reason: 'invalid_owner',
      message: 'Invalid workflow owner context.',
    };
  }
  const locked =
    withStoredPipelineDefinitionLock<ConfirmCommittedUserPipelineOwnerResult>(
      () => {
        const metadata = readMetadataFile();
        if (metadata.unreadable === true) {
          return {
            ok: true,
            value: {
              ok: false,
              reason: 'unreadable',
              message: PIPELINE_METADATA_UNREADABLE_MESSAGE,
            },
          };
        }
        const key = userPipelineKey(pipelineId);
        const previous = metadata.entries[key];
        if (
          previous?.owner !== undefined &&
          previous.owner !== normalizedOwner
        ) {
          return {
            ok: true,
            value: {
              ok: false,
              reason: 'owner_conflict',
              message: 'The workflow already belongs to another owner.',
            },
          };
        }
        const outcome =
          previous?.owner === normalizedOwner
            ? 'unchanged'
            : writeUnderLock({
                ...metadata,
                entries: {
                  ...metadata.entries,
                  [key]: { ...previous, owner: normalizedOwner },
                },
              });
        return {
          ok: true,
          value: confirmRequiredMetadataWrite(outcome)
            ? { ok: true }
            : {
                ok: false,
                reason: 'write_failed',
                message: 'The workflow owner could not be confirmed on disk.',
              },
        };
      },
    );
  return locked.ok
    ? locked.value
    : { ok: false, reason: 'write_failed', message: locked.message };
}

export type UserPipelineMarkerWriteResult =
  | 'written'
  | 'unchanged'
  | 'newer_revision'
  | 'unreadable'
  | 'write_failed'
  | 'restore_unconfirmed';

/** Preserve the last known author of a legacy workflow before changing its marker. */
function appendWorkflowWrite(
  previous: PipelineLocalMetadata | undefined,
  event: WorkflowProvenanceEvent,
): WorkflowProvenanceLog {
  if (event.change === 'created')
    return appendWorkflowProvenanceEvent(undefined, event);
  let log = previous?.workflowProvenance;
  if (log === undefined) {
    log = appendWorkflowProvenanceEvent(
      undefined,
      workflowProvenanceEvent(
        'created',
        { actor: { kind: 'system', reason: 'migration' }, via: 'desktop' },
        { at: event.at },
      ),
    );
    const marker = previous?.agentAuthor;
    if (marker && Number.isFinite(Date.parse(marker.recordedAt))) {
      log = appendWorkflowProvenanceEvent(
        log,
        workflowProvenanceEvent(
          'created',
          workflowAuthorForAgentChat(marker.chat),
          { at: marker.recordedAt },
        ),
      );
    }
  }
  return appendWorkflowProvenanceEvent(log, event);
}

function confirmRequiredMetadataWrite(
  outcome: PipelineLocalMetadataWriteOutcome | 'unchanged',
): boolean {
  if (outcome === 'written') return true;
  if (outcome !== 'unflushed' && outcome !== 'unchanged') return false;
  try {
    confirmPipelineLocalMetadataDurability();
    return true;
  } catch {
    return false;
  }
}

/** Runs a synchronous sidecar effect only for a verified committed revision. */
export function withCurrentUserPipelineRevision<T>(
  pipelineId: string,
  revision: number,
  apply: () => T,
): T | 'unreadable' | 'newer_revision' {
  if (!Number.isSafeInteger(revision) || revision <= 0) return 'unreadable';
  const locked = withStoredPipelineDefinitionLock<
    T | 'unreadable' | 'newer_revision'
  >(() => {
    const status = readStoredPipelineIndexStatus();
    if (status !== 'ok' && status !== 'missing')
      return { ok: true, value: 'unreadable' };
    const stored = inspectStoredPipelineDocument(pipelineId);
    if (stored.kind === 'unreadable') return { ok: true, value: 'unreadable' };
    if (stored.kind !== 'stored' || stored.revision !== revision)
      return { ok: true, value: 'newer_revision' };
    return { ok: true, value: apply() };
  });
  return locked.ok ? locked.value : 'unreadable';
}

/** Sets the agent marker, or clears it and the native grant on a person save. */
export function setUserPipelineAgentAuthorIfCurrent(
  pipelineId: string,
  author: PipelineAgentAuthor | null,
  expected: {
    readonly revision: number;
    readonly requireDurable?: true;
    readonly restoreProvenance?: { readonly log?: WorkflowProvenanceLog };
    readonly committedInstallEvent?: WorkflowProvenanceEvent;
    readonly preservePending?: true;
    readonly provenance?: {
      readonly author: WorkflowProvenanceAuthor;
      readonly previousName: string | undefined;
      readonly savedName: string;
      readonly savedAt: string;
    };
  },
  owner?: string,
): UserPipelineMarkerWriteResult {
  const result = withCurrentUserPipelineRevision<UserPipelineMarkerWriteResult>(
    pipelineId,
    expected.revision,
    () => {
      const metadata = readMetadataFile();
      if (metadata.unreadable === true) return 'unreadable';
      const key = userPipelineKey(pipelineId);
      const previous = metadata.entries[key];
      if (
        expected.committedInstallEvent &&
        previous?.workflowInstallRevision === expected.revision
      )
        return confirmRequiredMetadataWrite('unchanged')
          ? 'unchanged'
          : 'write_failed';
      const {
        agentAuthor,
        nativeGrant,
        personApprovedDigest,
        personAuthoredAt,
        personAuthoredContentHash,
        ...rest
      } = previous ?? {};
      void agentAuthor;
      const expectedAuthor = normalizeEntry({
        agentAuthor: author,
      }).agentAuthor;
      if (author !== null && expectedAuthor === undefined)
        return 'write_failed';
      const next = {
        ...rest,
        // CAN-7228: an agent's write ends a person's takeover; theirs keeps it.
        ...(author === null &&
        personAuthoredAt !== undefined &&
        personAuthoredContentHash !== undefined
          ? { personAuthoredAt, personAuthoredContentHash }
          : {}),
        ...(author === null && personApprovedDigest !== undefined
          ? { personApprovedDigest }
          : {}),
        ...(owner === undefined ? {} : { owner }),
        ...(expectedAuthor === undefined
          ? {}
          : { agentAuthor: expectedAuthor }),
        ...(expectedAuthor !== undefined && nativeGrant !== undefined
          ? { nativeGrant }
          : {}),
      };
      if (expected.preservePending) next.markerWritePending = true;
      else if (expected.requireDurable) delete next.markerWritePending;
      const provenance = expected.provenance;
      if (provenance) {
        const change =
          provenance.previousName === undefined
            ? 'created'
            : provenance.author.actor.kind === 'person' &&
                agentAuthor &&
                expectedAuthor === undefined
              ? 'made_yours'
              : provenance.previousName !== provenance.savedName
                ? 'renamed'
                : 'edited';
        next.workflowProvenance = appendWorkflowWrite(
          previous,
          workflowProvenanceEvent(change, provenance.author, {
            at: provenance.savedAt,
          }),
        );
      }
      if (expected.restoreProvenance) {
        const log = expected.restoreProvenance.log;
        if (log) next.workflowProvenance = log;
        else delete next.workflowProvenance;
      }
      if (expected.committedInstallEvent) {
        next.workflowProvenance = appendWorkflowWrite(
          previous,
          expected.committedInstallEvent,
        );
        next.workflowInstallRevision = expected.revision;
      }
      if (isDeepStrictEqual(previous ?? {}, next))
        return !expected.requireDurable ||
          confirmRequiredMetadataWrite('unchanged')
          ? 'unchanged'
          : 'write_failed';
      metadata.entries[key] = next;
      const outcome = writeUnderLock(metadata);
      if (expected.requireDurable) {
        if (confirmRequiredMetadataWrite(outcome)) return 'written';
        if (outcome !== 'unflushed') return 'write_failed';
        // Restore the prior metadata before the definition writer compensates.
        if (previous === undefined) delete metadata.entries[key];
        else metadata.entries[key] = previous;
        return confirmRequiredMetadataWrite(writeUnderLock(metadata))
          ? 'write_failed'
          : 'restore_unconfirmed';
      }
      const readBack = readMetadataFile();
      return readBack.unreadable !== true &&
        isDeepStrictEqual(readBack.entries[key] ?? {}, next)
        ? 'written'
        : 'write_failed';
    },
  );
  if (
    expected.requireDurable &&
    (result === 'written' || result === 'unchanged')
  )
    unconfirmedMarkers.delete(pipelineId);
  return result;
}

const unconfirmedMarkers = new Set<string>();

/**
 * Refuses runs of a workflow whose routed save left its author unconfirmed
 * (CAN-7507), as a required marker's finalize does in process, until a later
 * durable save records it.
 */
export function recordUserPipelineMarkerUnconfirmed(pipelineId: string): void {
  unconfirmedMarkers.add(pipelineId);
}

// An unreadable sidecar may still contain owners and pending agent writes.
const PIPELINE_METADATA_UNREADABLE_MESSAGE =
  'Couldn’t read workflow metadata. Restore pipeline-local-metadata.json from a compatible backup or contact support.';

export function pipelineMarkerRefusalMessage(
  definitionId: string,
): string | undefined {
  const metadata = readMetadataFile();
  if (metadata.unreadable === true) return PIPELINE_METADATA_UNREADABLE_MESSAGE;
  if (
    unconfirmedMarkers.has(definitionId) ||
    metadata.entries[userPipelineKey(definitionId)]?.markerWritePending === true
  )
    return 'The workflow save could not be confirmed. Save the workflow again before running it.';
  return undefined;
}

type DefinitionFinalizer = NonNullable<StoredPipelineWriteOptions['finalize']>;
type RequiredMarkerWrite = Pick<StoredPipelineWriteOptions, 'prepare'> & {
  finalize: DefinitionFinalizer;
};
const requiredMarker = new AsyncLocalStorage<{ write?: RequiredMarkerWrite }>();

function prepareUserMarkerWrite(
  id: string,
  owner?: string,
): ReturnType<NonNullable<StoredPipelineWriteOptions['prepare']>> {
  const normalizedOwner =
    owner === undefined ? undefined : canonicalOwnerToken(owner);
  if (owner !== undefined && normalizedOwner === null) {
    return {
      ok: false,
      reason: 'finalization_failed',
      message: 'Invalid workflow owner context.',
    };
  }
  const metadata = readMetadataFile();
  const key = userPipelineKey(id);
  const entry = metadata.entries[key];
  if (metadata.unreadable !== true) {
    if (
      normalizedOwner !== undefined &&
      entry?.owner !== undefined &&
      entry.owner !== normalizedOwner
    ) {
      return {
        ok: false,
        reason: 'finalization_failed',
        message: 'The workflow already belongs to another owner.',
      };
    }
    const stampedOwner =
      normalizedOwner !== undefined &&
      normalizedOwner !== null &&
      entry?.owner === undefined
        ? normalizedOwner
        : undefined;
    const unchanged =
      entry?.markerWritePending === true && stampedOwner === undefined;
    if (!unchanged) {
      metadata.entries[key] = {
        ...entry,
        ...(stampedOwner === undefined ? {} : { owner: stampedOwner }),
        markerWritePending: true,
      };
    }
    const outcome = unchanged ? 'unchanged' : writeUnderLock(metadata);
    const restore = (): void => {
      if (unchanged) return;
      const current = readMetadataFile();
      if (entry === undefined) delete current.entries[key];
      else current.entries[key] = entry;
      if (!confirmRequiredMetadataWrite(writeUnderLock(current)))
        throw new Error(
          'The previous workflow metadata could not be confirmed.',
        );
    };
    if (confirmRequiredMetadataWrite(outcome))
      return { ok: true, value: restore };
    if (outcome === 'unflushed') restore();
  }
  return {
    ok: false,
    reason: 'finalization_failed',
    message:
      metadata.unreadable === true
        ? PIPELINE_METADATA_UNREADABLE_MESSAGE
        : 'The workflow’s author could not be recorded.',
  };
}

export function withRequiredUserPipelineMarker<T>(
  author: PipelineAgentAuthor | null,
  owner: string | undefined,
  run: () => T,
  preservePending?: true,
  provenance?: WorkflowProvenanceAuthor,
  restoreProvenance?: { readonly log?: WorkflowProvenanceLog },
): T {
  const finalize: DefinitionFinalizer = (saved, previousName) => {
    const result = setUserPipelineAgentAuthorIfCurrent(
      saved.id,
      author,
      {
        revision: saved.revision,
        requireDurable: true,
        preservePending,
        restoreProvenance,
        ...(provenance && {
          provenance: {
            author: provenance,
            previousName,
            savedName: saved.name,
            savedAt: saved.updatedAt,
          },
        }),
      },
      owner,
    );
    if (result === 'written' || result === 'unchanged')
      return { ok: true, value: undefined };
    if (result === 'restore_unconfirmed') {
      unconfirmedMarkers.add(saved.id);
      return {
        ok: false,
        reason: 'finalization_unconfirmed',
        message: 'The workflow save could not be confirmed.',
      };
    }
    return {
      ok: false,
      reason: 'finalization_failed',
      message:
        result === 'unreadable' && !isPipelineLocalMetadataReadable()
          ? PIPELINE_METADATA_UNREADABLE_MESSAGE
          : 'The workflow’s author could not be recorded.',
    };
  };
  return requiredMarker.run(
    {
      write: {
        prepare: (id) => prepareUserMarkerWrite(id, owner),
        finalize,
      },
    },
    run,
  );
}

export function takeRequiredUserPipelineMarkerWrite():
  | RequiredMarkerWrite
  | undefined {
  const scope = requiredMarker.getStore();
  if (!scope) return undefined;
  const write = scope.write;
  delete scope.write;
  return write;
}

/**
 * A person's authorship of a pipeline's content (CAN-7228): when they saved
 * it, and the digest of what they saved.
 */
export interface PersonAuthorship {
  at: string;
  contentHash: string;
}

/** The pipeline's person authorship, if it has one. */
export function userPipelinePersonAuthorship(
  pipelineId: string,
): PersonAuthorship | undefined {
  const entry = readMetadataFile().entries[userPipelineKey(pipelineId)];
  return entry?.personAuthoredAt !== undefined &&
    entry.personAuthoredContentHash !== undefined
    ? {
        at: entry.personAuthoredAt,
        contentHash: entry.personAuthoredContentHash,
      }
    : undefined;
}

/**
 * Records that a person wrote the pipeline's content, whose digest is
 * `contentHash`, now (CAN-7228), after their editor save commits.
 */
export async function recordUserPipelinePersonAuthored(
  pipelineId: string,
  contentHash: string,
): Promise<void> {
  await updateUserPipelineMetadata(pipelineId, [
    { kind: 'personAuthored', at: new Date().toISOString(), contentHash },
  ]);
}

/**
 * Drops a person's authorship of the pipeline (CAN-7228): an agent wrote it,
 * or a schedule of it, after them. Returns whether it is gone when read back;
 * the store logs a failed write instead of throwing.
 */
export async function clearUserPipelinePersonAuthored(
  pipelineId: string,
): Promise<boolean> {
  const result = await updateUserPipelineMetadata(pipelineId, [
    { kind: 'clearPersonAuthored' },
  ]);
  // An unreadable store reads as empty: that is no proof the stamp is gone.
  return metadataUpdateLanded(result) && !result.entry?.personAuthoredAt;
}

/**
 * Puts back a person's authorship that an agent's schedule write cleared
 * before it failed to land (CAN-7228), unless anything wrote it since.
 */
export async function restoreUserPipelinePersonAuthored(
  pipelineId: string,
  authorship: PersonAuthorship,
): Promise<void> {
  await updateUserPipelineMetadata(pipelineId, [
    {
      kind: 'restorePersonAuthored',
      at: authorship.at,
      contentHash: authorship.contentHash,
    },
  ]);
}

/**
 * Whether a person's takeover read at `personAuthoredAt` still holds for a
 * run that admitted content with digest `admittedContentHash` (CAN-7228): no
 * agent marker, the same stamp, and exactly the content the person saved.
 * Any later write of other content fails it, whoever wrote it.
 */
export function personTakeoverHolds(
  pipelineId: string,
  personAuthoredAt: string,
  admittedContentHash: string,
): boolean {
  const entry = readMetadataFile().entries[userPipelineKey(pipelineId)];
  return (
    entry?.agentAuthor === undefined &&
    entry?.personAuthoredAt === personAuthoredAt &&
    entry.personAuthoredContentHash === admittedContentHash
  );
}

/**
 * Records a routed write's owner in one write before its commit, and reports
 * how that write ended (CAN-7507). With no owner, as for an edit, the stored
 * owner is kept. An agent's write is marked pending, as an in-process marker
 * write's prepare marks it, so its content stays refused for runs until its
 * author is recorded once it answers; whether it was pending already is
 * reported too. A person's approval and authorship are left as they are.
 */
export function recordUserPipelineOwnerReported(
  pipelineId: string,
  record: { readonly owner?: string; readonly markPending?: true },
): {
  readonly outcome: PipelineLocalMetadataWriteOutcome;
  readonly wasPending: boolean;
} {
  let wasPending = false;
  const outcome = underWriterLock(() =>
    metadataStore.updateUserPipelineReported(pipelineId, (entry) => {
      wasPending = entry.markerWritePending === true;
      const owned =
        record.owner === undefined ? entry : { ...entry, owner: record.owner };
      return record.markPending
        ? { ...owned, markerWritePending: true }
        : owned;
    }),
  );
  return { outcome, wasPending };
}

/**
 * Takes back the pending mark a routed agent write set before a commit its
 * daemon refused, so the workflow runs as it did (CAN-7507). A mark that
 * can't be taken back stays, and the workflow stays refused for runs.
 */
export function clearUserPipelineMarkerWritePending(pipelineId: string): void {
  underWriterLock(() =>
    metadataStore.updateUserPipelineReported(pipelineId, (entry) => {
      const { markerWritePending, ...rest } = entry;
      void markerWritePending;
      return rest;
    }),
  );
}

/**
 * A person's **Approve for schedules** of content an agent wrote last
 * (CAN-5782): one write records the approval and clears the agent author,
 * so neither lands without the other, and makes the content the person's
 * (CAN-7228). Callers have checked that no native grant would be dropped.
 */
export async function recordPersonApprovalTakeover(
  pipelineId: string,
  approval: PipelinePersonApproval,
  via: WorkflowProvenanceVia,
  previous: PipelineLocalMetadata,
): Promise<void> {
  // A legacy agent author's provenance names its chat as only main can.
  const migratedAuthor =
    previous.agentAuthor && previous.workflowProvenance === undefined
      ? workflowAuthorForAgentChat(previous.agentAuthor.chat)
      : undefined;
  await updateUserPipelineMetadata(
    pipelineId,
    [
      {
        kind: 'approvalTakeover',
        at: new Date().toISOString(),
        approval: { ...approval },
        via,
        ...(migratedAuthor && {
          migratedAuthor: CanopyJsonValueSchema.parse(migratedAuthor),
        }),
      },
    ],
    approval.revision,
  );
}

/**
 * Records, or with `null` clears, a person's approval of the pipeline's
 * content for timed fires (CAN-5782). Main alone writes it, through
 * `pipeline-person-approval.ts`, which checks the stored revision first.
 */
export async function setUserPipelinePersonApproval(
  pipelineId: string,
  approval: PipelinePersonApproval | null,
  expectedRevision?: number,
): Promise<UserPipelineMetadataUpdate> {
  return updateUserPipelineMetadata(
    pipelineId,
    [{ kind: 'personApproval', approval: approval && { ...approval } }],
    expectedRevision,
  );
}

/**
 * Records, or with `null` clears, the native grant of the automation that
 * owns the pipeline (CAN-5479). Main alone writes it, when it generates the
 * pipeline from the automation's chat action; never from a request body.
 */
export async function setUserPipelineNativeGrant(
  pipelineId: string,
  grant: PipelineNativeGrant | null,
): Promise<void> {
  await updateUserPipelineMetadata(pipelineId, [nativeGrantPatch(grant)]);
}

export function nativeGrantPatch(
  grant: PipelineNativeGrant | null,
): PipelineDefinitionMetadataPatch {
  return {
    kind: 'nativeGrant',
    grant: grant as unknown as CanopyJsonValue | null,
  };
}

/**
 * Records, or with `null` clears, the selections the automation's pipeline's
 * `chat_plugins` defaults stand for (CAN-5479). Main alone writes them, when
 * it generates the pipeline.
 */
export async function setUserPipelineChatPluginDefaults(
  pipelineId: string,
  defaults: readonly ChatPluginDefault[] | null,
): Promise<void> {
  await updateUserPipelineMetadata(pipelineId, [
    chatPluginDefaultsPatch(defaults),
  ]);
}

export function chatPluginDefaultsPatch(
  defaults: readonly ChatPluginDefault[] | null,
): PipelineDefinitionMetadataPatch {
  return {
    kind: 'chatPluginDefaults',
    defaults: defaults && (defaults as unknown as CanopyJsonValue[]),
  };
}

/** `null` clears the owning automation (CAN-4551). */
export async function setUserPipelineOwnerAutomation(
  pipelineId: string,
  automationId: string | null,
): Promise<void> {
  await updateUserPipelineMetadata(pipelineId, [
    { kind: 'ownerAutomation', automationId },
  ]);
}

/**
 * CAN-5782: what a cleared owner marker leaves on a pipeline that stays.
 * `agentHidden` keeps an Orchestrator prompt hidden from denied agents.
 */
export interface ReleasedOwnerFacts {
  agentHidden: boolean;
  /** The removed last schedule's run values; absent keeps any stored. */
  lastScheduleValues?: WorkflowScheduleValues;
}

/**
 * CAN-5782: clears the owner marker of a pipeline that stays, and marks it
 * a workflow page, in one write: nothing reads the pipeline without its
 * owner and still a workflow page in between. Returns whether the write is
 * read back; a write this store failed (it logs and never throws) is not.
 */
export async function releaseUserPipelineOwnerAutomation(
  pipelineId: string,
  facts: ReleasedOwnerFacts,
): Promise<boolean> {
  const { entry: written } = await updateUserPipelineMetadata(pipelineId, [
    {
      kind: 'releaseOwnerAutomation',
      agentHidden: facts.agentHidden,
      ...(facts.lastScheduleValues && {
        lastScheduleValues:
          facts.lastScheduleValues as unknown as CanopyJsonValue,
      }),
    },
  ]);
  return (
    written?.workflowPage === true &&
    written.ownerAutomationId === undefined &&
    (!facts.agentHidden || written.agentHidden === true) &&
    (facts.lastScheduleValues === undefined ||
      written.lastScheduleValues !== undefined)
  );
}

/**
 * CAN-5782: marks a pipeline a workflow page (a second schedule targets
 * it). A schedule writing it again drops the last removed one's values.
 */
export async function markUserPipelineWorkflowPage(
  pipelineId: string,
): Promise<void> {
  await updateUserPipelineMetadata(pipelineId, [{ kind: 'workflowPage' }]);
}

/**
 * CAN-6065: hides an Orchestrator pipeline from denied agents by the
 * pipeline itself (`agentHidden`), not by the record its owner marker
 * names. Returns whether the flag is read back.
 */
export async function markUserPipelineAgentHidden(
  pipelineId: string,
): Promise<boolean> {
  const { entry } = await updateUserPipelineMetadata(pipelineId, [
    { kind: 'agentHidden' },
  ]);
  return entry?.agentHidden === true;
}

/** Removes a sidecar only if the definition store confirms its absence. */
export function deleteUserPipelineLocalMetadata(
  pipelineId: string,
): 'absent' | 'present' | 'unreadable' {
  const locked = withStoredPipelineDefinitionLock<
    'absent' | 'present' | 'unreadable'
  >(() => {
    const status = readStoredPipelineIndexStatus();
    if (status !== 'ok' && status !== 'missing')
      return { ok: true, value: 'unreadable' as const };
    const presence = readStoredPipelinePresence(pipelineId);
    if (presence === 'absent') metadataStore.deleteUserPipeline(pipelineId);
    return { ok: true, value: presence };
  });
  return locked.ok ? locked.value : 'unreadable';
}

/**
 * The user definitions the file keeps an entry for (CAN-7522), or `null` when
 * the file can't be read, so a reconcile never takes it for an empty one.
 */
export async function userPipelineLocalMetadataIds(): Promise<string[] | null> {
  const result = await queryUserPipelineMetadata(undefined, 'ids');
  return result.readable ? Object.keys(result.entries) : null;
}
