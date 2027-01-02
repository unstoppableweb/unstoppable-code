import {
  authorBotModeOrigins,
  unionStoredBotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import { isDeepStrictEqual } from 'node:util';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { flushDirectorySync } from '@canopy/core-platform/directory-flush';
import { isSafeWorkspaceId } from '@canopy/core-runtime/node/identifiers';
import {
  createPipelineLocalMetadataStore,
  isInstalledWorkflowEntry,
  type PipelineLocalMetadataCodec,
  type PipelineLocalMetadataWriteOutcome,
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
import { runAgentAuthor } from '../lib/workflow-assistant-authorship';
import { workflowAuthorForAgentChat } from '../lib/workflow-provenance-author';
import {
  metadataUpdateLanded,
  queryUserPipelineMetadata,
  updateUserPipelineMetadata,
  type UserPipelineMetadataUpdate,
} from './pipeline-local-metadata-client';

export interface PipelineLocalMetadata {
  owner?: string;
  statePipelineId?: string;
  agentAuthor?: PipelineAgentAuthor;
  workflowProvenance?: WorkflowProvenanceLog;
  workflowInstallRevision?: number;
  markerWritePending?: true;
  ownerAutomationId?: string;
  nativeGrant?: PipelineNativeGrant;
  chatPluginDefaults?: ChatPluginDefault[];
  workflowPage?: true;
  agentHidden?: true;
  lastScheduleValues?: WorkflowScheduleValues;
  installStaging?: true;
  personApprovedDigest?: PipelinePersonApproval;
  installedCopy?: true;
  browserStepApproval?: PipelinePersonApproval;
  personAuthoredAt?: string;
  personAuthoredContentHash?: string;
}

export interface PipelinePersonApproval {
  contentHash: string;
  revision: number;
  packageDigest?: string;
}

export interface PipelineNativeGrantAuthority {
  approvalMode?: ApprovalMode;
  plugins?: ShareablePluginRef[];
  model?: string;
  pluginSelections?: ChatTabPluginSelections;
}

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
  if (isSafeWorkspaceId(value.statePipelineId))
    entry.statePipelineId = value.statePipelineId;
  if (
    typeof value.owner === 'string' &&
    parseWorkspaceContext(value.owner) !== null
  ) {
    entry.owner = value.owner;
  }
  if (isRecord(value.agentAuthor)) {
    const chat = normalizeChatAddress(value.agentAuthor.chat);
    const recordedAt = nonEmptyString(value.agentAuthor.recordedAt);
    const botModeOrigins = unionStoredBotModeOrigins(
      value.agentAuthor.botModeOrigins,
    );
    const { turnOrigin } = value.agentAuthor;
    if (chat && recordedAt)
      entry.agentAuthor = {
        chat,
        recordedAt,
        ...(botModeOrigins === undefined ? {} : { botModeOrigins }),
        turnOrigin:
          turnOrigin === 'local' || turnOrigin === 'remote'
            ? turnOrigin
            : 'unknown',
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
  if (value.installStaging === true) entry.installStaging = true;
  const lastScheduleValues = normalizeScheduleValues(value.lastScheduleValues);
  if (lastScheduleValues) entry.lastScheduleValues = lastScheduleValues;
  const personApprovedDigest = normalizePersonApproval(
    value.personApprovedDigest,
  );
  if (personApprovedDigest) entry.personApprovedDigest = personApprovedDigest;
  if (value.installedCopy === true) entry.installedCopy = true;
  const browserStepApproval = normalizePersonApproval(
    value.browserStepApproval,
  );
  if (browserStepApproval) entry.browserStepApproval = browserStepApproval;
  const personAuthoredAt = nonEmptyString(value.personAuthoredAt);
  const personAuthoredContentHash = nonEmptyString(
    value.personAuthoredContentHash,
  );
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

export const pipelineLocalMetadataCodec: PipelineLocalMetadataCodec<PipelineLocalMetadata> =
  { normalizeEntry, userPipelineKey };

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

function confirmPipelineLocalMetadataDurability(): void {
  flushDirectorySync(path.dirname(getPipelineLocalMetadataFilePath()));
}

function readMetadataFile(): ReturnType<typeof metadataStore.read> {
  return metadataStore.read();
}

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

export const WORKFLOW_STATE_UNAVAILABLE =
  "Couldn't keep this workflow's saved data. Try updating again.";

function ownedStatePipelineId(
  metadata: ReturnType<typeof readMetadataFile>,
  pipelineId: string,
  owner: string,
): string | undefined {
  const entry = metadata.entries[userPipelineKey(pipelineId)];
  if (metadata.unreadable || entry?.owner !== owner) return undefined;
  const stateId = entry.statePipelineId ?? pipelineId;
  if (!isSafeWorkspaceId(stateId)) return undefined;
  const stateOwner = metadata.entries[userPipelineKey(stateId)]?.owner;
  return stateOwner === undefined || stateOwner === owner ? stateId : undefined;
}

export function canInheritUserPipelineState(
  previousPipelineId: string,
  owner: string,
): boolean {
  return (
    ownedStatePipelineId(readMetadataFile(), previousPipelineId, owner) !==
    undefined
  );
}

export function inheritUserPipelineState(
  previousPipelineId: string,
  pipelineId: string,
): boolean {
  let inherited = false;
  const outcome = underWriterLock(() => {
    const metadata = readMetadataFile();
    const owner = metadata.entries[userPipelineKey(pipelineId)]?.owner;
    const statePipelineId =
      owner === undefined
        ? undefined
        : ownedStatePipelineId(metadata, previousPipelineId, owner);
    if (statePipelineId === undefined) return 'failed';
    inherited = true;
    const installed = isInstalledWorkflowEntry(
      metadata.entries[userPipelineKey(previousPipelineId)],
    );
    return metadataStore.updateUserPipelineReported(pipelineId, (entry) => ({
      ...entry,
      statePipelineId,
      ...(installed ? { installedCopy: true } : {}),
    }));
  });
  return inherited && confirmRequiredMetadataWrite(outcome);
}

export function markUserPipelineInstallStaging(pipelineId: string): boolean {
  return confirmRequiredMetadataWrite(
    underWriterLock(() =>
      metadataStore.updateUserPipelineReported(pipelineId, (entry) => ({
        ...entry,
        installStaging: true,
      })),
    ),
  );
}

export function clearUserPipelineInstallStaging(pipelineId: string): boolean {
  return confirmRequiredMetadataWrite(
    underWriterLock(() =>
      metadataStore.updateUserPipelineReported(pipelineId, (entry) => {
        const rest = { ...entry };
        delete rest.installStaging;
        return rest;
      }),
    ),
  );
}

export function releaseUserPipelineInstallStaging(pipelineId: string): void {
  underWriterLock(() => {
    const status = readStoredPipelineIndexStatus();
    if (status !== 'ok' && status !== 'missing') return 'unreadable';
    if (readStoredPipelinePresence(pipelineId) !== 'absent') return 'failed';
    const entry = readMetadataFile().entries[userPipelineKey(pipelineId)];
    if (
      entry === undefined ||
      Object.keys(entry).some((key) => key !== 'installStaging')
    )
      return 'failed';
    metadataStore.deleteUserPipeline(pipelineId);
    return 'written';
  });
}

export function userPipelineLocalMetadataSnapshot(): (
  pipelineId: string,
) => PipelineLocalMetadata {
  const { entries } = readMetadataFile();
  return (pipelineId) => entries[userPipelineKey(pipelineId)] ?? {};
}

export function recordUserPipelineOwner(
  pipelineId: string,
  owner: string,
): void {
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
    } catch {}
  }
  return {
    ok: false,
    reason: 'write_failed',
    message: 'The workflow owner could not be recorded.',
  };
}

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
      if (
        expectedAuthor &&
        (agentAuthor?.turnOrigin === 'remote' ||
          (agentAuthor?.turnOrigin === 'unknown' &&
            expectedAuthor.turnOrigin === 'local'))
      )
        expectedAuthor.turnOrigin = agentAuthor.turnOrigin;
      const wrote = authorBotModeOrigins(runAgentAuthor(agentAuthor));
      if (expectedAuthor && wrote && !expected.restoreProvenance)
        expectedAuthor.botModeOrigins = unionStoredBotModeOrigins(
          wrote,
          expectedAuthor.botModeOrigins,
        );
      const next = {
        ...rest,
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

export function recordUserPipelineMarkerUnconfirmed(pipelineId: string): void {
  unconfirmedMarkers.add(pipelineId);
}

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

export function authorAfterAgentSave(
  definitionId: string,
): { author: PipelineAgentAuthor | null } | { refusal: string } {
  const refusal = pipelineMarkerRefusalMessage(definitionId);
  if (refusal !== undefined) return { refusal };
  const author =
    readMetadataFile().entries[userPipelineKey(definitionId)]?.agentAuthor;
  return { author: author && author.turnOrigin !== 'local' ? author : null };
}

export interface PersonAuthorship {
  at: string;
  contentHash: string;
}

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

export async function recordUserPipelinePersonAuthored(
  pipelineId: string,
  contentHash: string,
): Promise<void> {
  await updateUserPipelineMetadata(pipelineId, [
    { kind: 'personAuthored', at: new Date().toISOString(), contentHash },
  ]);
}

export async function clearUserPipelinePersonAuthored(
  pipelineId: string,
): Promise<boolean> {
  const result = await updateUserPipelineMetadata(pipelineId, [
    { kind: 'clearPersonAuthored' },
  ]);
  return metadataUpdateLanded(result) && !result.entry?.personAuthoredAt;
}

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

export function clearUserPipelineMarkerWritePending(pipelineId: string): void {
  underWriterLock(() =>
    metadataStore.updateUserPipelineReported(pipelineId, (entry) => {
      const { markerWritePending, ...rest } = entry;
      void markerWritePending;
      return rest;
    }),
  );
}

export async function recordPersonApprovalTakeover(
  pipelineId: string,
  approval: PipelinePersonApproval,
  via: WorkflowProvenanceVia,
  previous: PipelineLocalMetadata,
  options: { readonly releaseGrant?: boolean } = {},
): Promise<void> {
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
      ...(options.releaseGrant === true ? [nativeGrantPatch(null)] : []),
    ],
    approval.revision,
  );
}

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

export async function recordBrowserStepApproval(
  pipelineId: string,
  approval: PipelinePersonApproval,
): Promise<UserPipelineMetadataUpdate> {
  return updateUserPipelineMetadata(
    pipelineId,
    [{ kind: 'browserStepApproval', approval: { ...approval } }],
    approval.revision,
  );
}

export function nativeGrantPatch(
  grant: PipelineNativeGrant | null,
): PipelineDefinitionMetadataPatch {
  return {
    kind: 'nativeGrant',
    grant: grant as unknown as CanopyJsonValue | null,
  };
}

export function chatPluginDefaultsPatch(
  defaults: readonly ChatPluginDefault[] | null,
): PipelineDefinitionMetadataPatch {
  return {
    kind: 'chatPluginDefaults',
    defaults: defaults && (defaults as unknown as CanopyJsonValue[]),
  };
}

export async function setUserPipelineOwnerAutomation(
  pipelineId: string,
  automationId: string | null,
): Promise<void> {
  await updateUserPipelineMetadata(pipelineId, [
    { kind: 'ownerAutomation', automationId },
  ]);
}

export interface ReleasedOwnerFacts {
  agentHidden: boolean;
  lastScheduleValues?: WorkflowScheduleValues;
}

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

export async function markUserPipelineWorkflowPage(
  pipelineId: string,
): Promise<void> {
  await updateUserPipelineMetadata(pipelineId, [{ kind: 'workflowPage' }]);
}

export async function markUserPipelineInstalledCopy(
  pipelineId: string,
): Promise<boolean> {
  const { entry } = await updateUserPipelineMetadata(pipelineId, [
    { kind: 'installedCopy' },
  ]);
  return entry?.installedCopy === true;
}

export async function markUserPipelineAgentHidden(
  pipelineId: string,
): Promise<boolean> {
  const { entry } = await updateUserPipelineMetadata(pipelineId, [
    { kind: 'agentHidden' },
  ]);
  return entry?.agentHidden === true;
}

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

export async function userPipelineLocalMetadataIds(): Promise<string[] | null> {
  const result = await queryUserPipelineMetadata(undefined, 'ids');
  return result.readable ? Object.keys(result.entries) : null;
}
