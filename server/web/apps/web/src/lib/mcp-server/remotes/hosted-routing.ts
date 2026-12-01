import 'server-only';
import type { DeviceRelayDeviceInfo } from '@canopy/protocol/device-relay';
import { MODEL_LIBRARY_REMOTE_CONTROL_CAPABILITY } from '@canopy/protocol/models';
import {
  REMOTE_CONTROL_CAPABILITY_CHAT_CANCEL_TURN,
  REMOTE_CONTROL_CAPABILITY_CHAT_CREATE_TAB_SETTINGS,
  REMOTE_CONTROL_CAPABILITY_PROVIDER_USAGE_LIMITS,
  REMOTE_CONTROL_CAPABILITY_STANDALONE_CHAT_CREATE,
} from '@canopy/protocol/remote-control/shell';
import {
  checkHostedRemoteControlAdmission,
  type HostedAdmissionFailureCode,
  type HostedAdmissionUser,
} from '@/lib/device-relay/hosted-token';
import { prisma } from '@/lib/prisma';
import { toolError, type ToolError } from '../tool-errors';
import type { ServerAuthorizedToolContext } from '../types';
import { loadHostedAdmissionUser } from './direct/admission-user';
import {
  hostedPairingRequiredError,
  hostedRefusalError,
} from './direct/call-session';
import { rememberHostedDeviceName } from './direct/hosted-linkage';
import { getHostedRemoteRuntime } from './direct/runtime';
import { isHostCode } from './host-code';
import {
  ensureIdentityHostCode,
  safeBoundedText,
  selectedByPolicy,
} from './registry';
import type { RemoteResolution, ResolvedRemote } from './types';

/**
 * Route selection for the hosted MCP Remote Control tools (CAN-5985).
 *
 * Hosted MCP reaches computers directly only (CAN-5986): a remote whose
 * identity is linked to a hosted pairing (and not pending removal) runs over
 * the direct device relay while hosted admission allows it, and every other
 * remote is refused with a pairing link. Nothing is served from cached state.
 */

const REMOTE_LIST_LIMIT = 100;

/**
 * Portal capability flags the direct path honors, so the existing capability
 * gates keep their meaning: model selection, a new chat's starting model,
 * exact-turn stops (`chat:cancel` with the expected turn) and no-repository
 * task creation (`work-entries:create`, then the chat). Portal's trusted
 * command origin is not one of them: on a direct session the computer stamps
 * the agent attribution itself.
 */
export const DIRECT_REMOTE_CAPABILITIES: readonly string[] = [
  MODEL_LIBRARY_REMOTE_CONTROL_CAPABILITY,
  REMOTE_CONTROL_CAPABILITY_PROVIDER_USAGE_LIMITS,
  REMOTE_CONTROL_CAPABILITY_CHAT_CANCEL_TURN,
  REMOTE_CONTROL_CAPABILITY_CHAT_CREATE_TAB_SETTINGS,
  REMOTE_CONTROL_CAPABILITY_STANDALONE_CHAT_CREATE,
];

export type HostedLinkFacts = {
  readonly relayDeviceId: string | null;
  readonly hostedPairedAt: Date | null;
  readonly hostedRemovalRequestedAt: Date | null;
  readonly hostedHostPublicKey: string | null;
};

export type RemoteRouteDecision =
  | { readonly kind: 'direct'; readonly relayDeviceId: string }
  | { readonly kind: 'refused'; readonly error: ToolError };

/** The relay device of a linked, not-pending-removal hosted pairing. */
export function activeHostedRelayDevice(link: HostedLinkFacts): string | null {
  return link.relayDeviceId !== null &&
    link.hostedPairedAt !== null &&
    link.hostedRemovalRequestedAt === null &&
    link.hostedHostPublicKey !== null
    ? link.relayDeviceId
    : null;
}

/** Chooses one route for one call; see the module comment. */
export function decideRemoteRoute(input: {
  readonly link: HostedLinkFacts;
  readonly admission: HostedAdmissionFailureCode | null;
  /** The deployment origin, for the pairing link in a refusal. */
  readonly origin: string;
}): RemoteRouteDecision {
  const relayDeviceId = activeHostedRelayDevice(input.link);
  if (relayDeviceId === null) {
    return { kind: 'refused', error: hostedPairingRequiredError(input.origin) };
  }
  return input.admission === null
    ? { kind: 'direct', relayDeviceId }
    : {
        kind: 'refused',
        error: hostedRefusalError(input.admission, input.origin),
      };
}

export interface HostedRoutingDeps {
  loadUser(userId: number): Promise<HostedAdmissionUser | null>;
  admission(
    user: HostedAdmissionUser,
  ): Promise<HostedAdmissionFailureCode | null>;
  observeComputers(
    user: HostedAdmissionUser,
  ): Promise<readonly DeviceRelayDeviceInfo[]>;
}

const DEFAULT_DEPS: HostedRoutingDeps = {
  loadUser: loadHostedAdmissionUser,
  admission: checkHostedRemoteControlAdmission,
  observeComputers: (user) => getHostedRemoteRuntime().observeComputers(user),
};

let deps: HostedRoutingDeps = DEFAULT_DEPS;

/** Replaces the routing dependencies; returns a restore function. Tests only. */
export function setHostedRoutingDepsForTesting(
  next: Partial<HostedRoutingDeps>,
): () => void {
  const previous = deps;
  deps = { ...previous, ...next };
  return () => {
    deps = previous;
  };
}

type RoutingFacts = {
  user: HostedAdmissionUser | null;
  admission: HostedAdmissionFailureCode | null;
};

const factsByCall = new WeakMap<
  ServerAuthorizedToolContext,
  Promise<RoutingFacts>
>();

/** The calls whose host resolved to a route, for their audit row. */
const directCalls = new WeakSet<ServerAuthorizedToolContext>();

/**
 * The route this call's host resolved to, if it resolved to one. A refused or
 * host-less call has none.
 */
export function routeForCall(
  context: ServerAuthorizedToolContext,
): 'direct' | undefined {
  return directCalls.has(context) ? 'direct' : undefined;
}

/** Account facts for one call, read fresh once per tool call context. */
function routingFacts(
  context: ServerAuthorizedToolContext,
): Promise<RoutingFacts> {
  const cached = factsByCall.get(context);
  if (cached) return cached;
  const facts = (async (): Promise<RoutingFacts> => {
    const user = await deps.loadUser(context.user.id);
    if (user === null) {
      return { user: null, admission: 'personal_account_required' };
    }
    return { user, admission: await deps.admission(user) };
  })();
  factsByCall.set(context, facts);
  return facts;
}

const ROUTED_IDENTITY_SELECT = {
  id: true,
  externalId: true,
  stableDeviceIdentity: true,
  hostCode: true,
  relayDeviceId: true,
  hostedPairedAt: true,
  hostedRemovalRequestedAt: true,
  hostedHostPublicKey: true,
  hostedDeviceName: true,
} as const;

type RoutedIdentity = HostedLinkFacts & {
  id: number;
  externalId: string;
  stableDeviceIdentity: string;
  hostCode: string | null;
  hostedDeviceName: string | null;
};

function osForPlatform(
  platform: DeviceRelayDeviceInfo['platform'] | undefined,
): ResolvedRemote['os'] {
  switch (platform) {
    case 'darwin':
      return 'mac';
    case 'win32':
      return 'windows';
    case 'linux':
      return 'linux';
    default:
      return 'unknown';
  }
}

async function observe(
  user: HostedAdmissionUser | null,
): Promise<readonly DeviceRelayDeviceInfo[]> {
  if (user === null) return [];
  try {
    return await deps.observeComputers(user);
  } catch {
    // Presence that cannot be read is no evidence the computer is online.
    return [];
  }
}

async function directRemote(
  context: ServerAuthorizedToolContext,
  identity: RoutedIdentity,
  relayDeviceId: string,
  peers: readonly DeviceRelayDeviceInfo[],
): Promise<ResolvedRemote> {
  const coded = await ensureIdentityHostCode(context.db ?? prisma, identity);
  const peer = peers.find((candidate) => candidate.deviceId === relayDeviceId);
  if (peer && peer.name !== identity.hostedDeviceName) {
    void rememberHostedDeviceName(context.user.id, relayDeviceId, peer.name)
      // A stale offline name is cosmetic.
      .catch(() => undefined);
  }
  const name = peer?.name ?? identity.hostedDeviceName ?? '';
  return {
    identityId: identity.id,
    hostCode: coded.hostCode,
    os: osForPlatform(peer?.platform),
    remoteId: identity.externalId,
    sessionId: 0,
    name: safeBoundedText(name, 120) || 'Desktop',
    hostname: null,
    appVersion: peer ? safeBoundedText(peer.appVersion, 64) || null : null,
    connection: peer ? 'active' : 'inactive',
    lastSeenAt: peer ? context.now : null,
    capabilities: DIRECT_REMOTE_CAPABILITIES,
    direct: {
      relayDeviceId,
      stableDeviceIdentity: identity.stableDeviceIdentity,
      online: peer !== undefined,
    },
  };
}

function notFound(): RemoteResolution {
  return {
    ok: false,
    error: toolError('not_found', 'The requested item could not be found.'),
  };
}

/**
 * Resolves an owned, selected host code to its route for this call. Ownership
 * and selection are checked on every call, before any route.
 */
export async function resolveRoutedRemoteByHostCode(
  context: ServerAuthorizedToolContext,
  hostCode: string,
): Promise<RemoteResolution> {
  if (!isHostCode(hostCode)) return notFound();
  const identity = await (context.db ?? prisma).agentRemoteIdentity.findFirst({
    where: { hostCode, userId: context.user.id },
    select: ROUTED_IDENTITY_SELECT,
  });
  if (identity === null || !selectedByPolicy(context, identity.externalId)) {
    return notFound();
  }
  const facts = await routingFacts(context);
  const decision = decideRemoteRoute({
    link: identity,
    admission: facts.admission,
    origin: context.origin,
  });
  if (decision.kind === 'refused') return { ok: false, error: decision.error };
  directCalls.add(context);
  return {
    ok: true,
    remote: await directRemote(
      context,
      identity,
      decision.relayDeviceId,
      await observe(facts.user),
    ),
  };
}

/**
 * The caller's selected remotes: computers paired for agents from persisted
 * linkage (pending removals excluded), online only from fresh relay presence.
 * A refused account still sees its paired computers; their tools explain.
 */
export async function listRoutedRemotes(
  context: ServerAuthorizedToolContext,
): Promise<readonly ResolvedRemote[]> {
  const facts = await routingFacts(context);
  const linked = await (context.db ?? prisma).agentRemoteIdentity.findMany({
    where: {
      userId: context.user.id,
      relayDeviceId: { not: null },
      hostedPairedAt: { not: null },
      hostedRemovalRequestedAt: null,
      hostedHostPublicKey: { not: null },
    },
    select: ROUTED_IDENTITY_SELECT,
    orderBy: { id: 'asc' },
    take: REMOTE_LIST_LIMIT,
  });
  const direct: Array<{ identity: RoutedIdentity; relayDeviceId: string }> = [];
  for (const identity of linked) {
    if (!selectedByPolicy(context, identity.externalId)) continue;
    const relayDeviceId = activeHostedRelayDevice(identity);
    if (relayDeviceId !== null) direct.push({ identity, relayDeviceId });
  }
  const peers =
    direct.length > 0 && facts.admission === null
      ? await observe(facts.user)
      : [];
  const directRemotes: ResolvedRemote[] = [];
  for (const { identity, relayDeviceId } of direct) {
    directRemotes.push(
      await directRemote(context, identity, relayDeviceId, peers),
    );
  }
  return directRemotes;
}
