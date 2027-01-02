import {
  isDataSharingOptInFeature,
  type DataSharingOptInFeature,
} from '../canopy-server';
import {
  isSharedAutomationContentHash,
  type SharedAutomationDocument,
} from '../automations';
import type { PinnedShareablePluginRef } from '../plugins';
import { isUuid } from '../uuid';
import type { ResourceOwner } from '../resource-owner';
import type {
  SharedCollectionDocument,
  SharedCollectionItemCounts,
} from '../collections';
import { isCuratedCatalogKey } from '../plugin-catalog';
import type { SharedAgentDocument } from '../agents';
import type { SharedBotDocument } from '../bots/share';
import {
  isWorkspaceTemplateContentHash,
  type SharedWorkspaceTemplateDocument,
} from '../workspace-templates';
import {
  PIPELINE_PACKAGE_CLIENT_VERSION,
  isPipelineContentHash,
  isPipelinePackageDigest,
  type PipelineDistributionMode,
  type PipelinePackageSummary,
} from '../pipelines/package';

export type DesktopShareDeepLinkPackageVersion =
  | 1
  | 2
  | 3
  | typeof PIPELINE_PACKAGE_CLIENT_VERSION;

function isDesktopShareDeepLinkPackageVersion(
  value: number,
): value is DesktopShareDeepLinkPackageVersion {
  return (
    Number.isInteger(value) &&
    value >= 1 &&
    value <= PIPELINE_PACKAGE_CLIENT_VERSION
  );
}

export const DESKTOP_SHARE_DEEP_LINK_HOST = 'share';

export interface PublicShareSkillDependency {
  kind: 'mcp' | 'plugin';
  name: string;
}

export interface PublisherSkillSummary {
  externalId: string;
  name: string;
  description: string;
  publisher: string;
}

export interface PublisherSkillCatalog {
  skills: PublisherSkillSummary[];
}

export interface SkillPublisherProvenance {
  name: string;
  sourceUrl: string;
  license: string | null;
  pluginName: string;
}

export interface ScopedShareProvenance {
  name: string | null;
  owner: ResourceOwner;
  shareScope: 'team' | 'organization';
}

export interface PublicSkillShareSnapshot {
  publisher?: SkillPublisherProvenance;
  sharedBy?: ScopedShareProvenance;
  sourceRemoteId?: string;
  entity: 'skill';
  externalId: string;
  name: string;
  description: string;
  rawSkill: string;
  contentHash: string;
  dependencies: PublicShareSkillDependency[];
  distributionMode?: PipelineDistributionMode;
  package?: PipelinePackageSummary;
  scopedShare?: boolean;
  authorUsername: string | null;
  updatedAt: string;
}

export interface PublicPipelineShareSnapshot {
  sourceRemoteId?: string;
  entity: 'pipeline';
  externalId: string;
  name: string;
  description: string;
  rawPipeline: string;
  contentHash: string;
  distributionMode?: PipelineDistributionMode;
  package?: PipelinePackageSummary;
  authorUsername: string | null;
  updatedAt: string;
}

export interface PublicPluginShareSnapshot {
  entity: 'plugin';
  sharedBy?: ScopedShareProvenance;
  externalId: string;
  name: string;
  description: string | null;
  ref: PinnedShareablePluginRef;
  refKey: string;
  marketplaceOrigin: string;
  authorUsername: string | null;
  updatedAt: string;
}

export interface PublicAgentShareSnapshot {
  sourceRemoteId?: string;
  entity: 'agent';
  externalId: string;
  agent: SharedAgentDocument;
  contentHash: string;
  distributionMode?: PipelineDistributionMode;
  package?: PipelinePackageSummary;
  authorUsername: string | null;
  updatedAt: string;
}

export interface PublicBotShareSnapshot {
  sourceRemoteId?: string;
  entity: 'bot';
  externalId: string;
  bot: SharedBotDocument;
  contentHash: string;
  authorUsername: string | null;
  updatedAt: string;
}

export interface PublicWorkspaceTemplateShareSnapshot {
  entity: 'workspace';
  externalId: string;
  template: SharedWorkspaceTemplateDocument;
  contentHash: string;
  readerVersion?: number;
  distributionMode?: PipelineDistributionMode;
  package?: PipelinePackageSummary;
  skillPackages?: Array<{
    clientKey: string;
    package: PipelinePackageSummary;
  }>;
  authorUsername: string | null;
  updatedAt: string;
}

export interface PublicCollectionShareSnapshot {
  entity: 'collection';
  externalId: string;
  collection: SharedCollectionDocument;
  contentHash: string;
  itemCounts: SharedCollectionItemCounts;
  customSkills: Array<{
    id: string;
    name: string;
    rawSkill: string;
    contentHash: string;
  }>;
  distributionMode?: PipelineDistributionMode;
  package?: PipelinePackageSummary;
  authorUsername: string | null;
  updatedAt: string;
}

export interface PublicAutomationShareSnapshot {
  entity: 'automation';
  externalId: string;
  sourceKind?: 'curated';
  automation: SharedAutomationDocument;
  pipelinePluginPins?: PinnedShareablePluginRef[];
  contentHash: string;
  distributionMode?: PipelineDistributionMode;
  package?: PipelinePackageSummary;
  authorUsername: string | null;
  updatedAt: string;
}

export type PublicShareSnapshot =
  | PublicSkillShareSnapshot
  | PublicPipelineShareSnapshot
  | PublicPluginShareSnapshot
  | PublicAgentShareSnapshot
  | PublicBotShareSnapshot
  | PublicWorkspaceTemplateShareSnapshot
  | PublicCollectionShareSnapshot
  | PublicAutomationShareSnapshot;

export type DeepLinkResolveShareResponse =
  | { ok: true; snapshot: PublicShareSnapshot }
  | {
      ok: false;
      reason:
        | 'not-found'
        | 'sign-in-required'
        | 'not-a-member'
        | 'cloud-unreachable'
        | 'client-upgrade-required'
        | 'share-changed'
        | 'unsupported-kind';
    }
  | {
      ok: false;
      reason: 'context-mismatch';
      organization: { id: string; name: string };
    };

export function publicShareSnapshotApiPath(
  apiNamespace: string,
  entity: DesktopShareDeepLinkEntity,
  externalId: string,
): string {
  const segment =
    entity === 'workspace' ? 'workspaces' : pathSegmentForEntity(entity);
  return `/api/v1/${apiNamespace}/public-shares/${segment}/${encodeURIComponent(
    externalId,
  )}`;
}

export const DESKTOP_SHARE_DEEP_LINK_MAX_LENGTH = 2048;

export type DesktopShareDeepLinkEntity =
  | 'skill'
  | 'pipeline'
  | 'plugin'
  | 'agent'
  | 'bot'
  | 'workspace'
  | 'collection'
  | 'automation'
  | 'shared-container';

export type DesktopShareDeepLinkIntent = 'install' | 'try';

export type DesktopShareDeepLinkSource = 'web_share_page';

export type DesktopShareDeepLinkAudience = 'PUBLIC' | 'TEAM' | 'ORGANIZATION';

const DEEP_LINK_INTENTS: readonly DesktopShareDeepLinkIntent[] = [
  'install',
  'try',
];
const DEEP_LINK_SOURCES: readonly DesktopShareDeepLinkSource[] = [
  'web_share_page',
];
const DEEP_LINK_AUDIENCES: readonly DesktopShareDeepLinkAudience[] = [
  'PUBLIC',
  'TEAM',
  'ORGANIZATION',
];

export interface DesktopShareDeepLink {
  entity: DesktopShareDeepLinkEntity;
  externalId: string;
  intent: DesktopShareDeepLinkIntent;
  source?: DesktopShareDeepLinkSource;
  audience?: DesktopShareDeepLinkAudience;
  packageVersion?: DesktopShareDeepLinkPackageVersion;
  expectedPipelineContentHash?: string;
  expectedDistributionMode?: PipelineDistributionMode;
  expectedPackageDigest?: string;
  expectedWorkspaceTemplateContentHash?: string;
  expectedCollectionContentHash?: string;
  expectedAutomationContentHash?: string;
  automationSource?: 'curated';
}

export interface DesktopRemoteControlDeepLink {
  destination: 'remote-control';
}

export type DesktopSettingsDeepLinkSection = 'privacy' | 'organizations';

export interface DesktopSettingsDeepLink {
  destination: 'settings';
  section: DesktopSettingsDeepLinkSection;
  optIn?: { feature: DataSharingOptInFeature; organizationId: string };
}

export interface DesktopLiveCollaborationDeepLink {
  destination: 'live-collaboration';
  shareId: string;
}

export type DesktopDeepLink =
  | DesktopShareDeepLink
  | DesktopShareUpdateRequiredDeepLink
  | DesktopRemoteControlDeepLink
  | DesktopSettingsDeepLink
  | DesktopOrgProjectDeepLink
  | DesktopLiveCollaborationDeepLink;

const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*$/;

export function buildDesktopRemoteControlDeepLink(scheme: string): string {
  if (!SCHEME_PATTERN.test(scheme)) {
    throw new Error(
      `Invalid desktop deep-link scheme (must match ${String(SCHEME_PATTERN)})`,
    );
  }
  return `${scheme}://remote-control`;
}

export function parseDesktopRemoteControlDeepLink(
  rawUrl: string,
  scheme: string,
): DesktopRemoteControlDeepLink | null {
  if (!SCHEME_PATTERN.test(scheme)) return null;
  if (rawUrl !== buildDesktopRemoteControlDeepLink(scheme)) return null;
  return { destination: 'remote-control' };
}

export function buildDesktopPrivacySettingsDeepLink(scheme: string): string {
  if (!SCHEME_PATTERN.test(scheme)) {
    throw new Error(
      `Invalid desktop deep-link scheme (must match ${String(SCHEME_PATTERN)})`,
    );
  }
  return `${scheme}://settings/privacy`;
}

export function buildDesktopOrganizationsSettingsDeepLink(
  scheme: string,
): string {
  if (!SCHEME_PATTERN.test(scheme)) {
    throw new Error(
      `Invalid desktop deep-link scheme (must match ${String(SCHEME_PATTERN)})`,
    );
  }
  return `${scheme}://settings/organization`;
}

export function buildDesktopPrivacyOptInDeepLink(
  scheme: string,
  input: { feature: DataSharingOptInFeature; organizationId: string },
): string {
  const base = buildDesktopPrivacySettingsDeepLink(scheme);
  if (
    !isDataSharingOptInFeature(input.feature) ||
    !PRIVACY_UUID_PATTERN.test(input.organizationId)
  ) {
    throw new Error('Invalid privacy opt-in request');
  }
  return `${base}?feature=${input.feature}&org=${input.organizationId.toLowerCase()}`;
}
const PRIVACY_UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export function parseDesktopSettingsDeepLink(
  rawUrl: string,
  scheme: string,
): DesktopSettingsDeepLink | null {
  if (!SCHEME_PATTERN.test(scheme) || rawUrl.length > 256) return null;
  if (rawUrl === buildDesktopOrganizationsSettingsDeepLink(scheme)) {
    return { destination: 'settings', section: 'organizations' };
  }
  const base = buildDesktopPrivacySettingsDeepLink(scheme);
  if (rawUrl !== base && !rawUrl.startsWith(`${base}?`)) return null;
  if (rawUrl.includes('#') || rawUrl === `${base}?` || /[\s\\]/.test(rawUrl))
    return null;
  try {
    const url = new URL(rawUrl);
    if (
      url.protocol !== `${scheme}:` ||
      url.host !== 'settings' ||
      url.pathname !== '/privacy' ||
      url.username ||
      url.password ||
      url.port ||
      url.hash
    )
      return null;
    if (rawUrl === base) return { destination: 'settings', section: 'privacy' };
    const entries = Array.from(url.searchParams.entries());
    if (
      entries.length !== 2 ||
      url.searchParams.getAll('feature').length !== 1 ||
      url.searchParams.getAll('org').length !== 1
    )
      return null;
    const feature = url.searchParams.get('feature');
    const organizationId = url.searchParams.get('org');
    if (
      !isDataSharingOptInFeature(feature) ||
      !organizationId ||
      !PRIVACY_UUID_PATTERN.test(organizationId)
    )
      return null;
    return {
      destination: 'settings',
      section: 'privacy',
      optIn: { feature, organizationId: organizationId.toLowerCase() },
    };
  } catch {
    return null;
  }
}

const UUID_SHARE_PATH_KINDS = [
  'skills',
  'pipelines',
  'plugins',
  'agents',
  'bots',
  'project-templates',
  'blueprints',
  'workspaces',
  'collections',
  'automations',
] as const;
const SHARE_PATH_KINDS: ReadonlySet<string> = new Set<string>([
  ...UUID_SHARE_PATH_KINDS,
  'shared-container',
]);
const SHARE_UUID_SOURCE =
  '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';

const SHARE_DEEP_LINK_PATH_PATTERN = new RegExp(
  `^/(?:(${UUID_SHARE_PATH_KINDS.join('|')})/(${SHARE_UUID_SOURCE})|(shared-container)/([A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]))$`,
);
const UNKNOWN_KIND_SHARE_PATH_PATTERN = new RegExp(
  `^/([a-z][a-z-]{0,31})/${SHARE_UUID_SOURCE}$`,
);
const CURATED_AUTOMATION_DEEP_LINK_PATH_PATTERN =
  /^\/automations\/([^/]{1,64})$/;

function entityForPathSegment(segment: string): DesktopShareDeepLinkEntity {
  if (segment === 'shared-container') return 'shared-container';
  if (segment === 'skills') return 'skill';
  if (segment === 'plugins') return 'plugin';
  if (segment === 'agents') return 'agent';
  if (segment === 'bots') return 'bot';
  if (segment === 'automations') return 'automation';
  if (segment === 'collections') return 'collection';
  if (
    segment === 'project-templates' ||
    segment === 'blueprints' ||
    segment === 'workspaces'
  )
    return 'workspace';
  return 'pipeline';
}

function pathSegmentForEntity(entity: DesktopShareDeepLinkEntity): string {
  if (entity === 'shared-container') return 'shared-container';
  if (entity === 'skill') return 'skills';
  if (entity === 'plugin') return 'plugins';
  if (entity === 'agent') return 'agents';
  if (entity === 'bot') return 'bots';
  if (entity === 'automation') return 'automations';
  if (entity === 'collection') return 'collections';
  if (entity === 'workspace') return 'project-templates';
  return 'pipelines';
}

export function buildDesktopShareDeepLink(input: {
  scheme: string;
  entity: DesktopShareDeepLinkEntity;
  externalId: string;
  intent?: DesktopShareDeepLinkIntent;
  source?: DesktopShareDeepLinkSource;
  audience?: DesktopShareDeepLinkAudience;
  packageVersion?: DesktopShareDeepLinkPackageVersion;
  expectedPipelineContentHash?: string;
  expectedDistributionMode?: PipelineDistributionMode;
  expectedPackageDigest?: string;
  expectedWorkspaceTemplateContentHash?: string;
  expectedCollectionContentHash?: string;
  expectedAutomationContentHash?: string;
  automationSource?: 'curated';
}): string {
  if (!SCHEME_PATTERN.test(input.scheme)) {
    throw new Error(
      `Invalid desktop deep-link scheme (must match ${String(SCHEME_PATTERN)})`,
    );
  }
  const curatedAutomation = input.automationSource === 'curated';
  if (
    input.automationSource !== undefined &&
    (input.entity !== 'automation' ||
      !curatedAutomation ||
      !isCuratedCatalogKey(input.externalId))
  ) {
    throw new Error('Invalid curated workflow deep link');
  }
  const externalId =
    input.entity === 'shared-container' || curatedAutomation
      ? input.externalId
      : input.externalId.toLowerCase();
  const path = `/${pathSegmentForEntity(input.entity)}/${externalId}`;
  if (!curatedAutomation && !SHARE_DEEP_LINK_PATH_PATTERN.test(path)) {
    throw new Error('Invalid share externalId (must be a canonical UUID)');
  }
  const query = new URLSearchParams();
  if (input.intent !== undefined && input.intent !== 'install') {
    query.set('intent', input.intent);
  }
  if (input.source !== undefined) {
    query.set('source', input.source);
  }
  if (curatedAutomation) {
    query.set('automationSource', 'curated');
  }
  if (input.audience !== undefined && input.audience !== 'PUBLIC') {
    query.set('audience', input.audience);
  }
  const pin = parseInstallPin(input.entity, {
    packageVersion: input.packageVersion,
    expectedPipelineContentHash: input.expectedPipelineContentHash,
    expectedCollectionContentHash: input.expectedCollectionContentHash,
    expectedDistributionMode: input.expectedDistributionMode,
    expectedPackageDigest: input.expectedPackageDigest,
  });
  if (pin === null) throw new Error('Invalid pipeline share install pin');
  if (pin.expectedPipelineContentHash !== undefined)
    query.set('expectedPipelineContentHash', pin.expectedPipelineContentHash);
  if (pin.expectedCollectionContentHash !== undefined)
    query.set(
      'expectedCollectionContentHash',
      pin.expectedCollectionContentHash,
    );
  if (pin.expectedDistributionMode !== undefined)
    query.set('expectedDistributionMode', pin.expectedDistributionMode);
  if (pin.packageVersion !== undefined)
    query.set('packageVersion', String(pin.packageVersion));
  if (pin.expectedPackageDigest !== undefined)
    query.set('expectedPackageDigest', pin.expectedPackageDigest);
  if (input.expectedWorkspaceTemplateContentHash !== undefined) {
    if (
      input.entity !== 'workspace' ||
      !isWorkspaceTemplateContentHash(
        input.expectedWorkspaceTemplateContentHash,
      )
    ) {
      throw new Error('Invalid workspace template share install pin');
    }
    query.set(
      'expectedWorkspaceTemplateContentHash',
      input.expectedWorkspaceTemplateContentHash,
    );
  }
  if (input.expectedAutomationContentHash !== undefined) {
    if (
      input.entity !== 'automation' ||
      !isSharedAutomationContentHash(input.expectedAutomationContentHash)
    ) {
      throw new Error('Invalid workflow share install pin');
    }
    query.set(
      'expectedAutomationContentHash',
      input.expectedAutomationContentHash,
    );
  }
  const suffix = query.size > 0 ? `?${query.toString()}` : '';
  return `${input.scheme}://${DESKTOP_SHARE_DEEP_LINK_HOST}${path}${suffix}`;
}

function hasSpaceOrControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

function parseShareDeepLinkUrl(rawUrl: string, scheme: string): URL | null {
  if (!SCHEME_PATTERN.test(scheme)) return null;
  if (rawUrl.length === 0 || rawUrl.length > DESKTOP_SHARE_DEEP_LINK_MAX_LENGTH)
    return null;
  if (hasSpaceOrControlCharacter(rawUrl)) return null;

  const preQuery = rawUrl.split('?', 1)[0] ?? rawUrl;
  if (/%|(?:^|[/\\])\.\.?(?:[/\\]|$)/.test(preQuery)) return null;

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }

  if (url.protocol !== `${scheme}:`) return null;
  if (url.host !== DESKTOP_SHARE_DEEP_LINK_HOST) return null;
  if (url.username !== '' || url.password !== '') return null;
  if (url.port !== '') return null;
  if (url.hash !== '') return null;
  return url;
}

export interface DesktopShareUpdateRequiredDeepLink {
  destination: 'share-update-required';
}

export function parseDesktopShareUpdateRequiredDeepLink(
  rawUrl: string,
  scheme: string,
): DesktopShareUpdateRequiredDeepLink | null {
  const url = parseShareDeepLinkUrl(rawUrl, scheme);
  if (url === null) return null;
  const kind = UNKNOWN_KIND_SHARE_PATH_PATTERN.exec(url.pathname)?.[1];
  if (kind === undefined || SHARE_PATH_KINDS.has(kind)) return null;
  return { destination: 'share-update-required' };
}

export function parseDesktopShareDeepLink(
  rawUrl: string,
  scheme: string,
): DesktopShareDeepLink | null {
  const url = parseShareDeepLinkUrl(rawUrl, scheme);
  if (url === null) return null;

  const automationSourceParams = url.searchParams.getAll('automationSource');
  if (automationSourceParams.length > 1) return null;
  const automationSource = automationSourceParams[0];
  if (automationSource !== undefined && automationSource !== 'curated') {
    return null;
  }
  const curatedMatch =
    automationSource === 'curated'
      ? CURATED_AUTOMATION_DEEP_LINK_PATH_PATTERN.exec(url.pathname)
      : null;
  const shareMatch =
    automationSource === undefined
      ? SHARE_DEEP_LINK_PATH_PATTERN.exec(url.pathname)
      : null;
  const segment = curatedMatch
    ? 'automations'
    : (shareMatch?.[1] ?? shareMatch?.[3]);
  const externalId = curatedMatch?.[1] ?? shareMatch?.[2] ?? shareMatch?.[4];
  if (segment === undefined || externalId === undefined) return null;
  if (curatedMatch && !isCuratedCatalogKey(externalId)) return null;

  const intentParam = url.searchParams.get('intent');
  const intent =
    DEEP_LINK_INTENTS.find((allowed) => allowed === intentParam) ?? 'install';
  const sourceParam = url.searchParams.get('source');
  const source = DEEP_LINK_SOURCES.find((allowed) => allowed === sourceParam);
  const audienceParam = url.searchParams.get('audience');
  const audience = DEEP_LINK_AUDIENCES.find(
    (allowed) => allowed === audienceParam,
  );

  const pinKeys = [
    'packageVersion',
    'expectedPipelineContentHash',
    'expectedCollectionContentHash',
    'expectedDistributionMode',
    'expectedPackageDigest',
  ] as const;
  if (pinKeys.some((key) => url.searchParams.getAll(key).length > 1))
    return null;
  const packageVersion = parsePipelinePackageClientVersion(
    url.searchParams.get('packageVersion'),
  );
  if (packageVersion === 'invalid') return null;
  const pin = parseInstallPin(entityForPathSegment(segment), {
    packageVersion,
    expectedPipelineContentHash:
      url.searchParams.get('expectedPipelineContentHash') ?? undefined,
    expectedCollectionContentHash:
      url.searchParams.get('expectedCollectionContentHash') ?? undefined,
    expectedDistributionMode:
      url.searchParams.get('expectedDistributionMode') ?? undefined,
    expectedPackageDigest:
      url.searchParams.get('expectedPackageDigest') ?? undefined,
  });
  if (pin === null) return null;
  const workspaceHashParams = url.searchParams.getAll(
    'expectedWorkspaceTemplateContentHash',
  );
  if (workspaceHashParams.length > 1) return null;
  const expectedWorkspaceTemplateContentHash = workspaceHashParams[0];
  if (
    expectedWorkspaceTemplateContentHash !== undefined &&
    ((segment !== 'project-templates' &&
      segment !== 'blueprints' &&
      segment !== 'workspaces') ||
      !isWorkspaceTemplateContentHash(expectedWorkspaceTemplateContentHash))
  ) {
    return null;
  }
  const automationHashParams = url.searchParams.getAll(
    'expectedAutomationContentHash',
  );
  if (automationHashParams.length > 1) return null;
  const expectedAutomationContentHash = automationHashParams[0];
  if (
    expectedAutomationContentHash !== undefined &&
    (segment !== 'automations' ||
      !isSharedAutomationContentHash(expectedAutomationContentHash))
  ) {
    return null;
  }

  return {
    entity: entityForPathSegment(segment),
    externalId:
      segment === 'shared-container' ? externalId : externalId.toLowerCase(),
    intent,
    ...(source !== undefined ? { source } : {}),
    ...(audience !== undefined && audience !== 'PUBLIC' ? { audience } : {}),
    ...pin,
    ...(expectedWorkspaceTemplateContentHash === undefined
      ? {}
      : { expectedWorkspaceTemplateContentHash }),
    ...(expectedAutomationContentHash === undefined
      ? {}
      : { expectedAutomationContentHash }),
    ...(automationSource === undefined ? {} : { automationSource }),
  };
}

type InstallPinFields = Pick<
  DesktopShareDeepLink,
  | 'packageVersion'
  | 'expectedPipelineContentHash'
  | 'expectedCollectionContentHash'
  | 'expectedDistributionMode'
  | 'expectedPackageDigest'
>;

function parseInstallPin(
  entity: DesktopShareDeepLinkEntity,
  fields: Omit<InstallPinFields, 'expectedDistributionMode'> & {
    expectedDistributionMode?: string;
  },
): InstallPinFields | null {
  const hasAny = Object.values(fields).some((value) => value !== undefined);
  if (!hasAny) return {};
  if (entity !== 'pipeline' && entity !== 'collection') return null;
  if (
    (entity === 'collection' &&
      fields.expectedPipelineContentHash !== undefined) ||
    (entity === 'pipeline' &&
      fields.expectedCollectionContentHash !== undefined)
  )
    return null;
  const contentHash =
    entity === 'collection'
      ? fields.expectedCollectionContentHash
      : fields.expectedPipelineContentHash;
  if (!isPipelineContentHash(contentHash)) return null;
  const hashFields =
    entity === 'collection'
      ? { expectedCollectionContentHash: contentHash }
      : { expectedPipelineContentHash: contentHash };
  if (
    entity === 'collection' &&
    fields.expectedDistributionMode === undefined &&
    fields.packageVersion === undefined &&
    fields.expectedPackageDigest === undefined
  )
    return hashFields;
  if (fields.expectedDistributionMode === 'definition_only') {
    if (
      fields.packageVersion !== undefined ||
      fields.expectedPackageDigest !== undefined
    )
      return null;
    return {
      ...hashFields,
      expectedDistributionMode: 'definition_only',
    };
  }
  if (
    fields.expectedDistributionMode !== 'package' ||
    fields.packageVersion === undefined ||
    !isDesktopShareDeepLinkPackageVersion(fields.packageVersion) ||
    !isPipelinePackageDigest(fields.expectedPackageDigest)
  )
    return null;
  return {
    packageVersion: fields.packageVersion,
    ...hashFields,
    expectedDistributionMode: 'package',
    expectedPackageDigest: fields.expectedPackageDigest,
  };
}

function parsePipelinePackageClientVersion(
  value: string | null,
): DesktopShareDeepLink['packageVersion'] | 'invalid' {
  if (value === null) return undefined;
  if (!/^[1-9][0-9]*$/.test(value)) return 'invalid';
  const parsed = Number(value);
  return isDesktopShareDeepLinkPackageVersion(parsed) ? parsed : 'invalid';
}

export interface DesktopOrgProjectDeepLink {
  destination: 'org-project';
  projectId: string;
  organizationId: string;
}

export function parseDesktopOrgProjectDeepLink(
  rawUrl: string,
  scheme: string,
): DesktopOrgProjectDeepLink | null {
  if (SCHEME_PATTERN.test(scheme) === false) return null;
  try {
    const url = new URL(rawUrl);
    const uuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const projectId = url.pathname.slice(1);
    const organizationId = url.searchParams.get('org');
    if (
      url.protocol !== `${scheme}:` ||
      url.hostname !== 'org-project' ||
      url.username !== '' ||
      url.password !== '' ||
      url.port !== '' ||
      url.hash !== '' ||
      uuid.test(projectId) === false ||
      organizationId === null ||
      uuid.test(organizationId) === false ||
      Array.from(url.searchParams.keys()).length !== 1
    )
      return null;
    return {
      destination: 'org-project',
      projectId: projectId.toLowerCase(),
      organizationId: organizationId.toLowerCase(),
    };
  } catch {
    return null;
  }
}

export function buildDesktopLiveCollaborationDeepLink(
  scheme: string,
  shareId: string,
): string {
  if (!SCHEME_PATTERN.test(scheme)) {
    throw new Error(
      `Invalid desktop deep-link scheme (must match ${String(SCHEME_PATTERN)})`,
    );
  }
  if (!isUuid(shareId)) {
    throw new Error('Invalid live collaboration share id');
  }
  return `${scheme}://live-collaboration/${shareId.toLowerCase()}`;
}

export function parseDesktopLiveCollaborationDeepLink(
  rawUrl: string,
  scheme: string,
): DesktopLiveCollaborationDeepLink | null {
  if (!SCHEME_PATTERN.test(scheme)) return null;
  try {
    const url = new URL(rawUrl);
    const shareId = url.pathname.slice(1);
    if (
      url.protocol !== `${scheme}:` ||
      url.hostname !== 'live-collaboration' ||
      url.username !== '' ||
      url.password !== '' ||
      url.port !== '' ||
      url.hash !== '' ||
      url.search !== '' ||
      !isUuid(shareId)
    )
      return null;
    return {
      destination: 'live-collaboration',
      shareId: shareId.toLowerCase(),
    };
  } catch {
    return null;
  }
}
