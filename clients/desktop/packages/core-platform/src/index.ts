export * from './platform-services';
export * from './endpoints';
export { createChildServices } from './supervision/child';
export { windowsExecutable } from './supervision/shared';
export {
  deriveLocalAuthorityIdentity,
  observeLocalAuthorityRelocation,
  hostLocalAuthorityObservation,
  LocalAuthorityIdentityError,
  type LocalAuthorityIdentity,
  type LocalAuthorityObservation,
} from './local-authority';
export {
  createOwnedChildServices,
  loadConfinedAtomicWrite,
  loadFolderEntryCommit,
  loadFolderEntryUnlink,
  loadSocketPeer,
  loadTranscriptFs,
  OWNED_CHILD_FILE,
  OwnedChildError,
  type ConfinedAtomicWrite,
  type FolderCommitEntry,
  type FolderEntryCommit,
  type FolderEntryUnlink,
  type OwnedChildChannel,
  type OwnedChildErrorCode,
  type OwnedChildLaunch,
  type OwnedChildServices,
  type SocketPeer,
  type TranscriptFsCalls,
} from './supervision/owned-child';
export {
  createProcessTableReader,
  type ProcessTableOperations,
} from './supervision/process-table';
export {
  createExecutionProcessServices,
  ExecutionProcessError,
  type ExecutionProcessErrorCode,
} from './supervision/execution-process';
export {
  createPeerIdentityServices,
  type DaemonBuildBinding,
  type DaemonIdentity,
  daemonRequirement,
  type DaemonRequirement,
  type EvidenceCapture,
  type LauncherChannel,
  type LauncherChannelClaim,
  type LauncherIdentity,
  launcherRequirement,
  type LauncherRequirement,
  PEER_IDENTITY_FILE,
  peerEvidenceFor,
  peerCaptureFor,
  type PeerEvidence,
  PeerIdentityError,
  type PeerIdentityErrorCode,
  type PeerIdentityServices,
  type PeerRefusalReason,
} from './peer-identity';
export { createFileIndexingMatchPolicy } from './file-indexing';
export type { NativeTrashOptions } from './trash';
export type {
  GitReadHost,
  GitReadHostCleanupReport,
  GitReadHostOptions,
  GitReadSelected,
  GitReadSelections,
} from './git-read/host';
export type { GitWriteHost, GitWriteHostOptions } from './git-write/host';
export {
  captureWindowsClosureContext,
  createWindowsClosureWitness,
  type WindowsClosureReport,
} from './supervision/windows-closure';

export {
  WINDOWS_PROCESS_FILE,
  WindowsColdInspectionError,
  windowsPrincipalObserver,
  windowsPrincipalSid,
} from './supervision/windows-process';
// Native secret-protection runtime is daemon-only and exported on the
// `@canopy/core-platform/secret-protection/owner` subpath so it stays out of
// the Electron main bundle. The types stay here for existing callers.
export type { SecretProtectionOptions } from './secret-protection';
export type { NativeSecretProtectionOwner } from './secret-protection/owner';
export type {
  PreparedNativeArtifact,
  NativeArtifactAuthorizer,
  NativeArtifactPreparationOptions,
} from './secret-protection/authorization';
export type { NativeArtifactCatalog } from './secret-protection/catalog';
export {
  createHostTrustGeneration,
  type HostLocalCapability,
  type HostTrustGeneration,
  type PreparedTrustScope,
} from './prepared-trust';
// Cold-process observation runtime is only on the
// `@canopy/core-platform/internal-root-cold` subpath, which keeps it out of
// the Electron main bundle. The types stay here for existing callers.
export type {
  LinuxColdIO,
  LinuxColdInspectionError,
} from './internal-root-cold/linux';
export type { LinuxColdCensusOptions } from './internal-root-cold/linux-membership';
export type { NativeColdProcess } from './internal-root-cold/types';
