// ---------------------------------------------------------------------------
// Shared connections for project teams (CAN-6243, CAN-6247, CAN-6248; spec
// NFR-2, FR-4.1, FR-4.3).
//
// Two decisions, both over a store so they run unchanged against a test one:
//
// - `issueSharedConnectionSession` (behind
//   `core.integration.sharedConnection.session.issue`): may this person, on
//   this desktop key, use this project's shared connections from this chat?
//   If so, sign a claim and list the connections in force for display.
// - `authorizeSharedConnectionCall` (the proxy, on every call to an
//   organization connection): is the claim real, presented by the person and
//   key it names, for this connection's organization; may the person still
//   use the project; is the connection still in the project's set; and which
//   tools may it call there?
//
// The claim proves who and where. Everything that can change (membership,
// grants, the project's state, bindings and limits) is read again on every
// call, so a removal takes effect on the very next one.
// ---------------------------------------------------------------------------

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

/** An organization connection as the store finds it. */
export interface SharedConnectionRecord {
  readonly id: number;
  readonly externalId: string;
  readonly ownerOrganizationId: number;
  readonly serverKey: string;
  readonly configId: string;
  /** Its label, else the service's name. */
  readonly name: string;
  readonly identityKind: SharedConnectionInForce['identityKind'];
  readonly status: SharedConnectionInForce['status'];
  readonly routeId: string;
  /** Whether chats may use it at all. */
  readonly enabled: boolean;
  /** The connection's own tool policy: null for every tool. */
  readonly enabledTools: readonly string[] | null;
  /**
   * When its tools' read-only hints were last read from its server
   * (CAN-6252); null when never.
   */
  readonly readOnlyToolsAt: Date | null;
}

export type ChatPin =
  | { readonly ok: true }
  | { readonly ok: false; readonly pinnedToTrackedWorkspaceId: number };

export interface SharedConnectionStore {
  /** The FR-4.1 rule (`canUseProjectSharedConnections`). */
  useDecision(
    userId: number,
    projectExternalId: string,
  ): Promise<SharedConnectionUseDecision>;
  /** Whether the person has the project set up on any device. */
  hasActiveInstance(
    userId: number,
    trackedWorkspaceId: number,
  ): Promise<boolean>;
  /** Records the chat's project on first use; refuses another project. */
  pinChat(
    userId: number,
    chatId: string,
    trackedWorkspaceId: number,
  ): Promise<ChatPin>;
  /** The project's connections with limits (`projectConnectorsInUse`). */
  projectConnectors(
    project: SharedConnectionProject,
  ): Promise<ResolvedProjectConnector[]>;
  /** The organization's own connections among `externalIds`. */
  organizationConnections(
    organizationId: number,
    externalIds: readonly string[],
  ): Promise<SharedConnectionRecord[]>;
  /**
   * Reads the connection's tools from its server and stores which are
   * read-only (CAN-6252). Best effort: a failure keeps what was stored, and
   * a tool never classified counts as a write.
   */
  refreshReadOnlyTools(
    userId: number,
    record: SharedConnectionRecord,
  ): Promise<void>;
  /**
   * The active organization project the person once used shared connections
   * in (a chat of theirs is pinned to it), with their name and when they last
   * started a chat there (CAN-6253). Null when the project isn't an active
   * organization project, or they never used its shared connections. Asked
   * only once the use rule has refused them.
   */
  formerMember(
    userId: number,
    projectExternalId: string,
  ): Promise<{
    readonly project: SharedConnectionProject;
    readonly personName: string | null;
    readonly lastPinnedAt: Date;
  } | null>;
  /**
   * Queues an email to the organization's owners and admins (CAN-6253),
   * unless the same one was queued since `since`. Never throws.
   */
  noticeAdmins(
    notice: SharedConnectionAdminNoticeInput,
    since: Date,
  ): Promise<void>;
}

/** How long a connection's read-only hints are trusted before re-reading. */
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

/**
 * The tools a project may call on a connection: its own policy intersected
 * with the project's limit. Null allows every tool; an empty list none.
 */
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

/** The project's connections still the organization's and turned on. */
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

/** "the project <name>" when the person may know it, else "this project". */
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

/**
 * A scheduled run of someone who was on the project and no longer is
 * (CAN-6253): they left the organization, or were taken off the project.
 * Their runs keep firing on their desktop, so each is refused by name and the
 * project's admins are told once. Null when the person was never on it, so
 * nothing about the project is revealed to a stranger.
 */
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
    /** A run no one attends (CAN-6252); absent for an attended chat. */
    readonly run?: 'scheduled';
    /** A scheduled run's allowed writes by connection external id. */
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
    // A scheduled run may call only read-only tools and its listed writes,
    // so make sure each connection's hints are recent; a failure leaves the
    // stored ones (none, at worst, so every tool counts as a write).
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
    connections: inForce.map(
      ({ record, limit }): SharedConnectionInForce => ({
        id: record.externalId,
        serverKey: record.serverKey,
        configId: record.configId,
        name: record.name,
        identityKind: record.identityKind,
        status: record.status,
        routeId: record.routeId,
        tools: effectiveSharedConnectionTools(record.enabledTools, limit),
      }),
    ),
  };
}

export type SharedConnectionCallRefusal =
  /** No claim, or a forged, expired or other person's or key's claim. */
  | 'claimInvalid'
  /** A claim for another organization's project. */
  | 'otherOrganization'
  | 'notOnProject'
  | 'projectArchived'
  /** The connection is no longer shared with the project. */
  | 'notInProject'
  /**
   * A scheduled run called a tool that isn't read-only and wasn't among
   * the writes its automation allowed (CAN-6252).
   */
  | 'writeNotAllowed';

export type SharedConnectionCallDecision =
  | {
      readonly ok: true;
      readonly claim: SharedConnectionClaim;
      readonly project: SharedConnectionProject;
      /** The tools the call may use here; null for every tool. */
      readonly tools: string[] | null;
      /** Why a tool outside `tools` is refused, for the agent to relay. */
      readonly toolRefusalMessage: (tool: string | null) => string;
      /**
       * Why a scheduled run may not call `tool` (a write it wasn't allowed),
       * or null when it may; always null for an attended chat.
       */
      readonly writeRefusal: (tool: string) => string | null;
    }
  | {
      readonly ok: false;
      readonly reason: SharedConnectionCallRefusal;
      /** A plain reason the agent can pass on. */
      readonly message: string;
      /** The verified claim, for the usage record; absent when invalid. */
      readonly claim?: SharedConnectionClaim;
      /** The claim's project, when the person may know it. */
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
      /** The tools its server marks read-only; null when never read. */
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
        : `${tool} changes something in ${input.connection.name}, and this scheduled run wasn't allowed to. Add it to the automation's allowed write actions to let it.`,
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
