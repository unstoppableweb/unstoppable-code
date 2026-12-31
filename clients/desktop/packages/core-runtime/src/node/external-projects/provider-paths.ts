import { homedir } from 'node:os';
import path from 'node:path';
import type { PlatformOperatingSystem } from '../../platform/platform-services';

type EnvLike = Readonly<Record<string, string | undefined>>;

export function resolveClaudeConfigDir(env: EnvLike = process.env): string {
  const configured = env.CLAUDE_CONFIG_DIR?.trim();
  return configured || path.join(homedir(), '.claude');
}

export function resolveClaudeGlobalConfigPath(
  env: EnvLike = process.env,
): string {
  const configured = env.CLAUDE_CONFIG_DIR?.trim();
  return configured
    ? path.join(configured, '.claude.json')
    : path.join(homedir(), '.claude.json');
}

export function resolveClaudeProjectsDir(env: EnvLike = process.env): string {
  return path.join(resolveClaudeConfigDir(env), 'projects');
}

export function resolveExplicitCodexHome(
  env: EnvLike = process.env,
): string | undefined {
  return env.CODEX_HOME?.trim() || undefined;
}

export function resolveCodexHome(env: EnvLike = process.env): string {
  return (
    resolveExplicitCodexHome(env) ?? path.join(env.HOME ?? homedir(), '.codex')
  );
}

export function resolveCodexSessionsDir(env: EnvLike = process.env): string {
  return path.join(resolveCodexHome(env), 'sessions');
}

export function resolveCodexGlobalStatePath(
  env: EnvLike = process.env,
): string {
  return path.join(resolveCodexHome(env), '.codex-global-state.json');
}

export function resolveCodexSessionIndexPath(
  env: EnvLike = process.env,
): string {
  return path.join(resolveCodexHome(env), 'session_index.jsonl');
}

export function resolveClaudeDesktopCoworkSessionsDir(
  desktopDataDir: string,
): string {
  return path.join(desktopDataDir, 'local-agent-mode-sessions');
}

export function resolveT3CodeHome(env: EnvLike = process.env): string {
  const configured = env.T3CODE_HOME?.trim();
  return configured || path.join(env.HOME ?? homedir(), '.t3');
}

export function resolveT3CodeStateDir(env: EnvLike = process.env): string {
  return path.join(resolveT3CodeHome(env), 'userdata');
}

export function resolveT3CodeDatabasePath(env: EnvLike = process.env): string {
  return path.join(resolveT3CodeStateDir(env), 'statev2.sqlite');
}

export function resolveOpenCodeDataDir(env: EnvLike = process.env): string {
  const configured = env.XDG_DATA_HOME?.trim();
  return path.join(
    configured || path.join(env.HOME ?? homedir(), '.local', 'share'),
    'opencode',
  );
}

export function resolveOpenCodeDatabasePath(
  env: EnvLike = process.env,
): string {
  const dataDir = resolveOpenCodeDataDir(env);
  const configured = env.OPENCODE_DB?.trim();
  if (!configured) return path.join(dataDir, 'opencode.db');
  return path.isAbsolute(configured)
    ? configured
    : path.resolve(dataDir, configured);
}

export function resolveClaudeDesktopDataDir(
  platform: PlatformOperatingSystem,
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
