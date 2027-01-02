import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  buildClaudeThinkingOptions,
  clampThinkingLevelForModel,
  DEFAULT_CLAUDE_MODEL,
  hasAnySelections,
} from '@canopy/desktop-shared/types';
import { chatSurfaceUsesGlobalPluginDefaults } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import type { SettingSource } from '@anthropic-ai/claude-agent-sdk';
import {
  loadsProjectSettings,
  type WithheldAgentSettings,
  agentSettingsNotice,
  withoutProjectSettings,
} from '@canopy/core-runtime/node/agent/agent-settings';
import { claudeStarts } from '@canopy/execution-engine/node/claude/claude-query';
import { BRAND } from '@canopy/brand/current';
import {
  brandEnvName,
  brandEnvCandidates,
} from '@canopy/execution-engine/brand/env';
import {
  assembleInteractiveClaudeTerminalLaunch,
  CLAUDE_APPROVAL_HOOK_TIMEOUT_SECONDS,
} from '@canopy/core-runtime/node/agent/claude-worker-launch/assemble';
import type {
  ClaudeLaunchBrand,
  ClaudeLaunchFileRole,
  ClaudeLaunchPlatform,
  StagedClaudeLaunchFile,
} from '@canopy/core-runtime/node/agent/claude-worker-launch';
import {
  getBundledClaudeBinaryPath,
  getBundledRgBinaryPath,
  getBundledRtkBinaryPath,
  getRtkManagedEnv,
} from '../pipelines/config-paths';
import { DESKTOP_INTEGRATION_TOKEN_ENV_VAR } from '@canopy/desktop-shared/lib/desktop-integration-transport';
import { ChatPluginsUncheckedError } from '@canopy/desktop-shared/node/claude/chat-plugins-unchecked-error';
import { resolveClaudeSessionPlugins } from '../plugins/claude-session-plugins';
import type { ResolvedPlugins } from '../plugins/plugin-resolver';
import { readBackClaudeMcpHeaders } from './claude-mcp-headers';
import { resolveEffectiveChatPluginContext } from '../plugins/global-plugin-overlay';
import { getDesktopIntegrationServer } from './desktop-integration-server';
import { getDesktopNodeRuntime } from '../lib/node-runtime';
import {
  isModelBlockedByStoredPolicy,
  isOrgModelPolicyActiveForStoredAccount,
} from '../lib/model-policy-state';
import { nativeMemorySettingsOverride } from '@canopy/execution-engine/node/lib/native-memory';
import { readLocalMemoryEnabledPreference } from '../lib/preferences-store';
import { resolveSessionWorkOwner } from '../agents/work-owner';
import { resolveClaudeModAdmissionContext } from '@canopy/desktop-shared/node/claude/claude-mod-admission-launch';
import { desktopTerminalEnvironmentFor } from '../terminal/worker-terminal';
import { mergeClaudeModAdmissionSettings } from '@canopy/execution-engine/node/plugins/claude-mod-admission';
import type {
  ClaudeTerminalLaunchConfig,
  ClaudeTerminalLaunchConfigInput,
} from '@canopy/desktop-shared/node/claude/claude-worker/claude-terminal-launch-config';

const CLAUDE_TERMINAL_MODEL_POLICY_REFUSAL =
  'This model is blocked by your organization policy.';

const TERMINAL_NOT_STARTED =
  "Claude Code didn't start, because this chat's skills and plugins can't all be used.";

const RUNTIME_DIR_MODE = 0o700;
const TOKEN_FILE_MODE = 0o600;
const TERMINAL_MCP_ENTRY_NAME = BRAND.tools.namespace;
export const CLAUDE_TERMINAL_APPROVAL_HOOK_TIMEOUT_SECONDS =
  CLAUDE_APPROVAL_HOOK_TIMEOUT_SECONDS;
export const CLAUDE_TERMINAL_APPROVAL_PROMPT_TIMEOUT_MS =
  (CLAUDE_TERMINAL_APPROVAL_HOOK_TIMEOUT_SECONDS - 10) * 1000;

const CLAUDE_TERMINAL_BRAND: ClaudeLaunchBrand = {
  internalName: BRAND.internalName,
  displayName: BRAND.displayName,
  integrationTokenEnvVar: DESKTOP_INTEGRATION_TOKEN_ENV_VAR,
  envName: brandEnvName,
  envCandidates: brandEnvCandidates,
};

export type { ClaudeTerminalPermission } from '@canopy/desktop-shared/node/claude/claude-worker/claude-terminal-launch-config';

function legacyMode(
  role: ClaudeLaunchFileRole,
  platform: ClaudeLaunchPlatform,
): { mode: number; strict?: true } | undefined {
  switch (role) {
    case 'hook-callback-stub':
    case 'rtk-hook-stub':
    case 'mcp-headers-helper-stub':
      return platform === 'win32' ? undefined : { mode: 0o755, strict: true };
    case 'caffeinate-shim':
      return { mode: 0o755 };
    case 'mcp-config':
      return { mode: TOKEN_FILE_MODE };
    default:
      return undefined;
  }
}

async function chmodIfSupported(filePath: string, mode: number): Promise<void> {
  if (process.platform === 'win32') {
    return;
  }
  try {
    await chmod(filePath, mode);
  } catch {}
}

async function writeStagedRuntimeFiles(
  runtimeDir: string,
  files: readonly StagedClaudeLaunchFile[],
  platform: ClaudeLaunchPlatform,
): Promise<void> {
  for (const file of files) {
    const target = path.join(runtimeDir, ...file.path.split('/'));
    if (path.dirname(target) !== runtimeDir)
      await mkdir(path.dirname(target), {
        recursive: true,
        mode: RUNTIME_DIR_MODE,
      });
    const legacy = legacyMode(file.role, platform);
    await writeFile(target, file.content, {
      encoding: 'utf8',
      ...(legacy?.mode === TOKEN_FILE_MODE && { mode: TOKEN_FILE_MODE }),
    });
    if (legacy !== undefined)
      await (legacy.strict
        ? chmod(target, legacy.mode)
        : chmodIfSupported(target, legacy.mode));
  }
}

async function withheldAtStart(
  input: ClaudeTerminalLaunchConfigInput,
  settingSources: readonly SettingSource[],
): Promise<WithheldAgentSettings | undefined> {
  const starts = claudeStarts();
  if (!starts || !loadsProjectSettings({ settingSources })) return undefined;
  const settings = await starts.gate.open(input.cwd);
  settings.close();
  const withheld = settings.withheld();
  if (withheld) starts.tellChat(input, agentSettingsNotice(withheld, false));
  return withheld;
}

export async function buildClaudeTerminalLaunchConfig(
  input: ClaudeTerminalLaunchConfigInput,
): Promise<ClaudeTerminalLaunchConfig> {
  const workOwner = await resolveSessionWorkOwner(input);
  const effectiveModel =
    input.model ??
    ((await isOrgModelPolicyActiveForStoredAccount(workOwner))
      ? DEFAULT_CLAUDE_MODEL
      : undefined);
  if (await isModelBlockedByStoredPolicy(effectiveModel, workOwner)) {
    throw new Error(CLAUDE_TERMINAL_MODEL_POLICY_REFUSAL);
  }

  const writeRuntimeFiles = input.writeRuntimeFiles;
  if (!writeRuntimeFiles) {
    await mkdir(input.runtimeDir, { recursive: true, mode: RUNTIME_DIR_MODE });
    await chmodIfSupported(input.runtimeDir, RUNTIME_DIR_MODE);
  }
  const host = hostOperatingSystem();
  const platform: ClaudeLaunchPlatform =
    host === 'win32' || host === 'darwin' ? host : 'linux';
  const nodePath = (await getDesktopNodeRuntime()).nodeProcess.command;
  const server = getDesktopIntegrationServer();
  const appMcpUrl = server.getCanopyWorktreeMcpUrl(input.sessionKey);
  const hookUrl = server.getClaudeTerminalHookUrl(input.sessionKey);

  const pluginContext = await resolveEffectiveChatPluginContext(
    input.pluginSelections,
    input,
    chatSurfaceUsesGlobalPluginDefaults(input.projectId),
  );
  const effectiveSelections = pluginContext.selections;
  const askedSettingSources: SettingSource[] = input.settingSources ?? [
    'user',
    'project',
    'local',
  ];
  const withheld = await withheldAtStart(input, askedSettingSources);
  const startedWith = (
    settings: Record<string, unknown>,
  ): {
    settings: Record<string, unknown>;
    settingSources: SettingSource[];
    env: Record<string, string>;
  } => {
    const asked = { settings, settingSources: askedSettingSources, env: {} };
    return withheld
      ? withoutProjectSettings(asked, input.cwd, withheld.rules)
      : asked;
  };
  const { settingSources: requestedSettingSources, env: settingsEnv } =
    startedWith({});
  const terminalEnv = desktopTerminalEnvironmentFor(
    input.projectId,
    input.worktreeId,
  );
  const claudeConfigDir =
    input.claudeEnvOverride?.CLAUDE_CONFIG_DIR ?? terminalEnv.CLAUDE_CONFIG_DIR;
  const claudeHome = input.claudeEnvOverride?.HOME || terminalEnv.HOME;
  const claudeModAdmissionContext = await resolveClaudeModAdmissionContext({
    cwd: input.cwd,
    settingSources: requestedSettingSources,
    environment: false,
    ...(claudeConfigDir !== undefined ? { claudeConfigDir } : {}),
    ...(claudeHome ? { home: claudeHome } : {}),
    sessionId: input.sdkSessionId,
  });
  let claudeModAdmission: ClaudeTerminalLaunchConfig['claudeModAdmission'];
  let skippedPicks: ClaudeTerminalLaunchConfig['skippedPicks'];
  let resolvedMcpServers: Record<string, unknown> = {};
  let resolvedMcpBindings: ResolvedPlugins['mcpServerBindings'] = {};
  if (
    hasAnySelections(effectiveSelections) ||
    claudeModAdmissionContext !== undefined
  ) {
    const resolved = await resolveClaudeSessionPlugins(
      effectiveSelections,
      input.projectId,
      input.worktreeId,
      input.chatId,
      {
        purpose: 'claude-session',
        cwd: input.cwd,
        settingSources: requestedSettingSources,
        installExternalPlugins: true,
        enableHttpMcpProxy: true,
        mcpHttpProxyService: server,
        sessionId: input.sessionKey,
        claudeModAdmissionContext,
        chatSelections: input.pluginSelections,
        pluginDefaults: {
          defaultsUnread: pluginContext.defaultsUnread,
          untouchedAppPlugins: pluginContext.untouchedAppPlugins,
          layers: pluginContext.layers ?? {},
        },
        ...(pluginContext.preferences
          ? { preferences: pluginContext.preferences }
          : {}),
      },
    ).catch((error: unknown): never => {
      throw error instanceof ChatPluginsUncheckedError
        ? new ChatPluginsUncheckedError(error.reasons, TERMINAL_NOT_STARTED)
        : error;
    });
    resolvedMcpServers = resolved.mcpServers;
    resolvedMcpBindings = resolved.mcpServerBindings;
    claudeModAdmission = resolved.claudeModAdmission;
    skippedPicks = resolved.skippedPicks;
    for (const warning of resolved.warnings) {
      // eslint-disable-next-line no-console
      console.warn('[claude-terminal-settings]', warning);
    }
  }

  const thinking = buildClaudeThinkingOptions(
    clampThinkingLevelForModel(
      input.thinkingLevel ?? 'high',
      input.model,
      'claude',
    ),
  );
  const localMemoryEnabled = await readLocalMemoryEnabledPreference();
  const mcpServers = { ...resolvedMcpServers, ...(input.mcpServers ?? {}) };
  const mcpHeaderRefs = server.setClaudeMcpHeaders(
    input.sessionKey,
    readBackClaudeMcpHeaders(mcpServers, resolvedMcpBindings, input.mcpServers),
  );
  const assembly = assembleInteractiveClaudeTerminalLaunch({
    platform,
    brand: CLAUDE_TERMINAL_BRAND,
    binaries: {
      ripgrepBinaryPath: getBundledRgBinaryPath(),
      nodeExecutablePath: nodePath,
    },
    endpoint: { mcpUrl: appMcpUrl, hookUrl },
    tokenTransport: 'env',
    projectId: input.projectId,
    worktreeId: input.worktreeId,
    chatId: input.chatId,
    cwd: input.cwd,
    runtimeDir: input.runtimeDir,
    sessionKey: input.sessionKey,
    authToken: input.authToken,
    ...(input.authTokenByReference && { authTokenByReference: true }),
    sdkSessionId: input.sdkSessionId,
    resumeExistingSession: input.resumeExistingSession,
    ...(input.planMode !== undefined && { planMode: input.planMode }),
    ...(input.approvalMode !== undefined && {
      approvalMode: input.approvalMode,
    }),
    ...(input.permission && { permission: input.permission }),
    settingSources: requestedSettingSources,
    ...(input.maxTurns !== undefined && { maxTurns: input.maxTurns }),
    ...(effectiveModel && { model: effectiveModel }),
    thinking: {
      ...(thinking.effort !== undefined && { effort: thinking.effort }),
      ...(thinking.settings?.ultracode !== undefined && {
        ultracode: thinking.settings.ultracode,
      }),
    },
    ...(input.systemPromptAppend !== undefined && {
      systemPromptAppend: input.systemPromptAppend,
    }),
    ...(input.initialPrompt !== undefined && {
      initialPrompt: input.initialPrompt,
    }),
    ...(input.rtkEnabled !== undefined && { rtkEnabled: input.rtkEnabled }),
    ...(input.preventClaudeNativeCaffeinate !== undefined && {
      preventClaudeNativeCaffeinate: input.preventClaudeNativeCaffeinate,
    }),
    canopyMcpServerName: input.canopyMcpServerName ?? TERMINAL_MCP_ENTRY_NAME,
    mcpServers,
    ...(mcpHeaderRefs.size > 0 && {
      mcpHeadersHelper: {
        url: server.getClaudeMcpHeadersUrl(input.sessionKey),
        refs: mcpHeaderRefs,
      },
    }),
    ...(input.claudeEnvOverride && {
      claudeEnvOverride: input.claudeEnvOverride,
    }),
    ...(input.approvalHookEnabled !== undefined && {
      approvalHookEnabled: input.approvalHookEnabled,
    }),
    suppressNativeAutoMemory:
      nativeMemorySettingsOverride(localMemoryEnabled).autoMemoryEnabled ===
      false,
    extendSettings: (settings) =>
      startedWith(
        mergeClaudeModAdmissionSettings(settings, claudeModAdmission?.settings),
      ).settings,
    now: Date.now,
    warn: (message) => {
      // eslint-disable-next-line no-console
      console.warn('[claude-terminal-settings]', message);
    },
  });
  if (writeRuntimeFiles)
    await writeRuntimeFiles(
      assembly.files.map(({ path: name, content, mode }) => ({
        path: name,
        content,
        mode,
      })),
    );
  else
    await writeStagedRuntimeFiles(input.runtimeDir, assembly.files, platform);

  const command = assembly.command({
    claudeBinaryPath: getBundledClaudeBinaryPath(),
    rtkBinaryPath: getBundledRtkBinaryPath(),
    rtkManagedEnv: getRtkManagedEnv(),
  });
  return {
    executable: command.executable,
    args: [...(withheld ? ['--add-dir', input.cwd] : []), ...assembly.args],
    cwd: input.cwd,
    runtimeDir: input.runtimeDir,
    settingsPath: assembly.settingsPath,
    mcpConfigPath: assembly.mcpConfigPath,
    pathPrepend: assembly.pathPrepend,
    sessionKey: input.sessionKey,
    authToken: input.authToken,
    sdkSessionId: input.sdkSessionId,
    ...(claudeModAdmission ? { claudeModAdmission } : {}),
    ...(skippedPicks ? { skippedPicks } : {}),
    env: { ...command.env, ...settingsEnv },
  };
}
