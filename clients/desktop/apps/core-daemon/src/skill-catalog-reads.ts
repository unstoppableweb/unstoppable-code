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
  CORE_CATALOG_SKILL_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { discoverSkills } from '@canopy/core-runtime/node/catalog/skill-discovery-reads';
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

export function createDaemonSkillCatalogList(options: {
  dataRoot: string;
  /** Test seam: the staged bundled skills; defaults to the folder beside the daemon. */
  bundledSkillsDir?: string;
}): RuntimeModule {
  const bundledSkillsDir = options.bundledSkillsDir ?? daemonBundledSkillsDir();
  const github = createAllowlistedHttpsClient({
    policy: createDaemonEgressPolicy(),
    callId: 'marketplace.manifest-preview',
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
      queries: CORE_CATALOG_SKILL_QUERY_DEFINITIONS,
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
      },
      instructions: {},
      streams: {},
    },
  });
}
