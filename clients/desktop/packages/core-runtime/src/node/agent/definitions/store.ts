import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  AGENT_MODEL_PREFIX,
  MAX_SHARED_AGENT_INSTRUCTIONS_BYTES,
  isAgentDefaultBaseModel,
  isValidSharedAgentModelId,
  validateSharedAgentDocument,
} from '@canopy/protocol/agents';
import {
  readSelectionRefOwner,
  selectionRefOwnerKey,
  withSelectionRefOwner,
} from '@canopy/protocol/plugins';
import {
  isTryItCapabilityArray,
  normalizeTryItCapabilities,
} from '@canopy/protocol/try-it';
import {
  CoreAgentDefinitionSchema,
  type CoreAgentDefinition,
  type CoreAgentDefinitionsDeleteParams,
  type CoreAgentDefinitionsDeleteResult,
  type CoreAgentDefinitionsDetectPublicParams,
  type CoreAgentDefinitionsImportPublicParams,
  type CoreAgentDefinitionsImportPublicResult,
  type CoreAgentDefinitionsImportReadinessParams,
  type CoreAgentDefinitionsImportReadinessResult,
  type CoreAgentDefinitionsPublicImportReadinessParams,
  type CoreAgentDefinitionsPublicImportReadinessResult,
  type CoreAgentDefinitionsRemovedProvenance,
  type CoreAgentDefinitionsSaveParams,
  type CoreAgentDefinitionsUninstallPublicParams,
  type CoreAgentDefinitionsUninstallPublicResult,
  type CoreAgentPackageEnvironmentRequirement,
  type CoreAgentPackageEvaluatedRequirement,
  type CoreAgentPackageRequirementAvailability,
  type CoreAgentPluginSelections,
  type CoreAgentSharedDocument,
  type CoreAgentSharingDetail,
} from '@canopy/protocol/canopy-core';
import type { PlatformOperatingSystem } from '../../../platform/platform-services';
import { CanopyOperationError } from '../../../runtime/errors';
import { validateId } from '../../identifiers';
import { findPackageInstallByAgentId } from '../../pipeline/package-installs/read';

const FILE_VERSION = 1;
const AGENT_MODELS_FILE_NAME = 'agent-models.json';
const DEFAULT_BRAND_INTERNAL_NAME = 'canopy';
const MAX_LISTED_AGENTS = 2_000;

export type AgentDefinitionChangeReason =
  | 'saved'
  | 'deleted'
  | 'imported_public'
  | 'uninstalled_public'
  | 'updated';

export interface AgentDefinitionChangeEvent {
  readonly reason: AgentDefinitionChangeReason;
  readonly agentId: string | null;
  readonly changedAt: string;
}

export interface AgentDefinitionsStoreOptions {
  readonly dataRoot: string;
  readonly isBaseModelSelectable?: (baseModel: string) => boolean;
  readonly brandInternalName?: string;
  readonly normalizePluginSelections?: (
    input: unknown,
  ) => CoreAgentPluginSelections;
  readonly now?: () => string;
  readonly onChange?: (event: AgentDefinitionChangeEvent) => void;
}

const MAX_AGENT_DEFINITION_ID_LENGTH = 512;
const MAX_AGENT_DEFINITION_NAME_LENGTH = 512;
function assertValidAllocatedDefinitionIdentity(
  id: string,
  name: string,
): void {
  if (
    id.length > MAX_AGENT_DEFINITION_ID_LENGTH ||
    !isValidSharedAgentModelId(id)
  ) {
    throw invalidDefinition(
      `Agent model ID exceeds maximum length of ${String(MAX_AGENT_DEFINITION_ID_LENGTH)} characters.`,
    );
  }
  if (name.length > MAX_AGENT_DEFINITION_NAME_LENGTH) {
    throw invalidDefinition(
      `Agent name exceeds maximum length of ${String(MAX_AGENT_DEFINITION_NAME_LENGTH)} characters.`,
    );
  }
}

export interface AgentOrganizationCopyRemoveResult {
  readonly removed: boolean;
  readonly removedProvenance?: CoreAgentDefinitionsRemovedProvenance;
}

export interface AgentOrganizationCopyUpdateInput {
  readonly id: string;
  readonly detail: CoreAgentSharingDetail;
  readonly pluginSelections: CoreAgentPluginSelections;
  readonly onRecordInstall: (localId: string) => Promise<void>;
}

export interface AgentRollbackPackagedImportInput {
  readonly agentId: string;
  readonly existingBeforeImport: CoreAgentDefinition | null;
  readonly rollbackContentHash: string;
  readonly expectedImportedContentHash?: string;
  readonly resourceContextEnabled: boolean;
}

export interface AgentFinalizePackagedImportInput {
  readonly agentId: string;
  readonly installedSkillNames: readonly string[];
  readonly expectedImportedContentHash?: string;
  readonly resourceContextEnabled: boolean;
}

export interface AgentSharedImportOutcome {
  readonly agent: CoreAgentDefinition;
  readonly requestedId: string;
  readonly finalId: string;
  readonly idChanged: boolean;
  readonly existingBeforeImport: CoreAgentDefinition | null;
  readonly shouldRegisterSharedInstall: boolean;
}

export interface AgentSharedImportInput {
  readonly detail: CoreAgentSharingDetail;
  readonly pluginSelections: CoreAgentPluginSelections;
  readonly resourceContextEnabled: boolean;
  readonly authoredByCurrentAccount: () => Promise<boolean>;
  readonly onRecordInstall: (localId: string) => Promise<void>;
}

export interface AgentRemoteMetadataUpdate {
  readonly id: string;
  readonly remoteId?: string;
  readonly remoteAccountId?: string;
  readonly remoteContentHash?: string;
}

export interface AgentDefinitionsStore {
  list(options?: {
    resourceContextEnabled?: boolean;
  }): Promise<CoreAgentDefinition[]>;
  get(
    id: string,
    options?: { resourceContextEnabled?: boolean },
  ): Promise<CoreAgentDefinition | null>;
  save(params: CoreAgentDefinitionsSaveParams): Promise<CoreAgentDefinition>;
  delete(
    params: CoreAgentDefinitionsDeleteParams,
  ): Promise<CoreAgentDefinitionsDeleteResult>;
  detectPublic(
    params: CoreAgentDefinitionsDetectPublicParams,
  ): Promise<CoreAgentDefinition | null>;
  importPublic(
    params: CoreAgentDefinitionsImportPublicParams,
  ): Promise<CoreAgentDefinitionsImportPublicResult>;
  uninstallPublic(
    params: CoreAgentDefinitionsUninstallPublicParams,
  ): Promise<CoreAgentDefinitionsUninstallPublicResult>;

  normalizePluginSelections(input: unknown): CoreAgentPluginSelections;
  writeRemoteMetadata(
    update: AgentRemoteMetadataUpdate,
  ): Promise<CoreAgentDefinition | null>;
  clearRemoteMetadataByRemoteId(remoteId: string): Promise<number>;
  importShared(
    input: AgentSharedImportInput,
  ): Promise<AgentSharedImportOutcome>;
  finalizePackagedImport(
    input: AgentFinalizePackagedImportInput,
  ): Promise<CoreAgentDefinition>;
  rollbackPackagedImport(
    input: AgentRollbackPackagedImportInput,
  ): Promise<void>;
  updateOrganizationCopy(
    input: AgentOrganizationCopyUpdateInput,
  ): Promise<CoreAgentDefinition | null>;
  removeOrganizationCopy(
    id: string,
  ): Promise<AgentOrganizationCopyRemoveResult>;
}

const mutationQueues = new Map<string, Promise<void>>();

async function serializeForPath<T>(
  filePath: string,
  action: () => Promise<T>,
): Promise<T> {
  const previous = mutationQueues.get(filePath) ?? Promise.resolve();
  const operation = previous.catch(() => undefined).then(action);
  const settled = operation.then(
    () => undefined,
    () => undefined,
  );
  mutationQueues.set(filePath, settled);
  try {
    return await operation;
  } finally {
    if (mutationQueues.get(filePath) === settled) {
      mutationQueues.delete(filePath);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAgentModelIdString(value: string): boolean {
  return value.startsWith(AGENT_MODEL_PREFIX);
}

function invalidDefinition(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    code: 'core.agentDefinitions.invalidDefinition',
    message,
    retry: { kind: 'never' },
  });
}

function duplicateNameError(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    code: 'core.agentDefinitions.duplicateName',
    message,
    retry: { kind: 'never' },
  });
}

function conflictError(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    code: 'core.agentDefinitions.conflict',
    message,
    retry: { kind: 'never' },
  });
}

function unreadableFileError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.agentDefinitions.unavailable',
    message: 'agent-models.json could not be read, so it was left unchanged.',
    retry: { kind: 'never' },
  });
}

function unreadableFileReadError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.agentDefinitions.unavailable',
    message: 'agent-models.json could not be read.',
    retry: { kind: 'same_request', delayMs: 1_000 },
  });
}

function notFoundError(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: 'core.agentDefinitions.notFound',
    message,
    retry: { kind: 'never' },
  });
}

export function validateAgentDefinitionId(
  value: unknown,
  label: string,
): asserts value is string {
  if (typeof value !== 'string' || !isValidSharedAgentModelId(value)) {
    throw invalidDefinition(`Invalid ${label}: must be a valid Agent model id`);
  }
}

export function validatePublicProvenance(params: {
  externalId: string;
  contentHash: string;
}): void {
  try {
    validateId(params.externalId, 'public Agent share id');
  } catch (error) {
    throw invalidDefinition(
      error instanceof Error ? error.message : 'Invalid public Agent share id',
    );
  }
  if (typeof params.contentHash !== 'string' || !params.contentHash.trim()) {
    throw invalidDefinition('Invalid public Agent content hash');
  }
}

export function validateSharedAgentDocumentOrThrow(
  value: unknown,
): CoreAgentSharedDocument {
  const validation = validateSharedAgentDocument(value);
  if (!validation.ok) {
    throw invalidDefinition(validation.error);
  }
  return validation.document;
}

export function normalizeAgentModelSlug(input: string): string {
  const slug = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return slug || 'agent';
}

function deriveAgentModelSlug(name: string): string {
  return normalizeAgentModelSlug(name);
}

function agentModelIdFromSlug(slug: string): string {
  return `${AGENT_MODEL_PREFIX}${slug}`;
}

function slugFromAgentModelId(id: string): string {
  return id.startsWith(AGENT_MODEL_PREFIX)
    ? id.slice(AGENT_MODEL_PREFIX.length)
    : id;
}

function resolveAgentModelIdCollision(
  baseId: string,
  usedIds: Iterable<string>,
): string {
  const used = usedIds instanceof Set ? usedIds : new Set(usedIds);
  if (!used.has(baseId)) return baseId;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${baseId}_${String(suffix)}`;
    if (!used.has(candidate)) return candidate;
  }
}

function isSafeReferenceSegment(value: string): boolean {
  return (
    value !== '.' &&
    value !== '..' &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !value.includes('\0')
  );
}

function normalizeSkillSourceId(
  sourceId: string,
  brandInternalName: string,
): string | undefined {
  if (!sourceId) return undefined;
  if (
    sourceId === 'builtin' ||
    sourceId === 'builtin:app' ||
    sourceId === 'builtin/app' ||
    sourceId === `builtin:${brandInternalName}` ||
    sourceId === `builtin/${brandInternalName}`
  ) {
    return 'builtin:app';
  }
  return isSafeReferenceSegment(sourceId) ? sourceId : undefined;
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!value || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

function arrayOfStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    result.push(trimmed);
  }
  return result;
}

function portableNormalizePluginSelections(
  input: unknown,
  brandInternalName: string,
): CoreAgentPluginSelections {
  const source = isRecord(input) ? input : {};
  const collectionIds = uniqueStrings([
    ...arrayOfStrings(source.collectionIds),
    ...arrayOfStrings(source.bundleIds),
  ]);

  const skillRefs: CoreAgentPluginSelections['skillRefs'] = [];
  if (Array.isArray(source.skillRefs)) {
    const seen = new Set<string>();
    for (const entry of source.skillRefs) {
      if (!isRecord(entry)) continue;
      const rawSourceId =
        typeof entry.sourceId === 'string' ? entry.sourceId.trim() : '';
      const sourceId = normalizeSkillSourceId(rawSourceId, brandInternalName);
      const skillName =
        typeof entry.skillName === 'string' ? entry.skillName.trim() : '';
      const owner = readSelectionRefOwner(entry);
      if (
        sourceId === undefined ||
        !skillName ||
        !isSafeReferenceSegment(skillName) ||
        !owner.ok
      ) {
        continue;
      }
      const key = `${sourceId}\0${skillName}\0${selectionRefOwnerKey(owner.owner)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      skillRefs.push(
        withSelectionRefOwner({ sourceId, skillName }, owner.owner),
      );
    }
  }

  const pluginRefs: CoreAgentPluginSelections['pluginRefs'] = [];
  if (Array.isArray(source.pluginRefs)) {
    const seen = new Set<string>();
    for (const entry of source.pluginRefs) {
      if (!isRecord(entry)) continue;
      const marketplaceId =
        typeof entry.marketplaceId === 'string'
          ? entry.marketplaceId.trim()
          : '';
      const pluginName =
        typeof entry.pluginName === 'string' ? entry.pluginName.trim() : '';
      const owner = readSelectionRefOwner(entry);
      if (!marketplaceId || !pluginName || !owner.ok) continue;
      const key = `${marketplaceId}\0${pluginName}\0${selectionRefOwnerKey(owner.owner)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      pluginRefs.push(
        withSelectionRefOwner({ marketplaceId, pluginName }, owner.owner),
      );
    }
  }

  const result: CoreAgentPluginSelections = {
    collectionIds,
    skillRefs,
    pluginRefs,
  };

  if (source.mcpServerRefs !== undefined) {
    const mcpServerRefs: NonNullable<
      CoreAgentPluginSelections['mcpServerRefs']
    > = [];
    if (Array.isArray(source.mcpServerRefs)) {
      const seen = new Set<string>();
      for (const entry of source.mcpServerRefs) {
        if (!isRecord(entry)) continue;
        const serverId =
          typeof entry.serverId === 'string' ? entry.serverId.trim() : '';
        const configId =
          typeof entry.configId === 'string' ? entry.configId.trim() : '';
        const owner = readSelectionRefOwner(entry);
        if (
          !serverId ||
          !isSafeReferenceSegment(serverId) ||
          !configId ||
          !owner.ok
        ) {
          continue;
        }
        const key = `${serverId}\0${configId}\0${selectionRefOwnerKey(owner.owner)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        mcpServerRefs.push(
          withSelectionRefOwner({ serverId, configId }, owner.owner),
        );
      }
    }
    result.mcpServerRefs = mcpServerRefs;
  }

  if (source.mcpHttpAuthPreferences !== undefined) {
    const prefs: NonNullable<
      CoreAgentPluginSelections['mcpHttpAuthPreferences']
    > = [];
    if (Array.isArray(source.mcpHttpAuthPreferences)) {
      for (const entry of source.mcpHttpAuthPreferences) {
        if (!isRecord(entry)) continue;
        const { target, handler } = entry;
        if (
          handler !== 'canopy' &&
          handler !== 'provider' &&
          handler !== 'account'
        ) {
          continue;
        }
        if (!isRecord(target)) continue;
        if (
          target.kind === 'standalone' &&
          typeof target.serverId === 'string' &&
          typeof target.configId === 'string'
        ) {
          prefs.push({
            target: {
              kind: 'standalone',
              serverId: target.serverId,
              configId: target.configId,
            },
            handler,
          });
        } else if (
          target.kind === 'plugin' &&
          typeof target.marketplaceId === 'string' &&
          typeof target.pluginName === 'string' &&
          typeof target.serverName === 'string'
        ) {
          prefs.push({
            target: {
              kind: 'plugin',
              marketplaceId: target.marketplaceId,
              pluginName: target.pluginName,
              serverName: target.serverName,
            },
            handler,
          });
        }
      }
    }
    result.mcpHttpAuthPreferences = prefs;
  }

  if (
    isTryItCapabilityArray(source.unresolvedCapabilities) &&
    source.unresolvedCapabilities.length > 0
  ) {
    result.unresolvedCapabilities = normalizeTryItCapabilities(
      source.unresolvedCapabilities,
    );
  }

  return result;
}

export function computeAgentDefinitionContentHash(input: {
  id: string;
  name: string;
  baseModel: string;
  instructions: string;
  pluginSelections: CoreAgentPluginSelections;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        id: input.id,
        name: input.name,
        baseModel: input.baseModel,
        instructions: input.instructions,
        pluginSelections: input.pluginSelections,
      }),
    )
    .digest('hex');
}

function withLocalHash(
  agent: Omit<CoreAgentDefinition, 'contentHash'>,
): CoreAgentDefinition {
  return {
    ...agent,
    contentHash: computeAgentDefinitionContentHash(agent),
  };
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

const MAX_AGENT_NAME_LENGTH = 512;

function normalizeName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    throw invalidDefinition('Agent name is required.');
  }
  if (trimmed.length > MAX_AGENT_NAME_LENGTH) {
    throw invalidDefinition(
      `Agent name exceeds ${String(MAX_AGENT_NAME_LENGTH)} characters.`,
    );
  }
  return trimmed;
}

function assertInstructions(instructions: string): void {
  if (byteLength(instructions) > MAX_SHARED_AGENT_INSTRUCTIONS_BYTES) {
    throw invalidDefinition(
      `Agent instructions exceed ${String(MAX_SHARED_AGENT_INSTRUCTIONS_BYTES)} bytes.`,
    );
  }
}

function assertBaseModel(
  baseModel: string,
  isBaseModelSelectable?: (model: string) => boolean,
): void {
  if (isAgentModelIdString(baseModel)) {
    throw invalidDefinition(
      'Agent base model must be a provider model, not another Agent.',
    );
  }
  if (
    !isAgentDefaultBaseModel(baseModel) &&
    isBaseModelSelectable !== undefined &&
    !isBaseModelSelectable(baseModel)
  ) {
    throw invalidDefinition(`Base model "${baseModel}" is not available.`);
  }
}

function isAgentModelDefinitionRecord(
  value: unknown,
): value is CoreAgentDefinition {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'string' &&
    isAgentModelIdString(value.id) &&
    typeof value.name === 'string' &&
    value.name.trim().length > 0 &&
    typeof value.baseModel === 'string' &&
    !isAgentModelIdString(value.baseModel) &&
    typeof value.instructions === 'string' &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string' &&
    (value.remoteId === undefined || typeof value.remoteId === 'string') &&
    (value.remoteAccountId === undefined ||
      typeof value.remoteAccountId === 'string') &&
    (value.importedFromRemoteId === undefined ||
      typeof value.importedFromRemoteId === 'string') &&
    (value.importedContentHash === undefined ||
      typeof value.importedContentHash === 'string') &&
    (value.contentHash === undefined ||
      typeof value.contentHash === 'string') &&
    (value.remoteContentHash === undefined ||
      typeof value.remoteContentHash === 'string') &&
    (value.publicShareExternalId === undefined ||
      typeof value.publicShareExternalId === 'string') &&
    (value.publicShareContentHash === undefined ||
      typeof value.publicShareContentHash === 'string')
  );
}

function hasDuplicateName(
  agents: readonly CoreAgentDefinition[],
  name: string,
  exceptId?: string,
): boolean {
  const key = name.trim().toLowerCase();
  return agents.some(
    (agent) => agent.id !== exceptId && agent.name.trim().toLowerCase() === key,
  );
}

function resolveCopyName(
  desiredName: string,
  agents: readonly CoreAgentDefinition[],
): string {
  const baseName = normalizeName(desiredName);
  if (!hasDuplicateName(agents, baseName)) return baseName;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${baseName} (${String(suffix)})`;
    if (!hasDuplicateName(agents, candidate)) return candidate;
  }
}

function agentLocalContentEqual(
  agent: CoreAgentDefinition,
  input: {
    name: string;
    baseModel: string;
    instructions: string;
    pluginSelections: CoreAgentPluginSelections;
  },
): boolean {
  return (
    agent.name === input.name &&
    agent.baseModel === input.baseModel &&
    agent.instructions === input.instructions &&
    JSON.stringify(agent.pluginSelections) ===
      JSON.stringify(input.pluginSelections)
  );
}

function importedContentUnchanged(agent: CoreAgentDefinition): boolean {
  return (
    agent.importedContentHash !== undefined &&
    agent.importedContentHash === computeAgentDefinitionContentHash(agent)
  );
}

function assertImportedContentUnchanged(agent: CoreAgentDefinition): void {
  if (!importedContentUnchanged(agent)) {
    throw conflictError(
      'The imported Agent is locally changed or its original content is unknown. Delete it from the Agents page instead.',
    );
  }
}

function provenanceOf(
  agent: CoreAgentDefinition,
): CoreAgentDefinitionsRemovedProvenance {
  return {
    id: agent.id,
    ...(agent.importedFromRemoteId !== undefined
      ? { importedFromRemoteId: agent.importedFromRemoteId }
      : {}),
    ...(agent.publicShareExternalId !== undefined
      ? { publicShareExternalId: agent.publicShareExternalId }
      : {}),
  };
}

function isResolvedCopy(
  value: string,
  base: string,
  prefix: string,
  suffix = '',
): boolean {
  const start = `${base}${prefix}`;
  if (!value.startsWith(start) || !value.endsWith(suffix)) return false;
  const digits = value.slice(start.length, suffix ? -suffix.length : undefined);
  const copyNumber = Number(digits);
  return (
    Number.isSafeInteger(copyNumber) &&
    copyNumber >= 2 &&
    String(copyNumber) === digits
  );
}

const DECLARED_AGENT_KEYS: ReadonlySet<string> = new Set(
  Object.keys(CoreAgentDefinitionSchema.shape),
);

export function withStoredExtraFields<T extends object>(
  stored: unknown,
  agent: T,
): T {
  if (!isRecord(stored)) return agent;
  const extras = Object.fromEntries(
    Object.entries(stored).filter(([key]) => !DECLARED_AGENT_KEYS.has(key)),
  );
  return Object.keys(extras).length === 0 ? agent : { ...extras, ...agent };
}

const STALE_TEMP_MS = 10 * 60_000;

export async function sweepStaleAgentModelsTemps(
  filePath: string,
): Promise<void> {
  const directory = dirname(filePath);
  const prefix = `${basename(filePath)}.`;
  const names = await readdir(directory).catch((): string[] => []);
  await Promise.all(
    names
      .filter((name) => name.startsWith(prefix) && name.endsWith('.tmp'))
      .map(async (name) => {
        const path = join(directory, name);
        const info = await stat(path).catch(() => undefined);
        if (info && Date.now() - info.mtimeMs > STALE_TEMP_MS) {
          await unlink(path).catch(() => undefined);
        }
      }),
  );
}

export async function readAgentModelsEntries(
  filePath: string,
): Promise<unknown[] | null> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) &&
      parsed.version === FILE_VERSION &&
      Array.isArray(parsed.agents)
      ? parsed.agents
      : null;
  } catch {
    return null;
  }
}

export interface AgentModelsWriteOptions {
  readonly storedEntryOf: WeakMap<object, unknown>;
  readonly isReadable: (entry: unknown) => boolean;
}

export async function writeAgentModelsEntries(
  filePath: string,
  agents: readonly { readonly id: string }[],
  options: AgentModelsWriteOptions,
): Promise<void> {
  if (new Set(agents.map((agent) => agent.id)).size !== agents.length) {
    throw conflictError('Agent model IDs must be unique.');
  }
  const current = await readAgentModelsEntries(filePath);
  if (current === null) throw unreadableFileError();
  const storedById = new Map(
    current.flatMap((entry) =>
      isRecord(entry) && typeof entry.id === 'string'
        ? [[entry.id, entry] as const]
        : [],
    ),
  );
  const toEntry = (agent: { readonly id: string }): unknown => {
    const stored = options.storedEntryOf.get(agent);
    if (stored !== undefined) return stored;
    if (!CoreAgentDefinitionSchema.safeParse(agent).success) {
      throw invalidDefinition(
        'This Agent exceeds the stored size limits; shorten its name, id or selections.',
      );
    }
    return withStoredExtraFields(storedById.get(agent.id), agent);
  };
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  const written = new Set<string>();
  const entries: unknown[] = [];
  for (const entry of current) {
    if (!options.isReadable(entry)) {
      if (
        isRecord(entry) &&
        typeof entry.id === 'string' &&
        byId.has(entry.id)
      ) {
        throw conflictError(
          'An Agent with this ID is already stored in a form this version cannot read.',
        );
      }
      entries.push(entry);
      continue;
    }
    const id = isRecord(entry) ? entry.id : undefined;
    const agent = typeof id === 'string' ? byId.get(id) : undefined;
    if (agent && !written.has(agent.id)) {
      entries.push(toEntry(agent));
      written.add(agent.id);
    }
  }
  for (const agent of agents) {
    if (!written.has(agent.id)) entries.push(toEntry(agent));
  }
  await mkdir(dirname(filePath), { recursive: true });
  await sweepStaleAgentModelsTemps(filePath);
  const tempPath = `${filePath}.${String(process.pid)}.${randomUUID()}.tmp`;
  try {
    const handle = await open(tempPath, 'wx');
    try {
      await handle.writeFile(
        `${JSON.stringify({ version: FILE_VERSION, agents: entries }, null, 2)}\n`,
        'utf8',
      );
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tempPath, filePath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

export function createAgentDefinitionsStore(
  options: AgentDefinitionsStoreOptions,
): AgentDefinitionsStore {
  const filePath = join(options.dataRoot, AGENT_MODELS_FILE_NAME);
  const serializeWrite = <T>(action: () => Promise<T>): Promise<T> =>
    serializeForPath(filePath, () => withAgentModelsLock(filePath, action));
  const normalizeSelections =
    options.normalizePluginSelections ??
    ((input: unknown): CoreAgentPluginSelections =>
      portableNormalizePluginSelections(
        input,
        options.brandInternalName ?? DEFAULT_BRAND_INTERNAL_NAME,
      ));
  const now = options.now ?? ((): string => new Date().toISOString());

  function normalizeAgent(
    value: unknown,
    resourceContextEnabled: boolean,
  ): CoreAgentDefinition | null {
    if (!isAgentModelDefinitionRecord(value)) return null;
    const pluginSelections = normalizeSelections(value.pluginSelections);
    const importedFromRemoteId = value.importedFromRemoteId;
    const agent: CoreAgentDefinition = {
      id: value.id,
      name: value.name.trim(),
      baseModel: value.baseModel,
      instructions: value.instructions,
      pluginSelections,
      createdAt: value.createdAt,
      updatedAt: value.updatedAt,
      ...(value.remoteId && !importedFromRemoteId
        ? { remoteId: value.remoteId }
        : {}),
      ...(value.remoteAccountId && !importedFromRemoteId
        ? { remoteAccountId: value.remoteAccountId }
        : {}),
      ...(importedFromRemoteId ? { importedFromRemoteId } : {}),
      ...(value.importedContentHash
        ? { importedContentHash: value.importedContentHash }
        : {}),
      contentHash:
        (resourceContextEnabled ? undefined : value.contentHash) ??
        computeAgentDefinitionContentHash({
          id: value.id,
          name: value.name.trim(),
          baseModel: value.baseModel,
          instructions: value.instructions,
          pluginSelections,
        }),
      ...(value.remoteContentHash
        ? { remoteContentHash: value.remoteContentHash }
        : {}),
      ...(value.publicShareExternalId
        ? { publicShareExternalId: value.publicShareExternalId }
        : {}),
      ...(value.publicShareContentHash
        ? { publicShareContentHash: value.publicShareContentHash }
        : {}),
    };
    return CoreAgentDefinitionSchema.safeParse(agent).success ? agent : null;
  }

  function readRawAgentEntries(): Promise<unknown[] | null> {
    return readAgentModelsEntries(filePath);
  }

  const storedEntryOf = new WeakMap<object, unknown>();

  function normalizeEntries(
    entries: readonly unknown[],
    resourceContextEnabled: boolean,
  ): CoreAgentDefinition[] {
    return entries.flatMap((entry) => {
      const normalized = normalizeAgent(entry, resourceContextEnabled);
      if (!normalized) return [];
      storedEntryOf.set(normalized, entry);
      return [normalized];
    });
  }

  async function readAgentsFile(
    resourceContextEnabled = false,
  ): Promise<CoreAgentDefinition[]> {
    const entries = await readRawAgentEntries();
    if (entries === null) throw unreadableFileReadError();
    return normalizeEntries(entries, resourceContextEnabled);
  }

  const hiddenIdsOf = new WeakMap<readonly CoreAgentDefinition[], string[]>();

  function assertRoomForAnotherAgent(
    agents: readonly CoreAgentDefinition[],
  ): void {
    if (agents.length >= MAX_LISTED_AGENTS) {
      throw invalidDefinition(
        `At most ${String(MAX_LISTED_AGENTS)} Agents can be stored; delete one first.`,
      );
    }
  }

  function takenIds(agents: readonly CoreAgentDefinition[]): string[] {
    return [
      ...agents.map((agent) => agent.id),
      ...(hiddenIdsOf.get(agents) ?? []),
    ];
  }

  function isUnreadableEntry(
    entry: unknown,
    resourceContextEnabled: boolean,
  ): boolean {
    return normalizeAgent(entry, resourceContextEnabled) === null;
  }

  async function readAgentsFileForWrite(
    resourceContextEnabled: boolean,
  ): Promise<CoreAgentDefinition[]> {
    const entries = await readRawAgentEntries();
    if (entries === null) throw unreadableFileError();
    const agents = normalizeEntries(entries, resourceContextEnabled);
    hiddenIdsOf.set(
      agents,
      entries.flatMap((entry) =>
        isUnreadableEntry(entry, resourceContextEnabled) &&
        isRecord(entry) &&
        typeof entry.id === 'string'
          ? [entry.id]
          : [],
      ),
    );
    return agents;
  }

  async function writeAgentsFile(
    agents: CoreAgentDefinition[],
    resourceContextEnabled: boolean,
  ): Promise<void> {
    await writeAgentModelsEntries(filePath, agents, {
      storedEntryOf,
      isReadable: (entry) => !isUnreadableEntry(entry, resourceContextEnabled),
    });
  }

  function emitChange(
    reason: AgentDefinitionChangeReason,
    agentId: string | null,
  ): void {
    options.onChange?.({
      reason,
      agentId,
      changedAt: now(),
    });
  }

  function matchesPublicAgentDocument(
    agent: CoreAgentDefinition,
    document: CoreAgentSharedDocument,
    pluginSelections: CoreAgentPluginSelections,
    externalId: string,
    contentHash: string,
    resourceContextEnabled: boolean,
  ): boolean {
    const normalizedName = normalizeName(document.name);
    return (
      (!resourceContextEnabled || importedContentUnchanged(agent)) &&
      agent.publicShareExternalId === externalId &&
      agent.publicShareContentHash === contentHash &&
      (agent.id === document.id ||
        isResolvedCopy(agent.id, document.id, '_')) &&
      (agent.name === normalizedName ||
        isResolvedCopy(agent.name, normalizedName, ' (', ')')) &&
      agent.baseModel === document.baseModel &&
      agent.instructions === document.instructions &&
      JSON.stringify(normalizeSelections(agent.pluginSelections)) ===
        JSON.stringify(normalizeSelections(pluginSelections))
    );
  }

  function findInstalledPublicInList(
    agents: readonly CoreAgentDefinition[],
    document: CoreAgentSharedDocument,
    pluginSelections: CoreAgentPluginSelections,
    externalId: string,
    contentHash: string,
    resourceContextEnabled: boolean,
  ): CoreAgentDefinition | null {
    return (
      agents.find((agent) =>
        matchesPublicAgentDocument(
          agent,
          document,
          pluginSelections,
          externalId,
          contentHash,
          resourceContextEnabled,
        ),
      ) ?? null
    );
  }

  async function findInstalledPackagedPublicInList(
    agents: readonly CoreAgentDefinition[],
    document: CoreAgentSharedDocument,
    expectedSelections: CoreAgentPluginSelections,
    params: {
      externalId: string;
      contentHash: string;
      package?: { digest: string };
    },
    resourceContextEnabled: boolean,
  ): Promise<CoreAgentDefinition | null> {
    const exact = findInstalledPublicInList(
      agents,
      document,
      expectedSelections,
      params.externalId,
      params.contentHash,
      resourceContextEnabled,
    );
    if (!params.package) return exact;

    const candidatesById = new Map<string, CoreAgentDefinition>();
    for (const candidate of [...(exact ? [exact] : []), ...agents]) {
      if (
        candidate.publicShareExternalId === params.externalId &&
        candidate.publicShareContentHash === params.contentHash
      ) {
        candidatesById.set(candidate.id, candidate);
      }
    }
    for (const candidate of candidatesById.values()) {
      const install = await findPackageInstallByAgentId(
        options.dataRoot,
        candidate.id,
      );
      if (
        !install ||
        install.distributionMode === 'definition_only' ||
        install.packageDigest !== params.package.digest ||
        install.originExternalId !== params.externalId ||
        install.localContentHash === undefined ||
        install.localContentHash !== candidate.contentHash
      ) {
        continue;
      }
      if (exact?.id === candidate.id) return exact;
      const packaged = findInstalledPublicInList(
        agents,
        document,
        candidate.pluginSelections,
        params.externalId,
        params.contentHash,
        resourceContextEnabled,
      );
      if (packaged?.id === candidate.id) return packaged;
    }
    return null;
  }

  return {
    async list(listOptions): Promise<CoreAgentDefinition[]> {
      return readAgentsFile(listOptions?.resourceContextEnabled === true);
    },

    async get(id, getOptions): Promise<CoreAgentDefinition | null> {
      validateAgentDefinitionId(id, 'agent id');
      const agents = await readAgentsFile(
        getOptions?.resourceContextEnabled === true,
      );
      return agents.find((row) => row.id === id) ?? null;
    },

    async save(
      params: CoreAgentDefinitionsSaveParams,
    ): Promise<CoreAgentDefinition> {
      if (params.id !== undefined) {
        validateAgentDefinitionId(params.id, 'agent id');
      }
      return serializeWrite(async () => {
        const resourceContextEnabled = params.resourceContextEnabled === true;
        const agents = await readAgentsFileForWrite(resourceContextEnabled);
        const timestamp = now();
        const name = normalizeName(params.name);
        const instructions = params.instructions ?? '';
        assertInstructions(instructions);
        assertBaseModel(params.baseModel, options.isBaseModelSelectable);
        const pluginSelections = normalizeSelections(params.pluginSelections);

        if (params.id !== undefined) {
          const existingIndex = agents.findIndex(
            (agent) => agent.id === params.id,
          );
          if (existingIndex < 0) {
            throw notFoundError(`Agent model "${params.id}" does not exist.`);
          }
          if (hasDuplicateName(agents, name, params.id)) {
            throw duplicateNameError(
              `An Agent named "${name}" already exists.`,
            );
          }
          const existing = agents[existingIndex];
          if (params.expectedImportedContentHash !== undefined) {
            assertImportedContentUnchanged(existing);
            if (
              existing.contentHash !== params.expectedImportedContentHash ||
              (!existing.importedFromRemoteId &&
                !existing.publicShareExternalId)
            ) {
              throw conflictError(
                'The imported Agent changed during package installation.',
              );
            }
          }
          if (
            params.modelIdSlug !== undefined &&
            normalizeAgentModelSlug(params.modelIdSlug) !==
              slugFromAgentModelId(existing.id)
          ) {
            throw invalidDefinition(
              'Agent model ID cannot be changed after the Agent is created.',
            );
          }
          if (
            agentLocalContentEqual(existing, {
              name,
              baseModel: params.baseModel,
              instructions,
              pluginSelections,
            })
          ) {
            return existing;
          }
          const next = withLocalHash({
            ...existing,
            name,
            baseModel: params.baseModel,
            instructions,
            pluginSelections,
            updatedAt: timestamp,
          });
          if (params.expectedImportedContentHash !== undefined) {
            next.importedContentHash = next.contentHash;
          }
          const updated = [...agents];
          updated[existingIndex] = next;
          await writeAgentsFile(updated, resourceContextEnabled);
          emitChange('saved', next.id);
          return next;
        }

        if (hasDuplicateName(agents, name)) {
          throw duplicateNameError(`An Agent named "${name}" already exists.`);
        }
        const slug =
          params.modelIdSlug !== undefined
            ? normalizeAgentModelSlug(params.modelIdSlug)
            : deriveAgentModelSlug(name);
        const baseId = agentModelIdFromSlug(slug);
        assertRoomForAnotherAgent(agents);
        const id = resolveAgentModelIdCollision(baseId, takenIds(agents));
        const created = withLocalHash({
          id,
          name,
          baseModel: params.baseModel,
          instructions,
          pluginSelections,
          createdAt: timestamp,
          updatedAt: timestamp,
        });
        await writeAgentsFile([...agents, created], resourceContextEnabled);
        emitChange('saved', created.id);
        return created;
      });
    },

    async delete(
      params: CoreAgentDefinitionsDeleteParams,
    ): Promise<CoreAgentDefinitionsDeleteResult> {
      validateAgentDefinitionId(params.id, 'agent id');
      return serializeWrite(async () => {
        const resourceContextEnabled = params.resourceContextEnabled === true;
        const agents = await readAgentsFileForWrite(resourceContextEnabled);
        if (params.rollbackContentHash !== undefined) {
          const installed = agents.find((agent) => agent.id === params.id);
          if (!installed) return { deleted: false };
          if (
            computeAgentDefinitionContentHash(installed) !==
            params.rollbackContentHash
          ) {
            const provenance = provenanceOf(installed);
            const stripped: CoreAgentDefinition = { ...installed };
            delete stripped.importedContentHash;
            delete stripped.importedFromRemoteId;
            delete stripped.publicShareExternalId;
            delete stripped.publicShareContentHash;
            await writeAgentsFile(
              agents.map((agent) =>
                agent.id === params.id ? stripped : agent,
              ),
              resourceContextEnabled,
            );
            emitChange('updated', params.id);
            return { deleted: false, removedProvenance: provenance };
          }
        }
        if (resourceContextEnabled && params.importedShare !== undefined) {
          const installed = agents.find((agent) => agent.id === params.id);
          if (!installed) return { deleted: false };
          if (
            installed.importedFromRemoteId !== params.importedShare.remoteId ||
            installed.remoteContentHash !== params.importedShare.contentHash
          ) {
            throw conflictError(
              'The Agent is not an installed copy of this share.',
            );
          }
          assertImportedContentUnchanged(installed);
        }
        const removed = agents.find((agent) => agent.id === params.id);
        const next = agents.filter((agent) => agent.id !== params.id);
        if (!removed || next.length === agents.length) {
          return { deleted: false };
        }
        await writeAgentsFile(next, resourceContextEnabled);
        emitChange('deleted', removed.id);
        return {
          deleted: true,
          removedProvenance: provenanceOf(removed),
        };
      });
    },

    async detectPublic(
      params: CoreAgentDefinitionsDetectPublicParams,
    ): Promise<CoreAgentDefinition | null> {
      validatePublicProvenance(params);
      const document = validateSharedAgentDocumentOrThrow(params.agent);
      const resourceContextEnabled = params.resourceContextEnabled === true;
      const selections = normalizeSelections(
        params.resolvedPluginSelections ?? {
          collectionIds: [],
          skillRefs: [],
          pluginRefs: [],
        },
      );
      const agents = await readAgentsFile(resourceContextEnabled);
      return findInstalledPackagedPublicInList(
        agents,
        document,
        selections,
        params,
        resourceContextEnabled,
      );
    },

    async importPublic(
      params: CoreAgentDefinitionsImportPublicParams,
    ): Promise<CoreAgentDefinitionsImportPublicResult> {
      validatePublicProvenance(params);
      const document = validateSharedAgentDocumentOrThrow(params.agent);
      return serializeWrite(async () => {
        const resourceContextEnabled = params.resourceContextEnabled === true;
        const normalizedSelections = normalizeSelections(
          params.resolvedPluginSelections ?? {
            collectionIds: [],
            skillRefs: [],
            pluginRefs: [],
          },
        );
        const agents = await readAgentsFileForWrite(resourceContextEnabled);
        if (params.installMissing && params.package) {
          const installed = await findInstalledPackagedPublicInList(
            agents,
            document,
            normalizedSelections,
            params,
            resourceContextEnabled,
          );
          if (installed) {
            return {
              agent: installed,
              alreadyInstalled: true,
              existingBeforeImport: installed,
            };
          }
        }
        const existing = findInstalledPublicInList(
          agents,
          document,
          normalizedSelections,
          params.externalId,
          params.contentHash,
          resourceContextEnabled,
        );
        if (existing) {
          return {
            agent: existing,
            alreadyInstalled: false,
            existingBeforeImport: existing,
          };
        }

        assertInstructions(document.instructions);
        assertBaseModel(document.baseModel, options.isBaseModelSelectable);
        const timestamp = now();
        assertRoomForAnotherAgent(agents);
        const imported = withLocalHash({
          id: resolveAgentModelIdCollision(document.id, takenIds(agents)),
          name: resolveCopyName(document.name, agents),
          baseModel: document.baseModel,
          instructions: document.instructions,
          pluginSelections: normalizedSelections,
          createdAt: timestamp,
          updatedAt: timestamp,
          publicShareExternalId: params.externalId,
          publicShareContentHash: params.contentHash,
        });
        if (resourceContextEnabled) {
          imported.importedContentHash = imported.contentHash;
        }
        await writeAgentsFile([...agents, imported], resourceContextEnabled);
        emitChange('imported_public', imported.id);
        return {
          agent: imported,
          alreadyInstalled: false,
          existingBeforeImport: null,
        };
      });
    },

    async uninstallPublic(
      params: CoreAgentDefinitionsUninstallPublicParams,
    ): Promise<CoreAgentDefinitionsUninstallPublicResult> {
      validateAgentDefinitionId(params.agentId, 'agent id');
      validatePublicProvenance(params);
      return serializeWrite(async () => {
        const resourceContextEnabled = params.resourceContextEnabled === true;
        const agents = await readAgentsFileForWrite(resourceContextEnabled);
        const installed = agents.find((agent) => agent.id === params.agentId);
        if (!installed) return { deleted: false };
        if (
          installed.publicShareExternalId !== params.externalId ||
          installed.publicShareContentHash !== params.contentHash
        ) {
          throw conflictError(
            'The Agent is not an installed copy of this public share.',
          );
        }
        if (resourceContextEnabled) {
          assertImportedContentUnchanged(installed);
        }
        await writeAgentsFile(
          agents.filter((agent) => agent.id !== params.agentId),
          resourceContextEnabled,
        );
        emitChange('uninstalled_public', installed.id);
        return {
          deleted: true,
          removedProvenance: provenanceOf(installed),
        };
      });
    },

    normalizePluginSelections(input: unknown): CoreAgentPluginSelections {
      return normalizeSelections(input);
    },

    writeRemoteMetadata(
      update: AgentRemoteMetadataUpdate,
    ): Promise<CoreAgentDefinition | null> {
      return serializeWrite(async () => {
        const agents = await readAgentsFileForWrite(false);
        const index = agents.findIndex((agent) => agent.id === update.id);
        if (index < 0) return null;
        const existing = agents[index];
        const next: CoreAgentDefinition = {
          ...existing,
          ...(update.remoteId ? { remoteId: update.remoteId } : {}),
          ...(update.remoteAccountId
            ? { remoteAccountId: update.remoteAccountId }
            : {}),
          ...(update.remoteContentHash
            ? { remoteContentHash: update.remoteContentHash }
            : {}),
        };
        if (update.remoteId === undefined) {
          delete next.remoteId;
          delete next.remoteAccountId;
        }
        if (update.remoteAccountId === undefined) delete next.remoteAccountId;
        if (update.remoteContentHash === undefined) {
          delete next.remoteContentHash;
        }
        if (JSON.stringify(existing) === JSON.stringify(next)) {
          return existing;
        }
        const updated = [...agents];
        updated[index] = next;
        await writeAgentsFile(updated, false);
        emitChange('updated', next.id);
        return next;
      });
    },

    clearRemoteMetadataByRemoteId(remoteId: string): Promise<number> {
      return serializeWrite(async () => {
        const agents = await readAgentsFileForWrite(false);
        let clearedCount = 0;
        const updated = agents.map((agent) => {
          if (agent.remoteId !== remoteId) return agent;
          clearedCount += 1;
          const next: CoreAgentDefinition = { ...agent };
          delete next.remoteId;
          delete next.remoteAccountId;
          delete next.remoteContentHash;
          return next;
        });
        if (clearedCount === 0) return 0;
        await writeAgentsFile(updated, false);
        emitChange('updated', null);
        return clearedCount;
      });
    },

    importShared(
      input: AgentSharedImportInput,
    ): Promise<AgentSharedImportOutcome> {
      const document = validateSharedAgentDocumentOrThrow(input.detail.agent);
      const scoped = input.resourceContextEnabled;
      return serializeWrite(async () => {
        const agents = await readAgentsFileForWrite(scoped);
        const matchesRemoteLink = (agent: CoreAgentDefinition): boolean =>
          agent.importedFromRemoteId === input.detail.id ||
          (agent.importedFromRemoteId === undefined &&
            agent.remoteId === input.detail.id);

        const existingByRemoteMetadata = agents.find(
          (agent) =>
            (!scoped ||
              (matchesRemoteLink(agent) && importedContentUnchanged(agent))) &&
            matchesRemoteLink(agent) &&
            agent.remoteContentHash === input.detail.contentHash,
        );
        if (existingByRemoteMetadata) {
          const legacyRemoteLink =
            existingByRemoteMetadata.importedFromRemoteId === undefined;
          const legacyImport =
            legacyRemoteLink && !(await input.authoredByCurrentAccount());
          const importedAgent = legacyImport
            ? { ...existingByRemoteMetadata }
            : existingByRemoteMetadata;
          if (legacyImport) {
            importedAgent.importedFromRemoteId = input.detail.id;
            delete importedAgent.remoteId;
            await writeAgentsFile(
              agents.map((agent) =>
                agent.id === importedAgent.id ? importedAgent : agent,
              ),
              scoped,
            );
            emitChange('updated', importedAgent.id);
          }
          await input.onRecordInstall(importedAgent.id);
          return {
            agent: importedAgent,
            requestedId: document.id,
            finalId: importedAgent.id,
            idChanged: importedAgent.id !== document.id,
            existingBeforeImport: existingByRemoteMetadata,
            shouldRegisterSharedInstall:
              importedAgent.importedFromRemoteId === input.detail.id,
          };
        }

        const existingByDocumentId = agents.find(
          (agent) => agent.id === document.id,
        );
        if (
          existingByDocumentId &&
          (!scoped ||
            (matchesRemoteLink(existingByDocumentId) &&
              importedContentUnchanged(existingByDocumentId))) &&
          matchesRemoteLink(existingByDocumentId) &&
          existingByDocumentId.remoteContentHash === input.detail.contentHash
        ) {
          await input.onRecordInstall(existingByDocumentId.id);
          return {
            agent: existingByDocumentId,
            requestedId: document.id,
            finalId: existingByDocumentId.id,
            idChanged: existingByDocumentId.id !== document.id,
            existingBeforeImport: existingByDocumentId,
            shouldRegisterSharedInstall:
              existingByDocumentId.importedFromRemoteId === input.detail.id,
          };
        }

        assertInstructions(document.instructions);
        assertBaseModel(document.baseModel, options.isBaseModelSelectable);

        assertRoomForAnotherAgent(agents);
        const name = resolveCopyName(document.name, agents);
        const id = resolveAgentModelIdCollision(document.id, takenIds(agents));
        assertValidAllocatedDefinitionIdentity(id, name);
        const timestamp = now();
        const imported = withLocalHash({
          id,
          name,
          baseModel: document.baseModel,
          instructions: document.instructions,
          pluginSelections: normalizeSelections(input.pluginSelections),
          createdAt: timestamp,
          updatedAt: timestamp,
          importedFromRemoteId: input.detail.id,
          remoteContentHash: input.detail.contentHash,
        });
        if (scoped) imported.importedContentHash = imported.contentHash;
        await input.onRecordInstall(id);
        await writeAgentsFile([...agents, imported], scoped);
        emitChange('saved', imported.id);
        return {
          agent: imported,
          requestedId: document.id,
          finalId: imported.id,
          idChanged: imported.id !== document.id,
          existingBeforeImport: null,
          shouldRegisterSharedInstall: true,
        };
      });
    },

    finalizePackagedImport(
      input: AgentFinalizePackagedImportInput,
    ): Promise<CoreAgentDefinition> {
      validateAgentDefinitionId(input.agentId, 'agent id');
      return serializeWrite(async () => {
        const agents = await readAgentsFileForWrite(
          input.resourceContextEnabled,
        );
        const index = agents.findIndex((agent) => agent.id === input.agentId);
        if (index < 0) {
          throw notFoundError(`Agent model "${input.agentId}" does not exist.`);
        }
        const existing = agents[index];
        if (input.expectedImportedContentHash !== undefined) {
          assertImportedContentUnchanged(existing);
          if (
            existing.contentHash !== input.expectedImportedContentHash ||
            (!existing.importedFromRemoteId && !existing.publicShareExternalId)
          ) {
            throw conflictError(
              'The imported Agent changed during package installation.',
            );
          }
        }
        const skillRefs = new Map(
          existing.pluginSelections.skillRefs.map((ref) => [
            `${ref.sourceId}/${ref.skillName}`,
            ref,
          ]),
        );
        for (const skillName of input.installedSkillNames) {
          skillRefs.set(`custom:app/${skillName}`, {
            sourceId: 'custom:app',
            skillName,
          });
        }
        const nextSelections = normalizeSelections({
          ...existing.pluginSelections,
          skillRefs: Array.from(skillRefs.values()),
        });
        if (
          agentLocalContentEqual(existing, {
            name: existing.name,
            baseModel: existing.baseModel,
            instructions: existing.instructions,
            pluginSelections: nextSelections,
          })
        ) {
          return existing;
        }
        const next = withLocalHash({
          ...existing,
          pluginSelections: nextSelections,
          updatedAt: now(),
        });
        if (input.expectedImportedContentHash !== undefined) {
          next.importedContentHash = next.contentHash;
        }
        const updated = [...agents];
        updated[index] = next;
        await writeAgentsFile(updated, input.resourceContextEnabled);
        emitChange('updated', next.id);
        return next;
      });
    },

    rollbackPackagedImport(
      input: AgentRollbackPackagedImportInput,
    ): Promise<void> {
      validateAgentDefinitionId(input.agentId, 'agent id');
      return serializeWrite(async () => {
        const agents = await readAgentsFileForWrite(
          input.resourceContextEnabled,
        );
        const current = agents.find((agent) => agent.id === input.agentId);
        if (!current) return;
        const currentHash = computeAgentDefinitionContentHash(current);

        if (!input.existingBeforeImport) {
          if (currentHash !== input.rollbackContentHash) {
            const stripped: CoreAgentDefinition = { ...current };
            delete stripped.importedContentHash;
            delete stripped.importedFromRemoteId;
            delete stripped.publicShareExternalId;
            delete stripped.publicShareContentHash;
            await writeAgentsFile(
              agents.map((agent) =>
                agent.id === input.agentId ? stripped : agent,
              ),
              input.resourceContextEnabled,
            );
            emitChange('updated', input.agentId);
            return;
          }
          await writeAgentsFile(
            agents.filter((agent) => agent.id !== input.agentId),
            input.resourceContextEnabled,
          );
          emitChange('deleted', input.agentId);
          return;
        }

        if (currentHash !== input.rollbackContentHash) {
          return;
        }
        if (
          input.expectedImportedContentHash !== undefined &&
          (!importedContentUnchanged(current) ||
            current.contentHash !== input.expectedImportedContentHash)
        ) {
          return;
        }

        const restored = withLocalHash({
          ...input.existingBeforeImport,
          pluginSelections: normalizeSelections(
            input.existingBeforeImport.pluginSelections,
          ),
          updatedAt: now(),
        });
        if (input.existingBeforeImport.importedContentHash !== undefined) {
          restored.importedContentHash =
            input.existingBeforeImport.importedContentHash;
        }
        await writeAgentsFile(
          agents.map((agent) =>
            agent.id === input.existingBeforeImport?.id ? restored : agent,
          ),
          input.resourceContextEnabled,
        );
        emitChange('updated', restored.id);
      });
    },

    updateOrganizationCopy(
      input: AgentOrganizationCopyUpdateInput,
    ): Promise<CoreAgentDefinition | null> {
      validateAgentDefinitionId(input.id, 'agent id');
      const document = validateSharedAgentDocumentOrThrow(input.detail.agent);
      return serializeWrite(async () => {
        const agents = await readAgentsFileForWrite(false);
        const index = agents.findIndex((agent) => agent.id === input.id);
        const existing = index >= 0 ? agents[index] : undefined;
        if (
          !existing ||
          existing.importedFromRemoteId !== input.detail.id ||
          !importedContentUnchanged(existing) ||
          existing.remoteContentHash === input.detail.contentHash
        ) {
          return null;
        }
        assertInstructions(document.instructions);
        assertBaseModel(document.baseModel, options.isBaseModelSelectable);
        const updated = withLocalHash({
          ...existing,
          name: resolveCopyName(
            document.name,
            agents.filter((agent) => agent.id !== input.id),
          ),
          baseModel: document.baseModel,
          instructions: document.instructions,
          pluginSelections: normalizeSelections(input.pluginSelections),
          updatedAt: now(),
          remoteContentHash: input.detail.contentHash,
        });
        updated.importedContentHash = updated.contentHash;
        await input.onRecordInstall(input.id);
        const latest = await readAgentsFileForWrite(false);
        const current = latest.find((agent) => agent.id === input.id);
        if (
          !current ||
          current.contentHash !== existing.contentHash ||
          !importedContentUnchanged(current)
        ) {
          return null;
        }
        await writeAgentsFile(
          latest.map((agent) => (agent.id === input.id ? updated : agent)),
          false,
        );
        emitChange('updated', updated.id);
        return updated;
      });
    },

    removeOrganizationCopy(
      id: string,
    ): Promise<AgentOrganizationCopyRemoveResult> {
      validateAgentDefinitionId(id, 'agent id');
      return serializeWrite(async () => {
        const agents = await readAgentsFileForWrite(false);
        const removed = agents.find((agent) => agent.id === id);
        if (
          !removed ||
          removed.importedFromRemoteId === undefined ||
          !importedContentUnchanged(removed)
        ) {
          return { removed: false };
        }
        await writeAgentsFile(
          agents.filter((agent) => agent.id !== id),
          false,
        );
        emitChange('deleted', removed.id);
        return {
          removed: true,
          removedProvenance: provenanceOf(removed),
        };
      });
    },
  };
}

const STALE_LOCK_MS = 30_000;
const RETRY_DELAY_MS = 25;
const MAX_RETRIES = 1_600;

async function isContention(
  error: unknown,
  lockPath: string,
): Promise<boolean> {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'EEXIST') return true;
  if (code !== 'EPERM' && code !== 'EBUSY') return false;
  return stat(lockPath).then(
    () => true,
    () => false,
  );
}

const STALE_BREAKER_MS = 5_000;
const HEARTBEAT_MS = 5_000;

async function breakStaleLock(lockPath: string): Promise<void> {
  let inspected;
  try {
    inspected = await stat(lockPath, { bigint: true });
  } catch {
    return;
  }
  if (Date.now() - Number(inspected.mtimeMs) <= STALE_LOCK_MS) return;
  const breakerPath = `${lockPath}.break`;
  let breaker;
  try {
    breaker = await open(breakerPath, 'wx');
  } catch {
    const old = await stat(breakerPath).catch(() => undefined);
    if (old && Date.now() - old.mtimeMs > STALE_BREAKER_MS) {
      await unlink(breakerPath).catch(() => undefined);
    }
    return;
  }
  try {
    await breaker.close();
    const current = await stat(lockPath, { bigint: true }).catch(
      () => undefined,
    );
    if (
      current !== undefined &&
      current.ino === inspected.ino &&
      current.dev === inspected.dev &&
      Date.now() - Number(current.mtimeMs) > STALE_LOCK_MS
    ) {
      await unlink(lockPath).catch(() => undefined);
    }
  } finally {
    await unlink(breakerPath).catch(() => undefined);
  }
}

async function releaseLock(lockPath: string, token: string): Promise<void> {
  const current = await readFile(lockPath, 'utf8').catch(() => undefined);
  if (current === token) await unlink(lockPath).catch(() => undefined);
}

export async function withAgentModelsLock<T>(
  filePath: string,
  operation: () => Promise<T>,
): Promise<T> {
  await mkdir(dirname(filePath), { recursive: true });
  const lockPath = `${filePath}.lock`;
  const token = `${String(process.pid)}:${randomUUID()}`;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    let fd;
    try {
      fd = await open(lockPath, 'wx');
    } catch (error) {
      if (!(await isContention(error, lockPath))) throw error;
      await breakStaleLock(lockPath);
      await delay(RETRY_DELAY_MS);
      continue;
    }
    try {
      await fd.write(token);
    } catch (writeErr) {
      await fd.close().catch(() => undefined);
      await unlink(lockPath).catch(() => undefined);
      throw writeErr;
    }
    const held = fd;
    const heartbeat = setInterval(() => {
      const now = new Date();
      void held.utimes(now, now).catch(() => undefined);
    }, HEARTBEAT_MS);
    heartbeat.unref();
    try {
      return await operation();
    } finally {
      clearInterval(heartbeat);
      await held.close().catch(() => undefined);
      await releaseLock(lockPath, token);
    }
  }
  throw new Error(
    'agent-models.json write lock not acquired after too many retries',
  );
}

const execFileAsync = promisify(execFile);

export interface RequirementAvailabilityResult {
  readonly status: 'available' | 'missing' | 'unknown';
  readonly detail?: string;
}

export type RequirementProbe = (
  requirement: CoreAgentPackageEnvironmentRequirement,
) => Promise<RequirementAvailabilityResult>;

export const UNKNOWN_REQUIREMENT: RequirementAvailabilityResult = {
  status: 'unknown',
  detail: 'Availability could not be verified automatically.',
};

async function probeExecutableOnPath(
  executable: string,
  os: PlatformOperatingSystem,
): Promise<RequirementAvailabilityResult> {
  if (!/^[A-Za-z0-9._+][A-Za-z0-9._+-]*$/.test(executable)) {
    return UNKNOWN_REQUIREMENT;
  }
  const probeCommand = os === 'win32' ? 'where' : 'which';
  try {
    await execFileAsync(probeCommand, [executable], { timeout: 3_000 });
    return {
      status: 'available',
      detail: `${executable} is installed.`,
    };
  } catch {
    return {
      status: 'missing',
      detail: `${executable} is not installed.`,
    };
  }
}

export function createDefaultProbeRequirement(
  os: PlatformOperatingSystem,
): RequirementProbe {
  return async (
    requirement: CoreAgentPackageEnvironmentRequirement,
  ): Promise<RequirementAvailabilityResult> => {
    if (
      requirement.kind === 'command' ||
      (requirement.kind === 'runtime' && requirement.displayName !== 'ollama')
    ) {
      return probeExecutableOnPath(requirement.displayName, os);
    }
    return UNKNOWN_REQUIREMENT;
  };
}

export const defaultProbeRequirement: RequirementProbe =
  createDefaultProbeRequirement('linux');

const MAX_CONCURRENT_PROBES = 4;

async function mapWithConcurrency<Item, Result>(
  items: readonly Item[],
  limit: number,
  run: (item: Item) => Promise<Result>,
): Promise<Result[]> {
  const results = new Array<Result>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await run(items[index]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return results;
}

export async function evaluateAgentPackageRequirements(
  requirements: readonly CoreAgentPackageEnvironmentRequirement[],
  probesById: ReadonlyMap<string, CoreAgentPackageRequirementAvailability>,
  probe: RequirementProbe = defaultProbeRequirement,
): Promise<{
  status: 'ready' | 'setup_required';
  requirements: CoreAgentPackageEvaluatedRequirement[];
}> {
  const resolved = await mapWithConcurrency(
    requirements,
    MAX_CONCURRENT_PROBES,
    async (requirement): Promise<CoreAgentPackageEvaluatedRequirement> => {
      const supplied = probesById.get(requirement.id);
      const availability = supplied
        ? {
            status: supplied.status,
            ...(supplied.detail !== undefined
              ? { detail: supplied.detail }
              : {}),
          }
        : await probe(requirement);
      return {
        ...requirement,
        status: availability.status,
        ...(availability.detail !== undefined
          ? { detail: availability.detail }
          : {}),
      };
    },
  );
  return {
    status: resolved.some(
      (requirement) => requirement.required && requirement.status === 'missing',
    )
      ? 'setup_required'
      : 'ready',
    requirements: resolved,
  };
}

function indexProbes(
  probes: readonly CoreAgentPackageRequirementAvailability[] | undefined,
): Map<string, CoreAgentPackageRequirementAvailability> {
  const map = new Map<string, CoreAgentPackageRequirementAvailability>();
  if (!probes) return map;
  for (const probe of probes) {
    map.set(probe.id, probe);
  }
  return map;
}

export async function evaluatePublicAgentImportReadiness(
  params: CoreAgentDefinitionsPublicImportReadinessParams,
  probe: RequirementProbe = defaultProbeRequirement,
): Promise<CoreAgentDefinitionsPublicImportReadinessResult> {
  validatePublicProvenance(params);
  validateSharedAgentDocumentOrThrow(params.agent);
  if (!params.package) {
    return { status: 'ready', requirements: [] };
  }
  const readiness = await evaluateAgentPackageRequirements(
    params.package.environmentRequirements,
    indexProbes(params.requirementProbes),
    probe,
  );
  return {
    ...readiness,
    distributionMode: 'package',
    ...(params.package.publisherNotes
      ? { publisherNotes: params.package.publisherNotes }
      : {}),
    includedResources: params.package.resources.map(
      ({ id, displayName, kind, executableFiles }) => ({
        id,
        displayName,
        kind,
        ...(executableFiles ? { executableFiles } : {}),
      }),
    ),
  };
}

export async function evaluateSharedAgentImportReadiness(
  params: CoreAgentDefinitionsImportReadinessParams,
  probe: RequirementProbe = defaultProbeRequirement,
): Promise<CoreAgentDefinitionsImportReadinessResult> {
  try {
    validateId(params.agentId, 'shared agent id');
  } catch (error) {
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      code: 'core.agentDefinitions.invalidDefinition',
      message:
        error instanceof Error ? error.message : 'Invalid shared agent id',
      retry: { kind: 'never' },
    });
  }
  if (!params.sharedAgent) {
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'core.agentDefinitions.unavailable',
      message: 'Shared Agent detail is required to inspect import readiness.',
      retry: { kind: 'never' },
    });
  }
  const agent = params.sharedAgent;
  const readiness = agent.package
    ? await evaluateAgentPackageRequirements(
        agent.package.environmentRequirements,
        indexProbes(params.requirementProbes),
        probe,
      )
    : null;
  return {
    agent,
    matchedRefs: params.matchedRefs ?? [],
    unmatchedRefs: params.unmatchedRefs ?? [],
    requirements: readiness?.requirements ?? [],
  };
}
