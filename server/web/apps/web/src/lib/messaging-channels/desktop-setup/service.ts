// ---------------------------------------------------------------------------
// Messaging desktop setup, web side (CAN-7606, generalized for every
// channel).
//
// Desktop main gets the computer it runs on ready for a messaging channel
// with two calls authenticated by its own `csk_` key. Neither has a
// browser-session or CSRF path: the key is the only credential.
//
// - prepare: the channel is offered to the account, this computer's relay
//   device belongs to the account, and hosted admission would admit it,
//   without taking the pairing slot. Returns the account's hosted root relay
//   device id. A refusal leaves every setting on the computer unchanged.
// - setup: pairs this computer for agents when it isn't paired (or when the
//   desktop asks to repair), through the same admission, slot and pairer as
//   `/api/v1/mcp/remotes/pair`, bounded at 60 seconds. Returns the
//   computer's agent remote id.
//
// Every channel runs these same checks and the same pairing; a channel only
// supplies its offered rule (`channel-gates.ts`). Slack's desktop-connect
// routes are this core plus Slack's connect intent.
//
// The ownership check reads the install binding written at relay-token mint
// (`rememberRelayInstall`). It is scoped to the account, so it proves the
// account owns the relay device, not that this request comes from that
// install; the desktop's prompt-free approval binds the rest.
// ---------------------------------------------------------------------------

import 'server-only';
import type { MessagingChannelId } from '@canopy/protocol/messaging-channels';
import {
  MESSAGING_DESKTOP_SETUP_PAIRING_TIMEOUT_MS,
  type MessagingDesktopSetupPrepareRequest,
  type MessagingDesktopSetupPrepareResponse,
  type MessagingDesktopSetupRefusal,
  type MessagingDesktopSetupRequest,
  type MessagingDesktopSetupResponse,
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

/** HTTP status for each refusal the two routes answer. */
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

/** The computer's hosted-paired identity: its row and its agent remote id. */
export interface PairedDesktopIdentity {
  readonly id: number;
  readonly remoteId: string;
}

export interface DesktopSetupDeps {
  readonly authenticate: (
    request: Request,
  ) => ReturnType<typeof getCurrentCanopyApiUser>;
  /** Whether the channel is offered to this account. */
  readonly channelOffered: (
    channel: MessagingChannelId,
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
  /** The account's hosted-paired identity for the relay device, if any. */
  readonly findPairedIdentity: (
    userId: number,
    relayDeviceId: string,
  ) => Promise<PairedDesktopIdentity | null>;
  /** The identity behind a remote id the pairing just linked. */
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

/** This computer, as both calls name it. */
export interface DesktopSetupTarget {
  readonly channel: MessagingChannelId;
  readonly deviceId: string;
  readonly installId: string;
}

type AuthorizedDesktop = { readonly user: HostedAdmissionUser };

/**
 * The key, the account kind, the channel's gate, a fresh account read and
 * the relay device's ownership, in that order. A gate refusal reads nothing
 * more.
 */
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

/** Prepare: ownership and admission; nothing is taken or changed. */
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
  // A cancelled pairing means the desktop dropped the request; nobody reads
  // the answer, and `failed` is the closest code the contract has.
  return result.reason === 'cancelled' ? 'failed' : result.reason;
}

/**
 * Pairs the computer for agents when it isn't paired, or when `repair` is
 * set; the wait is bounded and ends when the desktop drops the request, each
 * of which cancels the pairing and frees the slot. An already-paired
 * computer is admitted again, so a lapsed entitlement still refuses.
 */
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
    // The desktop approves this pairing without a prompt; the code is never
    // shown, so it isn't sent back.
    onCode: () => undefined,
    timeoutMs: deps.pairingTimeoutMs,
  });
  if (!result.ok) return refuse(pairingRefusal(result));
  const identity = await deps.identityForRemote(user.id, result.link.remoteId);
  return identity === null
    ? refuse('link_failed')
    : { ok: true, value: identity };
}

/** This computer, set up for agents, and the account it was set up for. */
export interface SetUpDesktop {
  readonly user: HostedAdmissionUser;
  readonly identity: PairedDesktopIdentity;
}

/**
 * Setup: authorizes the desktop for the channel and pairs it when needed.
 * Channel routes that hand off to their own step (Slack's connect intent)
 * call this and continue with the identity.
 */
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

/** `POST /api/v1/messaging/desktop-setup`. */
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
