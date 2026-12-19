import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type {
  DesktopSharedSkillDetail,
  ListSharedSkillsRequest,
  ListSharedSkillsResponse,
  SharedSkillDetail,
  SharedSkillPublicShareInfo,
} from '@canopy/desktop-shared/types/skills';
import type { CatalogSkillSharedListResult } from '@canopy/protocol/canopy-core';
import {
  CanopyCloudClientError,
  type CanopyCloudConditionalResult,
} from '../canopy-cloud/client';
import { isRemoteBridgeSender } from '../remote-control/host/bridge-window';
import {
  assertSharedSkillsSupported,
  deleteSharedSkill,
  getSharedSkill,
  listSharedSkillLane,
  listSharedSkills,
  publishSkillPublicShare,
  revokeSkillPublicShare,
} from '../skills/canopy-server-client';
import {
  assertSkillContext,
  assertSkillContextSnapshot,
  listSkillLanes,
  skillContextSnapshot,
  skillResourceContextEnabled,
} from '../skills/resource-lanes';
import {
  getSharedSkillInstallIds,
  getSharedSkillWithInstallState,
} from '../skills/skill-install-context';
import {
  routeShared,
  type PluginSharedRoutedOutcome,
  type SharedCloudRouteSpec,
} from './daemon-plugin-shared-route';

// CAN-9911 S2: shared skills on core-daemon on all three OSes (CAN-10540 adds
// the delete). Main keeps its checks and installed copies; nothing here writes
// `<data>/skills`.
export const DAEMON_SKILL_SHARED_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const SKILL: SharedCloudRouteSpec = {
  prefix: 'core.catalog.skill.shared.',
  platforms: DAEMON_SKILL_SHARED_PLATFORMS,
  clientIds: [
    'electron-main:skill-shared-read',
    'electron-main:skill-shared-write',
  ],
};

type Sender = { readonly sender: { readonly id: number } };
type Gate = (() => Promise<void>) | undefined;
type Send = Parameters<typeof routeShared>[3];
type Page = CanopyCloudConditionalResult<ListSharedSkillsResponse>;
const bind = (account: string): object => ({
  _meta: { expectedCloudAccountId: account },
});

/** A window's capability gate (CAN-9913 7.11aq); Remote Control checks first. */
async function gateFor(event: Sender): Promise<Gate> {
  if (!isRemoteBridgeSender(event.sender)) return assertSharedSkillsSupported;
  await assertSharedSkillsSupported();
  return undefined;
}

/** The daemon's typed failure as main's in-process cloud client throws it. */
function cloudError(error: unknown): unknown {
  if (!(error instanceof CanopyOperationError) || !error.payload.code)
    return error;
  const { kind, message, details } = error.payload;
  const d: Record<string, unknown> =
    typeof details === 'object' && details !== null && !Array.isArray(details)
      ? details
      : {};
  const text = (key: string): string | undefined =>
    typeof d[key] === 'string' ? d[key] : undefined;
  const num = (key: string): number | undefined =>
    typeof d[key] === 'number' ? d[key] : undefined;
  const status = num('httpStatus');
  if (status !== undefined)
    return new CanopyCloudClientError(
      'http-error',
      message,
      status,
      text('serverCode'),
      undefined,
      d['validatedServerError'] === true,
      num('retryAfterMs'),
      false,
      num('requiredPackageVersion'),
      undefined,
      undefined,
      undefined,
      text('serverReason'),
      text('requestId'),
      text('serverOrganizationId'),
    );
  const code =
    kind === 'unauthenticated'
      ? 'missing-api-key'
      : kind === 'capability_unavailable'
        ? 'unsupported-capability'
        : 'network-error';
  return new CanopyCloudClientError(code, message);
}

async function route<T>(
  op: string,
  send: Send,
  inProcess: () => Promise<T>,
  gate: Gate,
  beforeSend?: () => Promise<void>,
): Promise<PluginSharedRoutedOutcome<unknown, T>> {
  const write = op !== 'list' && op !== 'get';
  try {
    return await routeShared(
      SKILL,
      op,
      write,
      send,
      inProcess,
      beforeSend,
      gate,
    );
  } catch (error) {
    throw cloudError(error);
  }
}

/** `skills:shared-list`: one page, or the selected context's lanes merged. */
export async function listSharedSkillsViaDaemon(
  event: Sender,
  request: ListSharedSkillsRequest,
): Promise<ListSharedSkillsResponse> {
  const gate = await gateFor(event);
  // Main's query, in its order; a lane adds its audience.
  const params = (cursor?: string, lane?: object): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries({
        limit: request.limit,
        cursor,
        query: request.query,
        createdBy: request.createdBy,
        ...lane,
      }).filter(([, value]) => value !== undefined && value !== ''),
    );
  const read = <T>(
    query: Record<string, unknown>,
    inProcess: () => Promise<T>,
  ): Promise<PluginSharedRoutedOutcome<unknown, T>> =>
    route(
      'list',
      (client, signal, account) =>
        client.query(
          'core.catalog.skill.shared.list',
          { ...query, ...bind(account) },
          { signal },
        ),
      inProcess,
      gate,
    );
  if (!skillResourceContextEnabled()) {
    const routed = await read(params(request.cursor), () =>
      listSharedSkills(request),
    );
    if (!routed.routed) return routed.result;
    const result = routed.result as CatalogSkillSharedListResult;
    return 'page' in result
      ? (result.page as unknown as ListSharedSkillsResponse)
      : { skills: [] };
  }
  return listSkillLanes(request, async (lane, cursor, etag): Promise<Page> => {
    const query = params(cursor, {
      shareScope: lane.kind === 'personal' ? 'private' : 'organization',
      ...(lane.kind === 'organization'
        ? { organizationId: lane.organizationId }
        : {}),
    });
    const routed = await read(
      { ...query, ...(etag ? { ifNoneMatch: etag } : {}) },
      () => listSharedSkillLane(request, lane, cursor, etag),
    );
    if (!routed.routed) return routed.result;
    const result = routed.result as CatalogSkillSharedListResult;
    return 'page' in result
      ? {
          status: 'fresh',
          body: result.page as unknown as ListSharedSkillsResponse,
          etag: result.etag,
        }
      : { status: 'not-modified' };
  });
}

/**
 * One share's detail, checked as main's `getSharedSkill` does. With
 * `withCopies`, it is also annotated with its installed copies, as
 * `getSharedSkillWithInstallState` does.
 */
async function readSharedSkill(
  skillId: string,
  gate: Gate,
  inProcess: () => Promise<SharedSkillDetail>,
  withCopies: boolean,
): Promise<DesktopSharedSkillDetail> {
  const snapshot = skillResourceContextEnabled()
    ? await skillContextSnapshot()
    : undefined;
  const routed = await route(
    'get',
    (client, signal, account) =>
      client.query(
        'core.catalog.skill.shared.get',
        { skillId, ...bind(account) },
        { signal },
      ),
    inProcess,
    gate,
  );
  if (!routed.routed) return routed.result;
  const detail = routed.result as SharedSkillDetail;
  if (snapshot === undefined) return detail;
  await assertSkillContext({ owner: detail.owner });
  const copies = withCopies
    ? await getSharedSkillInstallIds(detail.id, true)
    : undefined;
  await assertSkillContextSnapshot(snapshot);
  return copies === undefined
    ? detail
    : { ...detail, installedCopyIds: Array.from(copies).sort() };
}

/** `skills:shared-get`. */
export async function getSharedSkillViaDaemon(
  event: Sender,
  skillId: string,
): Promise<DesktopSharedSkillDetail> {
  return readSharedSkill(
    skillId,
    await gateFor(event),
    () => getSharedSkillWithInstallState(skillId),
    true,
  );
}

/**
 * Main's resource-context check before a public-link change or a delete (the
 * outer call's gate already ran): the owner and the selected context, as
 * main's in-process `getSharedSkill` checks them. It never reads the installed
 * copies, so a receipt that needs recovery does not block the hosted change
 * (CAN-10540). Its read keeps the outer caller's kind: a window's refuses
 * during a daemon outage, and Remote Control's falls back to main's read, so
 * the outer call can still run in process.
 */
const accessCheck =
  (skillId: string, gate: Gate) => async (): Promise<void> => {
    if (skillResourceContextEnabled())
      await readSharedSkill(
        skillId,
        gate === undefined ? undefined : (): Promise<void> => Promise.resolve(),
        () => getSharedSkill(skillId),
        false,
      );
  };

/** `skills:shared-publish-public`. */
export async function publishSkillPublicShareViaDaemon(
  event: Sender,
  skillId: string,
): Promise<SharedSkillPublicShareInfo> {
  const gate = await gateFor(event);
  const routed = await route(
    'publishToPublic',
    (client, signal, account) =>
      client.instruction(
        'core.catalog.skill.shared.publishToPublic',
        { skillId, ...bind(account) },
        { signal },
      ),
    () => publishSkillPublicShare(skillId),
    gate,
    accessCheck(skillId, gate),
  );
  return routed.routed
    ? (routed.result as { publicShare: SharedSkillPublicShareInfo }).publicShare
    : routed.result;
}

/**
 * `skills:shared-delete` (CAN-10540). The caller then clears its installed
 * copies' remote metadata, which stays main's.
 */
export async function deleteSharedSkillViaDaemon(
  event: Sender,
  skillId: string,
): Promise<void> {
  const gate = await gateFor(event);
  await route(
    'delete',
    (client, signal, account) =>
      client.instruction(
        'core.catalog.skill.shared.delete',
        { skillId, ...bind(account) },
        { signal },
      ),
    () => deleteSharedSkill({ skillId }),
    gate,
    accessCheck(skillId, gate),
  );
}

/** `skills:shared-revoke-public`. */
export async function revokeSkillPublicShareViaDaemon(
  event: Sender,
  skillId: string,
): Promise<void> {
  const gate = await gateFor(event);
  await route(
    'revokePublic',
    (client, signal, account) =>
      client.instruction(
        'core.catalog.skill.shared.revokePublic',
        { skillId, ...bind(account) },
        { signal },
      ),
    () => revokeSkillPublicShare(skillId),
    gate,
    accessCheck(skillId, gate),
  );
}
