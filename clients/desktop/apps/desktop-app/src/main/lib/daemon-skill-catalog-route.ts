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
  CORE_CATALOG_SKILL_CONTEXT_REVISION,
  type CatalogSkillDependencyReadinessResultSchema,
  type CORE_CATALOG_SKILL_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CatalogSkillExpectedContext,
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
import { preserveRuntimeCauseError } from '../canopy-runtime/runtime-cause-error';
import { skillLockMigrationSettled } from '../skills/lock-file';
import { skillLinkGeneration } from '../skills/skill-link-log';
import { skillMutationPending } from '../skills/skill-mutations';
import { accountMcpConnectionsAvailable } from '../local-only/hosted-features';
import { logMainProcessWarn } from './main-process-logging';
import { getDataDir, isSameDataRoot } from './paths';

type SkillListHandler = CanopyDispatcherHandlerMap<
  typeof CORE_CATALOG_SKILL_QUERY_DEFINITIONS
>['core.catalog.skill.list'];
type SkillListParams = Parameters<SkillListHandler>[0];
type SkillListResult = Awaited<ReturnType<SkillListHandler>>;

export const DAEMON_SKILL_CATALOG_LIST_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const SKILL_LIST_CONSUMER = 'catalog_source_list';

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export type SkillListFallbackCode =
  | 'skill_change_pending'
  | 'skills_changed'
  | 'data_root_mismatch'
  | 'daemon_unreachable'
  | 'daemon_declined';

function noteFallback(code: SkillListFallbackCode, reason: string): void {
  logMainProcessWarn('Skill list read in process', { code, reason });
}

function labelled(row: CatalogSkillRow): CatalogSkillRow {
  if (row.origin === 'builtin')
    return { ...row, source: `${BRAND.displayName} (built-in)`.slice(0, 1024) };
  if (row.origin === 'custom')
    return { ...row, source: `${BRAND.displayName} (custom)`.slice(0, 1024) };
  return row;
}

interface SkillContextRequest {
  readonly expectedContext?: CatalogSkillExpectedContext;
}

async function currentContext(): Promise<SkillContextRequest> {
  const { skillExpectedContext } = await import('../skills/resource-lanes');
  const expectedContext = await skillExpectedContext();
  return expectedContext ? { expectedContext } : {};
}

function assertServesContext(session: ElectronDaemonClient): void {
  if (
    (session.manifest.schemaRevisions?.get('core.catalog.skill.list') ?? 1) <
    CORE_CATALOG_SKILL_CONTEXT_REVISION
  )
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'The background service cannot check the workspace context.',
      retry: { kind: 'never' },
    });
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

function declinedReason(error: unknown): string | null {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  if (payload === undefined) return null;
  if (payload.code === 'core.catalog.skillsUnavailable') {
    const reason: unknown = Reflect.get(Object(payload.details), 'reason');
    if (reason === 'owner_unreadable') return null;
    return typeof reason === 'string' ? reason : 'skills_unavailable';
  }
  if (payload.code !== undefined) return null;
  return payload.kind === 'not_found' ||
    payload.kind === 'capability_unavailable' ||
    payload.kind === 'permission_denied'
    ? payload.kind
    : null;
}

function contextRefusal(error: unknown): CanopyOperationError | null {
  if (
    !(error instanceof CanopyClientError) ||
    error.payload.code !== 'core.catalog.skillContextRefused'
  )
    return null;
  const { kind, code, message, retry, details } = error.payload;
  const reason: unknown = Reflect.get(Object(details), 'reason');
  return new CanopyOperationError(
    { kind, code, message, retry },
    new Error(
      `Skill unavailable (${typeof reason === 'string' ? reason : 'context-mismatch'})`,
    ),
  );
}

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
      (!failClosed || skillMutationPending()))
  )
    return inProcess();
  return contextRead(
    async (session, scope) => {
      const answer = await session.query('core.catalog.skill.list', {
        ...(params._meta && { _meta: params._meta }),
        ...scope,
      });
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

async function contextRead<T>(
  query: (
    session: ElectronDaemonClient,
    scope: SkillContextRequest,
  ) => Promise<T>,
  inProcess: (down?: boolean) => T | Promise<T>,
): Promise<T> {
  let scope: SkillContextRequest = {};
  return guardedRead(
    async (session) => {
      assertServesContext(session);
      scope = await currentContext();
      return query(session, scope);
    },
    inProcess,
    async () => isDeepStrictEqual(await currentContext(), scope),
  );
}

async function guardedRead<T>(
  query: Ask<T>,
  inProcess: (down?: boolean) => T | Promise<T>,
  unmoved: () => Promise<boolean> = () => Promise.resolve(true),
): Promise<T> {
  if (getElectronDaemonHealth().isLatched()) return inProcess(true);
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
    const refusal = contextRefusal(error);
    if (refusal !== null) throw refusal;
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
  if (answer === IN_PROCESS) return inProcess(true);
  if (
    skillLinkGeneration() !== generation ||
    skillMutationPending() ||
    !(await unmoved())
  ) {
    noteFallback('skills_changed', 'skills changed under the read');
    return inProcess();
  }
  return answer;
}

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
    query: Parameters<typeof contextRead<T>>[0],
    fallback: () => T | Promise<T>,
    read: typeof contextRead<T> = contextRead,
  ): Promise<T> | T {
    const page = isDeepStrictEqual(caller, SKILL_CATALOG_DESKTOP_CALLER);
    return selected() && (isDaemonRoutableCaller(caller) || page)
      ? read(query, async (down) => {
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
        (session, scope) =>
          session.query('core.catalog.skill.read', { ...params, ...scope }),
        () => local['core.catalog.skill.read'](params, ctx),
      ),
    'core.catalog.skill.files.list': (params, ctx) =>
      route(
        ctx.caller,
        (session, scope) =>
          session.query('core.catalog.skill.files.list', {
            ...params,
            ...scope,
          }),
        () => local['core.catalog.skill.files.list'](params, ctx),
      ),
    'core.catalog.skill.file.read': (params, ctx) =>
      route(
        ctx.caller,
        (session, scope) =>
          session.query('core.catalog.skill.file.read', {
            ...params,
            ...scope,
          }),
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
        (query, inProcess) =>
          guardedRead((session) => query(session, {}), inProcess),
      );
    },
  };
}

const SKILLS_DOWN = 'Skills cannot be read right now.';
type LoadResult = IPCResult<InstalledSkillInfo[]>;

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
  const reply = await contextRead<LoadResult | null>(
    async (session, scope) => {
      const { skills } = await session.query('core.catalog.skill.list', {
        ...scope,
        includeShareState: true,
      });
      if (
        skills.length === 10000 ||
        skills.some(
          (row) =>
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
        data: skills.map((row): InstalledSkillInfo => ({
          name: row.skillName,
          sourceId: row.sourceId,
          description: row.description,
          source: labelled(row).source,
          installedAt: row.installedAt,
          updatedAt: row.updatedAt,
          updateAvailable: row.updateAvailable,
          ...(row.shareState?.author && { remote: row.shareState.author }),
          ...(row.shareState?.install && {
            installedFromShare: row.shareState.install,
          }),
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
        })),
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
  const reply = await preserveRuntimeCauseError(
    contextRead<
      Awaited<ReturnType<SkillReads['core.catalog.skill.read']>> | 'down' | null
    >(
      (session, scope) =>
        session.query('core.catalog.skill.read', { skill, ...scope }),
      (down) => (down ? ('down' as const) : null),
    ),
  );
  if (reply === 'down') return { success: false, error: SKILLS_DOWN };
  if (!reply || reply.truncated) return inProcess();
  return {
    success: true,
    data: { frontmatter: reply.frontmatter, body: reply.body },
  };
}

export async function readWindowRawSkill(
  skillId: string,
  inProcess: () => Promise<string>,
): Promise<string> {
  if (!selected()) return inProcess();
  const { parseRawSkillIdentity } = await import('../skills/skill-service');
  const skill = parseRawSkillIdentity(skillId);
  if (!skill || skill.sourceId.length > 512 || skill.skillName.length > 512)
    return inProcess();
  const reply = await preserveRuntimeCauseError(
    contextRead<
      | Awaited<ReturnType<SkillReads['core.catalog.skill.file.read']>>
      | 'down'
      | null
    >(
      (session, scope) =>
        session.query('core.catalog.skill.file.read', {
          skill,
          filePath: 'SKILL.md',
          ...scope,
        }),
      (down) => (down ? ('down' as const) : null),
    ),
  );
  if (reply === 'down') throw new Error(SKILLS_DOWN);
  return reply && !reply.binary && !reply.truncated
    ? reply.content
    : inProcess();
}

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
