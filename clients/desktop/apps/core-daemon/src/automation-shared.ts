import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type {
  DaemonCloudAccountServices,
  DaemonCloudEndpoint,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  AutomationCuratedDetailSchema,
  AutomationCuratedListResultSchema,
  AutomationSharedDetailSchema,
  AutomationSharedListResultSchema,
  AutomationSharedPublishToPublicResultSchema,
  CORE_AUTOMATION_SHARED_INSTRUCTION_DEFINITIONS,
  CORE_AUTOMATION_SHARED_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { createDaemonCloudShareTransport } from './pipeline-shared';

/** The server capability the curated catalog needs (canopy-server list). */
const CATALOG_CAPABILITY = 'automation-catalog-v1';

/*
 * CAN-9910: shared automations and public links, one signed cloud
 * request each under the daemon's cloud account. The daemon keeps no pages:
 * Electron main keeps each lane's page and ETag and sends the ETag back as
 * `ifNoneMatch`. Main checks the returned owner against the caller's context.
 * The curated catalog is read the same way; main keeps its page cache.
 */
export function createDaemonAutomationSharedModule(
  services: DaemonCloudAccountServices,
  cloud: DaemonCloudEndpoint,
): RuntimeModule {
  const family = {
    resource: 'automations',
    code: 'core.automation.shared',
    service: 'automation',
  } as const;
  const { send, fresh, parse } = createDaemonCloudShareTransport(
    services,
    cloud,
    family,
  );
  // The curated catalog: the same account lease, its own unbranded path.
  const curated = createDaemonCloudShareTransport(services, cloud, {
    ...family,
    catalog: 'curated-automations',
  });
  /*
   * CAN-9910: the catalog capability, checked against the account the daemon
   * holds, so main neither discovers nor stores capabilities for the catalog.
   * A held list without it (or no list) re-probes the account; the refresher
   * stores what it finds. Only a probe that saved a list still without it
   * refuses. An unconfirmed probe (offline, a 401, custody) leaves the
   * decision to the read, whose fence and status say what happened, and an
   * account other than the caller's is never probed for it: the read's own
   * fence refuses it.
   */
  let probing:
    | { readonly generation: number; readonly outcome: Promise<string | null> }
    | undefined;
  async function assertCatalog(
    ctx: CanopyHandlerContext,
    generation: number,
  ): Promise<void> {
    const held = async (): Promise<boolean | null> => {
      const read = await services.authority.read();
      if (
        read.kind !== 'ok' ||
        read.credentialGeneration !== generation ||
        !read.record ||
        read.record.accountId !== ctx.metadata.expectedCloudAccountId
      )
        return null;
      const capabilities = read.record.entry['capabilities'];
      return (
        Array.isArray(capabilities) && capabilities.includes(CATALOG_CAPABILITY)
      );
    };
    if ((await held()) !== false) return;
    ctx.signal.throwIfAborted();
    // Reads that miss together share one probe per generation, kept until
    // the probe itself settles (each of its requests is bounded by the
    // probe's own timeout) and never cancelled by one caller leaving.
    let outcome =
      probing?.generation === generation ? probing.outcome : undefined;
    if (!outcome) {
      outcome = services.refresher.refresh().then(
        (result) => result.outcome,
        () => null,
      );
      const entry = { generation, outcome };
      probing = entry;
      void outcome.finally(() => {
        if (probing === entry) probing = undefined;
      });
    }
    const settled = await outcome;
    ctx.signal.throwIfAborted();
    // A superseded save confirms nothing: a newer write may hold the list.
    if (settled !== 'applied') return;
    if ((await held()) !== false) return;
    // A bare refusal: main reports it, never serving its cached page for it.
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'Cloud does not support the workflow catalog.',
      retry: { kind: 'never' },
    });
  }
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
        // Main's query order: limit, q, category, cursor, then the kind.
        'core.automation.curated.list': async (
          { credentialGeneration, limit = 25, ...filters },
          ctx,
        ) => {
          await assertCatalog(ctx, credentialGeneration);
          const query = new URLSearchParams({ limit: String(limit) });
          for (const key of [
            'q',
            'category',
            'cursor',
            'actionType',
          ] as const) {
            const value = filters[key];
            if (value) query.set(key, value);
          }
          return parse(
            AutomationCuratedListResultSchema,
            await curated.fresh(
              ctx,
              credentialGeneration,
              '?' + query.toString(),
            ),
          );
        },
        'core.automation.curated.get': async (
          { key, credentialGeneration },
          ctx,
        ) => {
          await assertCatalog(ctx, credentialGeneration);
          return parse(
            AutomationCuratedDetailSchema,
            await curated.fresh(
              ctx,
              credentialGeneration,
              '/' + encodeURIComponent(key),
            ),
          );
        },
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
