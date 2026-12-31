import {
  CanopyOperationError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  listSkillStoreRows,
  listSkillFiles,
  readSkillRow,
  readSkillFile,
  SKILL_STORE_UNAVAILABLE_MESSAGE,
  SkillContextReadError,
  SkillStoreReadRefusedError,
} from '@canopy/core-runtime/node/catalog/skill-store-reads';
import {
  CORE_CATALOG_SKILL_PEER_QUERY_DEFINITIONS,
  CORE_CATALOG_SKILL_QUERY_DEFINITIONS,
  CORE_CATALOG_SKILL_SCHEMA_REVISIONS,
  mcpServerStatusEntryV1,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { discoverSkills } from '@canopy/core-runtime/node/catalog/skill-discovery-reads';
import {
  PUBLISHER_SKILL_CATALOG_MAX_BYTES,
  parsePublisherSkillCatalog,
} from '@canopy/core-runtime/node/catalog/skill-publisher-reads';
import { readSkillDependencyReadiness } from '@canopy/core-runtime/node/catalog/skill-dependency-readiness';
import {
  McpServerProbeService,
  type McpServerDiskRepository,
} from '@canopy/core-runtime/node/catalog/mcp-servers';
import type { DaemonCloudEndpoint } from '@canopy/core-runtime/node/cloud-account/daemon';
import { ResourceContextRefusal } from '@canopy/core-runtime/node/workspace/resource-context-guard';
import { createAllowlistedHttpsClient } from './allowlisted-https';
import { createDaemonEgressPolicy } from './egress-policy';
import type { DaemonSkillContext } from './skill-context-access';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { DAEMON_BUNDLED_SKILLS_DIRECTORY } from '@canopy/core-platform/execution-host/daemon-payload';
import { lstat } from 'node:fs/promises';
import * as path from 'node:path';
import { isSea } from 'node:sea';

export const DAEMON_SKILL_LIST_PEER_GRANT = 'core.catalog.skill.peerList';
export const DAEMON_SKILL_LIST_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [DAEMON_SKILL_LIST_PEER_GRANT];

export function bundledSkillsDirFor(
  launch: { sea: boolean; execPath: string; entry: string },
  pathApi: path.PlatformPath = path,
): string {
  return launch.sea
    ? pathApi.join(
        pathApi.dirname(launch.execPath),
        ...DAEMON_BUNDLED_SKILLS_DIRECTORY,
      )
    : pathApi.resolve(
        pathApi.dirname(launch.entry),
        '../../..',
        'dist/core-daemon',
        ...DAEMON_BUNDLED_SKILLS_DIRECTORY,
      );
}

export function daemonBundledSkillsDir(): string {
  return bundledSkillsDirFor({
    sea: isSea(),
    execPath: process.execPath,
    entry: process.argv[1] ?? '',
  });
}

async function stagedFolder(dir: string): Promise<string | undefined> {
  try {
    return (await lstat(dir)).isDirectory() ? dir : undefined;
  } catch {
    return undefined;
  }
}

export interface DaemonSkillReadinessInputs {
  readonly mcpRepository: McpServerDiskRepository;
  readonly inventory: RuntimeModule;
}

async function inventoryPluginNames(
  readiness: DaemonSkillReadinessInputs,
  ctx: Parameters<RuntimeModule['handlers']['queries'][string]>[1],
): Promise<Set<string> | null> {
  const load =
    readiness.inventory.handlers.queries[
      'core.catalog.invocableInventory.load'
    ];
  if (!load) return null;
  const reply: unknown = await load(
    {
      providerType: null,
      allowBackgroundRebuild: false,
      includeDisabled: true,
    },
    ctx,
  );
  if (
    !reply ||
    typeof reply !== 'object' ||
    !('builtAt' in reply) ||
    !reply.builtAt ||
    !('entries' in reply) ||
    !Array.isArray(reply.entries)
  )
    return null;
  const entries: unknown[] = reply.entries;
  return new Set(
    entries.flatMap((entry) => {
      const ref: unknown =
        entry && typeof entry === 'object' && 'enableRef' in entry
          ? entry.enableRef
          : undefined;
      return ref &&
        typeof ref === 'object' &&
        'kind' in ref &&
        ref.kind === 'plugin' &&
        'pluginName' in ref &&
        typeof ref.pluginName === 'string'
        ? [ref.pluginName.toLowerCase()]
        : [];
    }),
  );
}

const PUBLISHER_SKILLS_PATH = '/api/v1/marketplace/skills';
const PUBLISHER_SKILLS_TIMEOUT_MS = 15_000;

async function fetchPublisherCatalog(
  cloud: DaemonCloudEndpoint,
  fetcher: typeof fetch,
  signal: AbortSignal,
): Promise<NonNullable<ReturnType<typeof parsePublisherSkillCatalog>>> {
  const response = await fetcher(`${cloud.baseUrl}${PUBLISHER_SKILLS_PATH}`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.any([
      signal,
      AbortSignal.timeout(PUBLISHER_SKILLS_TIMEOUT_MS),
    ]),
  });
  const body = response.body;
  if (!response.ok || !body) {
    await body?.cancel().catch(() => undefined);
    throw new Error('The publisher catalog could not be read.');
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = body.getReader();
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > PUBLISHER_SKILL_CATALOG_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error('The publisher catalog is too large.');
    }
    chunks.push(chunk.value);
  }
  const rows = parsePublisherSkillCatalog(
    JSON.parse(Buffer.concat(chunks).toString('utf8')),
  );
  if (!rows) throw new Error('Invalid publisher skill catalog.');
  return rows;
}

export function createDaemonSkillCatalogList(options: {
  dataRoot: string;
  context: DaemonSkillContext;
  bundledSkillsDir?: string;
  cloud?: DaemonCloudEndpoint | null;
  fetch?: typeof fetch;
  readiness?: DaemonSkillReadinessInputs;
}): RuntimeModule {
  const bundledSkillsDir = options.bundledSkillsDir ?? daemonBundledSkillsDir();
  const fetcher = options.fetch ?? globalThis.fetch;
  const { cloud, context, readiness } = options;
  let mcpStatus: McpServerProbeService | undefined;
  const github = createAllowlistedHttpsClient({
    policy: createDaemonEgressPolicy(),
    callId: 'skill.discover',
    allowedHosts: ['api.github.com', 'raw.githubusercontent.com'],
    userAgent: 'skill-discovery',
  });
  const store = {
    dataRoot: options.dataRoot,
    bundledSkillsDir,
    platform: hostPlatformOperatingSystem(),
  };
  async function serve<T>(
    caller: CanopyCallerDescriptor,
    read: () => Promise<T>,
    discovery = false,
  ): Promise<T> {
    if (!caller.grants.includes(DAEMON_SKILL_LIST_PEER_GRANT))
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: 'The skill list is unavailable on this host.',
        retry: { kind: 'never' },
      });
    try {
      return await read();
    } catch (error) {
      if (discovery)
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          message: SKILL_STORE_UNAVAILABLE_MESSAGE,
          retry: { kind: 'never' },
        });
      if (error instanceof ResourceContextRefusal)
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          code: 'core.catalog.skillContextRefused',
          message:
            'This skill is not available in the current workspace context.',
          retry: { kind: 'never' },
          details: { reason: error.reason },
        });
      throw new CanopyOperationError({
        kind: 'unavailable',
        code: 'core.catalog.skillsUnavailable',
        message: SKILL_STORE_UNAVAILABLE_MESSAGE,
        details: {
          reason:
            error instanceof SkillStoreReadRefusedError ||
            error instanceof SkillContextReadError
              ? error.reason
              : 'read_failed',
        },
        retry: { kind: 'same_request' },
      });
    }
  }
  return defineRuntimeModule({
    name: 'core.catalog.skill.list',
    plane: 'core',
    schemaRevisions: CORE_CATALOG_SKILL_SCHEMA_REVISIONS,
    definitions: {
      queries: {
        ...CORE_CATALOG_SKILL_QUERY_DEFINITIONS,
        ...CORE_CATALOG_SKILL_PEER_QUERY_DEFINITIONS,
      },
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.catalog.skill.list': (params, ctx) =>
          serve(ctx.caller, () =>
            context.list(params, ctx.signal, async (access) => ({
              skills: await listSkillStoreRows(
                {
                  dataRoot: store.dataRoot,
                  platform: store.platform,
                  ...((await stagedFolder(bundledSkillsDir)) && {
                    bundledSkillsDir,
                  }),
                },
                access,
              ),
            })),
          ),
        'core.catalog.skill.read': (params, ctx) =>
          serve(ctx.caller, () =>
            context.read(params, ctx.signal, () =>
              readSkillRow(store, params.skill),
            ),
          ),
        'core.catalog.skill.files.list': (params, ctx) =>
          serve(ctx.caller, () =>
            context.read(params, ctx.signal, () =>
              listSkillFiles(store, params.skill),
            ),
          ),
        'core.catalog.skill.file.read': (params, ctx) =>
          serve(ctx.caller, () =>
            context.read(params, ctx.signal, () =>
              readSkillFile(store, params.skill, params.filePath),
            ),
          ),
        'core.catalog.skill.discover': ({ source }, ctx) =>
          serve(
            ctx.caller,
            () =>
              discoverSkills(store, source, async (url, maxBytes) => {
                const reply = await github.get({
                  url,
                  maxBytes,
                  signal: ctx.signal,
                });
                return reply.ok && reply.status === 200 ? reply.body : null;
              }),
            true,
          ),
        'core.catalog.skill.publisher.list': (_, ctx) =>
          serve(ctx.caller, async () => {
            if (!cloud) throw new Error('No Cloud endpoint.');
            return {
              skills: await fetchPublisherCatalog(cloud, fetcher, ctx.signal),
            };
          }),
        'core.catalog.skill.dependencyReadiness.get': ({ dependencies }, ctx) =>
          serve(ctx.caller, () => {
            if (!readiness) throw new Error('No readiness inputs.');
            const repository = readiness.mcpRepository;
            const statuses = (mcpStatus ??= new McpServerProbeService(
              repository,
              { platform: store.platform },
            ));
            return readSkillDependencyReadiness(dependencies, {
              mcpIndex: async () => (await repository.readIndexRaw()).servers,
              mcpStatuses: async () =>
                (await statuses.listStatuses()).map(mcpServerStatusEntryV1),
              pluginNames: () => inventoryPluginNames(readiness, ctx),
            });
          }),
      },
      instructions: {},
      streams: {},
    },
  });
}
