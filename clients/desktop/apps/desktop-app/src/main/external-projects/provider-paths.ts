import { homedir } from 'node:os';
import path from 'node:path';

export * from '@canopy/core-runtime/node/external-projects/provider-paths';

type EnvLike = Readonly<Record<string, string | undefined>>;

// Main's discovery is the only reader (CAN-9912 L6): core-daemon's presence
// probe never needs Claude Desktop's data folder, so this platform branch
// stays in Electron main with its platform-boundary baseline entry.
/**
 * Claude Desktop keeps its Code/Cowork session records under the platform
 * application-support directory. `null` on platforms without a known root.
 */
export function resolveClaudeDesktopDataDir(
  platform: NodeJS.Platform = process.platform,
  env: EnvLike = process.env,
): string | null {
  const override = env.CANOPY_CLAUDE_DESKTOP_DATA_DIR?.trim();
  if (override) return override;
  if (platform === 'darwin') {
    return path.join(homedir(), 'Library', 'Application Support', 'Claude');
  }
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim();
    return appData ? path.join(appData, 'Claude') : null;
  }
  if (platform === 'linux') {
    const configHome = env.XDG_CONFIG_HOME?.trim();
    return path.join(configHome || path.join(homedir(), '.config'), 'Claude');
  }
  return null;
}
