import { BRAND } from '@canopy/brand/current';
import type { HookCallback, Settings } from '@anthropic-ai/claude-agent-sdk';
import { sanitizeManagedBaseEnv } from '@canopy/core-runtime/node/terminal/managed-env';
import { brandEnvCandidates } from '@canopy/execution-engine/brand/env';
import {
  claudeChildHome,
  type ClaudeModAdmissionLaunch,
} from '../plugins/claude-mod-admission';
import type { PipelineLedgerSubprocessTools } from '../pipelines/executor/types';

export type DisplacedClaudeLaunchSite =
  | 'structured_helper'
  | 'pr_generation'
  | 'worktree_summary'
  | 'workflow_step'
  | 'agent_resume'
  | 'text_helper';

export type DisplacedClaudeLaunchRefusal =
  | 'host_approval_unavailable'
  | 'claude_config_unresolved'
  | 'session_id_ambiguous'
  | 'host_gate_unavailable';

const REFUSAL_MESSAGES: Record<DisplacedClaudeLaunchRefusal, string> = {
  host_approval_unavailable:
    "This Claude launch needs the app's tool approvals, which only a Claude terminal worker applies, and Claude terminal workers are off on this build.",
  claude_config_unresolved:
    "This Claude launch can't use the Claude config folder a Claude terminal worker would have used, and Claude terminal workers are off on this build.",
  session_id_ambiguous:
    "Couldn't resume Claude. Specify one session_id that matches the session to resume.",
  host_gate_unavailable:
    "This Claude launch needs the app's launch checks for a Claude terminal worker, which aren't available here or couldn't read your settings and environment variables, and Claude terminal workers are off on this build.",
};

const STEP_APPROVAL_MESSAGES: Partial<
  Record<DisplacedClaudeLaunchSite, string>
> = {
  workflow_step: `Couldn't start this Claude step because Claude terminal workers are off. In Settings > Providers > Claude, set Workflow steps to ${BRAND.displayName}, or set the step's Tools to Full access (permission_preset: dangerous_all).`,
  agent_resume: `Couldn't resume this Claude session because Claude terminal workers are off. In Settings > Providers > Claude, set Workflow steps to ${BRAND.displayName}, or give the step full access (permission_preset: dangerous_all).`,
};

export class DisplacedClaudeLaunchRefusedError extends Error {
  constructor(
    readonly reason: DisplacedClaudeLaunchRefusal,
    readonly site: DisplacedClaudeLaunchSite,
  ) {
    super(
      (reason === 'host_approval_unavailable'
        ? STEP_APPROVAL_MESSAGES[site]
        : undefined) ?? REFUSAL_MESSAGES[reason],
    );
    this.name = 'DisplacedClaudeLaunchRefusedError';
  }
}

export interface DisplacedClaudeLaunchRequest {
  readonly site: DisplacedClaudeLaunchSite;
  readonly projectId?: string;
  readonly worktreeId?: string;
  readonly cwd: string;
  readonly fullAccess: boolean;
  readonly planMode?: boolean;
  readonly inProcessToolGuard: boolean;
  readonly trustedEnvOverride?: Readonly<Record<string, string>>;
  readonly sessionId?: string;
  readonly executionId?: string;
}

export interface DisplacedClaudeLaunchEnv {
  readonly claudeConfigDir?: string;
  readonly home?: string;
  readonly env: Readonly<Record<string, string>>;
  readonly admissionSessionId?: string;
}

export interface DisplacedClaudeStepHostPreferences {
  readonly localMemoryEnabled: boolean;
  readonly pipelinesGlobalInstructions?: string;
}

export interface DisplacedClaudeStepLaunch extends DisplacedClaudeLaunchEnv {
  readonly projectId: string | undefined;
  readonly hostPreferences: DisplacedClaudeStepHostPreferences;
  readonly terminalSecretValues: readonly string[];
  readonly openAgentActionTools?: (
    cwd: string,
    secretValues: () => readonly string[],
  ) => Promise<DisplacedClaudeAgentActionRoute>;
  readonly readLaunchSecretEnv: () =>
    | Readonly<Record<string, string>>
    | Promise<Readonly<Record<string, string>>>;
}

export function buildDisplacedClaudeLaunchEnv(
  layers: readonly Readonly<Record<string, string | undefined>>[],
  windows: boolean,
  sessionId?: string,
): DisplacedClaudeLaunchEnv {
  const env: Record<string, string> = {};
  for (const layer of layers) {
    for (const [key, value] of Object.entries(sanitizeManagedBaseEnv(layer))) {
      if (value !== undefined) env[windows ? key.toUpperCase() : key] = value;
    }
  }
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
  const home = claudeChildHome(env, windows);
  return {
    env,
    ...(claudeConfigDir !== undefined ? { claudeConfigDir } : {}),
    ...(home ? { home } : {}),
    ...(sessionId ? { admissionSessionId: sessionId } : {}),
  };
}

export interface DisplacedClaudeAgentActionRoute extends PipelineLedgerSubprocessTools {
  readonly close: () => void;
}

export interface DisplacedClaudeHelperLaunch extends DisplacedClaudeLaunchEnv {
  readonly preToolUse: HookCallback;
  readonly managedSettings: Settings;
  readonly claudeModAdmission?: ClaudeModAdmissionLaunch;
  readonly dispose: () => void;
}

export type AdmitDisplacedClaudeHelper = (
  sessionId: string | undefined,
) => Promise<DisplacedClaudeHelperLaunch>;
