import {
  isResourceContextRefusal,
  resourceContextRefusalReason,
} from '../lib/resource-context-error';
import { classifyResourceOwner } from '@canopy/execution-engine/lib/resource-context';
import { BRAND } from '@canopy/brand/current';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import {
  IPC_CHANNELS,
  type DeepLinkResolveShareResponse,
} from '@canopy/desktop-shared/types';
import {
  isPipelineContentHash,
  isPipelinePackageDigest,
} from '@canopy/protocol/pipelines';
import { isWorkspaceTemplateContentHash } from '@canopy/protocol/workspace-templates';
import { isSharedAutomationContentHash } from '@canopy/protocol/automations';
import { isCuratedCatalogKey } from '@canopy/protocol/plugin-catalog';
import type { CoreShareResolveParams } from '@canopy/protocol/canopy-core';
import type { DesktopShareDeepLinkEntity } from '@canopy/protocol/share-deep-link';
import {
  CanopyCloudClientError,
  requestCanopyCloudJson,
} from '../canopy-cloud/client';
import { getScopedAgentShareSnapshot } from '../canopy-cloud/public-share-client';
import { reportShareHandoffEvent } from '../canopy-cloud/share-handoff-events';
import { agentResourceContextEnabled } from '../agents/resource-lanes';
import { resolveShareInDaemon } from '../lib/daemon-share-resolve-route';
import { registerIpcHandler } from './register';
import {
  AgentSharingRefusalError,
  type AgentSharingRefusal,
} from '../canopy-runtime/daemon-agent-sharing-route';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const SHARE_KIND_RESOLVES: Readonly<
  Record<DesktopShareDeepLinkEntity, boolean>
> = {
  skill: true,
  pipeline: true,
  plugin: true,
  agent: true,
  automation: true,
  collection: true,
  workspace: true,
  bot: false,
  'shared-container': false,
};

const SHARE_KIND_RESOLVES_BY_NAME: ReadonlyMap<string, boolean> = new Map(
  Object.entries(SHARE_KIND_RESOLVES),
);

function shareKindResolves(entity: unknown): boolean | undefined {
  return typeof entity === 'string'
    ? SHARE_KIND_RESOLVES_BY_NAME.get(entity)
    : undefined;
}

type ResolvePins = Omit<
  CoreShareResolveParams,
  '_meta' | 'entity' | 'externalId' | 'audience' | 'automationSource'
>;

function parsePins(entity: string, request: object): ResolvePins | null {
  const read = (key: string): unknown => Reflect.get(request, key);
  if (entity === 'collection') {
    const pins: ResolvePins = {};
    for (const key of [
      'expectedCollectionContentHash',
      'expectedPackageDigest',
    ] as const) {
      const value = read(key);
      if (value === undefined) continue;
      if (typeof value !== 'string' || value.length === 0 || value.length > 256)
        return null;
      pins[key] = value;
    }
    const mode = read('expectedDistributionMode');
    if (mode === undefined) return pins;
    if (mode !== 'package' && mode !== 'definition_only') return null;
    return { ...pins, expectedDistributionMode: mode };
  }
  const pins: ResolvePins = {};
  if (entity === 'pipeline') {
    const contentHash = read('expectedPipelineContentHash');
    if (isPipelineContentHash(contentHash))
      pins.expectedPipelineContentHash = contentHash;
    const mode = read('expectedDistributionMode');
    if (mode === 'package' || mode === 'definition_only')
      pins.expectedDistributionMode = mode;
    const digest = read('expectedPackageDigest');
    if (isPipelinePackageDigest(digest)) pins.expectedPackageDigest = digest;
  }
  const workspaceHash = read('expectedWorkspaceTemplateContentHash');
  if (entity === 'workspace' && isWorkspaceTemplateContentHash(workspaceHash))
    pins.expectedWorkspaceTemplateContentHash = workspaceHash;
  const automationHash = read('expectedAutomationContentHash');
  if (entity === 'automation' && isSharedAutomationContentHash(automationHash))
    pins.expectedAutomationContentHash = automationHash;
  return pins;
}

async function organizationSwitchFor(
  externalId: string,
): Promise<{ id: string; name: string } | null> {
  try {
    const detail = await requestCanopyCloudJson<unknown>(
      `/api/v1/${BRAND.web.apiNamespace}/agents/${encodeURIComponent(externalId)}`,
    );
    const owner =
      typeof detail === 'object' && detail !== null
        ? classifyResourceOwner(Reflect.get(detail, 'owner'), { strict: true })
        : 'unknown';
    if (typeof owner !== 'object') return null;
    const service = getWorkspaceContextService();
    const { context, organizations } = service.getState();
    if (
      owner.organizationId === service.personalOrganizationId() ||
      (context.kind === 'organization' &&
        context.organizationId === owner.organizationId)
    )
      return null;
    const membership = organizations.find(
      (organization) => organization.id === owner.organizationId,
    );
    return membership === undefined
      ? null
      : { id: membership.id, name: membership.name };
  } catch {
    return null;
  }
}

const AGENT_SHARING_REFUSAL_STATUS: Readonly<
  Record<AgentSharingRefusal, 401 | 403 | 404>
> = { 'not-found': 404, forbidden: 403, unauthenticated: 401 };

async function resolveScopedAgentShare(
  externalId: string,
  scoped: boolean,
): Promise<DeepLinkResolveShareResponse> {
  try {
    return {
      ok: true,
      snapshot: await getScopedAgentShareSnapshot(externalId),
    };
  } catch (error) {
    if (isResourceContextRefusal(error)) {
      const organization =
        resourceContextRefusalReason(error) === 'context-mismatch' && scoped
          ? await organizationSwitchFor(externalId)
          : null;
      return organization === null
        ? { ok: false, reason: 'not-found' }
        : { ok: false, reason: 'context-mismatch', organization };
    }
    if (
      error instanceof CanopyCloudClientError &&
      error.code === 'missing-api-key'
    )
      return { ok: false, reason: 'sign-in-required' };
    const status =
      error instanceof CanopyCloudClientError && error.code === 'http-error'
        ? error.status
        : error instanceof AgentSharingRefusalError
          ? AGENT_SHARING_REFUSAL_STATUS[error.refusal]
          : undefined;
    if (status === 401) return { ok: false, reason: 'sign-in-required' };
    if (status === 403) return { ok: false, reason: 'not-a-member' };
    if (status === 404) return { ok: false, reason: 'not-found' };
    return { ok: false, reason: 'cloud-unreachable' };
  }
}

export async function resolveShareSnapshot(
  request: unknown,
): Promise<DeepLinkResolveShareResponse> {
  if (typeof request !== 'object' || request === null) {
    return { ok: false, reason: 'not-found' };
  }
  const entity: unknown = Reflect.get(request, 'entity');
  const externalId: unknown = Reflect.get(request, 'externalId');
  const audience: unknown = Reflect.get(request, 'audience');
  const automationSource: unknown = Reflect.get(request, 'automationSource');
  const curatedAutomation =
    entity === 'automation' && automationSource === 'curated';
  const resolves = shareKindResolves(entity);
  if (resolves === false) {
    return typeof externalId === 'string' &&
      UUID_PATTERN.test(externalId) &&
      automationSource === undefined
      ? { ok: false, reason: 'unsupported-kind' }
      : { ok: false, reason: 'not-found' };
  }
  if (
    resolves !== true ||
    typeof entity !== 'string' ||
    typeof externalId !== 'string' ||
    (curatedAutomation
      ? !isCuratedCatalogKey(externalId)
      : !UUID_PATTERN.test(externalId)) ||
    (automationSource !== undefined && !curatedAutomation)
  ) {
    return { ok: false, reason: 'not-found' };
  }
  const scoped = audience === 'TEAM' || audience === 'ORGANIZATION';
  if (entity === 'agent' && scoped)
    return resolveScopedAgentShare(externalId, true);
  const pins = parsePins(entity, request);
  if (pins === null) return { ok: false, reason: 'share-changed' };
  const result = await resolveShareInDaemon({
    entity: entity as CoreShareResolveParams['entity'],
    externalId,
    ...(scoped ? { audience } : {}),
    ...(curatedAutomation ? { automationSource: 'curated' as const } : {}),
    ...pins,
  });
  if (
    entity === 'agent' &&
    !result.ok &&
    result.reason === 'not-found' &&
    agentResourceContextEnabled()
  )
    return resolveScopedAgentShare(externalId, false);
  return result as DeepLinkResolveShareResponse;
}

export function parseHandoffEventRequest(request: unknown): {
  entity:
    | 'skill'
    | 'pipeline'
    | 'plugin'
    | 'agent'
    | 'bot'
    | 'workspace'
    | 'collection'
    | 'automation';
  externalId: string;
  eventType: 'INSTALLED' | 'TRY_NOW';
  audience?: 'TEAM' | 'ORGANIZATION';
} | null {
  const isObject = typeof request === 'object' && request !== null;
  const entity: unknown = isObject ? Reflect.get(request, 'entity') : undefined;
  const externalId: unknown = isObject
    ? Reflect.get(request, 'externalId')
    : undefined;
  const eventType: unknown = isObject
    ? Reflect.get(request, 'eventType')
    : undefined;
  const audience: unknown = isObject
    ? Reflect.get(request, 'audience')
    : undefined;
  if (
    (entity !== 'skill' &&
      entity !== 'pipeline' &&
      entity !== 'plugin' &&
      entity !== 'agent' &&
      entity !== 'bot' &&
      entity !== 'workspace' &&
      entity !== 'collection' &&
      entity !== 'automation') ||
    typeof externalId !== 'string' ||
    !UUID_PATTERN.test(externalId) ||
    (eventType !== 'INSTALLED' && eventType !== 'TRY_NOW') ||
    (audience !== undefined &&
      audience !== 'TEAM' &&
      audience !== 'ORGANIZATION')
  ) {
    return null;
  }
  return {
    entity,
    externalId,
    eventType,
    ...(audience !== undefined ? { audience } : {}),
  };
}

export function registerDeepLinkHandlers(): void {
  registerIpcHandler(IPC_CHANNELS.deepLinkResolveShare, (_event, request) =>
    resolveShareSnapshot(request),
  );
  registerIpcHandler(
    IPC_CHANNELS.deepLinkReportHandoffEvent,
    (_event, request): void => {
      const parsed = parseHandoffEventRequest(request);
      if (!parsed) return;
      void reportShareHandoffEvent(parsed);
    },
  );
}
