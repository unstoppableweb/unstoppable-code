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

/**
 * Whether this build's landing resolves each share kind the protocol names
 * (CAN-9636). Exhaustive, so a new kind needs a decision here; `false` asks
 * the reader to update instead of calling the share unavailable (for a UUID
 * id; a `shared-container` token stays not found). `bot` and
 * `shared-container` open their own landings and never resolve here.
 */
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

// A Map, not an object lookup: `constructor` or `toString` is not a kind.
const SHARE_KIND_RESOLVES_BY_NAME: ReadonlyMap<string, boolean> = new Map(
  Object.entries(SHARE_KIND_RESOLVES),
);

/** `true`/`false` for a kind the protocol names, `undefined` otherwise. */
function shareKindResolves(entity: unknown): boolean | undefined {
  return typeof entity === 'string'
    ? SHARE_KIND_RESOLVES_BY_NAME.get(entity)
    : undefined;
}

type ResolvePins = Omit<
  CoreShareResolveParams,
  '_meta' | 'entity' | 'externalId' | 'audience' | 'automationSource'
>;

/**
 * The install pins the renderer forwards from the parsed deep link. IPC
 * payloads are untrusted: a pipeline, Blueprint or automation pin is sent on
 * only when well-formed (a malformed one degrades to an unpinned resolve), and
 * a Collection pin that cannot match any snapshot is `null` (the landing
 * answers `share-changed`, as when it was compared in main).
 */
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

/**
 * The reader's own organization that owns a scoped Agent share refused for
 * the active context (CAN-10112), or `null`. The share is read again only for
 * its owner, which is matched against the reader's on-device organization
 * list; the name comes from that list. Any other owner, a failed read, or the
 * owning organization already being active yields `null`, so a share of an
 * organization the reader doesn't belong to stays `not-found`. The daemon
 * answers this itself for every other kind.
 */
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
    // The personal organization opens only in Personal, never by switching.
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

/** The cloud status each daemon-classified Agent sharing refusal stands for. */
const AGENT_SHARING_REFUSAL_STATUS: Readonly<
  Record<AgentSharingRefusal, 401 | 403 | 404>
> = { 'not-found': 404, forbidden: 403, unauthenticated: 401 };

/**
 * The scoped Agent arm, already served by core-daemon
 * (`core.agentSharing.get`): a team or organization Agent link, or a public
 * Agent link the public read did not find while Agent resource contexts are on.
 */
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
    // Lanes raise their policy denials as plain `<Noun> unavailable (…)`
    // errors, which are unavailable shares like the typed denial.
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
    // One mapping for a cloud answer, whether main read it or the daemon
    // classified it (scoped model presets, CAN-10125).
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

/**
 * Resolves a deep-linked share to its pinned snapshot for the landing modal
 * (CAN-2361). The renderer holds the parsed deep-link payload, so this
 * re-validates the id shape and the reviewed install pins, then asks
 * core-daemon (`core.share.resolve`, CAN-9913 L7), which reads the share and
 * collapses failures to a typed result: `not-found` for unavailable shares
 * (including uniform 404 and policy denial), `sign-in-required` for missing or
 * expired credentials, `not-a-member` for account access refusals (403),
 * `client-upgrade-required` for a package share this build cannot install
 * (426), `share-changed` when the share was republished after the recipient
 * reviewed it, `context-mismatch` for a scoped share owned by one of the
 * reader's own organizations while another context is active (CAN-10112), and
 * `cloud-unreachable` for everything else, including an unavailable daemon:
 * main never reads the share itself. `unsupported-kind` is answered here for
 * a well-formed link to a kind this build cannot open.
 */
export async function resolveShareSnapshot(
  request: unknown,
): Promise<DeepLinkResolveShareResponse> {
  // IPC payloads are untrusted: narrow structurally instead of trusting the
  // renderer-declared type.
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
    // A fixed reason: nothing from the request reaches the reader.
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
  // The snapshot is the cloud's pinned share, forwarded as the landing reads it.
  return result as DeepLinkResolveShareResponse;
}

/** Structural narrowing for the renderer-reported funnel legs. */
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
      // CAN-9527: the install modal's Add, counted by the share's beacon.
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
      // Fire-and-forget by contract; the reporter itself never throws.
      void reportShareHandoffEvent(parsed);
    },
  );
}
