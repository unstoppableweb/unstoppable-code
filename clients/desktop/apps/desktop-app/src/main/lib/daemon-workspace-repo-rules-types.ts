import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type {
  CoreWorkspaceRepoRulesApplyParams,
  CoreWorkspaceRepoRulesCheckParams,
  CoreWorkspaceRepoRulesComposeParams,
  CoreWorkspaceRepoRulesComposeResult,
  CoreWorkspaceRepoRulesPresenceParams,
  CoreWorkspaceRepoRulesPresenceResult,
  CoreWorkspaceRepoRulesPreviewParams,
  CoreWorkspaceRepoRulesScanParams,
  CoreWorkspaceRepoRulesStatusParams,
} from '@canopy/protocol/canopy-core';
import type {
  RepoRulesApplyResponse,
  RepoRulesCheckResponse,
  RepoRulesPreviewResponse,
  RepoRulesScanResponse,
  RepoRulesStatus,
} from '@canopy/protocol/repo-rules';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';

/**
 * Types of the `core.workspace.repoRules.*` daemon route
 * (daemon-workspace-repo-rules-route.ts), which re-exports them. Types only:
 * nothing here reaches main's bundle.
 */

export type DaemonRepoRulesQuery =
  | 'core.workspace.repoRules.scan'
  | 'core.workspace.repoRules.preview'
  | 'core.workspace.repoRules.status'
  | 'core.workspace.repoRules.check'
  | 'core.workspace.repoRules.compose'
  | 'core.workspace.repoRules.presence';

export interface DaemonWorkspaceRepoRulesClient {
  readonly signal: AbortSignal;
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
  query(
    name: 'core.workspace.repoRules.scan',
    params: CoreWorkspaceRepoRulesScanParams,
    options?: { readonly signal?: AbortSignal },
  ): Promise<RepoRulesScanResponse>;
  query(
    name: 'core.workspace.repoRules.preview',
    params: CoreWorkspaceRepoRulesPreviewParams,
    options?: { readonly signal?: AbortSignal },
  ): Promise<RepoRulesPreviewResponse>;
  query(
    name: 'core.workspace.repoRules.status',
    params: CoreWorkspaceRepoRulesStatusParams,
    options?: { readonly signal?: AbortSignal },
  ): Promise<RepoRulesStatus>;
  query(
    name: 'core.workspace.repoRules.check',
    params: CoreWorkspaceRepoRulesCheckParams,
    options?: { readonly signal?: AbortSignal },
  ): Promise<RepoRulesCheckResponse>;
  query(
    name: 'core.workspace.repoRules.compose',
    params: CoreWorkspaceRepoRulesComposeParams,
    options?: { readonly signal?: AbortSignal },
  ): Promise<CoreWorkspaceRepoRulesComposeResult>;
  query(
    name: 'core.workspace.repoRules.presence',
    params: CoreWorkspaceRepoRulesPresenceParams,
    options?: { readonly signal?: AbortSignal },
  ): Promise<CoreWorkspaceRepoRulesPresenceResult>;
  instruction(
    name: 'core.workspace.repoRules.apply',
    params: CoreWorkspaceRepoRulesApplyParams,
    options?: { readonly signal?: AbortSignal },
  ): Promise<RepoRulesApplyResponse>;
}

export interface DaemonWorkspaceRepoRulesRouteOptions {
  /** Test-only; production reads the host's platform. */
  readonly platform?: PlatformOperatingSystem | null;
  /** False while the daemon is latched unreachable: no attach is tried. */
  readonly reachable?: () => boolean;
  /** Main's own repo-rules session; throws an unreachable daemon as such. */
  readonly session: () => Promise<DaemonWorkspaceRepoRulesClient>;
  /** Why an error means no daemon was reached, or null. */
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onUnreachable?: (reason: BackgroundServiceUnreachableReason) => void;
  readonly now?: () => number;
}

export interface DaemonWorkspaceRepoRulesRoute {
  scan(
    this: void,
    params: CoreWorkspaceRepoRulesScanParams,
    window: string,
  ): Promise<RepoRulesScanResponse>;
  preview(
    this: void,
    params: CoreWorkspaceRepoRulesPreviewParams,
    window: string,
  ): Promise<RepoRulesPreviewResponse>;
  status(
    this: void,
    params: CoreWorkspaceRepoRulesStatusParams,
  ): Promise<RepoRulesStatus>;
  check(
    this: void,
    params: CoreWorkspaceRepoRulesCheckParams,
  ): Promise<RepoRulesCheckResponse>;
  compose(
    this: void,
    params: CoreWorkspaceRepoRulesComposeParams,
  ): Promise<CoreWorkspaceRepoRulesComposeResult>;
  presence(
    this: void,
    params: CoreWorkspaceRepoRulesPresenceParams,
  ): Promise<CoreWorkspaceRepoRulesPresenceResult>;
  apply(
    this: void,
    params: CoreWorkspaceRepoRulesApplyParams,
    window: string,
  ): Promise<RepoRulesApplyResponse>;
}
