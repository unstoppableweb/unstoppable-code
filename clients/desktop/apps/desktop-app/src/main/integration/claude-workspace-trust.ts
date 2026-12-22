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

/**
 * Retained Electron Claude worker/terminal paths share the daemon runner's
 * single `.claude.json` trust writer (CAN-9909 B4 Batch 2): one cross-process
 * lock around every read-modify-rename, so daemon and Electron launches cannot
 * drop each other's trust entries during the mixed rollout.
 */
export async function ensureClaudeWorkspaceTrust(
  cwd: string,
  options: EnsureClaudeWorkspaceTrustOptions = {},
): Promise<EnsureClaudeWorkspaceTrustResult> {
  const requestedConfigPath = options.configPath ?? claudeGlobalConfigPath();
  // Keep a user's symlinked (dotfile-managed) config working on the retained
  // Electron path: write through to the link target, which the shared writer
  // then locks and replaces as a regular file.
  const configPath = await realpath(requestedConfigPath).catch(
    () => requestedConfigPath,
  );
  const result = await ensureSharedClaudeWorkspaceTrust(cwd, {
    platform: currentLaunchPlatform(),
    configPath,
  });
  return { trustedPath: result.trustedPath, updated: result.updated };
}
