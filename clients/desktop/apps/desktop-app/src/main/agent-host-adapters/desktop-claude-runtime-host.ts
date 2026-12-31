import type { ClaudeRuntimeHostPort } from '@canopy/desktop-shared/node/agent/providers/claude/ports';
import type { ClaudeSessionHostPort } from '@canopy/desktop-shared/node/agent/providers/claude/session-host-port';
import { ClaudeRuntimePortNotConfiguredError } from '@canopy/core-runtime/node/agent/providers/claude';
import { resolveAmbientClaudePluginIds } from '@canopy/execution-engine/node/claude/claude-settings';
import { getFeatureFlagService } from '../feature-flags';
import {
  claudeProjectDirCandidates,
  findClaudeCodeSessionTranscriptCandidates,
  getClaudeCodeProjectsDir,
} from '@canopy/execution-engine/node/claude/claude-project-paths';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getDataDir } from '../lib/paths';
import { reportPluginLaunchFailure } from '../lib/plugin-launch-failure-reporting';
import { readPreferencesFileDetailed } from '../lib/preferences-store';
import { buildClaudeCompatibleOllamaEnv, getOllamaService } from '../ollama';
import { OLLAMA_UNSUPPORTED_PLATFORM_MESSAGE } from '../ollama/service';
import { readClaudeEnabledPlugins } from '@canopy/execution-engine/node/claude/claude-enabled-plugins';

declare global {
  var __canopyClaudeSessionHostTestFactory:
    | (() => ClaudeSessionHostPort)
    | undefined;
}

let installedSessionHost: (() => ClaudeSessionHostPort) | undefined;

export function installDesktopClaudeSessionHost(
  create: () => ClaudeSessionHostPort,
): void {
  installedSessionHost = create;
}

export function hasDesktopClaudeSessionHost(): boolean {
  return installedSessionHost !== undefined;
}

export function createDesktopClaudeRuntimeHostPort(): ClaudeRuntimeHostPort {
  let sessionHost: ClaudeSessionHostPort | undefined;
  const port: ClaudeRuntimeHostPort = {
    isFeatureFlagEnabled: (key) => getFeatureFlagService().isEnabled(key),
    logWarn: (...args) => logMainProcessWarn(...args),
    getDataDir: () => getDataDir(),
    readPreferencesFileDetailed: () => readPreferencesFileDetailed(),
    resolveAmbientClaudePluginIds: (...args) =>
      resolveAmbientClaudePluginIds(...args),
    readClaudeEnabledPlugins: (...args) => readClaudeEnabledPlugins(...args),
    reportPluginLaunchFailure: (...args) => reportPluginLaunchFailure(...args),
    getClaudeCodeProjectsDir: (...args) => getClaudeCodeProjectsDir(...args),
    claudeProjectDirCandidates: (...args) =>
      claudeProjectDirCandidates(...args),
    findClaudeCodeSessionTranscriptCandidates: (...args) =>
      findClaudeCodeSessionTranscriptCandidates(...args),
    ollama: Object.freeze({
      get unsupportedPlatformMessage(): string {
        return OLLAMA_UNSUPPORTED_PLATFORM_MESSAGE;
      },
      service: () => getOllamaService(),
      buildClaudeCompatibleEnv: (serverPort: number) =>
        buildClaudeCompatibleOllamaEnv(serverPort),
    }),
    get session(): ClaudeSessionHostPort {
      const create =
        installedSessionHost ?? globalThis.__canopyClaudeSessionHostTestFactory;
      if (!create)
        throw new ClaudeRuntimePortNotConfiguredError('ClaudeSessionHostPort');
      sessionHost ??= create();
      return sessionHost;
    },
  };
  Object.defineProperty(port, 'session', { enumerable: false });
  return Object.freeze(port);
}
