import { randomUUID } from 'node:crypto';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { sanitizeManagedBaseEnv } from '@canopy/core-runtime/node/terminal';
import { brandEnvCandidates } from '@canopy/execution-engine/brand/env';
import type { ApprovalRule } from '@canopy/desktop-shared/types';
import { claudeManagedSettingsGuard } from '@canopy/desktop-shared/node/claude/claude-managed-settings';
import {
  resolveClaudeModAdmissionLaunch,
  type ResolveClaudeModAdmissionLaunchOptions,
} from '@canopy/desktop-shared/node/claude/claude-mod-admission-launch';
import {
  decideClaudeHostToolUse,
  type ClaudeHostPreToolUseOutput,
} from '@canopy/desktop-shared/node/claude/claude-worker/claude-host-tool-guard';
import {
  DisplacedClaudeLaunchRefusedError,
  type DisplacedClaudeAgentActionRoute,
  type DisplacedClaudeHelperLaunch,
  type DisplacedClaudeLaunchEnv,
  type DisplacedClaudeLaunchRequest,
  type DisplacedClaudeStepLaunch,
} from '@canopy/execution-engine/node/lib/displaced-claude-launch';
import {
  claudeChildHome,
  effectiveClaudeConfigDir,
} from '@canopy/execution-engine/node/plugins/claude-mod-admission';
import { createApprovalSession } from '../approvals/approval-service';
import { readPreferencesFile } from '../lib/preferences-store';
import { resolveRuntimeEnvironmentSecretValues } from '../lib/user-environment-runtime';
import { pipelineAgentHostPreferences } from '../pipelines/preference-env';
import { desktopTerminalEnvironmentFor } from '../terminal/worker-terminal';

// Electron main stays off the provider SDK: these are the worker-plane
// contracts' own shapes, not new imports of the SDK.
type SettingSource = NonNullable<
  ResolveClaudeModAdmissionLaunchOptions['settingSources']
>[number];
type HookCallback = DisplacedClaudeHelperLaunch['preToolUse'];

/*
 * The displaced Claude launch gate (CAN-9909, Audit #435 option ii). A build
 * that turns Claude terminal workers off sends every Claude launch a worker
 * would have run through this one gate: structured helpers (the PR generator
 * and branch namer among them), the worktree summary, and workflow
 * agent-prompt and agent-resume steps (through the execution runtime's
 * `admitDisplacedClaudeLaunch`). It gives each the worker's own launch
 * configuration, or refuses it with `DisplacedClaudeLaunchRefusedError`:
 *
 * 1. CLAUDE_CONFIG_DIR and HOME from the workspace terminal environment the
 *    worker read, under the host's own launch override, never the app
 *    process's base environment.
 * 2. Claude routing (ANTHROPIC_*, Bedrock, Vertex, proxies) exactly as the
 *    worker had it: the terminal's, under the host's own override. A
 *    workflow or step value never routes Claude.
 * 3. The worker's tool checks, fail-closed: full access, or the host's
 *    approval hook (the worker's own PreToolUse decision) with the
 *    managed-settings guard, strict MCP and no provider-native wakeups. A
 *    caller that can't attach the hook is refused.
 * 4. The resumed session's recorded Mods are re-checked by admission.
 *
 * A displaced workflow control's model catalog is the fifth part:
 * `daemon-pipeline-launch-catalog.ts` gives it the one its launch saved.
 */

/** The worker service's defaults for a launch with no workspace. */
const WORKER_DEFAULT_PROJECT_ID = 'workers';
const WORKER_DEFAULT_WORKTREE_ID = 'workers';

/**
 * The worker's environment for a displaced launch, or a typed refusal. A
 * caller that can't attach the host's tool hook may only run full access.
 */
export function resolveDisplacedClaudeLaunchEnv(
  request: DisplacedClaudeLaunchRequest,
): DisplacedClaudeLaunchEnv {
  if (!request.fullAccess && !request.inProcessToolGuard) {
    throw new DisplacedClaudeLaunchRefusedError(
      'host_approval_unavailable',
      request.site,
    );
  }
  const terminalEnv = desktopTerminalEnvironmentFor(
    request.projectId ?? WORKER_DEFAULT_PROJECT_ID,
    request.worktreeId ?? WORKER_DEFAULT_WORKTREE_ID,
  );
  // Start with the same managed terminal as the worker. Normalize Windows
  // names *before* overlaying the host route, so the child and admission
  // always use the same profile even when an override changes the casing.
  const windows = hostOperatingSystem() === 'win32';
  const env: Record<string, string> = {};
  for (const layer of [terminalEnv, request.trustedEnvOverride ?? {}]) {
    for (const [key, value] of Object.entries(sanitizeManagedBaseEnv(layer))) {
      if (value !== undefined) env[windows ? key.toUpperCase() : key] = value;
    }
  }
  // These are action/SDK controls, never terminal preferences. Only the
  // host's model decision, plugin admission and resolved inputs can set them.
  const reserved = new Set([
    'CLAUDE_CODE_PLUGIN_DIRS',
    ...brandEnvCandidates('CLAUDE_SDK_PLUGINS'),
    ...brandEnvCandidates('CLAUDE_MOD_ADMISSION'),
    ...brandEnvCandidates('AI_CREDITS_MODEL'),
    ...brandEnvCandidates('PIPELINE_AGENT_HARNESS'),
  ]);
  for (const key of Object.keys(env)) {
    const name = key.toUpperCase();
    if (name.startsWith('INPUT_') || reserved.has(name)) delete env[key];
  }
  const claudeConfigDir = env.CLAUDE_CONFIG_DIR;
  // The one resolver the step's final launch check uses too.
  const home = claudeChildHome(env, windows);
  return {
    env,
    ...(claudeConfigDir !== undefined ? { claudeConfigDir } : {}),
    ...(home ? { home } : {}),
    ...(request.sessionId ? { admissionSessionId: request.sessionId } : {}),
  };
}

/**
 * The execution runtime's gate port: a workflow step's action child can't
 * attach the host's tool hook, so only a full-access step passes. The step
 * also gets the worker's host-owned Local Memory and pipelines Global
 * Instructions; a host that can't read them refuses the step rather than
 * run it with Claude's native memory on. The caller supplies the strict
 * launch-time credential read.
 */
export async function admitDisplacedClaudeLaunch(
  request: DisplacedClaudeLaunchRequest,
  readLaunchSecretEnv: () => Readonly<Record<string, string>>,
): Promise<DisplacedClaudeStepLaunch> {
  const env = resolveDisplacedClaudeLaunchEnv({
    ...request,
    inProcessToolGuard: false,
  });
  let hostPreferences: DisplacedClaudeStepLaunch['hostPreferences'];
  try {
    hostPreferences = pipelineAgentHostPreferences(await readPreferencesFile());
  } catch {
    throw new DisplacedClaudeLaunchRefusedError(
      'host_gate_unavailable',
      request.site,
    );
  }
  // The terminal profile's secrets the worker's environment carried, which
  // the step masks as it masks the pipeline profile's.
  const terminalSecretValues = resolveRuntimeEnvironmentSecretValues({
    runtime: 'canopy',
    workspaceId: request.projectId ?? WORKER_DEFAULT_PROJECT_ID,
  });
  // The worker served a full-access step in a project SearchActions and
  // DispatchAction independently of the Ledger; the step opens this route
  // when no Ledger route stands in for it.
  const { executionId, projectId } = request;
  const openAgentActionTools =
    request.fullAccess && projectId !== undefined && executionId !== undefined
      ? async (cwd: string): Promise<DisplacedClaudeAgentActionRoute> =>
          (
            await import('../pipelines/pipeline-ledger')
          ).openDisplacedPipelineAgentActionRoute({
            executionId,
            projectId,
            ...(request.worktreeId !== undefined
              ? { worktreeId: request.worktreeId }
              : {}),
            cwd,
          })
      : undefined;
  return {
    ...env,
    hostPreferences,
    terminalSecretValues,
    readLaunchSecretEnv,
    ...(openAgentActionTools ? { openAgentActionTools } : {}),
  };
}

function deny(reason: string): ClaudeHostPreToolUseOutput {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}

function allowToolRule(toolName: string): ApprovalRule {
  return {
    id: randomUUID(),
    behavior: 'allow',
    target: { kind: 'tool', toolName },
    createdAt: new Date().toISOString(),
    origin: 'settings',
  };
}

/**
 * The helper's session allowances, as the worker's own: the SDK's structured
 * result tool (the worker's report tool), and native tool discovery when the
 * helper's permission allows ToolSearch. Discovery is side-effect-free; MCP
 * calls keep their separate approval checks after their schemas are found.
 */
function displacedHelperSessionRules(allowToolSearch: boolean): ApprovalRule[] {
  return [
    ...(allowToolSearch ? [allowToolRule('ToolSearch')] : []),
    allowToolRule('StructuredOutput'),
  ];
}

export interface DisplacedClaudeHelperLaunchRequest extends Omit<
  DisplacedClaudeLaunchRequest,
  'inProcessToolGuard'
> {
  readonly settingSources: readonly SettingSource[];
  readonly chatId?: string;
  /** The helper's permission allows ToolSearch, as the worker checked it. */
  readonly allowToolSearch?: boolean;
}

/**
 * The gate for a helper that runs Claude in this process: the worker's
 * environment and Mod admission, and its tool checks on an approval session
 * of the helper's own. The caller disposes the launch when its query ends.
 */
export async function admitDisplacedClaudeHelperLaunch(
  request: DisplacedClaudeHelperLaunchRequest,
): Promise<DisplacedClaudeHelperLaunch> {
  const env = resolveDisplacedClaudeLaunchEnv({
    ...request,
    inProcessToolGuard: true,
  });
  const sessionKey = `displaced-claude-${randomUUID()}`;
  let session: ReturnType<typeof createApprovalSession>;
  try {
    session = createApprovalSession({
      sessionKey,
      projectId: request.projectId ?? WORKER_DEFAULT_PROJECT_ID,
      worktreeId: request.worktreeId ?? WORKER_DEFAULT_WORKTREE_ID,
      chatId: request.chatId ?? sessionKey,
      // Unattended, as the worker's own session was.
      chatTurn: false,
      provider: 'claude',
      workspaceRoot: request.cwd,
      mode: request.fullAccess ? 'full-access' : 'auto',
      sessionRules: displacedHelperSessionRules(
        request.allowToolSearch === true,
      ),
      getWindow: () => null,
    });
  } catch {
    throw new DisplacedClaudeLaunchRefusedError(
      'host_approval_unavailable',
      request.site,
    );
  }
  const policy = {
    planMode: request.planMode === true,
    fullAccess: request.fullAccess,
    cwd: request.cwd,
  };
  const preToolUse: HookCallback = async (input) => {
    if (input.hook_event_name !== 'PreToolUse') {
      return deny('Unexpected hook event.');
    }
    try {
      return await decideClaudeHostToolUse(session, input, policy);
    } catch {
      return deny('Approval check failed; denied by default.');
    }
  };
  try {
    const claudeModAdmission = await resolveClaudeModAdmissionLaunch({
      cwd: request.cwd,
      settingSources: request.settingSources,
      // The worker's folder exactly, as the terminal launch reads it.
      environment: false,
      // Supply the effective folder even when unset, so the admission
      // provider cannot fall back to a different process-level override.
      claudeConfigDir: effectiveClaudeConfigDir(
        env.claudeConfigDir,
        request.cwd,
        env.home,
      ),
      ...(env.home !== undefined ? { home: env.home } : {}),
      ...(env.admissionSessionId !== undefined
        ? { sessionId: env.admissionSessionId }
        : {}),
      plugins: [],
    });
    return {
      ...env,
      preToolUse,
      managedSettings: claudeManagedSettingsGuard(),
      ...(claudeModAdmission ? { claudeModAdmission } : {}),
      dispose: () => session.dispose(),
    };
  } catch (error) {
    session.dispose();
    throw error;
  }
}
