import type { ExternalAgentDesktopList } from '@canopy/protocol/external-agents';
import type { RemoteConnection } from '@canopy/protocol/portable-tasks';
import type { ToolError } from '../tool-errors';
import type { ServerAuthorizedToolContext } from '../types';
import type { DirectCallSession } from './direct/call-session';

export type DirectRemoteRoute = {
  readonly relayDeviceId: string;
  readonly stableDeviceIdentity: string;
  readonly online: boolean;
  readonly session?: DirectCallSession;
};

export type ResolvedRemote = {
  readonly identityId: number;
  readonly hostCode: string;
  readonly os: 'linux' | 'mac' | 'windows' | 'unknown';
  readonly remoteId: string;
  readonly sessionId: number;
  readonly direct: DirectRemoteRoute;
  readonly name: string;
  readonly hostname: string | null;
  readonly appVersion: string | null;
  readonly connection: RemoteConnection;
  readonly lastSeenAt: Date | null;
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

export type MintRemoteEntityIds = (
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  input: {
    readonly entityKind: RemoteEntityKind;
    readonly parentNamespace: string;
    readonly localIds: readonly string[];
  },
) => Promise<ReadonlyMap<string, string>>;

export type ResolveRemoteEntity = (
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  input: { readonly entityKind: RemoteEntityKind; readonly externalId: string },
) => Promise<{
  readonly parentNamespace: string;
  readonly localId: string;
} | null>;

export type ListExternalAgentDesktops = (
  userId: number,
) => Promise<ExternalAgentDesktopList>;
