import { BRAND } from '@canopy/brand/current';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type {
  CreateSharedSkillRequest,
  DesktopSharedSkillDetail,
  ListSharedSkillsRequest,
  ListSharedSkillsResponse,
  SharedSkillDetail,
  SharedSkillPublicShareInfo,
  UpdateSharedSkillRequest,
} from '@canopy/desktop-shared/types/skills';
import type { CatalogSkillSharedListResult } from '@canopy/protocol/canopy-core';
import {
  SKILL_SHARE_SCOPES,
  type SharedSkillCreateBody,
  type SharedSkillUpdateBody,
  type SkillShareScope,
} from '@canopy/protocol/skills';
import {
  CanopyCloudClientError,
  type CanopyCloudConditionalResult,
  type CanopyCloudCredentialContext,
} from '../canopy-cloud/client';
import { isRemoteBridgeSender } from '../remote-control/host/bridge-window';
import {
  assertSharedSkillsSupported,
  createSharedSkill,
  deleteSharedSkill,
  getSharedSkill,
  listSharedSkillLane,
  listSharedSkills,
  prepareSharedSkillCreate,
  prepareSharedSkillUpdate,
  publishSkillPublicShare,
  revokeSkillPublicShare,
  updateSharedSkill,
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
import { ShareOperationError } from '../sharing/share-operation-result';
import {
  currentCloudAccountId,
  PluginSharedOutageError,
  routeShared,
  type PluginSharedRoutedOutcome,
  type SharedCloudRouteSpec,
} from './daemon-plugin-shared-route';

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

async function gateFor(event: Sender): Promise<Gate> {
  if (!isRemoteBridgeSender(event.sender)) return assertSharedSkillsSupported;
  await assertSharedSkillsSupported();
  return undefined;
}

interface SharedSkillShareOptions {
  readonly capabilityChecked?: boolean;
}

const CHECKED_GATE = (): Promise<void> => Promise.resolve();

async function shareGateFor(
  event: Sender,
  { capabilityChecked = false }: SharedSkillShareOptions,
): Promise<Gate> {
  if (!capabilityChecked) return gateFor(event);
  return isRemoteBridgeSender(event.sender) ? undefined : CHECKED_GATE;
}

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
  beforeSend?: (account: string) => Promise<void>,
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

export async function listSharedSkillsViaDaemon(
  event: Sender,
  request: ListSharedSkillsRequest,
): Promise<ListSharedSkillsResponse> {
  const gate = await gateFor(event);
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

export async function deleteSharedSkillViaDaemon(
  event: Sender,
  skillId: string,
  assertCanRemove?: () => void,
): Promise<void> {
  const gate = await gateFor(event);
  const checkAccess = accessCheck(skillId, gate);
  await route(
    'delete',
    (client, signal, account) =>
      client.instruction(
        'core.catalog.skill.shared.delete',
        { skillId, ...bind(account) },
        { signal },
      ),
    () => deleteSharedSkill({ skillId }, assertCanRemove),
    gate,
    async () => {
      await checkAccess();
      assertCanRemove?.();
    },
  );
}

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

type ShareCredentials =
  | {
      readonly credentialContext: CanopyCloudCredentialContext;
      readonly accountId: string;
    }
  | undefined;

const ACCOUNT_MISMATCH = 'core.catalog.skill.shared.accountMismatch';

function preparedBody<T>(body: T | undefined, op: string): T {
  if (body === undefined)
    throw new Error(`The shared skill ${op} was sent before its checks ran.`);
  return body;
}

type Fields = { readonly [key: string]: unknown };

function isFields(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string';
}

function isTextOrNull(value: unknown): boolean {
  return value === null || typeof value === 'string';
}

function isShareScope(value: unknown): value is SkillShareScope {
  return SKILL_SHARE_SCOPES.some((scope) => scope === value);
}

function isSharedSkillDetail(value: unknown): value is SharedSkillDetail {
  if (!isFields(value)) return false;
  const { owner, createdBy, publicShare } = value;
  return (
    isText(value.id) &&
    isText(value.name) &&
    isText(value.description) &&
    isText(value.contentHash) &&
    isShareScope(value.shareScope) &&
    isFields(owner) &&
    isText(owner.type) &&
    isFields(createdBy) &&
    isText(createdBy.id) &&
    isTextOrNull(createdBy.name) &&
    isTextOrNull(createdBy.email) &&
    isText(value.createdAt) &&
    isText(value.updatedAt) &&
    typeof value.canUpdate === 'boolean' &&
    typeof value.canDelete === 'boolean' &&
    (publicShare === null || isFields(publicShare)) &&
    isText(value.rawSkill)
  );
}

function sharedSkillDetailOf(value: unknown): SharedSkillDetail {
  if (isSharedSkillDetail(value)) return value;
  throw new Error(
    'The background service returned an incomplete shared skill.',
  );
}

async function routeShare<T>(
  op: 'create' | 'update',
  send: Send,
  inProcess: () => Promise<T>,
  gate: Gate,
  beforeSend: (account: string) => Promise<void>,
): Promise<PluginSharedRoutedOutcome<unknown, T>> {
  try {
    return await routeShared(
      SKILL,
      op,
      true,
      send,
      inProcess,
      beforeSend,
      gate,
    );
  } catch (error) {
    if (error instanceof PluginSharedOutageError)
      throw new ShareOperationError('connection', error.message, 'access');
    if (
      error instanceof CanopyOperationError &&
      error.payload.code === ACCOUNT_MISMATCH
    )
      throw new ShareOperationError('authentication', error.message, 'access');
    throw cloudError(error);
  }
}

function assertShareAccount(
  credentials: ShareCredentials,
  account: string | null,
): void {
  if (credentials !== undefined && credentials.accountId !== account)
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      code: ACCOUNT_MISMATCH,
      message: `The signed-in ${BRAND.displayName} account changed. Try again.`,
      retry: { kind: 'never' },
    });
}

export async function createSharedSkillViaDaemon(
  event: Sender,
  request: CreateSharedSkillRequest,
  credentials?: ShareCredentials,
  options: SharedSkillShareOptions = {},
): Promise<SharedSkillDetail> {
  const gate = await shareGateFor(event, options);
  let body: SharedSkillCreateBody | undefined;
  const routed = await routeShare(
    'create',
    (client, signal, account) =>
      client.instruction(
        'core.catalog.skill.shared.create',
        { ...preparedBody(body, 'create'), ...bind(account) },
        { signal },
      ),
    async () => {
      assertShareAccount(credentials, await currentCloudAccountId());
      return credentials
        ? createSharedSkill(request, credentials.credentialContext)
        : createSharedSkill(request);
    },
    gate,
    async (account) => {
      assertShareAccount(credentials, account);
      body = await prepareSharedSkillCreate(request);
    },
  );
  if (!routed.routed) return routed.result;
  return sharedSkillDetailOf(routed.result);
}

export async function updateSharedSkillViaDaemon(
  event: Sender,
  request: UpdateSharedSkillRequest,
  credentials?: ShareCredentials,
  options: SharedSkillShareOptions = {},
): Promise<SharedSkillDetail> {
  const gate = await shareGateFor(event, options);
  let body: SharedSkillUpdateBody | undefined;
  const routed = await routeShare(
    'update',
    (client, signal, account) => {
      const { revokePublicShare, ...fields } = preparedBody(body, 'update');
      return client.instruction(
        'core.catalog.skill.shared.update',
        {
          skillId: request.skillId,
          ...fields,
          ...(revokePublicShare && {
            revokePublicShare: { ...revokePublicShare },
          }),
          ...bind(account),
        },
        { signal },
      );
    },
    async () => {
      assertShareAccount(credentials, await currentCloudAccountId());
      return credentials
        ? updateSharedSkill(request, credentials.credentialContext)
        : updateSharedSkill(request);
    },
    gate,
    async (account) => {
      assertShareAccount(credentials, account);
      body = await prepareSharedSkillUpdate(
        request,
        credentials?.credentialContext,
      );
    },
  );
  if (!routed.routed) return routed.result;
  return sharedSkillDetailOf(routed.result);
}
