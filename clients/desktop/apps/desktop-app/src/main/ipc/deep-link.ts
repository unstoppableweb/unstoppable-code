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
import type { DesktopShareDeepLinkEntity } from '@canopy/protocol/share-deep-link';
import {
  CanopyCloudClientError,
  requestCanopyCloudJson,
} from '../canopy-cloud/client';
import {
  getPublicPipelineShareSnapshot,
  getPublicPluginShareSnapshot,
  getPublicSkillShareSnapshot,
  getPublicAgentShareSnapshot,
  getPublicAutomationShareSnapshot,
  getPublicWorkspaceTemplateSnapshot,
  getPublicCollectionShareSnapshot,
  getScopedCollectionShareSnapshot,
  getScopedAgentShareSnapshot,
  getScopedPluginShareSnapshot,
  getScopedSkillShareSnapshot,
  type PublicPipelineSharePin,
} from '../canopy-cloud/public-share-client';
import { reportShareHandoffEvent } from '../canopy-cloud/share-handoff-events';
import { getSharedAutomation } from '../automations/canopy-server-client';
import { getCuratedAutomation } from '../automations/curated-automation-catalog';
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

/**
 * Structural narrowing for the pipeline install pin the renderer forwards from
 * the parsed deep link. IPC payloads are untrusted, and the pin is only ever
 * sent onward when every present field is individually well-formed, so a
 * malformed pin degrades to an unpinned resolve rather than a bogus query.
 */
function parseInstallPin(request: object): PublicPipelineSharePin {
  const pin: PublicPipelineSharePin = {};
  const contentHash: unknown = Reflect.get(
    request,
    'expectedPipelineContentHash',
  );
  if (isPipelineContentHash(contentHash))
    pin.expectedPipelineContentHash = contentHash;
  const mode: unknown = Reflect.get(request, 'expectedDistributionMode');
  if (mode === 'package' || mode === 'definition_only')
    pin.expectedDistributionMode = mode;
  const digest: unknown = Reflect.get(request, 'expectedPackageDigest');
  if (isPipelinePackageDigest(digest)) pin.expectedPackageDigest = digest;
  return pin;
}

function parseWorkspaceTemplateInstallPin(request: object): string | undefined {
  const contentHash: unknown = Reflect.get(
    request,
    'expectedWorkspaceTemplateContentHash',
  );
  return isWorkspaceTemplateContentHash(contentHash) ? contentHash : undefined;
}

function parseAutomationInstallPin(request: object): string | undefined {
  const contentHash: unknown = Reflect.get(
    request,
    'expectedAutomationContentHash',
  );
  return isSharedAutomationContentHash(contentHash) ? contentHash : undefined;
}

async function getScopedAutomationShareSnapshot(
  externalId: string,
  expectedContentHash: string | undefined,
): Promise<Extract<DeepLinkResolveShareResponse, { ok: true }>['snapshot']> {
  const detail = await getSharedAutomation(externalId);
  if (
    expectedContentHash !== undefined &&
    detail.contentHash !== expectedContentHash
  ) {
    throw new CanopyCloudClientError(
      'http-error',
      'This shared automation changed.',
      409,
      'automation_share_changed',
    );
  }
  return {
    entity: 'automation',
    externalId: detail.id,
    automation: detail.automation,
    contentHash: detail.contentHash,
    distributionMode:
      detail.automation.capabilityPackage === undefined
        ? 'definition_only'
        : 'package',
    authorUsername: null,
    updatedAt: detail.updatedAt,
  };
}

async function getCuratedAutomationSnapshot(
  key: string,
  expectedContentHash: string | undefined,
): Promise<Extract<DeepLinkResolveShareResponse, { ok: true }>['snapshot']> {
  const detail = await getCuratedAutomation(key);
  if (
    expectedContentHash !== undefined &&
    detail.contentHash !== expectedContentHash
  ) {
    throw new CanopyCloudClientError(
      'http-error',
      'This curated automation changed.',
      409,
      'automation_share_changed',
    );
  }
  return {
    entity: 'automation',
    externalId: detail.key,
    sourceKind: 'curated',
    automation: detail.automation,
    contentHash: detail.contentHash,
    distributionMode:
      detail.package === undefined ? 'definition_only' : 'package',
    ...(detail.package === undefined ? {} : { package: detail.package }),
    authorUsername: null,
    updatedAt: detail.updatedAt,
  };
}

/** The cloud collection of each kind a scoped share link can name. */
const SCOPED_SHARE_COLLECTIONS: ReadonlyMap<string, string> = new Map([
  ['skill', 'skills'],
  ['plugin', 'plugins'],
  ['collection', 'collections'],
  ['automation', 'automations'],
  ['agent', 'agents'],
]);

/**
 * The reader's own organization that owns a scoped share refused for the
 * active context (CAN-10112), or `null`. The share is read again only for its
 * owner, which is matched against the reader's on-device organization list;
 * the name comes from that list. Any other owner, a failed read, or the owning
 * organization already being active yields `null`, so a share of an
 * organization the reader doesn't belong to stays `not-found`.
 */
async function organizationSwitchFor(
  entity: unknown,
  externalId: string,
): Promise<{ id: string; name: string } | null> {
  const collection =
    typeof entity === 'string' ? SCOPED_SHARE_COLLECTIONS.get(entity) : null;
  if (collection === undefined || collection === null) return null;
  try {
    const detail = await requestCanopyCloudJson<unknown>(
      `/api/v1/${BRAND.web.apiNamespace}/${collection}/${encodeURIComponent(externalId)}`,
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
 * Resolves a deep-linked public share to its pinned snapshot for the landing
 * modal (CAN-2361). The renderer holds the parsed deep-link payload, so this
 * re-validates the id shape, forwards the reviewed pipeline install pin, and
 * collapses failures to a typed result: `not-found` for unavailable shares
 * (including uniform 404 and policy denial), `sign-in-required` for missing or
 * expired credentials, `not-a-member` for account access refusals (403),
 * `client-upgrade-required` for a package
 * share this build cannot install (426), `share-changed` when the share was
 * republished after the recipient reviewed it (409
 * `pipeline_share_changed`), `unsupported-kind` for a well-formed link to a
 * kind this build cannot open, `context-mismatch` for a scoped share owned by
 * one of the reader's own organizations while another context is active
 * (CAN-10112), and `cloud-unreachable` for everything else.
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
    typeof externalId !== 'string' ||
    (curatedAutomation
      ? !isCuratedCatalogKey(externalId)
      : !UUID_PATTERN.test(externalId)) ||
    (automationSource !== undefined && !curatedAutomation)
  ) {
    return { ok: false, reason: 'not-found' };
  }

  try {
    const snapshot =
      entity === 'skill'
        ? audience === 'TEAM' || audience === 'ORGANIZATION'
          ? await getScopedSkillShareSnapshot(externalId)
          : await getPublicSkillShareSnapshot(externalId)
        : entity === 'pipeline'
          ? await getPublicPipelineShareSnapshot(
              externalId,
              parseInstallPin(request),
            )
          : entity === 'plugin'
            ? audience === 'TEAM' || audience === 'ORGANIZATION'
              ? await getScopedPluginShareSnapshot(externalId)
              : await getPublicPluginShareSnapshot(externalId)
            : entity === 'automation'
              ? curatedAutomation
                ? await getCuratedAutomationSnapshot(
                    externalId,
                    parseAutomationInstallPin(request),
                  )
                : audience === 'TEAM' || audience === 'ORGANIZATION'
                  ? await getScopedAutomationShareSnapshot(
                      externalId,
                      parseAutomationInstallPin(request),
                    )
                  : await getPublicAutomationShareSnapshot(
                      externalId,
                      parseAutomationInstallPin(request),
                    )
              : entity === 'workspace'
                ? await getPublicWorkspaceTemplateSnapshot(
                    externalId,
                    parseWorkspaceTemplateInstallPin(request),
                  )
                : entity === 'collection'
                  ? audience === 'TEAM' || audience === 'ORGANIZATION'
                    ? await getScopedCollectionShareSnapshot(externalId)
                    : // The landing installs members through the shared
                      // install, which honours a pin (CAN-10044 rule C7).
                      await getPublicCollectionShareSnapshot(
                        externalId,
                        undefined,
                        { readPluginPins: true },
                      )
                  : entity !== 'agent'
                    ? null
                    : audience === 'TEAM' || audience === 'ORGANIZATION'
                      ? await getScopedAgentShareSnapshot(externalId)
                      : await getPublicAgentShareSnapshot(externalId);
    // A kind served in the table but not dispatched above is no agent share.
    if (snapshot === null) return { ok: false, reason: 'unsupported-kind' };
    if (snapshot.entity === 'collection') {
      const expectedHash: unknown = Reflect.get(
        request,
        'expectedCollectionContentHash',
      );
      const expectedDigest: unknown = Reflect.get(
        request,
        'expectedPackageDigest',
      );
      const expectedMode: unknown = Reflect.get(
        request,
        'expectedDistributionMode',
      );
      if (
        (expectedHash !== undefined && expectedHash !== snapshot.contentHash) ||
        (expectedDigest !== undefined &&
          expectedDigest !== snapshot.package?.digest) ||
        (expectedMode !== undefined &&
          expectedMode !== (snapshot.package ? 'package' : 'definition_only'))
      ) {
        return { ok: false, reason: 'share-changed' };
      }
    }
    return { ok: true, snapshot };
  } catch (error) {
    // Lanes raise their policy denials as plain `<Noun> unavailable (…)`
    // errors, which are unavailable shares like the typed denial.
    if (isResourceContextRefusal(error)) {
      const organization =
        resourceContextRefusalReason(error) === 'context-mismatch' &&
        (audience === 'TEAM' || audience === 'ORGANIZATION') &&
        !curatedAutomation
          ? await organizationSwitchFor(entity, externalId)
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
    if (
      error instanceof CanopyCloudClientError &&
      error.code === 'http-error'
    ) {
      // `426` is the web's package-capability gate. This build has no package
      // installer, so it is surfaced as an upgrade prompt and must never fall
      // through to a definition-only install of a package share.
      if (error.status === 426)
        return { ok: false, reason: 'client-upgrade-required' };
      if (
        error.status === 409 &&
        (error.serverCode === 'pipeline_share_changed' ||
          error.serverCode === 'workspace_template_share_changed' ||
          error.serverCode === 'automation_share_changed')
      )
        return { ok: false, reason: 'share-changed' };
    }
    return { ok: false, reason: 'cloud-unreachable' };
  }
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
