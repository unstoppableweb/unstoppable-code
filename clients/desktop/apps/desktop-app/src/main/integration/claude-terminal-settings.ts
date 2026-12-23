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
import { resolvePlugins } from '../plugins/plugin-resolver';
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

/**
 * `input.model` is pushed straight into the Claude Code CLI as `--model`, so
 * this is the only place a managed-terminal session can be held to an
 * organization model policy. The renderer's model registry reconciliation is a
 * best-effort UI filter on a 20-minute re-probe, not a control.
 *
 * Refusal is a throw: the launch is interactive and both callers already treat a
 * build failure as a clean, recoverable session error (route teardown, runtime
 * dir removal, `turnState: 'error'`), so nothing is left half-created. This
 * mirrors the interactive gate in `agents/session-manager.ts`.
 */
const CLAUDE_TERMINAL_MODEL_POLICY_REFUSAL =
  'This model is blocked by your organization policy.';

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

export type {
  ClaudeTerminalLaunchConfig,
  ClaudeTerminalLaunchConfigInput,
  ClaudeTerminalPermission,
} from '@canopy/desktop-shared/node/claude/claude-worker/claude-terminal-launch-config';

/**
 * The file mode Electron main's own writer gives a staged file (unset keeps
 * the umask default), so an interactive terminal writes exactly what it wrote
 * before the assembly moved to core-runtime. `strict`: a failed chmod fails the
 * launch, as a hook stub's always did.
 */
function legacyMode(
  role: ClaudeLaunchFileRole,
  platform: ClaudeLaunchPlatform,
): { mode: number; strict?: true } | undefined {
  switch (role) {
    case 'hook-callback-stub':
    case 'rtk-hook-stub':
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
  } catch {
    // chmod may be unavailable or partially mapped in packaged environments.
  }
}

/**
 * The builder's own writer, for a session whose host owns its runtime folder
 * (an interactive Claude terminal): the folder it created, files in order.
 */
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

export async function buildClaudeTerminalLaunchConfig(
  input: ClaudeTerminalLaunchConfigInput,
): Promise<ClaudeTerminalLaunchConfig> {
  const workOwner = await resolveSessionWorkOwner(input);
  // `input.model` is optional and `--model` is simply omitted when it is
  // absent (see assembleInteractiveClaudeTerminalLaunch), so the CLI would
  // pick its own implicit default — which no policy check ever sees, because
  // `isModelBlockedByStoredPolicy(undefined)` answers `false`. Unlike an SDK
  // turn, nothing downstream re-checks: a managed terminal never reaches
  // `getOrCreateSession`, so this function is the last gate.
  //
  // Under an active policy, PIN `DEFAULT_CLAUDE_MODEL` rather than refuse. This
  // mirrors the pipeline runtime's `provider-default` pin, for the reason
  // stated there: probing the default without pinning it is a guess about what
  // the provider would have chosen, and the guess can under-refuse if the
  // provider's default drifts to an unreviewed id.
  //
  // Refusing outright was tried and is too blunt. A model-less tab is genuinely
  // reachable — a Portal/mobile New Task mints one main-side, `readChatTabsFile`
  // does not backfill legacy tabs, and this PR's own `clearStaleEmptyTabModel`
  // creates them — while the composer still displays a default model name. A
  // governed user would have seen "This model is blocked" for a model they never
  // picked. Pinning fails closed identically when the default is unapproved,
  // without inventing a refusal when it is fine.
  //
  // An ungoverned account keeps the previous behavior exactly: no pin, and
  // `--model` stays omitted.
  const effectiveModel =
    input.model ??
    ((await isOrgModelPolicyActiveForStoredAccount(workOwner))
      ? DEFAULT_CLAUDE_MODEL
      : undefined);
  // Gated before any runtime directory, settings file, or auth token is written
  // so a blocked model never reaches the CLI as `--model`.
  if (await isModelBlockedByStoredPolicy(effectiveModel, workOwner)) {
    throw new Error(CLAUDE_TERMINAL_MODEL_POLICY_REFUSAL);
  }

  // A host that does not own the folder (a Claude worker's is core-daemon's,
  // CAN-9909 W-a1') gets every file in one call at the end; otherwise the
  // builder creates the folder and writes them itself.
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

  // Managed terminals for regular worktree/cowork chats participate in the
  // global default-plugin overlay; purpose-built surfaces keep only their
  // explicit selections. One overlay pass — the effective selections are
  // computed here and passed straight into resolvePlugins.
  const pluginContext = await resolveEffectiveChatPluginContext(
    input.pluginSelections,
    input,
    chatSurfaceUsesGlobalPluginDefaults(input.projectId),
  );
  const effectiveSelections = pluginContext.selections;
  const requestedSettingSources: SettingSource[] = input.settingSources ?? [
    'user',
    'project',
    'local',
  ];
  // Admission reads the config folder the terminal's Claude will: the
  // worktree's terminal environment (workspace assignments included), then
  // the launch override.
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
    // The terminal runs this session id, so a resume reloads its own Mods.
    sessionId: input.sdkSessionId,
  });
  let claudeModAdmission: ClaudeTerminalLaunchConfig['claudeModAdmission'];
  let resolvedMcpServers: Record<string, unknown> = {};
  if (
    hasAnySelections(effectiveSelections) ||
    claudeModAdmissionContext !== undefined
  ) {
    const resolved = await resolvePlugins(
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
        ...(pluginContext.preferences
          ? { preferences: pluginContext.preferences }
          : {}),
      },
    );
    resolvedMcpServers = resolved.mcpServers;
    claudeModAdmission = resolved.claudeModAdmission;
    for (const warning of resolved.warnings) {
      // eslint-disable-next-line no-console
      console.warn('[claude-terminal-settings]', warning);
    }
  }

  // Clamp to the model's supported tiers, then merge thinking-derived session
  // settings (currently only `ultracode` for the Ultra tier) into the settings
  // file passed via `--settings`.
  const thinking = buildClaudeThinkingOptions(
    clampThinkingLevelForModel(
      input.thinkingLevel ?? 'high',
      input.model,
      'claude',
    ),
  );
  const localMemoryEnabled = await readLocalMemoryEnabledPreference();
  const assembly = assembleInteractiveClaudeTerminalLaunch({
    platform,
    brand: CLAUDE_TERMINAL_BRAND,
    binaries: {
      ripgrepBinaryPath: getBundledRgBinaryPath(),
      nodeExecutablePath: nodePath,
    },
    endpoint: { mcpUrl: appMcpUrl, hookUrl },
    // Interactive terminals and Electron main's workers keep the token in the
    // terminal env; core-daemon's workers read it from the 0600 MCP config.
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
    // `effectiveModel`, not `input.model`: a policy-pinned default has to
    // actually reach the CLI, or the check above would have validated a model
    // the session does not run.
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
    mcpServers: { ...resolvedMcpServers, ...(input.mcpServers ?? {}) },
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
      mergeClaudeModAdmissionSettings(settings, claudeModAdmission?.settings),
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

  // Resolved after the write, as before: a development host's login-shell
  // PATH refresh may land meanwhile.
  const command = assembly.command({
    claudeBinaryPath: getBundledClaudeBinaryPath(),
    rtkBinaryPath: getBundledRtkBinaryPath(),
    rtkManagedEnv: getRtkManagedEnv(),
  });
  return {
    executable: command.executable,
    args: assembly.args,
    cwd: input.cwd,
    runtimeDir: input.runtimeDir,
    settingsPath: assembly.settingsPath,
    mcpConfigPath: assembly.mcpConfigPath,
    pathPrepend: assembly.pathPrepend,
    sessionKey: input.sessionKey,
    authToken: input.authToken,
    sdkSessionId: input.sdkSessionId,
    ...(claudeModAdmission ? { claudeModAdmission } : {}),
    env: command.env,
  };
}
