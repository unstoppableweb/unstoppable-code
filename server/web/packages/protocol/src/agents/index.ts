import { MARKETPLACE_PUBLIC_SHARE_PREFIXES } from '../marketplace';
import type { ResourceOwner } from '../resource-owner';
import type { PublicShareVersion } from '../sharing';

import { isShareablePluginRef, type ShareablePluginRef } from '../plugins';
import { normalizeShareablePluginRef } from '../plugins';
import type {
  PipelineDistributionMode,
  PipelinePackageRef,
  PipelinePackageSummary,
} from '../pipelines/package';

export const SHARED_AGENT_API_VERSION = 1;

export const AGENT_SHARE_PATH_PREFIX = MARKETPLACE_PUBLIC_SHARE_PREFIXES.agent;

export function agentSharePath(externalId: string): string {
  return `${AGENT_SHARE_PATH_PREFIX}/${externalId}`;
}

export const AGENT_SHARE_SCOPES = ['private', 'team', 'organization'] as const;

export type AgentShareScope = (typeof AGENT_SHARE_SCOPES)[number];

export const MAX_SHARED_AGENT_BYTES = 256 * 1024;

export const MAX_SHARED_AGENT_NAME_LENGTH = 200;

export const MAX_SHARED_AGENT_ID_LENGTH = 200;

export const MAX_SHARED_AGENT_INSTRUCTIONS_BYTES = 64 * 1024;

export const AGENT_MODEL_PREFIX = 'agent_model_';
export const AGENT_MODEL_ID_PREFIX = AGENT_MODEL_PREFIX;
const AGENT_MODEL_ID_SLUG_PATTERN = /^[a-z0-9]+(?:_[a-z0-9]+)*$/;

export function isValidSharedAgentModelId(id: string): boolean {
  if (!id.startsWith(AGENT_MODEL_PREFIX)) {
    return false;
  }
  return AGENT_MODEL_ID_SLUG_PATTERN.test(id.slice(AGENT_MODEL_PREFIX.length));
}

export const AGENT_DEFAULT_BASE_MODEL = 'default';

export function isAgentDefaultBaseModel(baseModel: string): boolean {
  return baseModel === AGENT_DEFAULT_BASE_MODEL;
}

export function isAgentModel(model?: string | null): model is string {
  return typeof model === 'string' && model.startsWith(AGENT_MODEL_PREFIX);
}

export function agentBaseModelRequirement(
  baseModel: string,
):
  | { kind: 'default' }
  | { kind: 'catalog' }
  | { kind: 'refused'; message: string } {
  if (isAgentModel(baseModel)) {
    return {
      kind: 'refused',
      message: 'Agent base model must be a provider model, not another Agent.',
    };
  }
  return isAgentDefaultBaseModel(baseModel)
    ? { kind: 'default' }
    : { kind: 'catalog' };
}

export function appendAgentInstructions(
  existing: string | undefined,
  instructions: string,
): string | undefined {
  const trimmed = instructions.trim();
  if (!trimmed) {
    return existing;
  }
  const agentBlock = `You are now a user defined agent with these additional instructions: ${trimmed}`;
  return existing ? `${existing}\n\n${agentBlock}` : agentBlock;
}

export function describeAgentBaseModel(
  baseModel: string,
  modelLabel: (model: string) => string = (model) => model,
): string {
  return isAgentDefaultBaseModel(baseModel)
    ? 'Default model'
    : modelLabel(baseModel);
}

export const AGENT_ROUTE_SEPARATOR = '@';

export function formatAgentRouteModelId(
  agentId: string,
  baseModel: string,
): string {
  return `${agentId}${AGENT_ROUTE_SEPARATOR}${baseModel}`;
}

export function parseAgentRouteModelId(
  model: string,
): { agentId: string; baseModel: string } | null {
  const separator = model.indexOf(AGENT_ROUTE_SEPARATOR);
  if (separator < 0) return null;
  const agentId = model.slice(0, separator);
  const baseModel = model.slice(separator + AGENT_ROUTE_SEPARATOR.length);
  if (
    !isValidSharedAgentModelId(agentId) ||
    baseModel.length === 0 ||
    baseModel.startsWith(AGENT_MODEL_PREFIX) ||
    isAgentDefaultBaseModel(baseModel)
  ) {
    return null;
  }
  return { agentId, baseModel };
}

export function isSameModelSelection(
  model: string | undefined,
  selected: string,
): boolean {
  if (model === undefined) return false;
  return (
    model === selected || parseAgentRouteModelId(model)?.agentId === selected
  );
}

export type AgentShareOwner = ResourceOwner;

export interface AgentShareActor {
  id: string;
  name: string | null;
  email: string | null;
}

export interface SharedAgentDocument {
  version: 1;
  id: string;
  name: string;
  baseModel: string;
  instructions: string;
  plugins: ShareablePluginRef[];
}

export interface SharedAgentPublicShareInfo {
  externalId: string;
  pinnedContentHash: string;
  upToDate: boolean;
  sharePath: string;
  createdAt: string;
  updatedAt: string;
}

export interface SharedAgentSummary {
  id: string;
  name: string;
  modelId: string;
  baseModel: string;
  instructionsPreview: string;
  contentHash: string;
  shareScope: AgentShareScope;
  owner: AgentShareOwner;
  createdAt: string;
  updatedAt: string;
  createdBy: AgentShareActor;
  canUpdate: boolean;
  canDelete: boolean;
  publicShare?: SharedAgentPublicShareInfo | null;
}

export interface SharedAgentDetail extends SharedAgentSummary {
  agent: SharedAgentDocument;
  distributionMode?: PipelineDistributionMode;
  package?: PipelinePackageSummary;
}

export interface ListSharedAgentsRequest {
  serverId: string;
  limit?: number;
  cursor?: string;
  query?: string;
  createdBy?: 'me' | 'anyone';
}

export interface ListSharedAgentsResponse {
  agents: SharedAgentSummary[];
  nextCursor?: string;
}

export interface GetSharedAgentRequest {
  serverId: string;
  agentId: string;
}

export interface CreateSharedAgentRequest {
  serverId: string;
  agent: SharedAgentDocument;
  shareScope?: AgentShareScope;
  teamId?: string;
  organizationId?: string;
  capabilityPackage?: PipelinePackageRef | null;
  committedPackageUploadId?: string;
}

export interface UpdateSharedAgentRequest {
  serverId: string;
  agentId: string;
  agent: SharedAgentDocument;
  expectedContentHash?: string;
  shareScope?: AgentShareScope;
  teamId?: string;
  organizationId?: string;
  capabilityPackage?: PipelinePackageRef | null;
  committedPackageUploadId?: string;
  revokePublicShare?: PublicShareVersion;
}

export function serializeSharedAgentForHash(
  agent: SharedAgentDocument,
): string {
  return JSON.stringify({
    version: 1,
    id: agent.id,
    name: agent.name.trim(),
    baseModel: agent.baseModel,
    instructions: agent.instructions,
    plugins: agent.plugins.map((plugin) => normalizeShareablePluginRef(plugin)),
  } satisfies SharedAgentDocument);
}

export interface DeleteSharedAgentRequest {
  serverId: string;
  agentId: string;
}

export interface PublishSharedAgentPublicShareResponse {
  publicShare: SharedAgentPublicShareInfo;
}

export type SharedAgentValidationResult =
  | { ok: true; document: SharedAgentDocument }
  | { ok: false; error: string };

export function serializedByteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

export function isShareableAgentPluginList(
  value: unknown,
): value is ShareablePluginRef[] {
  return (
    Array.isArray(value) && value.every((ref) => isShareablePluginRef(ref))
  );
}

export function validateSharedAgentDocument(
  value: unknown,
): SharedAgentValidationResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, error: 'Agent document must be an object.' };
  }
  const doc = value as Record<string, unknown>;

  if (doc.version !== SHARED_AGENT_API_VERSION) {
    return {
      ok: false,
      error: `Unsupported shared Agent version; expected ${SHARED_AGENT_API_VERSION}.`,
    };
  }
  if (typeof doc.id !== 'string' || !isValidSharedAgentModelId(doc.id)) {
    return {
      ok: false,
      error: `Agent id must start with "${AGENT_MODEL_PREFIX}" and use a lowercase slug with letters, numbers, and single underscores.`,
    };
  }
  if (doc.id.length > MAX_SHARED_AGENT_ID_LENGTH) {
    return {
      ok: false,
      error: `Agent id exceeds ${MAX_SHARED_AGENT_ID_LENGTH} characters.`,
    };
  }
  if (typeof doc.name !== 'string' || doc.name.trim().length === 0) {
    return { ok: false, error: 'Agent name is required.' };
  }
  if (doc.name.length > MAX_SHARED_AGENT_NAME_LENGTH) {
    return {
      ok: false,
      error: `Agent name exceeds ${MAX_SHARED_AGENT_NAME_LENGTH} characters.`,
    };
  }
  if (typeof doc.baseModel !== 'string' || doc.baseModel.trim().length === 0) {
    return { ok: false, error: 'Agent baseModel is required.' };
  }
  if (doc.baseModel.startsWith(AGENT_MODEL_PREFIX)) {
    return {
      ok: false,
      error: 'Agent baseModel must be a provider model, not another Agent.',
    };
  }
  if (typeof doc.instructions !== 'string') {
    return { ok: false, error: 'Agent instructions must be a string.' };
  }
  if (
    serializedByteLength(doc.instructions) > MAX_SHARED_AGENT_INSTRUCTIONS_BYTES
  ) {
    return {
      ok: false,
      error: `Agent instructions exceed ${MAX_SHARED_AGENT_INSTRUCTIONS_BYTES} bytes.`,
    };
  }
  if (!isShareableAgentPluginList(doc.plugins)) {
    return {
      ok: false,
      error: 'Agent plugins must all be shareable plugin refs.',
    };
  }

  const document: SharedAgentDocument = {
    version: SHARED_AGENT_API_VERSION,
    id: doc.id,
    name: doc.name,
    baseModel: doc.baseModel,
    instructions: doc.instructions,
    plugins: doc.plugins,
  };

  if (serializedByteLength(document) > MAX_SHARED_AGENT_BYTES) {
    return {
      ok: false,
      error: `Shared Agent document exceeds ${MAX_SHARED_AGENT_BYTES} bytes.`,
    };
  }

  return { ok: true, document };
}
