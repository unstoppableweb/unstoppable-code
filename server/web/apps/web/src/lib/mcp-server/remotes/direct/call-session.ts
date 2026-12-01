import 'server-only';
import { HostUnsupportedError } from '@canopy/remote-session';
import type { HostedAdmissionUser } from '@/lib/device-relay/hosted-token';
import { externalAgentsUrl } from '@/lib/external-agents/links';
import { toolError, type ToolError } from '../../tool-errors';
import { loadHostedAdmissionUser } from './admission-user';
import {
  createHostedToolSession,
  type HostedToolSession,
} from './hosted-tool-client';
import { getHostedRemoteRuntime } from './runtime';
import type { HostedPoolRefusalCode, HostedSessionPool } from './session-pool';

export type DirectSessionOpenResult =
  | { readonly ok: true; readonly session: HostedToolSession }
  | { readonly ok: false; readonly error: ToolError };

/** The session one tool call uses, opened on first use. */
export interface DirectCallSession {
  open(): Promise<DirectSessionOpenResult>;
}

/** A call session its owner releases when the tool call ends. */
export interface DirectCallSessionHandle extends DirectCallSession {
  release(): void;
}

export interface DirectCallSessionDeps {
  loadUser(userId: number): Promise<HostedAdmissionUser | null>;
  pool(): Pick<HostedSessionPool, 'checkout'>;
}

const DEFAULT_DEPS: DirectCallSessionDeps = {
  loadUser: loadHostedAdmissionUser,
  pool: () => getHostedRemoteRuntime().pool,
};

/**
 * Typed tool errors for a refused checkout. Messages name what the person can
 * do; internal codes appear only as a bounded `reason` detail.
 */
export function hostedRefusalError(
  code: HostedPoolRefusalCode,
  origin: string,
): ToolError {
  switch (code) {
    case 'hosted_capacity':
      return toolError(
        'resource_exhausted',
        'Agents are already using every computer connection this account allows. Try again shortly.',
        { details: { reason: 'hosted_capacity' }, retryAfterSeconds: 15 },
      );
    case 'remote_not_paired':
      return hostedPairingRequiredError(origin);
    case 'entitlement_denied':
      return toolError(
        'failed_precondition',
        "Remote control isn't available for this account.",
        {
          details: { reason: 'entitlement_required' },
        },
      );
    case 'entitlement_unavailable':
      return toolError(
        'unavailable',
        "Your plan couldn't be checked. Try again.",
        { details: { reason: 'entitlement_unavailable' } },
      );
    case 'personal_account_required':
      return toolError(
        'failed_precondition',
        'Remote control for agents needs a personal account.',
        { details: { reason: 'personal_account_required' } },
      );
    case 'device_relay_not_configured':
      return toolError(
        'unavailable',
        "Remote control isn't available right now. Try again later.",
        { details: { reason: 'relay_unavailable' } },
      );
  }
}

/**
 * A computer that is not connected for agents; hosted MCP reaches computers
 * directly only (CAN-5986). The link is a top-level field, never a detail, so `details` stays the
 * bounded reason alone.
 */
export function hostedPairingRequiredError(origin: string): ToolError {
  const connectUrl = externalAgentsUrl(origin);
  return {
    ...toolError(
      'failed_precondition',
      `This computer isn’t connected for agents. Connect it in External agents, under Computers: open ${connectUrl}, then try again.`,
      { details: { reason: 'pairing_required' } },
    ),
    connectUrl,
  };
}

/**
 * A tool path with no direct implementation yet. Never served through Portal
 * instead: the computer is paired for agents, so Portal is not its route.
 */
export function directUnsupportedError(action: string): ToolError {
  return toolError(
    'capability_missing',
    `${action} isn't available yet for computers connected directly for agents.`,
  );
}

export function hostedOfflineError(): ToolError {
  return toolError('host_offline', 'This computer is offline.');
}

/**
 * A session that could not open. Never a reason to try Portal: the computer
 * refused, or the delegated handshake failed.
 */
function connectError(error: unknown): ToolError {
  if (error instanceof HostUnsupportedError) {
    return toolError(
      'host_unsupported',
      'This computer needs an app update before agents can use it.',
    );
  }
  return toolError(
    'host_unreachable',
    "The computer didn't accept the connection. Try again.",
  );
}

/**
 * The direct session of one tool call. The first `open` checks out a pooled
 * session, which rechecks admission and pairing; later opens share it. Every
 * checkout is released exactly once, by `release`, even when the call opened
 * it after the call ended.
 */
export function createDirectCallSession(
  input: {
    readonly userId: number;
    readonly relayDeviceId: string;
    readonly online: boolean;
    /** The deployment origin, for the pairing link in a refusal. */
    readonly origin: string;
  },
  deps: DirectCallSessionDeps = DEFAULT_DEPS,
): DirectCallSessionHandle {
  let opening: Promise<DirectSessionOpenResult> | null = null;
  let releaseCheckout: (() => void) | null = null;
  let released = false;

  const open = async (): Promise<DirectSessionOpenResult> => {
    if (!input.online) return { ok: false, error: hostedOfflineError() };
    const user = await deps.loadUser(input.userId);
    if (user === null) {
      return {
        ok: false,
        error: hostedRefusalError('personal_account_required', input.origin),
      };
    }
    let checkout;
    try {
      checkout = await deps.pool().checkout(user, input.relayDeviceId);
    } catch (error) {
      return { ok: false, error: connectError(error) };
    }
    if (!checkout.ok) {
      return {
        ok: false,
        error: hostedRefusalError(checkout.code, input.origin),
      };
    }
    if (released) {
      checkout.release();
      return {
        ok: false,
        error: toolError('cancelled', 'The tool call ended.'),
      };
    }
    releaseCheckout = checkout.release;
    return {
      ok: true,
      session: createHostedToolSession(checkout.transport, checkout.onClosed),
    };
  };

  return {
    open: () => (opening ??= open()),
    release: () => {
      if (released) return;
      released = true;
      releaseCheckout?.();
      releaseCheckout = null;
    },
  };
}
