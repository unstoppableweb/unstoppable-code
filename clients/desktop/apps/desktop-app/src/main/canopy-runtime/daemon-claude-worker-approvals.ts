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

function allowWorkerMcpTool(tool: string): ApprovalRule {
  return {
    id: randomUUID(),
    behavior: 'allow',
    target: { kind: 'mcp', server: BRAND.tools.namespace, tool },
    createdAt: new Date().toISOString(),
    origin: 'settings',
  };
}

async function sessionRules(
  allowances: readonly WorkerAgentClaudeWorkerApprovalAllowance[],
): Promise<ApprovalRule[]> {
  const allowed = new Set(allowances);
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

export async function answerDaemonClaudeWorkerApproval(
  request: ApprovalRequest,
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
      signal?.throwIfAborted();
      if (sessions.has(request.workerSessionId))
        throw new Error('This Claude worker approval session is already open.');
      if (sessions.size >= WORKER_AGENT_CLAUDE_WORKER_APPROVAL_SESSIONS_MAX)
        throw new Error('Too many Claude worker approval sessions are open.');
      const handle = createApprovalSession({
        sessionKey,
        projectId: request.workspaceId ?? WORKER_DEFAULT_PROJECT_ID,
        worktreeId: request.worktreeId ?? WORKER_DEFAULT_WORKTREE_ID,
        chatId: sessionKey,
        chatTurn: false,
        provider: 'claude',
        workspaceRoot: request.cwd,
        mode: request.mode,
        sessionRules: rules,
        getWindow: () => null,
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

export function disposeDaemonClaudeWorkerApprovals(): void {
  const open = [...sessions.values()];
  sessions.clear();
  for (const session of open) session.handle.dispose();
}
