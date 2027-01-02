import { join, resolve } from 'node:path';
import { BRAND } from '@canopy/brand/current';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { codexProviderHostPort } from '@canopy/core-runtime/node/agent/providers/codex';
import type { CodexMcpLauncherCommand } from '@canopy/execution-engine/node/codex-runtime';
import { daemonName } from '@canopy/protocol/brand';
import { getBundledBinDir } from '@canopy/execution-engine/pipelines/config-paths';

export function resolveDesktopCodexMcpLauncher(): CodexMcpLauncherCommand {
  const name = `${daemonName(BRAND)}${hostPlatformOperatingSystem() === 'win32' ? '.exe' : ''}`;
  return {
    command: codexProviderHostPort().isPackaged()
      ? join(getBundledBinDir(), name)
      : resolve('dist/core-daemon', name),
    args: [],
  };
}
