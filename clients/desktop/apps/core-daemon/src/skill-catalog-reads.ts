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
  SkillStoreReadRefusedError,
} from '@canopy/core-runtime/node/catalog/skill-store-reads';
import {
  CORE_CATALOG_SKILL_PEER_QUERY_DEFINITIONS,
  CORE_CATALOG_SKILL_QUERY_DEFINITIONS,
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
import { createAllowlistedHttpsClient } from './allowlisted-https';
import { createDaemonEgressPolicy } from './egress-policy';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { DAEMON_BUNDLED_SKILLS_DIRECTORY } from '@canopy/core-platform/execution-host/daemon-payload';
import { lstat } from 'node:fs/promises';
import * as path from 'node:path';
import { isSea } from 'node:sea';

/*
 * CAN-4483: the daemon's read-only `core.catalog.skill.list`, for the
 * launching desktop's proven peer only. `core.catalog.read` reaches every
 * leased connection (the CAN-9057 source list), so the list also requires
 * this module's marker, which only that peer's connection holds: a window,
 * bridge, Portal or CLI connection never reaches the read. It reads the skill
 * stores Electron main writes, and the bundled skills `build:core-daemon`
 * stages beside the executable, and writes nothing.
 */

/** The marker only the launching desktop's proven peer holds (CAN-4483). */
export const DAEMON_SKILL_LIST_PEER_GRANT = 'core.catalog.skill.peerList';
export const DAEMON_SKILL_LIST_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [DAEMON_SKILL_LIST_PEER_GRANT];

/**
 * Where the bundled skills sit for a daemon launched as `execPath` (a single
 * executable) or from the `entry` script of a source run, which reads the
 * daemon build's copy. `pathApi` is the host's path flavour, so a Windows
 * layout resolves with backslashes and drive letters.
 */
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

/** The bundled skills `build:core-daemon` staged beside this daemon (CAN-4483). */
export function daemonBundledSkillsDir(): string {
  return bundledSkillsDirFor({
    sea: isSea(),
    execPath: process.execPath,
    entry: process.argv[1] ?? '',
  });
}

/**
 * The staged folder only while it is a real folder: a daemon built without
 * it (an older build, or a source run with no daemon build) refuses rather
 * than answer a list without the built-in skills main would show.
 */
async function stagedFolder(dir: string): Promise<string | undefined> {
  try {
    return (await lstat(dir)).isDirectory() ? dir : undefined;
  } catch {
    return undefined;
  }
}

/** What the dependency readiness read takes from the daemon's other modules. */
export interface DaemonSkillReadinessInputs {
  /** The MCP server store the daemon's MCP module serves. */
  readonly mcpRepository: McpServerDiskRepository;
  /** The invocable inventory module, read as main's `loadCachedInventory` reads it. */
  readonly inventory: RuntimeModule;
}

/** Main's `installedPluginNames`, over the daemon's own inventory load. */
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

/**
 * The public publisher catalog: one credential-free GET to the build's Cloud
 * endpoint, no redirects, the body capped while it streams. Any failure,
 * an over-bound body or a catalog main's checks refuse throws, so the daemon
 * declines and main reads the catalog itself.
 */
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
  /** Test seam: the staged bundled skills; defaults to the folder beside the daemon. */
  bundledSkillsDir?: string;
  /** The build's Cloud endpoint for the public publisher catalog; null or absent declines. */
  cloud?: DaemonCloudEndpoint | null;
  /** Test seam: the publisher catalog's fetch. */
  fetch?: typeof fetch;
  /** Skill dependency readiness inputs; absent declines. */
  readiness?: DaemonSkillReadinessInputs;
}): RuntimeModule {
  const bundledSkillsDir = options.bundledSkillsDir ?? daemonBundledSkillsDir();
  const fetcher = options.fetch ?? globalThis.fetch;
  const { cloud, readiness } = options;
  // Health-free on purpose: main reads its status-by-name from files and its
  // own health, and declines whenever it holds health for a matched server,
  // so both sides read the same files the same way (CAN-9911).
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
      throw new CanopyOperationError({
        kind: 'unavailable',
        code: 'core.catalog.skillsUnavailable',
        message: SKILL_STORE_UNAVAILABLE_MESSAGE,
        details: {
          reason:
            error instanceof SkillStoreReadRefusedError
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
    definitions: {
      queries: {
        ...CORE_CATALOG_SKILL_QUERY_DEFINITIONS,
        // CAN-9911: the publisher catalog and dependency readiness, peer only.
        ...CORE_CATALOG_SKILL_PEER_QUERY_DEFINITIONS,
      },
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.catalog.skill.list': (_, ctx) =>
          serve(ctx.caller, async () => ({
            skills: await listSkillStoreRows({
              dataRoot: store.dataRoot,
              platform: store.platform,
              ...((await stagedFolder(bundledSkillsDir)) && {
                bundledSkillsDir,
              }),
            }),
          })),
        'core.catalog.skill.read': ({ skill }, ctx) =>
          serve(ctx.caller, () => readSkillRow(store, skill)),
        'core.catalog.skill.files.list': ({ skill }, ctx) =>
          serve(ctx.caller, () => listSkillFiles(store, skill)),
        'core.catalog.skill.file.read': ({ skill, filePath }, ctx) =>
          serve(ctx.caller, () => readSkillFile(store, skill, filePath)),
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
              mcpStatuses: () => statuses.listStatuses(),
              pluginNames: () => inventoryPluginNames(readiness, ctx),
            });
          }),
      },
      instructions: {},
      streams: {},
    },
  });
}
