import type { HookCallback, Settings } from '@anthropic-ai/claude-agent-sdk';
import type { ClaudeModAdmissionLaunch } from '../plugins/claude-mod-admission';
import type { PipelineLedgerSubprocessTools } from '../pipelines/executor/types';

/*
 * The displaced Claude launch gate's contract (CAN-9909). When a build turns
 * Claude terminal workers off, every Claude launch a worker would have run
 * (a structured helper, the PR generator, a worktree summary, a workflow's
 * agent-prompt or agent-resume step) asks the host's one gate for the
 * worker's launch configuration, or is refused. The gate lives in the host
 * (Electron main); this module holds what the engine needs to ask and to
 * apply the answer.
 */

/** Which displaced launch asks the gate. */
export type DisplacedClaudeLaunchSite =
  | 'structured_helper'
  | 'pr_generation'
  | 'worktree_summary'
  | 'workflow_step'
  | 'agent_resume'
  /** A chat title, archive or handoff summary (text only, no tools). */
  | 'text_helper';

/** Why the gate refused a displaced launch. */
export type DisplacedClaudeLaunchRefusal =
  /** The worker checked tools with the host's approvals; this caller can't. */
  | 'host_approval_unavailable'
  /** The worker's Claude config folder can't be read for this launch. */
  | 'claude_config_unresolved'
  /** The resume input does not identify a single session. */
  | 'session_id_ambiguous'
  /** The runtime has no gate at all. */
  | 'host_gate_unavailable';

const REFUSAL_MESSAGES: Record<DisplacedClaudeLaunchRefusal, string> = {
  host_approval_unavailable:
    "This Claude launch needs the app's tool approvals, which only a Claude terminal worker applies, and Claude terminal workers are off on this build.",
  claude_config_unresolved:
    "This Claude launch can't use the Claude config folder a Claude terminal worker would have used, and Claude terminal workers are off on this build.",
  session_id_ambiguous:
    "Couldn't resume Claude. Specify one session_id that matches the session to resume.",
  host_gate_unavailable:
    "This Claude launch needs the app's launch checks for a Claude terminal worker, which aren't available here, and Claude terminal workers are off on this build.",
};

/** A displaced Claude launch the host's gate refused (CAN-9909). */
export class DisplacedClaudeLaunchRefusedError extends Error {
  constructor(
    readonly reason: DisplacedClaudeLaunchRefusal,
    readonly site: DisplacedClaudeLaunchSite,
  ) {
    super(REFUSAL_MESSAGES[reason]);
    this.name = 'DisplacedClaudeLaunchRefusedError';
  }
}

export interface DisplacedClaudeLaunchRequest {
  readonly site: DisplacedClaudeLaunchSite;
  /** The workspace and worktree whose terminal environment the worker used. */
  readonly projectId?: string;
  readonly worktreeId?: string;
  readonly cwd: string;
  /** Full access (dangerous_all): the worker allowed every tool. */
  readonly fullAccess: boolean;
  /** Plan mode: the worker allowed read-only tools only. */
  readonly planMode?: boolean;
  /**
   * The caller runs Claude in this process and can attach the host's tool
   * hook. A workflow step's action child can't.
   */
  readonly inProcessToolGuard: boolean;
  /**
   * The host's own routing for this launch (AI credits, account proxy,
   * Ollama), as the worker received it. Never a workflow or step value.
   */
  readonly trustedEnvOverride?: Readonly<Record<string, string>>;
  /** The Claude session the launch resumes, whose recorded Mods are re-checked. */
  readonly sessionId?: string;
  /** A workflow step's execution, which its agent action calls act for. */
  readonly executionId?: string;
}

/** The worker's launch environment, as the gate resolved it. */
export interface DisplacedClaudeLaunchEnv {
  /** The worker's config folder and home, for Mod admission. */
  readonly claudeConfigDir?: string;
  readonly home?: string;
  /** Complete managed terminal environment including trusted launch overrides. */
  readonly env: Readonly<Record<string, string>>;
  /** The session whose recorded Mods admission must re-check. */
  readonly admissionSessionId?: string;
}

/**
 * The host-owned preferences a workflow step's worker applied (CAN-9909):
 * read by the host, never from a workflow, job, step or input env.
 */
export interface DisplacedClaudeStepHostPreferences {
  /** Local Memory: suppress Claude's native auto-memory when on. */
  readonly localMemoryEnabled: boolean;
  /** The saved pipelines Global Instructions, serialized, when any are set. */
  readonly pipelinesGlobalInstructions?: string;
}

/** What a displaced workflow step's launch gets from the gate. */
export interface DisplacedClaudeStepLaunch extends DisplacedClaudeLaunchEnv {
  readonly hostPreferences: DisplacedClaudeStepHostPreferences;
  /**
   * The values the workspace terminal profile marks secret, which the
   * launch env may carry. The step masks each in its output.
   */
  readonly terminalSecretValues: readonly string[];
  /**
   * The worker's agent action tools (SearchActions and DispatchAction) for a
   * full-access step in a project, which the worker served independently of
   * the Ledger: a host route the step uses when no Ledger route opened.
   * Absent when the worker would not have served them. The step closes the
   * route when its action ends.
   */
  readonly openAgentActionTools?: (
    cwd: string,
  ) => Promise<DisplacedClaudeAgentActionRoute>;
  /**
   * The worker's strict launch-time credential read: the stored GitHub PAT
   * as GH_TOKEN, none when none is saved, or a fixed error when a saved one
   * can't be read. The step calls it right before spawning the action and
   * masks every returned value in its output.
   */
  readonly readLaunchSecretEnv: () => Readonly<Record<string, string>>;
}

/** A displaced step's agent action route, served by the host (CAN-9909). */
export interface DisplacedClaudeAgentActionRoute extends PipelineLedgerSubprocessTools {
  /** Unregisters the route and ends its approval session. */
  readonly close: () => void;
}

/** What an in-process helper launch gets: the worker's tool checks too. */
export interface DisplacedClaudeHelperLaunch extends DisplacedClaudeLaunchEnv {
  /** The host's approval hook, bound to an approval session. */
  readonly preToolUse: HookCallback;
  readonly managedSettings: Settings;
  readonly claudeModAdmission?: ClaudeModAdmissionLaunch;
  /** Ends the launch's approval session. */
  readonly dispose: () => void;
}

// Acquire and dispose a separate launch for every SDK attempt. The first
// attempt may create the session whose recorded Mods the next one reloads.
export type AdmitDisplacedClaudeHelper = (
  sessionId: string | undefined,
) => Promise<DisplacedClaudeHelperLaunch>;
