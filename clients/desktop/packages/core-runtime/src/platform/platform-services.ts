import type { Readable } from 'node:stream';

export type PlatformOperatingSystem = 'darwin' | 'win32' | 'linux';

export type PlatformSupportTier = 'primary';

export type PlatformEndpointSemantics =
  | 'filesystem-socket'
  | 'first-instance-pipe';

export interface PlatformSocketAlias {
  readonly directory: string;
  readonly link: string;
  readonly runtimeDirectory: string;
}

export interface PlatformUnixSocketAddress {
  readonly kind: 'unix-socket';
  readonly path: string;
  readonly alias?: PlatformSocketAlias;
}

export interface PlatformNamedPipeAddress {
  readonly kind: 'named-pipe';
  readonly path: string;
}

export interface PlatformEndpointAddressRequest {
  readonly dataRoot: string;
  readonly endpointName: string;
}

export interface PlatformEndpointPathIdentity {
  readonly device: bigint;
  readonly inode: bigint;
}

export interface PlatformStartupClaim {
  readonly dataRoot: string;
  readonly claimId: string;
}

export interface PlatformByteStream {
  readonly signal: AbortSignal;
  read(options?: { readonly signal?: AbortSignal }): Promise<Uint8Array | null>;
  write(bytes: Uint8Array): Promise<void>;
  close(): Promise<void>;
  readonly descriptor?: () => number | undefined;
  readonly pipePeer?: () => PlatformPipePeer;
}

export type PlatformPipePeerTrust =
  | 'same-user'
  | 'foreign-user'
  | 'low-integrity'
  | 'sandboxed'
  | 'unidentified';

export interface PlatformPipePeer {
  readonly trust: PlatformPipePeerTrust;
  readonly pid: number | null;
  readonly sessionId: number | null;
  readonly integrity: number | null;
  readonly elevated: boolean | null;
  readonly sameSession: boolean | null;
  readonly belowServer: boolean | null;
}

export interface PlatformEndpointListener<TAddress> {
  readonly address: TAddress;
  connections(): AsyncIterable<PlatformByteStream>;
  close(): Promise<void>;
}

export type PlatformEndpointBindResult<TAddress> =
  | {
      readonly kind: 'bound';
      readonly listener: PlatformEndpointListener<TAddress>;
    }
  | { readonly kind: 'in-use' };

export type PlatformSocketBindResult =
  | {
      readonly kind: 'bound';
      readonly listener: PlatformEndpointListener<PlatformUnixSocketAddress>;
      readonly identity: PlatformEndpointPathIdentity;
    }
  | { readonly kind: 'in-use' };

export type PlatformSocketProbeResult =
  | { readonly state: 'live' }
  | { readonly state: 'absent' }
  | {
      readonly state: 'refused';
      readonly identity: PlatformEndpointPathIdentity;
    }
  | { readonly state: 'ambiguous'; readonly reason: string };

export type PlatformPipeProbeResult =
  | { readonly state: 'live' }
  | { readonly state: 'absent' }
  | { readonly state: 'ambiguous'; readonly reason: string };

export type PlatformEndpointIdentityCheck = 'match' | 'changed' | 'absent';

export interface PlatformUnlinkStaleRequest {
  readonly address: PlatformUnixSocketAddress;
  readonly expected: PlatformEndpointPathIdentity;
  readonly claim: PlatformStartupClaim;
}

export type PlatformUnlinkStaleResult = 'unlinked' | 'changed' | 'absent';

export interface PlatformSocketEndpointServices {
  readonly semantics: 'filesystem-socket';
  address(request: PlatformEndpointAddressRequest): PlatformUnixSocketAddress;
  bind(address: PlatformUnixSocketAddress): Promise<PlatformSocketBindResult>;
  probe(address: PlatformUnixSocketAddress): Promise<PlatformSocketProbeResult>;
  prepare(address: PlatformUnixSocketAddress): Promise<void>;
  verifyIdentity(
    address: PlatformUnixSocketAddress,
    expected: PlatformEndpointPathIdentity,
  ): Promise<PlatformEndpointIdentityCheck>;
  unlinkStale(
    request: PlatformUnlinkStaleRequest,
  ): Promise<PlatformUnlinkStaleResult>;
}

export interface PlatformPipeEndpointServices {
  readonly semantics: 'first-instance-pipe';
  address(request: PlatformEndpointAddressRequest): PlatformNamedPipeAddress;
  bind(
    address: PlatformNamedPipeAddress,
  ): Promise<PlatformEndpointBindResult<PlatformNamedPipeAddress>>;
  probe(address: PlatformNamedPipeAddress): Promise<PlatformPipeProbeResult>;
}

export type PlatformEndpointServices =
  | PlatformSocketEndpointServices
  | PlatformPipeEndpointServices;

export type PlatformPermissionCause =
  | 'foreign_trustee'
  | 'foreign_owner'
  | 'elevated_default_owner'
  | 'null_dacl'
  | 'broad_mode'
  | 'extended_acl'
  | 'reparse_point'
  | 'symlink'
  | 'wrong_kind'
  | 'hard_link'
  | 'path_changed'
  | 'unverifiable';

export interface PlatformPermissionAcceptance {
  readonly cause: 'accepted_foreign_trustee';
  readonly trustees: readonly string[];
}

export type PlatformPermissionResult =
  | {
      readonly state: 'private';
      readonly accepted?: PlatformPermissionAcceptance;
    }
  | {
      readonly state: 'insecure' | 'unverifiable';
      readonly reason: string;
      readonly cause?: PlatformPermissionCause;
    };

export interface PlatformPermissionRequest {
  readonly path: string;
  readonly kind: 'file' | 'directory';
  readonly mode: 'owner-only' | 'owner-executable';
  readonly action: 'verify' | 'restrict';
  readonly foreignTrustees?: 'refuse' | 'accept';
}

export interface PlatformRenameRequest {
  readonly from: string;
  readonly to: string;
  readonly mode: 'replace' | 'no-replace';
}

export type PlatformRenameResult =
  | { readonly kind: 'exists' }
  | {
      readonly kind: 'renamed';
      readonly sourceState:
        | 'removed'
        | 'retained'
        | 'changed-or-absent'
        | 'unknown';
    };

export interface PlatformSecureFileServices {
  readonly permissionModel: 'posix-mode' | 'windows-dacl';
  permissions(
    request: PlatformPermissionRequest,
  ): Promise<PlatformPermissionResult>;
  rename(request: PlatformRenameRequest): Promise<PlatformRenameResult>;
  syncDirectory(path: string): Promise<'flushed' | 'unsupported'>;
}

export interface PlatformAppDirectoryRequest {
  readonly appName: string;
  readonly homeDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

export interface PlatformAppDirectories {
  readonly data: string;
  readonly config: string;
  readonly logs: string;
  readonly runtime: string | null;
}

export interface PlatformPathServices {
  appDataDir(request: PlatformAppDirectoryRequest): PlatformAppDirectories;
  runtimeDirectory(request: { readonly dataRoot: string }): string;
}

export interface PlatformChildProcessRequest {
  readonly lifetime: 'owned' | 'independent';
}

export interface PlatformChildProcessOptions {
  readonly detached: boolean;
  readonly windowsHide: boolean;
}

export interface PlatformChildEnvironmentRequest {
  readonly source: Readonly<Record<string, string | undefined>>;
  readonly pathEntries?: readonly string[];
}

export type PlatformStopMode = 'graceful' | 'force';

export interface PlatformKillTreeRequest {
  readonly pid: number;
  readonly mode: PlatformStopMode;
  readonly signal?: AbortSignal;
}

export type PlatformKillTreeResult =
  | { readonly kind: 'signaled'; readonly mode: PlatformStopMode }
  | { readonly kind: 'absent' };

export interface PlatformProcessInspectionRequest {
  readonly pid: number;
  readonly signal?: AbortSignal;
}

export type PlatformProcessInspection =
  | { readonly state: 'running'; readonly startIdentity: string }
  | { readonly state: 'absent' }
  | { readonly state: 'unverifiable'; readonly reason: string };

export type PlatformProcessIdentity =
  | {
      readonly state: 'running';
      readonly startIdentity: string;
      readonly processGroupId: number;
      readonly executablePath: string;
    }
  | { readonly state: 'absent' }
  | { readonly state: 'unverifiable'; readonly reason: string };

export interface PlatformProcessTerminationRequest {
  readonly pid: number;
  readonly startIdentity: string;
  readonly signal?: AbortSignal;
}

export type PlatformProcessTermination =
  | {
      readonly state: 'terminated' | 'absent' | 'not_same' | 'still_running';
    }
  | { readonly state: 'unverifiable'; readonly reason: string };

export interface PlatformProcessGroupMember {
  readonly pid: number;
  readonly startIdentity: string;
  readonly startedAtMs: number;
  readonly command: string;
  readonly runMarker?: 'match' | 'absent' | 'unreadable';
}

export interface PlatformProcessGroupRequest {
  readonly processGroupId: number;
  readonly runMarker?: { readonly name: string; readonly value: string };
  readonly signal?: AbortSignal;
}

export type PlatformProcessGroup =
  | {
      readonly state: 'listed';
      readonly members: readonly PlatformProcessGroupMember[];
    }
  | { readonly state: 'unverifiable'; readonly reason: string };

export interface PlatformProcessTableRow {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  readonly cpuPercent: number;
  readonly memoryRssBytes: number;
  readonly command: string;
}

export interface PlatformProcessTableRequest {
  readonly signal?: AbortSignal;
}

export type PlatformProcessTable =
  | {
      readonly kind: 'sampled';
      readonly rows: ReadonlyMap<number, PlatformProcessTableRow>;
    }
  | { readonly kind: 'unavailable'; readonly reason: string };

export interface PlatformSupervisionServices {
  bootRelation?(request: {
    readonly startIdentity: string;
    readonly signal?: AbortSignal;
  }): Promise<'before_boot' | 'this_boot' | 'unknown'>;
  childProcessOptions(
    request: PlatformChildProcessRequest,
  ): PlatformChildProcessOptions;
  childEnvironment(
    request: PlatformChildEnvironmentRequest,
  ): Readonly<Record<string, string>>;
  killProcessTree(
    request: PlatformKillTreeRequest,
  ): Promise<PlatformKillTreeResult>;
  inspectProcess(
    request: PlatformProcessInspectionRequest,
  ): Promise<PlatformProcessInspection>;
  identifyProcess?(
    request: PlatformProcessInspectionRequest,
  ): Promise<PlatformProcessIdentity>;
  terminateIdentifiedProcess?(
    request: PlatformProcessTerminationRequest,
  ): Promise<PlatformProcessTermination>;
  listProcessGroup?(
    request: PlatformProcessGroupRequest,
  ): Promise<PlatformProcessGroup>;
  readProcessTable(
    request?: PlatformProcessTableRequest,
  ): Promise<PlatformProcessTable>;
}

export interface PlatformOwnedChild {
  readonly pid: number;
  readonly stderr?: Readable;
  readonly exited: Promise<{
    readonly code: number | null;
    readonly signal: string | null;
  }>;
  commit(signal?: AbortSignal): void;
  terminate(signal?: AbortSignal): Promise<void>;
}

export interface PlatformOwnedChildServices {
  spawn(request: {
    readonly executable: string;
    readonly args: readonly string[];
    readonly environment: Readonly<Record<string, string>>;
    readonly stdin?: string;
    readonly captureStderr?: boolean;
  }): Promise<PlatformOwnedChild>;
}

export interface PlatformExecutionOutput {
  read(options?: { readonly signal?: AbortSignal }): Promise<Uint8Array | null>;
  acknowledge(bytes: number): void;
  discard(): void;
}

export interface PlatformExecutionInput {
  write(bytes: Uint8Array): Promise<void>;
  end(): Promise<void>;
}

export type PlatformExecutionOutcomeKind =
  | 'exited'
  | 'crashed'
  | 'cancelled'
  | 'lost';

export interface PlatformExecutionOutcome {
  readonly kind: PlatformExecutionOutcomeKind;
  readonly code: number | null;
  readonly signal: string | null;
  readonly output: 'complete' | 'discarded';
}

export type PlatformExecutionRootExit = Pick<
  PlatformExecutionOutcome,
  'kind' | 'code' | 'signal'
>;

export interface PlatformExecutionRequest {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly stdin?: 'pipe' | 'ignore';
  readonly stderr?: 'pipe' | 'discard';
  readonly outputWindowBytes?: number;
}

export interface PlatformExecutionProcess {
  readonly pid: number;
  readonly stdin: PlatformExecutionInput | null;
  readonly stdout: PlatformExecutionOutput;
  readonly stderr: PlatformExecutionOutput | null;
  readonly outcome: Promise<PlatformExecutionOutcome>;
  readonly exited?: Promise<PlatformExecutionRootExit>;
  terminate(options?: {
    readonly mode?: PlatformStopMode;
    readonly signal?: AbortSignal;
    readonly keepOutput?: boolean;
  }): Promise<void>;
}

export interface PlatformExecutionProcessServices {
  start(request: PlatformExecutionRequest): Promise<PlatformExecutionProcess>;
  shutdown(options?: { readonly signal?: AbortSignal }): Promise<void>;
}

export type PlatformPowerMechanism =
  | 'power-assertion'
  | 'thread-execution-state'
  | 'logind-inhibitor'
  | 'electron'
  | 'unavailable';

export type PlatformPowerAssertionEnd =
  | { readonly kind: 'released' }
  | { readonly kind: 'lost'; readonly reason: string };

export interface PlatformPowerAssertion {
  readonly id: number;
  isHeld(): boolean;
  readonly held: Promise<boolean>;
  readonly ended: Promise<PlatformPowerAssertionEnd>;
  release(): Promise<void>;
}

export type PlatformPowerAcquireResult =
  | { readonly kind: 'acquired'; readonly assertion: PlatformPowerAssertion }
  | { readonly kind: 'unavailable'; readonly reason: string }
  | {
      readonly kind: 'failed';
      readonly reason: string;
      readonly id?: number;
    };

export interface PlatformPowerServices {
  readonly mechanism: PlatformPowerMechanism;
  preventSystemSleep(request: {
    readonly reason: string;
  }): PlatformPowerAcquireResult;
}

export type PlatformTrashErrorCode = 'unavailable' | 'failed' | 'unconfirmed';

export interface PlatformTrashServices {
  trashItem(path: string): Promise<void>;
}

export interface PlatformServices {
  readonly os: PlatformOperatingSystem;
  readonly tier: PlatformSupportTier;
  readonly endpoints: PlatformEndpointServices;
  readonly secureFiles: PlatformSecureFileServices;
  readonly paths: PlatformPathServices;
  readonly supervision: PlatformSupervisionServices;
  readonly power: PlatformPowerServices;
  readonly trash?: PlatformTrashServices;
}
