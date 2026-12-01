// ---------------------------------------------------------------------------
// Desktop Connect Slack (CAN-7606, plan 5b, web side).
//
// Desktop main calls two routes with its own `csk_` key. Neither has a
// browser-session or CSRF path: the key is the only credential.
//
// - prepare: proves this computer's relay device belongs to the account and
//   that hosted admission would admit it, without taking the pairing slot,
//   and returns the account's hosted root relay device id. A refusal here
//   leaves every setting on the computer unchanged.
// - desktop-connect: pairs this computer for agents when it isn't paired (or
//   when the desktop asks to repair), through the same admission, slot and
//   pairer as `/api/v1/mcp/remotes/pair`, bounded at 60 seconds; then mints a
//   single-use connect intent for the computer.
//
// The ownership check reads the install binding written at relay-token mint
// (`rememberRelayInstall`). It is scoped to the account, so it proves the
// account owns the relay device, not that this request comes from that
// install; the desktop's prompt-free approval binds the rest.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  SLACK_DESKTOP_CONNECT_PAIRING_TIMEOUT_MS,
  type SlackDesktopConnectPrepareRequest,
  type SlackDesktopConnectPrepareResponse,
  type SlackDesktopConnectRefusal,
  type SlackDesktopConnectRequest,
  type SlackDesktopConnectResponse,
} from '@canopy/protocol/slack-link';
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
import { isSlackMentionsEnabledFor } from '@/lib/feature-flags/slack-mentions';
import { loggerFor } from '@/lib/logger';
import { loadHostedAdmissionUser } from '@/lib/mcp-server/remotes/direct/admission-user';
import { getOrCreateHostedControllerIdentity } from '@/lib/mcp-server/remotes/direct/hosted-device';
import {
  admitHostedPairingCore,
  type HostedPairingResult,
} from '@/lib/mcp-server/remotes/direct/hosted-pairing';
import { getHostedRemoteRuntime } from '@/lib/mcp-server/remotes/direct/runtime';
import { prisma } from '@/lib/prisma';
import { mintSlackConnectIntent } from './intents';

const log = loggerFor('slack/link/desktop-connect');

export type DesktopConnectOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly refusal: SlackDesktopConnectRefusal };

/** HTTP status for each refusal the two routes answer. */
export const SLACK_DESKTOP_CONNECT_REFUSAL_STATUS: Readonly<
  Record<SlackDesktopConnectRefusal, number>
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
  too_many_attempts: 429,
  unavailable: 503,
};

export interface DesktopConnectDeps {
  readonly authenticate: (
    request: Request,
  ) => ReturnType<typeof getCurrentCanopyApiUser>;
  readonly slackEnabled: typeof isSlackMentionsEnabledFor;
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
  ) => Promise<number | null>;
  /** The identity id behind a remote id the pairing just linked. */
  readonly identityIdForRemote: (
    userId: number,
    remoteId: string,
  ) => Promise<number | null>;
  readonly mintIntent: (input: {
    userId: number;
    agentRemoteIdentityId: number;
  }) => ReturnType<typeof mintSlackConnectIntent>;
  readonly pairingTimeoutMs: number;
}

const PRISMA_DEPS: DesktopConnectDeps = {
  authenticate: (request) => getCurrentCanopyApiUser(request),
  slackEnabled: isSlackMentionsEnabledFor,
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
      select: { id: true },
    });
    return row?.id ?? null;
  },
  identityIdForRemote: async (userId, remoteId) => {
    const row = await prisma.agentRemoteIdentity.findFirst({
      where: { userId, externalId: remoteId },
      select: { id: true },
    });
    return row?.id ?? null;
  },
  mintIntent: (input) => mintSlackConnectIntent(prisma, input),
  pairingTimeoutMs: SLACK_DESKTOP_CONNECT_PAIRING_TIMEOUT_MS,
};

function refuse<T>(
  refusal: SlackDesktopConnectRefusal,
): DesktopConnectOutcome<T> {
  return { ok: false, refusal };
}

function isRefusableAccount(user: CurrentCanopyApiUser): boolean {
  return (
    isGuestPrincipal(user) || user.isServiceAccount || user.status !== 'ACTIVE'
  );
}

type AuthorizedDesktop = { readonly user: HostedAdmissionUser };

/**
 * The key, the account kind, the Slack gate, a fresh account read and the
 * relay device's ownership, in that order. A gate refusal reads nothing more.
 */
async function authorizeDesktop(
  request: Request,
  body: { readonly deviceId: string; readonly installId: string },
  deps: DesktopConnectDeps,
): Promise<DesktopConnectOutcome<AuthorizedDesktop>> {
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
  if (!(await deps.slackEnabled(auth.user))) return refuse('not_enabled');
  const loaded = await deps.loadAdmissionUser(auth.user.id);
  if (!loaded || loaded.isAnonymous || loaded.isServiceAccount)
    return refuse('forbidden');
  const user: HostedAdmissionUser = {
    ...loaded,
    apiKeySource: auth.user.apiKeySource,
  };
  const devices = await deps.resolveRelayDeviceIds(user.id, [body.installId]);
  if (devices.get(body.installId.toLowerCase()) !== body.deviceId)
    return refuse('device_not_found');
  return { ok: true, value: { user } };
}

/** `POST /api/v1/slack/link/desktop-connect/prepare`. */
export async function prepareSlackDesktopConnect(
  request: Request,
  body: SlackDesktopConnectPrepareRequest,
  deps: DesktopConnectDeps = PRISMA_DEPS,
): Promise<DesktopConnectOutcome<SlackDesktopConnectPrepareResponse>> {
  try {
    const authorized = await authorizeDesktop(request, body, deps);
    if (!authorized.ok) return authorized;
    const { user } = authorized.value;
    const admission = await deps.admission(user);
    if (admission) return refuse(admission);
    const root = await deps.getRoot(user.id);
    return { ok: true, value: { controllerDeviceId: root.deviceId } };
  } catch (error) {
    log.warn('slack.desktop_connect.prepare_failed', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return refuse('unavailable');
  }
}

function pairingRefusal(
  result: Extract<HostedPairingResult, { ok: false }>,
): SlackDesktopConnectRefusal {
  // A cancelled pairing means the desktop dropped the request; nobody reads
  // the answer, and `failed` is the closest code the contract has.
  return result.reason === 'cancelled' ? 'failed' : result.reason;
}

/**
 * Pairs the computer for agents when it isn't paired, or when `repair` is
 * set; the wait is bounded at 60 seconds and ends when the desktop drops the
 * request, each of which cancels the pairing and frees the slot. Then mints
 * the connect intent.
 */
async function pairIfNeeded(
  user: HostedAdmissionUser,
  body: SlackDesktopConnectRequest,
  signal: AbortSignal,
  deps: DesktopConnectDeps,
): Promise<DesktopConnectOutcome<number>> {
  const paired = await deps.findPairedIdentity(user.id, body.deviceId);
  if (paired !== null && !body.repair) {
    const admission = await deps.admission(user);
    return admission ? refuse(admission) : { ok: true, value: paired };
  }
  const admitted = await deps.admitPairing(user, body.deviceId);
  if (!admitted.ok) return refuse(admitted.code);
  const result = await admitted.pairing.run({
    signal,
    // The desktop approves this pairing without a prompt; the code is never
    // shown, so it isn't sent back.
    onCode: () => undefined,
    timeoutMs: deps.pairingTimeoutMs,
  });
  if (!result.ok) return refuse(pairingRefusal(result));
  const identityId = await deps.identityIdForRemote(
    user.id,
    result.link.remoteId,
  );
  return identityId === null
    ? refuse('link_failed')
    : { ok: true, value: identityId };
}

/** `POST /api/v1/slack/link/desktop-connect`. */
export async function runSlackDesktopConnect(
  request: Request,
  body: SlackDesktopConnectRequest,
  deps: DesktopConnectDeps = PRISMA_DEPS,
): Promise<DesktopConnectOutcome<SlackDesktopConnectResponse>> {
  try {
    const authorized = await authorizeDesktop(request, body, deps);
    if (!authorized.ok) return authorized;
    const { user } = authorized.value;
    const identity = await pairIfNeeded(user, body, request.signal, deps);
    if (!identity.ok) return identity;
    const minted = await deps.mintIntent({
      userId: user.id,
      agentRemoteIdentityId: identity.value,
    });
    if (!minted.ok) return refuse(minted.reason);
    return { ok: true, value: { intent: minted.intent } };
  } catch (error) {
    log.warn('slack.desktop_connect.failed', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return refuse('unavailable');
  }
}
