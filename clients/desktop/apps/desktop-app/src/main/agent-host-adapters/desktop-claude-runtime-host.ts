import type { ClaudeRuntimeHostPort } from '@canopy/desktop-shared/node/agent/providers/claude/ports';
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
import { sessionOnly } from './session-only-port';

export function createDesktopClaudeRuntimeHostPort(): ClaudeRuntimeHostPort {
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
    get session(): never {
      return sessionOnly('claude.session');
    },
  };
  Object.defineProperty(port, 'session', { enumerable: false });
  return Object.freeze(port);
}
