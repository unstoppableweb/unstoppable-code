import { createHash } from 'node:crypto';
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
  AutomationCuratedBotTemplatesListResultSchema,
  AutomationCuratedDetailSchema,
  AutomationCuratedListResultSchema,
  AutomationSharedDetailSchema,
  AutomationSharedGetParamsSchema,
  AutomationSharedListResultSchema,
  AutomationSharedPublishToPublicResultSchema,
  CORE_AUTOMATION_SHARED_INSTRUCTION_DEFINITIONS,
  CORE_AUTOMATION_SHARED_QUERY_DEFINITIONS,
  type AutomationSharedPackageReadinessGetResult,
} from '@canopy/protocol/canopy-core';
import {
  canonicalizePipelinePackageManifest,
  isCapabilityPackageManifest,
  listCapabilityPackageExecutablePaths,
  type PipelinePackageManifestV1,
} from '@canopy/protocol/pipelines';
import {
  computeSharedSaveImpact,
  type SaveImpactActivity,
  type SaveImpactVisibility,
} from './automation-shared-save-impact';
import { probeRequirementInDaemon } from './pipeline-packages';
import {
  createDaemonCloudShareTransport,
  createDaemonPublicCloudTransport,
  readPackageVersioned,
} from './pipeline-shared';

/** The server capability the curated catalog needs (canopy-server list). */
const CATALOG_CAPABILITY = 'automation-catalog-v1';

/**
 * Every resource with files is reachable from a binding: bound directly, or
 * a dependency of a reachable resource (matches `pipeline-package-service.ts`).
 */
function automationPackageHasValidBindings(
  manifest: PipelinePackageManifestV1,
): boolean {
  const resourcesById = new Map(
    manifest.resources.map((resource) => [resource.id, resource]),
  );
  const reachable = new Set<string>();
  const pending = manifest.bindings.flatMap((binding) => binding.resourceIds);
  for (let index = 0; index < pending.length; index += 1) {
    const resourceId = pending[index];
    if (resourceId === undefined || reachable.has(resourceId)) continue;
    reachable.add(resourceId);
    pending.push(
      ...(resourcesById.get(resourceId)?.dependencyResourceIds ?? []),
    );
  }
  return manifest.resources.every(
    (resource) => resource.trees.length === 0 || reachable.has(resource.id),
  );
}

function computeManifestDigest(manifest: PipelinePackageManifestV1): string {
  return (
    'pp:v1:' +
    createHash('sha256')
      .update(canonicalizePipelinePackageManifest(manifest))
      .digest('base64url')
  );
}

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
  options?: {
    readonly environment?: Readonly<Record<string, string | undefined>>;
    /**
     * CAN-9910 W623: the committed schedules and the selected context's view
     * for `core.automation.shared.saveImpact`. Absent, it is unavailable.
     */
    readonly saveImpact?: {
      readonly activities: () => Promise<readonly SaveImpactActivity[]>;
      readonly visibility: () => Promise<SaveImpactVisibility | null>;
    };
  },
): RuntimeModule {
  const env = options?.environment ?? process.env;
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
  // CAN-10571: the Bot template catalog, under the same lease. It needs no
  // capability: an older server's 404 is a refusal, and main falls back.
  const botTemplates = createDaemonCloudShareTransport(services, cloud, {
    ...family,
    catalog: 'curated-bot-templates',
  });
  // Shared automation capability package API (`/api/v1/automations/{id}/package`).
  const packages = createDaemonCloudShareTransport(services, cloud, {
    ...family,
    packageApi: true,
  });
  // Public share capability package API (`/api/v1/public-shares/automations/{id}/package`), unauthenticated.
  const publicPackages = createDaemonPublicCloudTransport(cloud, family);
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
  type RefreshResult = Awaited<
    ReturnType<DaemonCloudAccountServices['refresher']['refresh']>
  >;
  let confirmedProbing:
    | {
        readonly generation: number;
        readonly accountId: string | undefined;
        readonly outcome: Promise<RefreshResult | null>;
      }
    | undefined;
  /**
   * CAN-9910: curated package readiness requires positive confirmation of
   * `automation-catalog-v1` under the caller's exact account and credential
   * generation before fetching the package, failing closed when discovery is
   * inconclusive or offline.
   */
  async function assertCatalogConfirmed(
    ctx: CanopyHandlerContext,
    generation: number,
  ): Promise<void> {
    const expectedAccountId = ctx.metadata.expectedCloudAccountId;
    const accountMismatch = (
      authorizationRefusal?: 'signed-out' | 'session-expired',
    ): CanopyOperationError =>
      new CanopyOperationError({
        kind: 'failed_precondition',
        code: `${family.code}.accountMismatch`,
        message: 'The signed-in account changed.',
        retry: { kind: 'never' },
        ...(authorizationRefusal && { details: { authorizationRefusal } }),
      });
    const serviceUnavailable = (networkFailure = false): CanopyOperationError =>
      new CanopyOperationError({
        kind: 'unavailable',
        code: `${family.code}.cloudUnavailable`,
        message: `The ${family.service} service is unavailable.`,
        ...(networkFailure && { details: { networkFailure: true } }),
        retry: { kind: 'never' },
      });
    const inspect = async (): Promise<
      | { readonly kind: 'confirmed' }
      | { readonly kind: 'missing' }
      | { readonly kind: 'error'; readonly error: CanopyOperationError }
    > => {
      const read = await services.authority.read();
      if (read.kind !== 'ok') {
        return { kind: 'error', error: serviceUnavailable() };
      }
      if (read.sessionExpired) {
        return { kind: 'error', error: accountMismatch('session-expired') };
      }
      if (!read.record) {
        return { kind: 'error', error: accountMismatch('signed-out') };
      }
      if (
        read.credentialGeneration !== generation ||
        read.record.accountId !== expectedAccountId
      ) {
        return { kind: 'error', error: accountMismatch() };
      }
      const capabilities = read.record.entry['capabilities'];
      if (
        Array.isArray(capabilities) &&
        capabilities.includes(CATALOG_CAPABILITY)
      ) {
        return { kind: 'confirmed' };
      }
      return { kind: 'missing' };
    };

    const initial = await inspect();
    if (initial.kind === 'confirmed') return;
    if (initial.kind === 'error') throw initial.error;
    ctx.signal.throwIfAborted();

    let outcome =
      confirmedProbing?.generation === generation &&
      confirmedProbing.accountId === expectedAccountId
        ? confirmedProbing.outcome
        : undefined;
    if (!outcome) {
      outcome = services.refresher
        .refresh({
          ...(expectedAccountId !== undefined ? { expectedAccountId } : {}),
          expectedCredentialGeneration: generation,
        })
        .then(
          (result) => result,
          () => null,
        );
      const entry = { generation, accountId: expectedAccountId, outcome };
      confirmedProbing = entry;
      void outcome.finally(() => {
        if (confirmedProbing === entry) confirmedProbing = undefined;
      });
    }
    const settled = await outcome;
    ctx.signal.throwIfAborted();

    if (settled?.outcome === 'unauthenticated') {
      throw new CanopyOperationError({
        kind: 'unauthenticated',
        message: 'Cloud authentication is required.',
        retry: { kind: 'never' },
      });
    }
    if (settled?.outcome === 'forbidden') {
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: 'Cloud access was denied.',
        retry: { kind: 'never' },
      });
    }
    if (settled?.outcome === 'stale-probe' || settled?.outcome === 'no-key') {
      throw accountMismatch(
        settled.outcome === 'no-key' ? 'signed-out' : undefined,
      );
    }
    if (
      settled?.outcome !== 'applied' ||
      settled.capabilitiesConfirmed !== true
    ) {
      throw serviceUnavailable(settled?.outcome === 'offline');
    }

    const after = await inspect();
    if (after.kind === 'confirmed') return;
    if (after.kind === 'error') throw after.error;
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
        // CAN-9910 W623: each linked share is the same read as `shared.get`.
        'core.automation.shared.saveImpact': async (
          { remoteId, credentialGeneration },
          ctx,
        ) => {
          const ports = options?.saveImpact;
          if (!ports)
            throw new CanopyOperationError({
              kind: 'capability_unavailable',
              code: 'core.automation.shared.capabilityUnavailable',
              message: 'This core does not read shared workflow impact.',
              retry: { kind: 'never' },
            });
          const visibility = await ports.visibility();
          return computeSharedSaveImpact({
            remoteId,
            activities: await ports.activities(),
            // A stored id joins the signed request path only when it is one
            // path segment; any other id is refused, so it counts as affected.
            share: async (id) => {
              ctx.signal.throwIfAborted();
              if (
                !AutomationSharedGetParamsSchema.shape.remoteId.safeParse(id)
                  .success
              )
                throw new CanopyOperationError({
                  kind: 'invalid_argument',
                  code: 'core.automation.shared.invalidRequest',
                  message: 'A linked share id is not valid.',
                  retry: { kind: 'never' },
                });
              return parse(
                AutomationSharedDetailSchema,
                await fresh(ctx, credentialGeneration, '/' + id),
              );
            },
            visibility,
            signal: ctx.signal,
          });
        },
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
        'core.automation.curated.botTemplates.list': async (
          { credentialGeneration, limit = 100 },
          ctx,
        ) =>
          parse(
            AutomationCuratedBotTemplatesListResultSchema,
            await botTemplates.fresh(
              ctx,
              credentialGeneration,
              '?limit=' + String(limit),
            ),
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
        'core.automation.shared.packageReadiness.get': async (
          params,
          ctx,
        ): Promise<AutomationSharedPackageReadinessGetResult> => {
          const query = new URLSearchParams({
            expectedPackageDigest: params.expectedPackageDigest,
          });
          const path = `/${encodeURIComponent(params.remoteId)}/package?${query.toString()}`;
          let body: unknown;
          if (params.source === 'public') {
            body = await readPackageVersioned((version) =>
              publicPackages.fresh(ctx, path, { version }),
            );
          } else if (params.source === 'curated') {
            await assertCatalogConfirmed(ctx, params.credentialGeneration);
            body = await readPackageVersioned((version) =>
              curated.fresh(ctx, params.credentialGeneration, path, {
                version,
              }),
            );
          } else {
            body = await readPackageVersioned((version) =>
              packages.fresh(ctx, params.credentialGeneration, path, {
                version,
              }),
            );
          }
          if (
            typeof body !== 'object' ||
            body === null ||
            !('digest' in body) ||
            !('manifest' in body) ||
            body.digest !== params.expectedPackageDigest ||
            !isCapabilityPackageManifest(body.manifest) ||
            computeManifestDigest(body.manifest) !==
              params.expectedPackageDigest ||
            !automationPackageHasValidBindings(body.manifest)
          ) {
            return { status: 'invalid', requirements: [] };
          }
          const manifest = body.manifest;
          const requirements = await Promise.all(
            manifest.environmentRequirements.map(async (requirement) => ({
              ...requirement,
              ...(await probeRequirementInDaemon(requirement, env)),
            })),
          );
          const includedResources = manifest.resources.map((resource) => {
            const executableFiles =
              listCapabilityPackageExecutablePaths(resource);
            return {
              id: resource.id,
              displayName: resource.displayName,
              kind: resource.kind,
              ...(executableFiles.length > 0 ? { executableFiles } : {}),
            };
          });
          return {
            status: requirements.some(
              (requirement) =>
                requirement.required && requirement.status === 'missing',
            )
              ? 'setup_required'
              : 'ready',
            requirements,
            includedResources,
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
