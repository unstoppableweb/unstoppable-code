import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type { ApprovalMode } from '@canopy/desktop-shared/types';
import type { AskForApproval } from '@canopy/execution-engine/node/codex-runtime/generated/v2/AskForApproval';
import type { SandboxMode } from '@canopy/execution-engine/node/codex-runtime/generated/v2/SandboxMode';
import type { SandboxPolicy } from '@canopy/execution-engine/node/codex-runtime/generated/v2/SandboxPolicy';
import {
  CODEX_CONFINED_READ_ONLY_PROFILE,
  codexConfinedPermissionProfiles,
  dataRootSandboxDeniedReadPaths,
  realSandboxPath,
} from '@canopy/execution-engine/node/codex-runtime/confined-sandbox';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import { codexProviderHostPort } from '@canopy/core-runtime/node/agent/providers/codex';

export function codexApprovalPolicyFor(mode: ApprovalMode): AskForApproval {
  if (mode === 'full-access') {
    return 'never';
  }
  return {
    granular: {
      sandbox_approval: true,
      rules: true,
      skill_approval: true,
      request_permissions: true,
      mcp_elicitations: true,
    },
  };
}

export function codexSandboxPolicyFor(
  mode: ApprovalMode,
  cwd: string,
): SandboxPolicy {
  void cwd;
  if (mode === 'full-access') {
    return { type: 'dangerFullAccess' };
  }
  return { type: 'readOnly', networkAccess: false };
}

export function codexSandboxModeFor(mode: ApprovalMode): SandboxMode {
  return mode === 'full-access' ? 'danger-full-access' : 'read-only';
}

export const CODEX_CANOPY_READ_ONLY_PROFILE = CODEX_CONFINED_READ_ONLY_PROFILE;

function usesReadOnlyProfile(platform: PlatformOperatingSystem): boolean {
  return platform !== 'win32';
}

export function codexSandboxDeniedReadPathsFor(
  platform: PlatformOperatingSystem = hostPlatformOperatingSystem(),
): string[] {
  if (!usesReadOnlyProfile(platform)) return [];
  return [
    ...new Set([
      realSandboxPath(
        codexProviderHostPort().paths.getAgentSecretAmbientEnvDir(),
      ),
      ...dataRootSandboxDeniedReadPaths(getCanopyDataDir(), platform),
    ]),
  ];
}

export function codexCanopyPermissionProfiles(
  platform: PlatformOperatingSystem = hostPlatformOperatingSystem(),
): ReturnType<typeof codexConfinedPermissionProfiles> {
  return codexConfinedPermissionProfiles(
    codexSandboxDeniedReadPathsFor(platform),
  );
}

export const CODEX_DANGER_FULL_ACCESS_PROFILE = ':danger-full-access';

export function codexDefaultPermissionsFor(
  mode: ApprovalMode,
  platform: PlatformOperatingSystem = hostPlatformOperatingSystem(),
): string | null {
  if (!usesReadOnlyProfile(platform)) return null;
  return mode === 'full-access'
    ? CODEX_DANGER_FULL_ACCESS_PROFILE
    : CODEX_CANOPY_READ_ONLY_PROFILE;
}

export function codexThreadSandboxFields(
  mode: ApprovalMode,
  platform: PlatformOperatingSystem = hostPlatformOperatingSystem(),
): { sandbox: SandboxMode } | { permissions: string } {
  if (mode === 'full-access' || !usesReadOnlyProfile(platform))
    return { sandbox: codexSandboxModeFor(mode) };
  return { permissions: CODEX_CANOPY_READ_ONLY_PROFILE };
}

export type CodexThreadSandboxKind = 'profile' | 'legacy';

export function codexThreadSandboxKind(
  mode: ApprovalMode,
  platform: PlatformOperatingSystem = hostPlatformOperatingSystem(),
): CodexThreadSandboxKind {
  return mode !== 'full-access' && usesReadOnlyProfile(platform)
    ? 'profile'
    : 'legacy';
}

export function codexNeedsSandboxReopen(
  threadKind: CodexThreadSandboxKind | null,
  mode: ApprovalMode,
  platform: PlatformOperatingSystem = hostPlatformOperatingSystem(),
): boolean {
  return (
    threadKind !== null &&
    codexThreadSandboxKind(mode, platform) === 'profile' &&
    threadKind !== 'profile'
  );
}

export function codexTurnSandbox(
  mode: ApprovalMode,
  cwd: string,
  threadKind: CodexThreadSandboxKind,
  platform: PlatformOperatingSystem = hostPlatformOperatingSystem(),
): {
  fields: { sandboxPolicy: SandboxPolicy } | Record<string, never>;
  threadKind: CodexThreadSandboxKind;
} {
  if (
    codexThreadSandboxKind(mode, platform) === 'profile' &&
    threadKind === 'profile'
  )
    return { fields: {}, threadKind: 'profile' };
  return {
    fields: { sandboxPolicy: codexSandboxPolicyFor(mode, cwd) },
    threadKind: 'legacy',
  };
}
