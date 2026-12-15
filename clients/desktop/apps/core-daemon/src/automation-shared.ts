import { defineRuntimeModule, type RuntimeModule } from '@canopy/core-runtime';
import type {
  DaemonCloudAccountServices,
  DaemonCloudEndpoint,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  AutomationSharedDetailSchema,
  AutomationSharedListResultSchema,
  AutomationSharedPublishToPublicResultSchema,
  CORE_AUTOMATION_SHARED_INSTRUCTION_DEFINITIONS,
  CORE_AUTOMATION_SHARED_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { createDaemonCloudShareTransport } from './pipeline-shared';

/*
 * CAN-9910: shared automations and public links, one signed cloud
 * request each under the daemon's cloud account. The daemon keeps no pages:
 * Electron main keeps each lane's page and ETag and sends the ETag back as
 * `ifNoneMatch`. Main checks the returned owner against the caller's context.
 */
export function createDaemonAutomationSharedModule(
  services: DaemonCloudAccountServices,
  cloud: DaemonCloudEndpoint,
): RuntimeModule {
  const { send, fresh, parse } = createDaemonCloudShareTransport(
    services,
    cloud,
    {
      resource: 'automations',
      code: 'core.automation.shared',
      service: 'automation',
    },
  );
  return defineRuntimeModule({
    name: 'core.automation.shared',
    plane: 'core',
    definitions: {
      queries: CORE_AUTOMATION_SHARED_QUERY_DEFINITIONS,
      instructions: CORE_AUTOMATION_SHARED_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.automation.shared.get': async (
          { remoteId, credentialGeneration },
          ctx,
        ) =>
          parse(
            AutomationSharedDetailSchema,
            await fresh(ctx, credentialGeneration, '/' + remoteId),
          ),
        'core.automation.shared.list': async (
          { credentialGeneration, ifNoneMatch, ...filters },
          ctx,
        ) => {
          delete filters._meta;
          // The direct client's query order: limit, cursor, q, createdBy,
          // then the lane.
          const query = new URLSearchParams();
          for (const [key, value] of Object.entries(filters))
            if (
              typeof value === 'number' ||
              (typeof value === 'string' && value !== '')
            )
              query.set(key, String(value));
          const result = await send(
            ctx,
            credentialGeneration,
            query.size ? '?' + query.toString() : '',
            { ...(ifNoneMatch !== undefined && { ifNoneMatch }) },
          );
          if (result.status === 'not-modified')
            return { status: 'not-modified' as const };
          const page = parse(AutomationSharedListResultSchema, result.body);
          return {
            status: 'fresh' as const,
            automations: page.automations,
            nextCursor: page.nextCursor ?? null,
            etag:
              result.etag && /^[!-~]{1,512}$/.test(result.etag)
                ? result.etag
                : null,
          };
        },
      },
      instructions: {
        'core.automation.shared.create': async (
          { credentialGeneration, automationJson, ...fields },
          ctx,
        ) => {
          delete fields._meta;
          const automation: unknown = JSON.parse(automationJson);
          return parse(
            AutomationSharedDetailSchema,
            await fresh(ctx, credentialGeneration, '', {
              method: 'POST',
              body: { automation, ...fields },
            }),
          );
        },
        'core.automation.shared.update': async (
          { remoteId, credentialGeneration, automationJson, ...fields },
          ctx,
        ) => {
          delete fields._meta;
          const automation: unknown = JSON.parse(automationJson);
          return parse(
            AutomationSharedDetailSchema,
            await fresh(ctx, credentialGeneration, '/' + remoteId, {
              method: 'PUT',
              body: { automation, ...fields },
            }),
          );
        },
        'core.automation.shared.delete': async (
          { remoteId, credentialGeneration },
          ctx,
        ) => {
          await send(ctx, credentialGeneration, '/' + remoteId, {
            method: 'DELETE',
          });
          return null;
        },
        'core.automation.shared.publishToPublic': async (
          { remoteId, credentialGeneration, expectedContentHash },
          ctx,
        ) =>
          parse(
            AutomationSharedPublishToPublicResultSchema,
            await fresh(
              ctx,
              credentialGeneration,
              '/' + remoteId + '/public-share',
              {
                method: 'POST',
                ...(expectedContentHash !== undefined && {
                  ifMatch: `"${expectedContentHash}"`,
                }),
              },
            ),
          ),
        'core.automation.shared.revokePublic': async (
          { remoteId, credentialGeneration },
          ctx,
        ) => {
          await send(
            ctx,
            credentialGeneration,
            '/' + remoteId + '/public-share',
            { method: 'DELETE' },
          );
          return null;
        },
      },
      streams: {},
    },
  });
}
