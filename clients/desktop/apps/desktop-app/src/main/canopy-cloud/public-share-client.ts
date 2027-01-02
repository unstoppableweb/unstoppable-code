import { getSharedAgent } from '../agents/canopy-server-client';
import { withPackageVersionNegotiation } from './package-version-negotiation';
import { skillResourceContextEnabled } from '../skills/resource-lanes';
import { getSharedPipeline } from '../pipelines/canopy-server-client';
import { pipelineResourceContextEnabled } from '../pipelines/resource-lanes';
import { createHash } from 'node:crypto';
import { BRAND } from '@canopy/brand/current';
import {
  PIPELINE_PACKAGE_VERSION_HEADER,
  publicShareSnapshotApiPath,
  SHARED_PLUGIN_READER_VERSION,
  SHARED_PLUGIN_READER_VERSION_HEADER,
  type PipelineDistributionMode,
  type PublicPipelineShareSnapshot,
  type PublicPluginShareSnapshot,
  type PublicSkillShareSnapshot,
  type PublicAgentShareSnapshot,
  type PublicBotShareSnapshot,
  type PublicAutomationShareSnapshot,
  type PublicCollectionShareSnapshot,
  type SharedPipelineDetail,
  type SharedSkillDetail,
  type ScopedShareProvenance,
} from '@canopy/protocol';
import {
  SHARED_AUTOMATION_READER_VERSION,
  SHARED_AUTOMATION_READER_VERSION_HEADER,
} from '@canopy/protocol/automations';
import { isResourceOwner } from '@canopy/protocol/resource-owner';
import {
  SHARED_BOT_READER_VERSION,
  SHARED_BOT_READER_VERSION_HEADER,
} from '@canopy/protocol/bots';
import {
  CanopyCloudClientError,
  requestCanopyCloudJson,
  requestCanopyCloudPublicJson,
} from './client';

function isNotFound(error: unknown): boolean {
  return (
    error instanceof CanopyCloudClientError &&
    error.code === 'http-error' &&
    error.status === 404
  );
}

function scopedResourcePath(
  entity: 'skills' | 'pipelines',
  id: string,
): string {
  return `/api/v1/${BRAND.web.apiNamespace}/${entity}/${encodeURIComponent(id)}`;
}

function requireScopedShare(
  scope: string | undefined,
): asserts scope is ScopedShareProvenance['shareScope'] {
  if (scope === 'team' || scope === 'organization') return;
  throw new CanopyCloudClientError('http-error', 'Share not found', 404);
}

export async function getPublicSkillShareSnapshot(
  externalId: string,
): Promise<PublicSkillShareSnapshot> {
  const path = publicShareSnapshotApiPath(
    BRAND.web.apiNamespace,
    'skill',
    externalId,
  );
  try {
    return await withPackageVersionNegotiation((version) =>
      requestCanopyCloudPublicJson<PublicSkillShareSnapshot>(path, {
        headers: { [PIPELINE_PACKAGE_VERSION_HEADER]: String(version) },
      }),
    );
  } catch (error) {
    if (!isNotFound(error)) throw error;
    return getScopedSkillShareSnapshot(externalId);
  }
}

export async function getScopedSkillShareSnapshot(
  externalId: string,
): Promise<PublicSkillShareSnapshot> {
  const skill = skillResourceContextEnabled()
    ? await (
        await import('../skills/canopy-server-client')
      ).getSharedSkill(externalId)
    : await withPackageVersionNegotiation((version) =>
        requestCanopyCloudJson<SharedSkillDetail>(
          scopedResourcePath('skills', externalId),
          {
            headers: { [PIPELINE_PACKAGE_VERSION_HEADER]: String(version) },
          },
        ),
      );
  const shareScope = skill.shareScope;
  requireScopedShare(shareScope);
  return {
    ...(skillResourceContextEnabled() ? { sourceRemoteId: skill.id } : {}),
    entity: 'skill',
    externalId: skill.id,
    name: skill.name,
    description: skill.description,
    rawSkill: skill.rawSkill,
    contentHash: skill.contentHash,
    dependencies: [],
    distributionMode: skill.distributionMode,
    package: skill.package,
    scopedShare: true,
    authorUsername: null,
    ...(isResourceOwner(skill.owner)
      ? {
          sharedBy: {
            name: skill.createdBy.name,
            owner: skill.owner,
            shareScope,
          },
        }
      : {}),
    updatedAt: skill.updatedAt,
  };
}

export interface PublicPipelineSharePin {
  expectedPipelineContentHash?: string;
  expectedDistributionMode?: PipelineDistributionMode;
  expectedPackageDigest?: string;
}

export async function getPublicPipelineShareSnapshot(
  externalId: string,
  pin?: PublicPipelineSharePin,
): Promise<PublicPipelineShareSnapshot> {
  const query = new URLSearchParams();
  if (pin?.expectedPipelineContentHash !== undefined)
    query.set('expectedPipelineContentHash', pin.expectedPipelineContentHash);
  if (pin?.expectedDistributionMode !== undefined)
    query.set('expectedDistributionMode', pin.expectedDistributionMode);
  if (pin?.expectedPackageDigest !== undefined)
    query.set('expectedPackageDigest', pin.expectedPackageDigest);
  const path = publicShareSnapshotApiPath(
    BRAND.web.apiNamespace,
    'pipeline',
    externalId,
  );
  try {
    const requestSnapshot = (
      version: number,
    ): Promise<PublicPipelineShareSnapshot> =>
      requestCanopyCloudPublicJson<PublicPipelineShareSnapshot>(
        query.size > 0 ? `${path}?${query.toString()}` : path,
        {
          headers: {
            [PIPELINE_PACKAGE_VERSION_HEADER]: String(version),
          },
        },
      );
    return await withPackageVersionNegotiation(requestSnapshot);
  } catch (error) {
    if (!isNotFound(error)) throw error;
    const pipeline = pipelineResourceContextEnabled()
      ? await getSharedPipeline(externalId)
      : await requestCanopyCloudJson<SharedPipelineDetail>(
          scopedResourcePath('pipelines', externalId),
        );
    requireScopedShare(pipeline.shareScope);
    return {
      entity: 'pipeline',
      ...(pipelineResourceContextEnabled()
        ? {
            sourceRemoteId: pipeline.id,
            distributionMode: pipeline.distributionMode ?? 'definition_only',
            ...(pipeline.package ? { package: pipeline.package } : {}),
          }
        : {}),
      externalId: pipeline.id,
      name: pipeline.name,
      description: pipeline.description,
      rawPipeline: pipeline.rawPipeline,
      contentHash: createHash('sha256')
        .update(pipeline.rawPipeline)
        .digest('hex'),
      authorUsername: null,
      updatedAt: pipeline.updatedAt,
    };
  }
}

export async function getPublicPluginShareSnapshot(
  externalId: string,
  signal?: AbortSignal,
): Promise<PublicPluginShareSnapshot> {
  return requestCanopyCloudPublicJson<PublicPluginShareSnapshot>(
    publicShareSnapshotApiPath(BRAND.web.apiNamespace, 'plugin', externalId),
    {
      headers: {
        [SHARED_PLUGIN_READER_VERSION_HEADER]: String(
          SHARED_PLUGIN_READER_VERSION,
        ),
      },
      ...(signal ? { signal } : {}),
    },
  );
}

export async function getPublicCollectionShareSnapshot(
  externalId: string,
  signal?: AbortSignal,
  options: { readPluginPins?: boolean } = {},
): Promise<PublicCollectionShareSnapshot> {
  const path = publicShareSnapshotApiPath(
    BRAND.web.apiNamespace,
    'collection',
    externalId,
  );
  return withPackageVersionNegotiation((version) =>
    requestCanopyCloudPublicJson<PublicCollectionShareSnapshot>(path, {
      headers: {
        [PIPELINE_PACKAGE_VERSION_HEADER]: String(version),
        ...(options.readPluginPins
          ? {
              [SHARED_PLUGIN_READER_VERSION_HEADER]: String(
                SHARED_PLUGIN_READER_VERSION,
              ),
            }
          : {}),
      },
      ...(signal ? { signal } : {}),
    }),
  );
}

export function getPublicBotShareSnapshot(
  externalId: string,
): Promise<PublicBotShareSnapshot> {
  return requestCanopyCloudPublicJson<PublicBotShareSnapshot>(
    publicShareSnapshotApiPath(BRAND.web.apiNamespace, 'bot', externalId),
    {
      headers: {
        [SHARED_BOT_READER_VERSION_HEADER]: String(SHARED_BOT_READER_VERSION),
      },
    },
  );
}

export async function getScopedAgentShareSnapshot(
  externalId: string,
): Promise<PublicAgentShareSnapshot> {
  const detail = await getSharedAgent(externalId);
  requireScopedShare(detail.shareScope);
  return {
    entity: 'agent',
    externalId: detail.id,
    sourceRemoteId: detail.id,
    agent: detail.agent,
    contentHash: detail.contentHash,
    distributionMode: detail.distributionMode,
    package: detail.package,
    authorUsername: null,
    updatedAt: detail.updatedAt,
  };
}

export async function getPublicAutomationShareSnapshot(
  externalId: string,
  expectedAutomationContentHash?: string,
  options: { readonly readPluginPins?: boolean } = {},
): Promise<PublicAutomationShareSnapshot> {
  const path = publicShareSnapshotApiPath(
    BRAND.web.apiNamespace,
    'automation',
    externalId,
  );
  const query = new URLSearchParams();
  if (expectedAutomationContentHash !== undefined) {
    query.set('expectedAutomationContentHash', expectedAutomationContentHash);
  }
  const url = query.size > 0 ? `${path}?${query.toString()}` : path;
  const readerHeaders: Record<string, string> =
    options.readPluginPins === true
      ? {
          [SHARED_AUTOMATION_READER_VERSION_HEADER]: String(
            SHARED_AUTOMATION_READER_VERSION,
          ),
        }
      : {};
  return withPackageVersionNegotiation((version) =>
    requestCanopyCloudPublicJson<PublicAutomationShareSnapshot>(url, {
      headers: {
        [PIPELINE_PACKAGE_VERSION_HEADER]: String(version),
        ...readerHeaders,
      },
    }),
  );
}
