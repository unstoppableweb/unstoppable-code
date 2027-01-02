import type { McpAccountReauthReport } from '@canopy/protocol/canopy-core';
import {
  ACCOUNT_MCP_SIGN_IN_MESSAGE,
  type AccountMcpConnection,
} from '@canopy/protocol/mcp-servers';
import type { McpAccountConnectionLookupTarget } from './host';

export type McpAccountProbeSend = (
  url: URL,
  init: {
    readonly method: 'POST' | 'DELETE';
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly signal: AbortSignal;
  },
) => Promise<Response>;

export type McpAccountProbeResolution =
  | {
      readonly kind: 'ready';
      readonly url: string;
      readonly send: McpAccountProbeSend;
      readonly connectionId: string;
      readonly connectionRevision: string;
      readonly credentialGeneration: number;
    }
  | {
      readonly kind: 'refused';
      readonly message: string;
      readonly signInRequired?: true;
    };

export interface McpAccountProbeCustody {
  readonly accountId: string;
  readonly credentialGeneration: number;
}

export type McpAccountProbeAuthStatus =
  | 'connected'
  | 'error'
  | 'not_connected'
  | 'unknown';

export interface McpAccountStatusRead {
  readonly connections: readonly AccountMcpConnection[];
  authStatus(
    target: McpAccountConnectionLookupTarget & {
      readonly serverId: string;
      readonly configId: string;
    },
  ): Promise<McpAccountProbeAuthStatus>;
  isCurrent(): Promise<boolean>;
}

export interface McpAccountProbePort {
  resolve(
    target: McpAccountConnectionLookupTarget,
    options: {
      readonly expectedAccountId?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<McpAccountProbeResolution>;
  readStatus(options: {
    readonly expectedAccountId: string;
    readonly fresh?: boolean;
    readonly reauth?: McpAccountReauthReport;
    readonly signal?: AbortSignal;
  }): Promise<McpAccountStatusRead | 'account_changed'>;
  custody(): Promise<McpAccountProbeCustody | undefined>;
}

export class McpAccountProbeRefusedError extends Error {
  constructor(
    message: string,
    readonly signInRequired = false,
  ) {
    super(message);
    this.name = 'McpAccountProbeRefusedError';
  }
}

export const MCP_ACCOUNT_PROBE_SIGN_IN_MESSAGE = ACCOUNT_MCP_SIGN_IN_MESSAGE;

export const MCP_ACCOUNT_PROBE_UNAVAILABLE_MESSAGE =
  'Account MCP connections are unavailable.';

export const MCP_ACCOUNT_PROBE_CONFIG_REQUIRED_MESSAGE =
  'Account MCP connection requires a config.';

export const MCP_ACCOUNT_PROBE_REROUTED_MESSAGE =
  "The app's background service is unavailable. Try again in a moment.";
