import type { ManagedDelegationMode } from '@canopy/protocol/delegation/discovery';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { AgentSessionOptions } from '@canopy/core-runtime/node/agent/session';
import { isManagedDelegationSurfaceEnabled } from '@canopy/desktop-shared/node/agent/delegation/surface-profiles';

/** The saved user preference is the sole source of delegation policy. */
export function resolveManagedDelegationMode(
  mode: ManagedDelegationMode | undefined,
): ManagedDelegationMode {
  return mode ?? 'off';
}

/** User opt-in is available only on supported desktop worktree surfaces. */
export function managedDelegationEnabled(
  options: AgentSessionOptions,
): boolean {
  const mode = resolveManagedDelegationMode(options.managedDelegationMode);
  const surface = options.managedDelegationSurface;
  // A null host OS is one PlatformServices does not support; delegation runs
  // on every supported host (macOS, Windows, Linux).
  return (
    surface !== undefined &&
    isManagedDelegationSurfaceEnabled(surface) &&
    hostOperatingSystem() !== null &&
    (mode === 'explicit-only' || mode === 'proactive') &&
    !options.appAdvisorRuntime &&
    !options.pipelineEditorRuntime &&
    Boolean(
      options.projectId && options.worktreeId && options.chatId && options.cwd,
    )
  );
}
