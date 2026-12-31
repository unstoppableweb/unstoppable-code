import {
  CORE_CATALOG_SKILL_SHARED_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_SKILL_SHARED_QUERY_DEFINITIONS,
  CatalogSkillSharedDetailSchema,
  CatalogSkillSharedPageSchema,
  CatalogSkillSharedPublishResultSchema,
  CatalogSkillSharedSummarySchema,
  type CatalogSkillSharedCreateParams,
  type CatalogSkillSharedListParams,
  type CatalogSkillSharedListResult,
  type CatalogSkillSharedUpdateParams,
} from '@canopy/protocol/canopy-core';
import {
  PIPELINE_PACKAGE_CLIENT_VERSION,
  PIPELINE_PACKAGE_VERSION_HEADER,
} from '@canopy/protocol/pipelines';
import {
  sharedSkillCreateBody,
  sharedSkillUpdateBody,
} from '@canopy/protocol/skills';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import type { CloudAccountRequestPort } from '../cloud-account/request-port';
import {
  DISCARD_BODY,
  type CloudSendOptions,
  cloudRequest,
  cloudSend,
  parseCloudResult,
  type SharedPluginCloudPort,
} from './plugin-shared-handlers';

// CAN-9911 S2: main's shared-skill requests (`skills/canopy-server-client`)
// through the CAN-6997 request port and the shared-plugin sender.

const ENTITY_TAG = /^[!-~](?:[ -~]*[!-~])?$/;

export function createCoreCatalogSkillSharedModule(port: {
  readonly requests: CloudAccountRequestPort;
  readonly apiPrefix: string;
}): RuntimeModule {
  const cloud: SharedPluginCloudPort = {
    ...port,
    subject: { code: 'core.catalog.skill.shared', noun: 'skill' },
  };
  const skillPath = (id: string): string =>
    `${port.apiPrefix}/skills/${encodeURIComponent(id)}`;
  const call = (
    context: CanopyHandlerContext,
    read: boolean,
  ): Pick<CloudSendOptions, 'signal' | 'metadata' | 'retryable'> => ({
    signal: context.signal,
    metadata: context.metadata,
    retryable: read,
  });
  // Main's create and update send this client's package version and never
  // step down: only the read negotiates.
  const packageHeaders = {
    [PIPELINE_PACKAGE_VERSION_HEADER]: String(PIPELINE_PACKAGE_CLIENT_VERSION),
  };

  return defineRuntimeModule({
    name: 'core.catalog.skill.shared',
    plane: 'core',
    definitions: {
      queries: CORE_CATALOG_SKILL_SHARED_QUERY_DEFINITIONS,
      instructions: CORE_CATALOG_SKILL_SHARED_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.catalog.skill.shared.list': async (
          params: CatalogSkillSharedListParams,
          context: CanopyHandlerContext,
        ): Promise<CatalogSkillSharedListResult> => {
          // Main's query order: limit, cursor, q, createdBy, then the lane.
          const search = new URLSearchParams();
          if (params.limit !== undefined)
            search.set('limit', String(params.limit));
          if (params.cursor) search.set('cursor', params.cursor);
          if (params.query) search.set('q', params.query);
          if (params.createdBy) search.set('createdBy', params.createdBy);
          if (params.shareScope) search.set('shareScope', params.shareScope);
          if (params.organizationId)
            search.set('organizationId', params.organizationId);
          const { ifNoneMatch } = params;
          const suffix = search.size > 0 ? `?${search.toString()}` : '';
          const response = await cloudSend(cloud, {
            operation: 'core.catalog.skill.shared.list',
            path: `${port.apiPrefix}/skills${suffix}`,
            ...call(context, true),
            ...(ifNoneMatch !== undefined ? { ifNoneMatch } : {}),
          });
          if (response.status === 304) return { notModified: true };
          const { etag } = response;
          return {
            page: parseCloudResult(
              response,
              CatalogSkillSharedPageSchema,
              cloud.subject,
            ),
            etag:
              etag !== undefined && etag.length <= 512 && ENTITY_TAG.test(etag)
                ? etag
                : null,
          };
        },
        'core.catalog.skill.shared.get': async (
          { skillId }: { skillId: string },
          context: CanopyHandlerContext,
        ) => {
          // Steps down once, as main's `withPackageVersionNegotiation` does.
          const read = (
            version: number,
          ): Promise<
            ReturnType<typeof CatalogSkillSharedSummarySchema.parse>
          > =>
            cloudRequest(cloud, {
              operation: 'core.catalog.skill.shared.get',
              path: skillPath(skillId),
              headers: { [PIPELINE_PACKAGE_VERSION_HEADER]: String(version) },
              ...call(context, true),
              result: CatalogSkillSharedSummarySchema,
            });
          try {
            return await read(PIPELINE_PACKAGE_CLIENT_VERSION);
          } catch (error) {
            const details = (
              error instanceof CanopyOperationError
                ? error.payload.details
                : null
            ) as Record<string, unknown> | null;
            const required = details?.['requiredPackageVersion'];
            if (
              details?.['httpStatus'] !== 426 ||
              details['serverCode'] !==
                'pipeline_package_client_upgrade_required' ||
              !Number.isInteger(required) ||
              (required as number) < 1 ||
              (required as number) >= PIPELINE_PACKAGE_CLIENT_VERSION
            )
              throw error;
            return read(required as number);
          }
        },
      },
      instructions: {
        'core.catalog.skill.shared.publishToPublic': (
          { skillId }: { skillId: string },
          context: CanopyHandlerContext,
        ) =>
          cloudRequest(cloud, {
            operation: 'core.catalog.skill.shared.publishToPublic',
            path: `${skillPath(skillId)}/public-share`,
            method: 'POST',
            ...call(context, false),
            result: CatalogSkillSharedPublishResultSchema,
          }),
        'core.catalog.skill.shared.revokePublic': (
          { skillId }: { skillId: string },
          context: CanopyHandlerContext,
        ) =>
          cloudRequest(cloud, {
            operation: 'core.catalog.skill.shared.revokePublic',
            path: `${skillPath(skillId)}/public-share`,
            method: 'DELETE',
            ...call(context, false),
            result: DISCARD_BODY,
          }),
        // CAN-10540: main's `deleteSharedSkill`; main has already checked the
        // share's resource context and clears its own links after the answer.
        'core.catalog.skill.shared.delete': (
          { skillId }: { skillId: string },
          context: CanopyHandlerContext,
        ) =>
          cloudRequest(cloud, {
            operation: 'core.catalog.skill.shared.delete',
            path: skillPath(skillId),
            method: 'DELETE',
            ...call(context, false),
            result: DISCARD_BODY,
          }),
        // CAN-10540: main's `createSharedSkill` and `updateSharedSkill`
        // sends. Main has checked the share and its bytes and links its local
        // skill after the answer; the body is built as main builds it.
        'core.catalog.skill.shared.create': (
          params: CatalogSkillSharedCreateParams,
          context: CanopyHandlerContext,
        ) =>
          cloudRequest(cloud, {
            operation: 'core.catalog.skill.shared.create',
            path: `${port.apiPrefix}/skills`,
            method: 'POST',
            body: sharedSkillCreateBody(params),
            headers: packageHeaders,
            ...call(context, false),
            result: CatalogSkillSharedDetailSchema,
          }),
        'core.catalog.skill.shared.update': (
          params: CatalogSkillSharedUpdateParams,
          context: CanopyHandlerContext,
        ) =>
          cloudRequest(cloud, {
            operation: 'core.catalog.skill.shared.update',
            path: skillPath(params.skillId),
            method: 'PUT',
            body: sharedSkillUpdateBody(params),
            headers: packageHeaders,
            ...call(context, false),
            result: CatalogSkillSharedDetailSchema,
          }),
      },
      streams: {},
    },
  });
}
