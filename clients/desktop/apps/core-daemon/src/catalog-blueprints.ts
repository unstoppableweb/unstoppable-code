import { defineRuntimeModule, type RuntimeModule } from '@canopy/core-runtime';
import { createCoreBlueprintCatalogService } from '@canopy/core-runtime/node/catalog/blueprint-catalog';
import { createCoreCatalogBlueprintHandlers } from '@canopy/core-runtime/node/catalog/blueprint-handlers';
import type {
  CloudAccountRequestPort,
  DaemonCloudEndpoint,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  CORE_CATALOG_BLUEPRINT_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_BLUEPRINT_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  PIPELINE_PACKAGE_CLIENT_VERSION,
  PIPELINE_PACKAGE_VERSION_HEADER,
} from '@canopy/protocol/pipelines';
import type { CuratedBlueprintCatalogItem } from '@canopy/protocol';

const CLOUD_REQUEST_TIMEOUT_MS = 15_000;
const CURATED_BLUEPRINTS_PATH = '/api/v1/public-shares/blueprints/curated';

export const CORE_CATALOG_BLUEPRINT_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_CATALOG_BLUEPRINT_QUERY_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_BLUEPRINT_INSTRUCTION_DEFINITIONS),
];

export interface DaemonCatalogBlueprintsOptions {
  readonly dataRoot: string;
  readonly requests?: CloudAccountRequestPort;
  readonly cloud: DaemonCloudEndpoint | null;
  readonly fetch?: typeof fetch;
  readonly maxAgeMs?: number;
  readonly now?: () => Date;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function legacyPackageVersionRequired(
  status: number,
  body: unknown,
): number | null {
  if (
    status !== 426 ||
    !isRecord(body) ||
    body.code !== 'pipeline_package_client_upgrade_required'
  ) {
    return null;
  }
  const required = body.requiredPackageVersion;
  return typeof required === 'number' &&
    Number.isInteger(required) &&
    required >= 1 &&
    required < PIPELINE_PACKAGE_CLIENT_VERSION
    ? required
    : null;
}

/**
 * CAN-9199 S38: core-daemon module for the curated Cowork blueprint catalog
 * (`core.catalog.blueprint.list` and `core.catalog.blueprint.refresh`).
 *
 * The curated service is public and credential-free: fetches only public share endpoints
 * without any `Authorization` header or account token, and serves or updates
 * `<dataRoot>/blueprint-catalog-cache.json`.
 */
export function createDaemonCatalogBlueprints(
  options: DaemonCatalogBlueprintsOptions,
): RuntimeModule {
  const fetcher = options.fetch ?? globalThis.fetch;

  const fetchPublicJson = async (
    url: string,
    extraHeaders?: Record<string, string>,
  ): Promise<
    { ok: true; body: unknown } | { ok: false; status: number; body?: unknown }
  > => {
    const headers = new Headers({ Accept: 'application/json' });
    if (extraHeaders) {
      for (const [key, value] of Object.entries(extraHeaders)) {
        headers.set(key, value);
      }
    }
    const response = await fetcher(url, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(CLOUD_REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      if (response.status === 426) {
        const body: unknown = await response.json().catch(() => undefined);
        return { ok: false, status: response.status, body };
      }
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, status: response.status };
    }
    return { ok: true, body: await response.json() };
  };

  const fetchBlueprintDocument = async (
    item: CuratedBlueprintCatalogItem,
  ): Promise<unknown> => {
    if (!options.cloud) return null;
    const url =
      `${options.cloud.baseUrl}/api/v1/${options.cloud.apiNamespace}/public-shares/workspaces/` +
      `${encodeURIComponent(item.externalId)}?expectedWorkspaceTemplateContentHash=` +
      encodeURIComponent(item.contentHash);
    const first = await fetchPublicJson(url, {
      [PIPELINE_PACKAGE_VERSION_HEADER]: String(
        PIPELINE_PACKAGE_CLIENT_VERSION,
      ),
    });
    if (first.ok) return first.body;
    const required = legacyPackageVersionRequired(first.status, first.body);
    if (required === null) return null;
    const downgraded = await fetchPublicJson(url, {
      [PIPELINE_PACKAGE_VERSION_HEADER]: String(required),
    });
    return downgraded.ok ? downgraded.body : null;
  };

  const service = createCoreBlueprintCatalogService({
    dataRoot: options.dataRoot,
    fetchRawCatalog: async (): Promise<unknown> => {
      if (!options.cloud) return null;
      const result = await fetchPublicJson(
        `${options.cloud.baseUrl}${CURATED_BLUEPRINTS_PATH}`,
      );
      return result.ok ? result.body : null;
    },
    fetchRawBlueprintDocument: fetchBlueprintDocument,
    ...(options.maxAgeMs !== undefined ? { maxAgeMs: options.maxAgeMs } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });

  const handlers = createCoreCatalogBlueprintHandlers({
    // Separate authenticated read. Never feed an account reply into the public service.
    ...(options.requests &&
      options.cloud && {
        shared: {
          requests: options.requests,
          apiNamespace: options.cloud.apiNamespace,
        },
      }),
    listBlueprints: (params) => service.list(params),
    refreshBlueprints: () => service.refresh(),
  });

  return defineRuntimeModule({
    name: 'core.catalog.blueprints',
    plane: 'core',
    definitions: {
      queries: CORE_CATALOG_BLUEPRINT_QUERY_DEFINITIONS,
      instructions: CORE_CATALOG_BLUEPRINT_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: handlers.queries,
      instructions: handlers.instructions,
      streams: {},
    },
  });
}
