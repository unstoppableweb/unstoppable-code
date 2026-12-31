import type { ResolvedProjectConnector } from '@canopy/protocol/canopy-core';
import type {
  SharedConnectionInForce,
  SharedConnectionSessionIssueResult,
} from '@canopy/protocol/canopy-core';
import type { SharedConnectionWriteList } from '@canopy/protocol/canopy-core';
import {
  signSharedConnectionClaim,
  verifySharedConnectionClaim,
  type SharedConnectionClaim,
} from './claim';
import type { SharedConnectionAdminNoticeInput } from './admin-notices';
import type {
  SharedConnectionProject,
  SharedConnectionUseDecision,
} from './use-policy';

export interface SharedConnectionRecord {
  readonly id: number;
  readonly externalId: string;
  readonly ownerOrganizationId: number;
  readonly serverKey: string;
  readonly configId: string;
  readonly name: string;
  readonly identityKind: SharedConnectionInForce['identityKind'];
  readonly status: SharedConnectionInForce['status'];
  readonly routeId: string;
  readonly enabled: boolean;
  readonly enabledTools: readonly string[] | null;
  readonly readOnlyToolsAt: Date | null;
}

export type ChatPin =
  | { readonly ok: true }
  | { readonly ok: false; readonly pinnedToTrackedWorkspaceId: number };

export interface SharedConnectionStore {
  useDecision(
    userId: number,
    projectExternalId: string,
  ): Promise<SharedConnectionUseDecision>;
  hasActiveInstance(
    userId: number,
    trackedWorkspaceId: number,
  ): Promise<boolean>;
  pinChat(
    userId: number,
    chatId: string,
    trackedWorkspaceId: number,
  ): Promise<ChatPin>;
  projectConnectors(
    project: SharedConnectionProject,
  ): Promise<ResolvedProjectConnector[]>;
  organizationConnections(
    organizationId: number,
    externalIds: readonly string[],
  ): Promise<SharedConnectionRecord[]>;
  refreshReadOnlyTools(
    userId: number,
    record: SharedConnectionRecord,
  ): Promise<void>;
  formerMember(
    userId: number,
    projectExternalId: string,
  ): Promise<{
    readonly project: SharedConnectionProject;
    readonly personName: string | null;
    readonly lastPinnedAt: Date;
  } | null>;
  noticeAdmins(
    notice: SharedConnectionAdminNoticeInput,
    since: Date,
  ): Promise<void>;
}

export const SHARED_CONNECTION_READ_ONLY_REFRESH_MS = 24 * 60 * 60_000;

export type SharedConnectionSessionRefusal =
  | 'notOnProject'
  | 'projectArchived'
  | 'projectNotSetUp'
  | 'chatInOtherProject';

export class SharedConnectionSessionError extends Error {
  constructor(
    readonly code: SharedConnectionSessionRefusal | 'notFound',
    message: string,
  ) {
    super(message);
    this.name = 'SharedConnectionSessionError';
  }
}

export function effectiveSharedConnectionTools(
  connectionTools: readonly string[] | null,
  projectLimit: readonly string[] | null,
): string[] | null {
  if (projectLimit === null)
    return connectionTools === null ? null : [...connectionTools];
  if (connectionTools === null) return [...projectLimit];
  const allowed = new Set(connectionTools);
  return projectLimit.filter((tool) => allowed.has(tool));
}

async function connectionsInForce(
  store: SharedConnectionStore,
  project: SharedConnectionProject,
): Promise<
  { readonly record: SharedConnectionRecord; readonly limit: string[] | null }[]
> {
  const resolved = await store.projectConnectors(project);
  if (resolved.length === 0) return [];
  const records = new Map(
    (
      await store.organizationConnections(
        project.organizationId,
        resolved.map(({ ref }) => ref.id),
      )
    ).map((record) => [record.externalId, record]),
  );
  return resolved.flatMap(({ ref, limit }) => {
    const record = records.get(ref.id);
    return record?.enabled &&
      record.ownerOrganizationId === project.organizationId
      ? [{ record, limit: limit === null ? null : [...limit] }]
      : [];
  });
}

function projectLabel(project: SharedConnectionProject | undefined): string {
  return project ? `the project ${project.name}` : 'this project';
}

function refusalFor(
  decision: Extract<SharedConnectionUseDecision, { ok: false }>,
): SharedConnectionSessionError {
  switch (decision.reason) {
    case 'notFound':
      return new SharedConnectionSessionError(
        'notFound',
        'The project was not found.',
      );
    case 'archived':
      return new SharedConnectionSessionError(
        'projectArchived',
        `${capitalized(projectLabel(decision.project))} is archived, so its shared connections are off.`,
      );
    case 'notOnProject':
      return new SharedConnectionSessionError(
        'notOnProject',
        `You aren't on ${projectLabel(decision.project)}, so you can't use its shared connections. Ask a project admin to add you.`,
      );
  }
}

function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

async function scheduledDeparture(
  store: SharedConnectionStore,
  userId: number,
  projectExternalId: string,
): Promise<{
  readonly project: SharedConnectionProject;
  readonly message: string;
} | null> {
  const former = await store.formerMember(userId, projectExternalId);
  if (former === null) return null;
  await store.noticeAdmins(
    {
      organizationId: former.project.organizationId,
      kind: 'memberDeparted',
      connection: null,
      project: {
        trackedWorkspaceId: former.project.trackedWorkspaceId,
        name: former.project.name,
      },
      userId,
      tool: null,
    },
    former.lastPinnedAt,
  );
  const name = former.personName?.trim() || 'The person who set up this run';
  return {
    project: former.project,
    message: `${name} is no longer on this project, so this scheduled run can’t use its shared connections.`,
  };
}

export async function issueSharedConnectionSession(
  store: SharedConnectionStore,
  input: {
    readonly userId: number;
    readonly apiKeyId: number;
    readonly projectExternalId: string;
    readonly chatId: string;
    readonly run?: 'scheduled';
    readonly writes?: SharedConnectionWriteList;
  },
  env: Record<string, string | undefined> = process.env,
  now: Date = new Date(),
): Promise<SharedConnectionSessionIssueResult> {
  const decision = await store.useDecision(
    input.userId,
    input.projectExternalId,
  );
  if (!decision.ok) {
    const departed =
      input.run === 'scheduled' && decision.reason !== 'archived'
        ? await scheduledDeparture(store, input.userId, input.projectExternalId)
        : null;
    if (departed !== null)
      throw new SharedConnectionSessionError('notOnProject', departed.message);
    throw refusalFor(decision);
  }
  const { project } = decision;
  if (
    !(await store.hasActiveInstance(input.userId, project.trackedWorkspaceId))
  )
    throw new SharedConnectionSessionError(
      'projectNotSetUp',
      `Set the project ${project.name} up on this computer to use its shared connections.`,
    );
  const pin = await store.pinChat(
    input.userId,
    input.chatId,
    project.trackedWorkspaceId,
  );
  if (!pin.ok)
    throw new SharedConnectionSessionError(
      'chatInOtherProject',
      'This chat belongs to another project, so it can only use that project’s shared connections.',
    );
  const inForce = await connectionsInForce(store, project);
  const scheduled = input.run === 'scheduled';
  if (scheduled)
    await Promise.all(
      inForce
        .filter(
          ({ record }) =>
            record.readOnlyToolsAt === null ||
            now.getTime() - record.readOnlyToolsAt.getTime() >
              SHARED_CONNECTION_READ_ONLY_REFRESH_MS,
        )
        .map(({ record }) =>
          store.refreshReadOnlyTools(input.userId, record).catch(() => {}),
        ),
    );
  const inForceIds = new Set(inForce.map(({ record }) => record.externalId));
  const writes = Object.fromEntries(
    Object.entries(input.writes ?? {}).filter(([id]) => inForceIds.has(id)),
  );
  const { token, expiresAt } = signSharedConnectionClaim(
    {
      sub: input.userId,
      key: input.apiKeyId,
      org: project.organizationExternalId,
      prj: project.externalId,
      chat: input.chatId,
      ...(scheduled
        ? { run: 'scheduled' as const, w: writes }
        : { run: 'attended' as const }),
    },
    env,
    now,
  );
  return {
    claim: token,
    expiresAt: expiresAt.toISOString(),
    project: { id: project.externalId, name: project.name },
    connections: inForce.map(({ record, limit }): SharedConnectionInForce => ({
      id: record.externalId,
      serverKey: record.serverKey,
      configId: record.configId,
      name: record.name,
      identityKind: record.identityKind,
      status: record.status,
      routeId: record.routeId,
      tools: effectiveSharedConnectionTools(record.enabledTools, limit),
    })),
  };
}

export type SharedConnectionCallRefusal =
  | 'claimInvalid'
  | 'otherOrganization'
  | 'notOnProject'
  | 'projectArchived'
  | 'notInProject'
  | 'writeNotAllowed';

export type SharedConnectionCallDecision =
  | {
      readonly ok: true;
      readonly claim: SharedConnectionClaim;
      readonly project: SharedConnectionProject;
      readonly tools: string[] | null;
      readonly toolRefusalMessage: (tool: string | null) => string;
      readonly writeRefusal: (tool: string) => string | null;
    }
  | {
      readonly ok: false;
      readonly reason: SharedConnectionCallRefusal;
      readonly message: string;
      readonly claim?: SharedConnectionClaim;
      readonly project?: SharedConnectionProject;
    };

const callRefusal = (
  reason: SharedConnectionCallRefusal,
  message: string,
  known: {
    readonly claim?: SharedConnectionClaim;
    readonly project?: SharedConnectionProject;
  } = {},
): SharedConnectionCallDecision => ({ ok: false, reason, message, ...known });

export async function authorizeSharedConnectionCall(
  store: SharedConnectionStore,
  input: {
    readonly caller: { readonly userId: number; readonly apiKeyId: number };
    readonly connection: {
      readonly externalId: string;
      readonly ownerOrganizationId: number;
      readonly name: string;
      readonly enabledTools: readonly string[] | null;
      readonly readOnlyTools: readonly string[] | null;
    };
    readonly claimToken: string | null;
  },
  env: Record<string, string | undefined> = process.env,
  now: Date = new Date(),
): Promise<SharedConnectionCallDecision> {
  const invalid = callRefusal(
    'claimInvalid',
    `${input.connection.name} is shared with a project, so it only works from a chat in that project.`,
  );
  if (input.claimToken === null) return invalid;
  const claim = verifySharedConnectionClaim(input.claimToken, env, now);
  if (
    claim === null ||
    claim.sub !== input.caller.userId ||
    claim.key !== input.caller.apiKeyId
  )
    return invalid;
  const decision = await store.useDecision(claim.sub, claim.prj);
  if (!decision.ok) {
    const departed =
      claim.run === 'scheduled' && decision.reason !== 'archived'
        ? await scheduledDeparture(store, claim.sub, claim.prj)
        : null;
    if (
      departed !== null &&
      departed.project.organizationId === input.connection.ownerOrganizationId
    )
      return callRefusal('notOnProject', departed.message, {
        claim,
        project: departed.project,
      });
    if (decision.reason === 'archived')
      return callRefusal(
        'projectArchived',
        `${capitalized(projectLabel(decision.project))} is archived, so ${input.connection.name} is off there.`,
        { claim, project: decision.project },
      );
    if (decision.reason === 'notOnProject')
      return callRefusal(
        'notOnProject',
        `You aren't on ${projectLabel(decision.project)} any more, so you can't use ${input.connection.name}. Ask a project admin to add you.`,
        { claim, project: decision.project },
      );
    return invalid;
  }
  const { project } = decision;
  if (
    project.organizationExternalId !== claim.org ||
    project.organizationId !== input.connection.ownerOrganizationId
  )
    return callRefusal(
      'otherOrganization',
      `${input.connection.name} isn't shared with the project ${project.name}.`,
      { claim },
    );
  const inUse = (await store.projectConnectors(project)).find(
    ({ ref }) => ref.id === input.connection.externalId,
  );
  if (!inUse)
    return callRefusal(
      'notInProject',
      `${input.connection.name} isn't shared with the project ${project.name}.`,
      { claim, project },
    );
  const limit = inUse.limit === null ? null : [...inUse.limit];
  const ownTools = input.connection.enabledTools;
  const readOnly = new Set(input.connection.readOnlyTools ?? []);
  const writes = new Set(
    claim.run === 'scheduled'
      ? (claim.w?.[input.connection.externalId] ?? [])
      : [],
  );
  return {
    ok: true,
    claim,
    project,
    writeRefusal: (tool) =>
      claim.run !== 'scheduled' || readOnly.has(tool) || writes.has(tool)
        ? null
        : `${tool} changes something in ${input.connection.name}, and this scheduled run wasn't allowed to. Add it to the workflow's allowed write actions to let it.`,
    tools: effectiveSharedConnectionTools(ownTools, limit),
    toolRefusalMessage: (tool) => {
      const name = tool ?? 'This tool';
      const offInProject =
        tool !== null &&
        limit !== null &&
        !limit.includes(tool) &&
        (ownTools === null || ownTools.includes(tool));
      return offInProject
        ? `${name} is turned off for ${input.connection.name} in the project ${project.name}.`
        : `${name} is turned off for ${input.connection.name}.`;
    },
  };
}
