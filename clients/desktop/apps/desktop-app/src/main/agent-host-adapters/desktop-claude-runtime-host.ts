/*
 * Electron main's composition of `ClaudeRuntimeHostPort` (CAN-9909, Lane 3
 * PR 4a): the Claude runtime in `@canopy/desktop-shared/node/agent/providers/claude`
 * and the shared Claude launch helpers in `@canopy/desktop-shared/node/claude`
 * reach main's services only through it. Only the composition root
 * (`canopy-runtime/desktop-runtime.ts`) and the Jest setup install it.
 *
 * The Claude session's members (`session`, PR 4b) come from
 * `desktop-claude-session-host.ts`. It loads most of main's session services,
 * which sit on import cycles with main's startup graph, so the composing host
 * loads it with the other agent runtimes and installs it through
 * `installDesktopClaudeSessionHost`; launch-helper reads never load it.
 */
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
  /**
   * Jest's setup builds the session host here, on `globalThis` as the port
   * slots keep their test resolvers, so it survives `jest.resetModules()`.
   */
  var __canopyClaudeSessionHostTestFactory:
    | (() => ClaudeSessionHostPort)
    | undefined;
}

let installedSessionHost: (() => ClaudeSessionHostPort) | undefined;

/**
 * Installs the Claude session's host members for ports built without them.
 * `desktop-runtime` does this before any agent session runs.
 */
export function installDesktopClaudeSessionHost(
  create: () => ClaudeSessionHostPort,
): void {
  installedSessionHost = create;
}

/** Whether the composing host installed the Claude session's host members. */
export function hasDesktopClaudeSessionHost(): boolean {
  return installedSessionHost !== undefined;
}

export function createDesktopClaudeRuntimeHostPort(): ClaudeRuntimeHostPort {
  let sessionHost: ClaudeSessionHostPort | undefined;
  // Forward at call time so module-load cycles cannot observe an uninitialized
  // binding and Jest spies installed after port creation still take effect.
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
      // Read when asked, so no import cycle can observe it unset.
      get unsupportedPlatformMessage(): string {
        return OLLAMA_UNSUPPORTED_PLATFORM_MESSAGE;
      },
      service: () => getOllamaService(),
      buildClaudeCompatibleEnv: (serverPort: number) =>
        buildClaudeCompatibleOllamaEnv(serverPort),
    }),
    // Built on first read.
    get session(): ClaudeSessionHostPort {
      const create =
        installedSessionHost ?? globalThis.__canopyClaudeSessionHostTestFactory;
      if (!create)
        throw new ClaudeRuntimePortNotConfiguredError('ClaudeSessionHostPort');
      sessionHost ??= create();
      return sessionHost;
    },
  };
  // Not enumerable, so a host port spread into another (as tests do) neither
  // builds nor requires it. The accessor itself is kept.
  Object.defineProperty(port, 'session', { enumerable: false });
  return Object.freeze(port);
}
