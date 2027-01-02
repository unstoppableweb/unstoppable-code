import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { ensureClaudeWorkspaceTrust as ensureSharedClaudeWorkspaceTrust } from '@canopy/core-runtime/node/agent/claude-worker-runner/workspace-trust';

interface EnsureClaudeWorkspaceTrustOptions {
  configPath?: string;
}

export interface EnsureClaudeWorkspaceTrustResult {
  trustedPath: string;
  updated: boolean;
}

function claudeGlobalConfigPath(): string {
  if (process.env.CLAUDE_CONFIG_DIR) {
    return path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json');
  }
  return path.join(homedir(), '.claude.json');
}

function currentLaunchPlatform(): 'darwin' | 'linux' | 'win32' {
  const host = hostOperatingSystem();
  return host === 'win32' || host === 'darwin' ? host : 'linux';
}

export async function ensureClaudeWorkspaceTrust(
  cwd: string,
  options: EnsureClaudeWorkspaceTrustOptions = {},
): Promise<EnsureClaudeWorkspaceTrustResult> {
  const requestedConfigPath = options.configPath ?? claudeGlobalConfigPath();
  const configPath = await realpath(requestedConfigPath).catch(
    () => requestedConfigPath,
  );
  const result = await ensureSharedClaudeWorkspaceTrust(cwd, {
    platform: currentLaunchPlatform(),
    configPath,
  });
  return { trustedPath: result.trustedPath, updated: result.updated };
}
