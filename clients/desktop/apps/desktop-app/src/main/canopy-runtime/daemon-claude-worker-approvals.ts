import { randomUUID } from 'node:crypto';
import { BRAND } from '@canopy/brand/current';
import type { ApprovalRule } from '@canopy/desktop-shared/types';
import {
  decideClaudeHostToolUse,
  type ClaudeHostToolGuardPolicy,
} from '@canopy/desktop-shared/node/claude/claude-worker/claude-host-tool-guard';
import {
  CANOPY_INJECTED_TOOL_REGISTRY,
  LEDGER_INJECTED_TOOL_KEYS,
} from '@canopy/execution-engine/lib/canopy-injected-tools';
import {
  WORKER_AGENT_CLAUDE_WORKER_APPROVAL_SESSIONS_MAX,
  type WorkerAgentClaudeWorkerApprovalAllowance,
  type WorkerAgentHostRequest,
  type WorkerAgentHostResult,
} from '@canopy/protocol/canopy-core';
import {
  createApprovalSession,
  type ApprovalSessionHandle,
} from '../approvals/approval-service';

/*
 * Claude worker tool approvals for core-daemon (CAN-9909 B2). The daemon's
 * Claude worker asks over `worker.agent.hostRequests`; this answers with the
 * shared approval service and the host tool guard the desktop worker
 * service's own PreToolUse hook uses, unchanged.
 *
 * - One unattended session per open worker session: no window (a check that
 *   would prompt is denied), not a chat turn, and no chat transcript to write
 *   (no safety receipts, no turn timer pauses). Its chat key is its own, so
 *   it is never a chat's approval handle (a chat's Canopy actions and mode
 *   changes never reach it). It reads the approval rules the desktop worker
 *   reads and writes none; the service records its usual approval
 *   diagnostics, as for the desktop worker.
 * - Session rules come only from a fixed list (the worker service's own
 *   seeds); the daemon never names a rule target.
 * - Fail closed: a check for a session not open here is denied, and the
 *   owner drops every session when its subscription to the daemon ends.
 *
 * The daemon's Claude worker runner raises these requests. Once this
 * desktop's subscription ends, the daemon denies its sessions' calls itself
 * with `approval_unavailable` (CAN-10779).
 */

/** The worker service's defaults for a launch with no workspace. */
const WORKER_DEFAULT_PROJECT_ID = 'workers';
const WORKER_DEFAULT_WORKTREE_ID = 'workers';
const SESSION_KEY_PREFIX = 'daemon-claude-worker:';
const MESSAGE_MAX = 1_024;
const UNKNOWN_SESSION_MESSAGE = 'Approval session is unavailable.';
const FAILED_MESSAGE = 'Approval check failed; denied by default.';

type ApprovalRequest = Extract<
  WorkerAgentHostRequest['request'],
  { kind: `claudeWorker.approval.${string}` }
>;

interface OpenSession {
  readonly handle: ApprovalSessionHandle;
  readonly policy: ClaudeHostToolGuardPolicy;
}

const sessions = new Map<string, OpenSession>();

/** A session rule allowing one tool on the worker's injected server. */
function allowWorkerMcpTool(tool: string): ApprovalRule {
  return {
    id: randomUUID(),
    behavior: 'allow',
    target: { kind: 'mcp', server: BRAND.tools.namespace, tool },
    createdAt: new Date().toISOString(),
    origin: 'settings',
  };
}

/** The rules the desktop worker service seeds for the same launch. */
async function sessionRules(
  allowances: readonly WorkerAgentClaudeWorkerApprovalAllowance[],
): Promise<ApprovalRule[]> {
  const allowed = new Set(allowances);
  // Loaded only when asked for: the agent action module's graph is large.
  const pipelineAgentActionKeys = allowed.has('pipelineAgentActions')
    ? (await import('../canopy-tools/pipeline-agent-actions'))
        .PIPELINE_AGENT_ACTION_TOOL_KEYS
    : [];
  return [
    ...(allowed.has('toolSearch')
      ? [
          {
            id: randomUUID(),
            behavior: 'allow',
            target: { kind: 'tool', toolName: 'ToolSearch' },
            createdAt: new Date().toISOString(),
            origin: 'settings',
          } satisfies ApprovalRule,
        ]
      : []),
    ...(allowed.has('reportStructuredResult')
      ? [allowWorkerMcpTool('ReportStructuredResult')]
      : []),
    ...(allowed.has('ledgerTools')
      ? LEDGER_INJECTED_TOOL_KEYS.map((key) =>
          allowWorkerMcpTool(CANOPY_INJECTED_TOOL_REGISTRY[key].displayName),
        )
      : []),
    ...pipelineAgentActionKeys.map((key) =>
      allowWorkerMcpTool(CANOPY_INJECTED_TOOL_REGISTRY[key].displayName),
    ),
  ];
}

function bounded(message: string | undefined): string | undefined {
  const trimmed = message?.trim();
  return trimmed ? trimmed.slice(0, MESSAGE_MAX) : undefined;
}

function denial(message: string): WorkerAgentHostResult {
  return {
    status: 'claudeWorker.approval.decision',
    decision: 'deny',
    message,
  };
}

/** Answers one `claudeWorker.approval.*` request. */
export async function answerDaemonClaudeWorkerApproval(
  request: ApprovalRequest,
  /** Aborted when the request is withdrawn or its subscription ends. */
  signal?: AbortSignal,
): Promise<WorkerAgentHostResult> {
  switch (request.kind) {
    case 'claudeWorker.approval.open': {
      if (sessions.has(request.workerSessionId))
        throw new Error('This Claude worker approval session is already open.');
      if (sessions.size >= WORKER_AGENT_CLAUDE_WORKER_APPROVAL_SESSIONS_MAX)
        throw new Error('Too many Claude worker approval sessions are open.');
      const sessionKey = `${SESSION_KEY_PREFIX}${request.workerSessionId}`;
      const rules = await sessionRules(request.allowances);
      // Withdrawn, or its daemon went away, while the rules loaded: a
      // session now would belong to no one.
      signal?.throwIfAborted();
      // Re-checked after the wait: two opens of one id raced.
      if (sessions.has(request.workerSessionId))
        throw new Error('This Claude worker approval session is already open.');
      if (sessions.size >= WORKER_AGENT_CLAUDE_WORKER_APPROVAL_SESSIONS_MAX)
        throw new Error('Too many Claude worker approval sessions are open.');
      const handle = createApprovalSession({
        sessionKey,
        projectId: request.workspaceId ?? WORKER_DEFAULT_PROJECT_ID,
        worktreeId: request.worktreeId ?? WORKER_DEFAULT_WORKTREE_ID,
        // Never a real chat's key: see above.
        chatId: sessionKey,
        // A worker, as the desktop worker's route declares (CAN-10162 C4).
        chatTurn: false,
        provider: 'claude',
        workspaceRoot: request.cwd,
        mode: request.mode,
        sessionRules: rules,
        // Unattended: an unexpected prompt fails closed.
        getWindow: () => null,
        // No chat transcript: nothing is written for a worker's checks.
        trackChatTurn: false,
      });
      sessions.set(request.workerSessionId, {
        handle,
        policy: {
          planMode: request.planMode,
          fullAccess: request.mode === 'full-access',
          cwd: request.cwd,
        },
      });
      return { status: 'claudeWorker.approval.opened' };
    }
    case 'claudeWorker.approval.check': {
      const session = sessions.get(request.workerSessionId);
      if (!session) return denial(UNKNOWN_SESSION_MESSAGE);
      let output: Awaited<ReturnType<typeof decideClaudeHostToolUse>>;
      try {
        output = await decideClaudeHostToolUse(
          session.handle,
          {
            tool_name: request.toolName,
            tool_input: request.toolInput,
            ...(request.toolUseId !== undefined
              ? { tool_use_id: request.toolUseId }
              : {}),
          },
          session.policy,
        );
      } catch {
        return denial(FAILED_MESSAGE);
      }
      // Closed while the check ran: nothing it allowed still stands.
      if (sessions.get(request.workerSessionId) !== session)
        return denial(UNKNOWN_SESSION_MESSAGE);
      const { permissionDecision, permissionDecisionReason } =
        output.hookSpecificOutput;
      if (permissionDecision === 'allow')
        return { status: 'claudeWorker.approval.decision', decision: 'allow' };
      const message =
        bounded(permissionDecisionReason) ??
        bounded(output.stopReason) ??
        FAILED_MESSAGE;
      return {
        status: 'claudeWorker.approval.decision',
        decision: 'deny',
        message,
        ...(output.continue === false ? { stopTurn: true } : {}),
      };
    }
    case 'claudeWorker.approval.close': {
      const session = sessions.get(request.workerSessionId);
      sessions.delete(request.workerSessionId);
      session?.handle.dispose();
      return { status: 'claudeWorker.approval.closed' };
    }
  }
}

/**
 * Opens a session, and returns how to drop exactly that session if the
 * daemon never learns it opened. A later session under the same worker id
 * (after a reconnect replays the open) is never touched.
 */
export async function openDaemonClaudeWorkerApproval(
  request: Extract<ApprovalRequest, { kind: 'claudeWorker.approval.open' }>,
  signal?: AbortSignal,
): Promise<{ result: WorkerAgentHostResult; release: () => void }> {
  const result = await answerDaemonClaudeWorkerApproval(request, signal);
  const opened = sessions.get(request.workerSessionId);
  return {
    result,
    release: (): void => {
      if (!opened || sessions.get(request.workerSessionId) !== opened) return;
      sessions.delete(request.workerSessionId);
      opened.handle.dispose();
    },
  };
}

/** Drops every session: the daemon that opened them is gone or replaced. */
export function disposeDaemonClaudeWorkerApprovals(): void {
  const open = [...sessions.values()];
  sessions.clear();
  for (const session of open) session.handle.dispose();
}
