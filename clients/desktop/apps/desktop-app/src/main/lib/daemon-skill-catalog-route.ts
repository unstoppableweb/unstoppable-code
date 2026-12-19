import { isDeepStrictEqual } from 'node:util';
import {
  normalizeGitHubRepoRef,
  parseGitHubSource,
} from '@canopy/execution-engine/plugin-refs';
import { readSkillLockSnapshot } from '../skills/skill-lock-snapshot';
import { SKILL_CATALOG_DESKTOP_CALLER } from '../canopy-runtime/skill-catalog-caller';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import type {
  IPCResult,
  PipelinePackageReadiness,
} from '@canopy/execution-engine/types/pipeline';
import type {
  InstalledSkillInfo,
  SkillContentResponse,
} from '@canopy/protocol/skills';
import type { PublisherSkillSummary } from '@canopy/protocol';
import type { SkillDependencyReadinessRequest } from '@canopy/desktop-shared/types/skills';
import { BRAND } from '@canopy/brand/current';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  type CanopyDispatcherHandlerMap,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type { z } from 'zod';
import {
  CATALOG_GRANTS,
  type CatalogSkillDependencyReadinessResultSchema,
  type CORE_CATALOG_SKILL_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CatalogSkillRow,
  type CatalogSkillRef,
} from '@canopy/protocol/canopy-core';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { isDaemonRoutableCaller } from '../canopy-runtime/daemon-routable-caller';
import { skillLockMigrationSettled } from '../skills/lock-file';
import { skillLinkGeneration } from '../skills/skill-link-log';
import { skillMutationPending } from '../skills/skill-mutations';
import { accountMcpConnectionsAvailable } from '../local-only/hosted-features';
import { logMainProcessWarn } from './main-process-logging';
import { getDataDir, isSameDataRoot } from './paths';

/**
 * Electron main's `core.catalog.skill.list` on the daemon (CAN-4483). On a
 * selected host main's own windows read the skill list from the daemon, which
 * reads the same skill stores under the same data root, and the bundled
 * skills staged beside it at build time, without writing. The route decision stays
 * here. It reads in process while the workspace-context gate is on (that
 * check needs the cloud account and install receipts only main holds), while
 * a skill change is pending or a lock migration has not settled, and when a
 * rename or uninstall lands under the read. So do a host that isn't selected,
 * a daemon latched or found unreachable, a data root main spells differently,
 * a session that closes under the read, a lapsed lease, an older daemon
 * without the operation, a connection the daemon does not take for the
 * launching desktop's peer, and the daemon's own refusal, which it gives
 * rather than migrate, recover or follow a link. Any other refusal is the
 * answer. Each in-process read is logged with its code and reason only.
 * CAN-9913: main's own window (not App Advisor) refuses on those outages.
 */

type SkillListHandler = CanopyDispatcherHandlerMap<
  typeof CORE_CATALOG_SKILL_QUERY_DEFINITIONS
>['core.catalog.skill.list'];
type SkillListParams = Parameters<SkillListHandler>[0];
type SkillListResult = Awaited<ReturnType<SkillListHandler>>;

/** Which hosts read the skill list from the daemon: all three. */
export const DAEMON_SKILL_CATALOG_LIST_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/**
 * The health consumer the skill list reports under: the catalog source
 * list's, another catalog read for main's own callers, so the shared
 * consumer list stays as it is.
 */
const SKILL_LIST_CONSUMER = 'catalog_source_list';

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/** Reads only local state: a selected host and the daemon not latched unreachable. */
export function selectDaemonSkillCatalogList(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_SKILL_CATALOG_LIST_PLATFORMS[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

/** Why a selected read ran in process; logged with nothing else. */
export type SkillListFallbackCode =
  | 'context_gate_on'
  | 'skill_change_pending'
  | 'skills_changed'
  | 'data_root_mismatch'
  | 'daemon_unreachable'
  | 'daemon_declined';

function noteFallback(code: SkillListFallbackCode, reason: string): void {
  logMainProcessWarn('Skill list read in process', { code, reason });
}

/** Electron main's labels for built-in and custom skills, which only main's brand names. */
function labelled(row: CatalogSkillRow): CatalogSkillRow {
  if (row.origin === 'builtin')
    return { ...row, source: `${BRAND.displayName} (built-in)`.slice(0, 1024) };
  if (row.origin === 'custom')
    return { ...row, source: `${BRAND.displayName} (custom)`.slice(0, 1024) };
  return row;
}

async function contextGateOn(): Promise<boolean> {
  return (
    await import('../skills/resource-lanes')
  ).skillResourceContextEnabled();
}

const owner = new AbortController();
const IN_PROCESS = Symbol('in process');

type Ask<T> = (session: ElectronDaemonClient) => Promise<T>;
async function askDaemon<T>(query: Ask<T>): Promise<T | typeof IN_PROCESS> {
  getElectronDaemonHealth().setConsumerEnabled(SKILL_LIST_CONSUMER, true);
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    noteFallback('data_root_mismatch', 'another data root spelling');
    return IN_PROCESS;
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:skill-catalog-list',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [CATALOG_GRANTS.read],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  try {
    return await query(session);
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

/**
 * The daemon declined rather than answered: its own refusal (it will not
 * migrate, recover or follow a link), a connection it does not take for the
 * launching peer, a lapsed lease, or an older daemon without the operation.
 * A skill's own `not_found` code would be an answer, never a decline.
 */
function declinedReason(error: unknown): string | null {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  if (payload === undefined) return null;
  if (payload.code === 'core.catalog.skillsUnavailable') {
    const reason: unknown = Reflect.get(Object(payload.details), 'reason');
    return typeof reason === 'string' ? reason : 'skills_unavailable';
  }
  if (payload.code !== undefined) return null;
  return payload.kind === 'not_found' ||
    payload.kind === 'capability_unavailable' ||
    payload.kind === 'permission_denied'
    ? payload.kind
    : null;
}

/** A lease missing at admission, or one the daemon fenced as expired. */
function leaseLapsed(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return (
    payload?.kind === 'not_found' &&
    payload.code === undefined &&
    (payload.message === DAEMON_LEASE_REQUIRED_MESSAGE ||
      payload.message === 'The client lease expired.')
  );
}

/** The skill list: the daemon's answer where selected, else `inProcess` (an outage refuses with `failClosed`). */
export async function listSkillsInDaemon(
  params: SkillListParams,
  inProcess: () => Promise<SkillListResult>,
  { failClosed = false }: { failClosed?: boolean } = {},
): Promise<SkillListResult> {
  const platform = hostPlatform();
  if (
    platform === null ||
    DAEMON_SKILL_CATALOG_LIST_PLATFORMS[platform] !== true ||
    (getElectronDaemonHealth().isLatched() &&
      (!failClosed || (await contextGateOn()) || skillMutationPending()))
  )
    return inProcess();
  return guardedRead(
    async (session) => {
      const answer = await session.query('core.catalog.skill.list', params);
      return { skills: answer.skills.map(labelled) };
    },
    (down) => {
      if (failClosed && down === true)
        throw new CanopyOperationError({
          kind: 'unavailable',
          message: SKILLS_DOWN,
          retry: { kind: 'same_request' },
        });
      return inProcess();
    },
  );
}

// `down`: latched, unreachable, another data root or a lapsed lease (CAN-9913),
// for every caller; the skill list refuses on it only with `failClosed`.
async function guardedRead<T>(
  query: Ask<T>,
  inProcess: (down?: boolean) => T | Promise<T>,
): Promise<T> {
  if (getElectronDaemonHealth().isLatched()) return inProcess(true);
  if (await contextGateOn()) {
    noteFallback('context_gate_on', 'the workspace-context gate is on');
    return inProcess();
  }
  if (skillMutationPending()) {
    noteFallback('skill_change_pending', 'a skill change is pending');
    return inProcess();
  }
  await skillLockMigrationSettled();
  const generation = skillLinkGeneration();
  let answer: T | typeof IN_PROCESS;
  try {
    answer = await askDaemon(query);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback(SKILL_LIST_CONSUMER, reason);
      noteFallback('daemon_unreachable', reason);
      return inProcess(true);
    }
    const declined = declinedReason(error);
    if (declined !== null) {
      noteFallback('daemon_declined', declined);
      return inProcess(leaseLapsed(error));
    }
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
  if (answer === IN_PROCESS) return inProcess(true);
  if (
    skillLinkGeneration() !== generation ||
    skillMutationPending() ||
    (await contextGateOn())
  ) {
    noteFallback('skills_changed', 'skills changed under the read');
    return inProcess();
  }
  return answer;
}

/** The skill list with main's own windows routed to the daemon where selected; App Advisor never fails closed. */
export function withDaemonSkillCatalogList(
  inProcess: SkillListHandler,
): SkillListHandler {
  return (params, context) =>
    isDaemonRoutableCaller(context?.caller)
      ? listSkillsInDaemon(params, async () => inProcess(params, context), {
          failClosed:
            context.caller.principalId !== 'local-desktop-renderer:app-advisor',
        })
      : inProcess(params, context);
}

export const DAEMON_SKILL_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};
function selected(): boolean {
  const platform = hostPlatform();
  return platform !== null && DAEMON_SKILL_READ_PLATFORMS[platform] === true;
}

type SkillReads = Omit<
  CanopyDispatcherHandlerMap<typeof CORE_CATALOG_SKILL_QUERY_DEFINITIONS>,
  'core.catalog.skill.list'
>;

export function withDaemonSkillReads(local: SkillReads): SkillReads {
  function route<T>(
    caller: CanopyCallerDescriptor,
    query: Ask<T>,
    fallback: () => T | Promise<T>,
  ): Promise<T> | T {
    // The dispatcher parses a fresh copy. Match the complete descriptor,
    // including the grants, against the one the skill pages actually send.
    const page = isDeepStrictEqual(caller, SKILL_CATALOG_DESKTOP_CALLER);
    return selected() && (isDaemonRoutableCaller(caller) || page)
      ? guardedRead(query, async (down) => {
          if (down)
            throw new CanopyOperationError({
              kind: 'unavailable',
              message: SKILLS_DOWN,
              retry: { kind: 'same_request' },
            });
          return fallback();
        })
      : fallback();
  }
  return {
    'core.catalog.skill.read': (params, ctx) =>
      route(
        ctx.caller,
        (session) => session.query('core.catalog.skill.read', params),
        () => local['core.catalog.skill.read'](params, ctx),
      ),
    'core.catalog.skill.files.list': (params, ctx) =>
      route(
        ctx.caller,
        (session) => session.query('core.catalog.skill.files.list', params),
        () => local['core.catalog.skill.files.list'](params, ctx),
      ),
    'core.catalog.skill.file.read': (params, ctx) =>
      route(
        ctx.caller,
        (session) => session.query('core.catalog.skill.file.read', params),
        () => local['core.catalog.skill.file.read'](params, ctx),
      ),
    'core.catalog.skill.discover': (params, ctx) => {
      const fallback = (): ReturnType<
        SkillReads['core.catalog.skill.discover']
      > => local['core.catalog.skill.discover'](params, ctx);
      if (process.env.INSTALL_INTERNAL_SKILLS) return fallback();
      return route(
        ctx.caller,
        async (session) => {
          const reply = await session.query(
            'core.catalog.skill.discover',
            params,
          );
          const { fetchRiskAssessment } = await import('../skills/risk');
          return {
            ...reply,
            riskInfo: await fetchRiskAssessment(
              reply.source,
              Object.keys(reply.riskInfo),
            ),
          };
        },
        fallback,
      );
    },
  };
}

const SKILLS_DOWN = 'Skills cannot be read right now.';
type LoadResult = IPCResult<InstalledSkillInfo[]>;

// The wire omits sourceUrl. Use main's existing read-only lock snapshot
// solely to restore the IPC shareableSource for installed GitHub entries.
function shareable(
  entry: unknown,
): Pick<InstalledSkillInfo, 'shareableSource'> {
  if (
    !entry ||
    typeof entry !== 'object' ||
    !('sourceType' in entry) ||
    entry.sourceType !== 'github' ||
    !('sourceUrl' in entry) ||
    typeof entry.sourceUrl !== 'string'
  )
    return {};
  const parsed = parseGitHubSource(entry.sourceUrl);
  if (!parsed) return {};
  try {
    return {
      shareableSource: {
        type: 'github',
        repo: normalizeGitHubRepoRef(parsed.owner + '/' + parsed.repo),
      },
    };
  } catch {
    return {};
  }
}

export async function loadWindowSkills(
  inProcess: () => Promise<LoadResult>,
): Promise<LoadResult> {
  if (!selected()) return inProcess();
  // loadSkills may migrate or recover. An outage alone must not trigger it.
  const reply = await guardedRead<LoadResult | null>(
    async (session) => {
      const { skills } = await session.query('core.catalog.skill.list', {});
      // A linked skill or possibly clipped strings require the legacy result.
      if (
        skills.length === 10000 ||
        skills.some(
          (row) =>
            row.cloudShare ||
            row.description.length === 4096 ||
            row.source.length === 1024 ||
            row.updatedAt.length === 64 ||
            row.installedAt.length === 64,
        )
      )
        return null;
      const lock = skills.some((row) => row.origin === 'installed')
        ? await readSkillLockSnapshot()
        : undefined;
      if (lock?.state === 'unreadable') return null;
      return {
        success: true,
        data: skills.map(
          (row): InstalledSkillInfo => ({
            name: row.skillName,
            sourceId: row.sourceId,
            description: row.description,
            source: labelled(row).source,
            installedAt: row.installedAt,
            updatedAt: row.updatedAt,
            updateAvailable: row.updateAvailable,
            ...(row.origin === 'builtin'
              ? {
                  builtIn: true,
                  shareableSource: {
                    type: 'builtin' as const,
                    id: 'app' as const,
                  },
                }
              : row.origin === 'custom'
                ? { custom: true }
                : shareable(
                    lock?.entries.get(row.sourceId + '/' + row.skillName),
                  )),
          }),
        ),
      };
    },
    (down) => (down ? { success: false, error: SKILLS_DOWN } : null),
  );
  return reply ?? inProcess();
}

type ContentResult = IPCResult<SkillContentResponse>;
export async function readWindowSkill(
  skill: CatalogSkillRef,
  inProcess: () => Promise<ContentResult>,
): Promise<ContentResult> {
  if (!selected()) return inProcess();
  const reply = await guardedRead<
    Awaited<ReturnType<SkillReads['core.catalog.skill.read']>> | 'down' | null
  >(
    (session) => session.query('core.catalog.skill.read', { skill }),
    (down) => (down ? ('down' as const) : null),
  );
  if (reply === 'down') return { success: false, error: SKILLS_DOWN };
  if (!reply || reply.truncated) return inProcess();
  return {
    success: true,
    data: { frontmatter: reply.frontmatter, body: reply.body },
  };
}

/**
 * `skills:read-raw` for main's own windows (CAN-9911): main's identity rule
 * first (custom, built-in or a local-folder install), then the daemon's
 * SKILL.md through `core.catalog.skill.file.read`. Anything the daemon
 * declines, a binary file and an id the wire can't carry read in process,
 * which also gives main's own not-found and invalid-id errors.
 */
export async function readWindowRawSkill(
  skillId: string,
  inProcess: () => Promise<string>,
): Promise<string> {
  if (!selected()) return inProcess();
  // Loaded on use, like resource-lanes: the skill store and MCP status
  // modules pull main's preferences store, which this route never needs.
  const { parseRawSkillIdentity } = await import('../skills/skill-service');
  const skill = parseRawSkillIdentity(skillId);
  if (!skill || skill.sourceId.length > 512 || skill.skillName.length > 512)
    return inProcess();
  const reply = await guardedRead<
    | Awaited<ReturnType<SkillReads['core.catalog.skill.file.read']>>
    | 'down'
    | null
  >(
    (session) =>
      session.query('core.catalog.skill.file.read', {
        skill,
        filePath: 'SKILL.md',
      }),
    (down) => (down ? ('down' as const) : null),
  );
  if (reply === 'down') throw new Error(SKILLS_DOWN);
  return reply && !reply.binary && !reply.truncated
    ? reply.content
    : inProcess();
}

/** Which hosts read the publisher catalog and skill dependency readiness from the daemon: all three. */
export const DAEMON_SKILL_PEER_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};
function peerReadSelected(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null && DAEMON_SKILL_PEER_READ_PLATFORMS[platform] === true
  );
}

/**
 * `skills:marketplace-list` rows for main's own windows (CAN-9911): the
 * daemon's `core.catalog.skill.publisher.list`, else main's own read. Main
 * overlays its install records either way.
 */
export async function listWindowPublisherSkills(
  inProcess: () => Promise<PublisherSkillSummary[]>,
): Promise<PublisherSkillSummary[]> {
  if (!peerReadSelected()) return inProcess();
  const reply = await guardedRead<PublisherSkillSummary[] | 'down' | null>(
    async (session) =>
      (await session.query('core.catalog.skill.publisher.list', {})).skills,
    (down) => (down ? ('down' as const) : null),
  );
  if (reply === 'down') throw new Error(SKILLS_DOWN);
  return reply ?? inProcess();
}

/**
 * `skills:dependency-readiness` for main's own windows (CAN-9911). As with
 * the MCP status list, account MCP rows and any server whose health or
 * sign-in main itself holds read in process, so the answer is what main's
 * status-by-name would give.
 */
export async function readWindowSkillDependencies(
  request: SkillDependencyReadinessRequest,
  inProcess: () => Promise<PipelinePackageReadiness>,
): Promise<PipelinePackageReadiness> {
  if (!peerReadSelected()) return inProcess();
  if (
    request.dependencies.some(({ kind }) => kind === 'mcp') &&
    accountMcpConnectionsAvailable()
  )
    return inProcess();
  const reply = await guardedRead<
    z.output<typeof CatalogSkillDependencyReadinessResultSchema> | 'down' | null
  >(
    (session) =>
      session.query('core.catalog.skill.dependencyReadiness.get', {
        dependencies: request.dependencies,
      }),
    (down) => (down ? ('down' as const) : null),
  );
  if (reply === 'down') throw new Error(SKILLS_DOWN);
  if (!reply) return inProcess();
  const { daemonMcpServerStatusNeedsLocalResolution } =
    await import('../mcp/connection-status');
  if (
    reply.mcpStatuses.some(
      (status) =>
        status.handler === 'account' ||
        daemonMcpServerStatusNeedsLocalResolution(status),
    )
  )
    return inProcess();
  return reply.readiness;
}
