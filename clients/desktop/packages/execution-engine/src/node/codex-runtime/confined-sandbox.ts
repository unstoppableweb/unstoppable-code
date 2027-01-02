import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { serverSecretProtectionSandboxDeniedReadPaths } from '@canopy/core-platform/secret-protection/server';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { observeStoragePathSync } from '@canopy/core-runtime/node/storage-path-observation';
import path from 'node:path';
import type { JsonValue } from './generated/serde_json/JsonValue';
import type { SandboxMode } from './generated/v2/SandboxMode';
import { getCodexRuntimeHostHooks } from './host-hooks';

export function agentSecretAmbientEnvDirUnder(dataRoot: string): string {
  return path.join(dataRoot, 'agent-secrets', 'ambient');
}

export function realSandboxPath(target: string): string {
  return observeStoragePathSync(target).canonicalPath;
}

export function dataRootSandboxDeniedReadPaths(
  dataRoot: string,
  platform: PlatformOperatingSystem = hostPlatformOperatingSystem(),
): string[] {
  if (platform === 'win32') return [];
  const realRoot = realSandboxPath(dataRoot);
  return [
    agentSecretAmbientEnvDirUnder(realRoot),
    path.join(realRoot, 'runtime'),
  ];
}

export function daemonHostSandboxDeniedReadPaths(
  dataRoot: string,
  options: {
    readonly secureDataRoot?: string;
    readonly platform?: PlatformOperatingSystem;
  } = {},
): string[] {
  const platform = options.platform ?? hostPlatformOperatingSystem();
  const { secureDataRoot } = options;
  return [
    ...dataRootSandboxDeniedReadPaths(dataRoot, platform),
    ...(secureDataRoot === undefined
      ? []
      : serverSecretProtectionSandboxDeniedReadPaths({
          os: platform,
          secureDataRoot: () => secureDataRoot,
        }).map(realSandboxPath)),
  ];
}

export const CODEX_CONFINED_READ_ONLY_PROFILE = 'canopy_read_only';
export const CODEX_CONFINED_WORKSPACE_PROFILE = 'canopy_workspace';
export const CODEX_DELEGATION_READ_ONLY_PROFILE = 'delegated_read_only';
export const CODEX_DELEGATION_WRITE_PROFILE = 'delegated_write';

type ConfinedProfile = {
  readonly extends: string;
  readonly filesystem: Readonly<Record<string, LiteralDeny>>;
};

type LiteralDeny = { readonly '.': 'deny' };

type ThreadConfig = { [key in string]?: JsonValue };

export function codexSandboxDeniedReadPaths(): readonly string[] {
  return getCodexRuntimeHostHooks().sandboxDeniedReadPaths?.() ?? [];
}

export function codexConfinedPermissionProfiles(
  deniedPaths: readonly string[] = codexSandboxDeniedReadPaths(),
): Record<string, ConfinedProfile> | null {
  if (!deniedPaths.length) return null;
  const literalDeny: LiteralDeny = { '.': 'deny' };
  const filesystem = Object.fromEntries(
    deniedPaths.map((entry) => [entry, literalDeny] as const),
  );
  return {
    [CODEX_CONFINED_READ_ONLY_PROFILE]: { extends: ':read-only', filesystem },
    [CODEX_CONFINED_WORKSPACE_PROFILE]: { extends: ':workspace', filesystem },
  };
}

export function codexConfinedProfileFor(
  sandbox: SandboxMode | null | undefined,
): string | null {
  if (sandbox === 'read-only') return CODEX_CONFINED_READ_ONLY_PROFILE;
  if (sandbox === 'workspace-write') return CODEX_CONFINED_WORKSPACE_PROFILE;
  return null;
}

export function withCodexConfinedProfiles(
  config: ThreadConfig | null | undefined,
  profile: string | null,
  deniedPaths: readonly string[] = codexSandboxDeniedReadPaths(),
): ThreadConfig | null | undefined {
  const profiles = codexConfinedPermissionProfiles(deniedPaths);
  if (!profiles) return config;
  const existing = config?.permissions;
  return {
    ...(config ?? {}),
    permissions: {
      ...(existing && typeof existing === 'object' && !Array.isArray(existing)
        ? existing
        : {}),
      ...profiles,
    },
    ...(profile ? { default_permissions: profile } : {}),
  };
}

interface SandboxedThreadParams {
  sandbox?: SandboxMode | null;
  permissions?: string | null;
  config?: ThreadConfig | null;
}

export function confineCodexThreadSandbox<P extends SandboxedThreadParams>(
  params: P,
  deniedPaths: readonly string[] = codexSandboxDeniedReadPaths(),
): P {
  const confined = codexConfinedProfileFor(params.sandbox);
  if (!confined || params.permissions || !deniedPaths.length) return params;
  return {
    ...params,
    sandbox: null,
    permissions: confined,
    config: withCodexConfinedProfiles(params.config, confined, deniedPaths),
  };
}
