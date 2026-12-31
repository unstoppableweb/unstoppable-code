import { randomUUID } from 'node:crypto';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { runSecretRedactionValues } from '@canopy/core-runtime/node/jira/run-secrets';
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
  buildDisplacedClaudeLaunchEnv,
  DisplacedClaudeLaunchRefusedError,
  type DisplacedClaudeAgentActionRoute,
  type DisplacedClaudeHelperLaunch,
  type DisplacedClaudeLaunchEnv,
  type DisplacedClaudeLaunchRequest,
  type DisplacedClaudeStepLaunch,
} from '@canopy/execution-engine/node/lib/displaced-claude-launch';
import { effectiveClaudeConfigDir } from '@canopy/execution-engine/node/plugins/claude-mod-admission';
import { createApprovalSession } from '../approvals/approval-service';
import { readPreferencesFile } from '../lib/preferences-store';
import { resolveRuntimeEnvironmentSecretValues } from '../lib/user-environment-runtime';
import { pipelineAgentHostPreferences } from '../pipelines/preference-env';
import { desktopTerminalEnvironmentFor } from '../terminal/worker-terminal';

type SettingSource = NonNullable<
  ResolveClaudeModAdmissionLaunchOptions['settingSources']
>[number];
type HookCallback = DisplacedClaudeHelperLaunch['preToolUse'];

const WORKER_DEFAULT_PROJECT_ID = 'workers';
const WORKER_DEFAULT_WORKTREE_ID = 'workers';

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
  return buildDisplacedClaudeLaunchEnv(
    [terminalEnv, request.trustedEnvOverride ?? {}],
    hostOperatingSystem() === 'win32',
    request.sessionId,
  );
}

export async function admitDisplacedClaudeLaunch(
  request: DisplacedClaudeLaunchRequest,
  readLaunchSecretEnv: () => Readonly<Record<string, string>>,
): Promise<DisplacedClaudeStepLaunch> {
  const env = resolveDisplacedClaudeLaunchEnv({
    ...request,
    inProcessToolGuard: false,
  });
  let hostPreferences: DisplacedClaudeStepLaunch['hostPreferences'];
  let terminalSecretValues: readonly string[];
  try {
    hostPreferences = pipelineAgentHostPreferences(await readPreferencesFile());
    terminalSecretValues = resolveRuntimeEnvironmentSecretValues({
      runtime: 'canopy',
      workspaceId: request.projectId ?? WORKER_DEFAULT_PROJECT_ID,
    });
  } catch {
    throw new DisplacedClaudeLaunchRefusedError(
      'host_gate_unavailable',
      request.site,
    );
  }
  const { executionId, projectId } = request;
  const openAgentActionTools =
    request.fullAccess && projectId !== undefined && executionId !== undefined
      ? async (
          cwd: string,
          secretValues: () => readonly string[],
        ): Promise<DisplacedClaudeAgentActionRoute> => {
          const ownValues = [
            ...terminalSecretValues,
            ...Object.values(readLaunchSecretEnv()),
          ].flatMap(runSecretRedactionValues);
          return (
            await import('../pipelines/pipeline-ledger')
          ).openDisplacedPipelineAgentActionRoute({
            executionId,
            projectId,
            ...(request.worktreeId !== undefined
              ? { worktreeId: request.worktreeId }
              : {}),
            cwd,
            reviewSecretValues: () => [...secretValues(), ...ownValues],
          });
        }
      : undefined;
  return {
    ...env,
    projectId,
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
  readonly allowToolSearch?: boolean;
}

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
      environment: false,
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
