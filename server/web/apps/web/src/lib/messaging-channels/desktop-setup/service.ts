import 'server-only';
import {
  MESSAGING_DESKTOP_SETUP_PAIRING_TIMEOUT_MS,
  type MessagingDesktopSetupPrepareResponse,
  type MessagingDesktopSetupRefusal,
  type MessagingDesktopSetupRequest,
  type MessagingDesktopSetupResponse,
  type MessagingDesktopSetupTarget,
} from '@canopy/protocol/messaging-channels/desktop-setup';
import {
  getCurrentCanopyApiUser,
  isGuestPrincipal,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import {
  checkHostedRemoteControlAdmission,
  type HostedAdmissionUser,
} from '@/lib/device-relay/hosted-token';
import { resolveRelayDeviceIds } from '@/lib/device-relay/install-binding';
import { loggerFor } from '@/lib/logger';
import { loadHostedAdmissionUser } from '@/lib/mcp-server/remotes/direct/admission-user';
import { getOrCreateHostedControllerIdentity } from '@/lib/mcp-server/remotes/direct/hosted-device';
import {
  admitHostedPairingCore,
  type HostedPairingResult,
} from '@/lib/mcp-server/remotes/direct/hosted-pairing';
import { getHostedRemoteRuntime } from '@/lib/mcp-server/remotes/direct/runtime';
import { prisma } from '@/lib/prisma';
import { desktopSetupChannelOffered } from './channel-gates';

const log = loggerFor('messaging-channels/desktop-setup');

export type DesktopSetupOutcome<
  T,
  R extends string = MessagingDesktopSetupRefusal,
> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly refusal: R };

export const MESSAGING_DESKTOP_SETUP_REFUSAL_STATUS: Readonly<
  Record<MessagingDesktopSetupRefusal, number>
> = {
  unauthorized: 401,
  forbidden: 403,
  not_enabled: 404,
  invalid_request: 400,
  device_not_found: 404,
  rate_limited: 429,
  entitlement_denied: 403,
  personal_account_required: 403,
  feature_disabled: 404,
  hosted_pairing_busy: 409,
  hosted_capacity: 429,
  entitlement_unavailable: 503,
  device_relay_not_configured: 503,
  denied: 409,
  offline: 409,
  host_unsupported: 409,
  timeout: 504,
  failed: 502,
  link_failed: 503,
  unavailable: 503,
};

export interface PairedDesktopIdentity {
  readonly id: number;
  readonly remoteId: string;
}

export interface DesktopSetupDeps {
  readonly authenticate: (
    request: Request,
  ) => ReturnType<typeof getCurrentCanopyApiUser>;
  readonly channelOffered: (
    channel: MessagingDesktopSetupTarget,
    user: CurrentCanopyApiUser,
  ) => Promise<boolean>;
  readonly loadAdmissionUser: typeof loadHostedAdmissionUser;
  readonly resolveRelayDeviceIds: typeof resolveRelayDeviceIds;
  readonly admission: typeof checkHostedRemoteControlAdmission;
  readonly getRoot: typeof getOrCreateHostedControllerIdentity;
  readonly admitPairing: (
    user: HostedAdmissionUser,
    targetDeviceId: string,
  ) => ReturnType<typeof admitHostedPairingCore>;
  readonly findPairedIdentity: (
    userId: number,
    relayDeviceId: string,
  ) => Promise<PairedDesktopIdentity | null>;
  readonly identityForRemote: (
    userId: number,
    remoteId: string,
  ) => Promise<PairedDesktopIdentity | null>;
  readonly pairingTimeoutMs: number;
}

export const PRISMA_DESKTOP_SETUP_DEPS: DesktopSetupDeps = {
  authenticate: (request) => getCurrentCanopyApiUser(request),
  channelOffered: desktopSetupChannelOffered,
  loadAdmissionUser: loadHostedAdmissionUser,
  resolveRelayDeviceIds,
  admission: checkHostedRemoteControlAdmission,
  getRoot: getOrCreateHostedControllerIdentity,
  admitPairing: (user, targetDeviceId) =>
    admitHostedPairingCore(user, targetDeviceId, {
      pairer: getHostedRemoteRuntime().pairer,
    }),
  findPairedIdentity: async (userId, relayDeviceId) => {
    const row = await prisma.agentRemoteIdentity.findFirst({
      where: {
        userId,
        relayDeviceId,
        hostedPairedAt: { not: null },
        hostedRemovalRequestedAt: null,
        hostedHostPublicKey: { not: null },
      },
      select: { id: true, externalId: true },
    });
    return row === null ? null : { id: row.id, remoteId: row.externalId };
  },
  identityForRemote: async (userId, remoteId) => {
    const row = await prisma.agentRemoteIdentity.findFirst({
      where: { userId, externalId: remoteId },
      select: { id: true, externalId: true },
    });
    return row === null ? null : { id: row.id, remoteId: row.externalId };
  },
  pairingTimeoutMs: MESSAGING_DESKTOP_SETUP_PAIRING_TIMEOUT_MS,
};

function refuse<T>(
  refusal: MessagingDesktopSetupRefusal,
): DesktopSetupOutcome<T> {
  return { ok: false, refusal };
}

function isRefusableAccount(user: CurrentCanopyApiUser): boolean {
  return (
    isGuestPrincipal(user) || user.isServiceAccount || user.status !== 'ACTIVE'
  );
}

export interface DesktopSetupTarget {
  readonly channel: MessagingDesktopSetupTarget;
  readonly deviceId: string;
  readonly installId: string;
}

type AuthorizedDesktop = { readonly user: HostedAdmissionUser };

async function authorizeDesktop(
  request: Request,
  target: DesktopSetupTarget,
  deps: DesktopSetupDeps,
): Promise<DesktopSetupOutcome<AuthorizedDesktop>> {
  const auth = await deps.authenticate(request);
  if (!auth.ok)
    return refuse(
      auth.status === 401
        ? 'unauthorized'
        : auth.status === 429
          ? 'rate_limited'
          : 'forbidden',
    );
  if (isRefusableAccount(auth.user)) return refuse('forbidden');
  if (!(await deps.channelOffered(target.channel, auth.user)))
    return refuse('not_enabled');
  const loaded = await deps.loadAdmissionUser(auth.user.id);
  if (!loaded || loaded.isAnonymous || loaded.isServiceAccount)
    return refuse('forbidden');
  const user: HostedAdmissionUser = {
    ...loaded,
    apiKeySource: auth.user.apiKeySource,
  };
  const devices = await deps.resolveRelayDeviceIds(user.id, [target.installId]);
  if (devices.get(target.installId.toLowerCase()) !== target.deviceId)
    return refuse('device_not_found');
  return { ok: true, value: { user } };
}

export async function prepareDesktopSetup(
  request: Request,
  target: DesktopSetupTarget,
  deps: DesktopSetupDeps = PRISMA_DESKTOP_SETUP_DEPS,
): Promise<DesktopSetupOutcome<MessagingDesktopSetupPrepareResponse>> {
  try {
    const authorized = await authorizeDesktop(request, target, deps);
    if (!authorized.ok) return authorized;
    const { user } = authorized.value;
    const admission = await deps.admission(user);
    if (admission) return refuse(admission);
    const root = await deps.getRoot(user.id);
    return { ok: true, value: { controllerDeviceId: root.deviceId } };
  } catch (error) {
    log.warn('messaging.desktop_setup.prepare_failed', {
      channel: target.channel,
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return refuse('unavailable');
  }
}

function pairingRefusal(
  result: Extract<HostedPairingResult, { ok: false }>,
): MessagingDesktopSetupRefusal {
  return result.reason === 'cancelled' ? 'failed' : result.reason;
}

async function pairIfNeeded(
  user: HostedAdmissionUser,
  request: MessagingDesktopSetupRequest,
  signal: AbortSignal,
  deps: DesktopSetupDeps,
): Promise<DesktopSetupOutcome<PairedDesktopIdentity>> {
  const paired = await deps.findPairedIdentity(user.id, request.deviceId);
  if (paired !== null && !request.repair) {
    const admission = await deps.admission(user);
    return admission ? refuse(admission) : { ok: true, value: paired };
  }
  const admitted = await deps.admitPairing(user, request.deviceId);
  if (!admitted.ok) return refuse(admitted.code);
  const result = await admitted.pairing.run({
    signal,
    onCode: () => undefined,
    timeoutMs: deps.pairingTimeoutMs,
  });
  if (!result.ok) return refuse(pairingRefusal(result));
  const identity = await deps.identityForRemote(user.id, result.link.remoteId);
  return identity === null
    ? refuse('link_failed')
    : { ok: true, value: identity };
}

export interface SetUpDesktop {
  readonly user: HostedAdmissionUser;
  readonly identity: PairedDesktopIdentity;
}

export async function setUpDesktopForChannel(
  request: Request,
  body: MessagingDesktopSetupRequest,
  deps: DesktopSetupDeps = PRISMA_DESKTOP_SETUP_DEPS,
): Promise<DesktopSetupOutcome<SetUpDesktop>> {
  const authorized = await authorizeDesktop(request, body, deps);
  if (!authorized.ok) return authorized;
  const { user } = authorized.value;
  const identity = await pairIfNeeded(user, body, request.signal, deps);
  if (!identity.ok) return identity;
  return { ok: true, value: { user, identity: identity.value } };
}

export async function runDesktopSetup(
  request: Request,
  body: MessagingDesktopSetupRequest,
  deps: DesktopSetupDeps = PRISMA_DESKTOP_SETUP_DEPS,
): Promise<DesktopSetupOutcome<MessagingDesktopSetupResponse>> {
  try {
    const setUp = await setUpDesktopForChannel(request, body, deps);
    if (!setUp.ok) return setUp;
    return { ok: true, value: { remoteId: setUp.value.identity.remoteId } };
  } catch (error) {
    log.warn('messaging.desktop_setup.failed', {
      channel: body.channel,
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return refuse('unavailable');
  }
}
