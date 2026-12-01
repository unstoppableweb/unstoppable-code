import type { ExternalAgentDesktopList } from '@canopy/protocol/external-agents';
import type { RemoteConnection } from '@canopy/protocol/portable-tasks';
import type { ToolError } from '../tool-errors';
import type { ServerAuthorizedToolContext } from '../types';
import type { DirectCallSession } from './direct/call-session';

/**
 * Shared contracts for the hosted MCP remote tools (phase 15). The remote
 * registry and hosted routing implement the service types below; the remote
 * read tools code against them.
 */

/**
 * A remote reached over the direct device relay (CAN-5985): its identity is
 * linked to a hosted pairing, so tools call the computer over a pooled,
 * delegated session. Hosted MCP reaches computers this way only (CAN-5986).
 */
export type DirectRemoteRoute = {
  /** The computer's relay device ID; internal only. */
  readonly relayDeviceId: string;
  /** The computer's install identity, read when it paired; internal only. */
  readonly stableDeviceIdentity: string;
  /** Whether fresh relay presence saw the computer when it was resolved. */
  readonly online: boolean;
  /**
   * The tool call's session, opened on first use and released when the call
   * ends. Set by the host tool wrapper; absent outside a tool call.
   */
  readonly session?: DirectCallSession;
};

/** One paired desktop the caller may use, resolved for a single call. */
export type ResolvedRemote = {
  /** `AgentRemoteIdentity.id`; internal only. */
  readonly identityId: number;
  readonly hostCode: string;
  readonly os: 'linux' | 'mac' | 'windows' | 'unknown';
  /** `AgentRemoteIdentity.externalId`, the `remoteId` agents see. */
  readonly remoteId: string;
  /**
   * Always `0`: a direct remote has no server-held session. Kept because the
   * agent read inputs still carry it; internal only.
   */
  readonly sessionId: number;
  /** How the call reaches the computer. */
  readonly direct: DirectRemoteRoute;
  readonly name: string;
  readonly hostname: string | null;
  readonly appVersion: string | null;
  readonly connection: RemoteConnection;
  readonly lastSeenAt: Date | null;
  /** Source capabilities, already filtered to the known allowlist. */
  readonly capabilities: readonly string[];
};

export type RemoteResolution =
  | { readonly ok: true; readonly remote: ResolvedRemote }
  | { readonly ok: false; readonly error: ToolError };

export type RemoteEntityKind =
  | 'PROJECT'
  | 'TASK'
  | 'TURN'
  | 'MESSAGE'
  | 'QUESTION'
  | 'WORKTREE'
  | 'WORK_ENTRY'
  | 'FILE'
  | 'PLAN'
  | 'PIPELINE'
  | 'PIPELINE_RUN'
  | 'RECEIPT'
  | 'PLUGIN'
  | 'SKILL'
  | 'COLLECTION'
  | 'MCP_SERVER';

/** Lazily maps host-local IDs under one parent namespace to stable external UUIDs (local ID → UUID). */
export type MintRemoteEntityIds = (
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  input: {
    readonly entityKind: RemoteEntityKind;
    readonly parentNamespace: string;
    readonly localIds: readonly string[];
  },
) => Promise<ReadonlyMap<string, string>>;

/** Reverses one external UUID minted for this remote; null when it is unknown or belongs elsewhere. */
export type ResolveRemoteEntity = (
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  input: { readonly entityKind: RemoteEntityKind; readonly externalId: string },
) => Promise<{
  readonly parentNamespace: string;
  readonly localId: string;
} | null>;

/** Every computer a signed-in person connected for agents, for the External agents desktop selector. */
export type ListExternalAgentDesktops = (
  userId: number,
) => Promise<ExternalAgentDesktopList>;
