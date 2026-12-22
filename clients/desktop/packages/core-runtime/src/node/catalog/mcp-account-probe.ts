import { ACCOUNT_MCP_SIGN_IN_MESSAGE } from '@canopy/protocol/mcp-servers';
import type { McpAccountConnectionLookupTarget } from './host';

/**
 * One HTTP request of an account-handler probe, sent by the host's
 * credentialed transport instead of the probe's own pinned client
 * (CAN-10372). The transport owns the credential: the probe never sees it.
 */
export type McpAccountProbeSend = (
  url: URL,
  init: {
    readonly method: 'POST' | 'DELETE';
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly signal: AbortSignal;
  },
) => Promise<Response>;

/**
 * Where an account-handler server is probed: the Cloud MCP proxy route of
 * its account connection and the transport that reaches it, or why it
 * can't be, in the copy Electron main showed for the same case.
 */
export type McpAccountProbeResolution =
  | {
      readonly kind: 'ready';
      readonly url: string;
      readonly send: McpAccountProbeSend;
      /** The account connection the route belongs to. */
      readonly connectionId: string;
      /** That connection's `computeMcpAccountConnectionRevision`. */
      readonly connectionRevision: string;
      /** The custody credential generation `send` is bound to. */
      readonly credentialGeneration: number;
    }
  | {
      readonly kind: 'refused';
      readonly message: string;
      /** D1: no usable custody, another account's, or an unbound caller. */
      readonly signInRequired?: true;
    };

/** The usable Cloud credential the host holds: its account and generation. */
export interface McpAccountProbeCustody {
  readonly accountId: string;
  readonly credentialGeneration: number;
}

/** An account connection's sign-in state, as main's status list shows it. */
export type McpAccountProbeAuthStatus = 'connected' | 'error' | 'not_connected';

/**
 * The host's account MCP proxy access for probes and status (CAN-10372).
 * Absent, account-handler servers are refused and listed `not_connected`.
 */
export interface McpAccountProbePort {
  resolve(
    target: McpAccountConnectionLookupTarget,
    options: {
      /** The account the caller is signed in as; absent or another refuses. */
      readonly expectedAccountId?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<McpAccountProbeResolution>;
  /**
   * Never throws: a failed read, or custody of another account than
   * `expectedAccountId`, is `not_connected`.
   */
  status(
    target: McpAccountConnectionLookupTarget,
    options: {
      /** The account the caller is signed in as (D1). */
      readonly expectedAccountId: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<McpAccountProbeAuthStatus>;
  /**
   * The usable Cloud credential the host holds now, or undefined. Local
   * only and never throws: it gates who sees health the account proxy
   * produced, and whether a probe's result is still current (CAN-10372).
   */
  custody(): Promise<McpAccountProbeCustody | undefined>;
}

/** An account-handler probe refused before anything was sent upstream. */
export class McpAccountProbeRefusedError extends Error {
  constructor(
    message: string,
    /** D1's refusal, which the caller recovers from by signing in. */
    readonly signInRequired = false,
  ) {
    super(message);
    this.name = 'McpAccountProbeRefusedError';
  }
}

/** Main's copy for D1's refusal (no usable custody or another account's). */
export const MCP_ACCOUNT_PROBE_SIGN_IN_MESSAGE = ACCOUNT_MCP_SIGN_IN_MESSAGE;

/** Main's copy when no account proxy is composed (a local-only build). */
export const MCP_ACCOUNT_PROBE_UNAVAILABLE_MESSAGE =
  'Account MCP connections are unavailable.';

/** Main's copy for an account server with no configuration. */
export const MCP_ACCOUNT_PROBE_CONFIG_REQUIRED_MESSAGE =
  'Account MCP connection requires a config.';

/**
 * An account probe whose server this host resolves to another handler than
 * the caller did (CAN-10372): main's own copy for the mirror case, since a
 * retry routes the probe afresh.
 */
export const MCP_ACCOUNT_PROBE_REROUTED_MESSAGE =
  "The app's background service is unavailable. Try again in a moment.";
