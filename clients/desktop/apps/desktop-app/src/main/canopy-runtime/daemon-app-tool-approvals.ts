import type { WorkerAgentAppToolRunRequest } from '@canopy/protocol/canopy-core';
import type { AgentBrokerPort } from '../agents/agent-broker-port';
import { registerApprovalSession } from '../approvals/approval-session-registry';
import { callerBoundingApprovalMode } from '../approvals/live-approval-modes';
import type {
  ChatTurnApprovalAuthority,
  ChatTurnApprovalTarget,
} from '../lib/chat-turn-approval-authority';

type ApprovalBroker = Pick<AgentBrokerPort, 'createApprovalSession'>;
type AuthorityReader = typeof readDaemonTurnAuthority;

export async function readDaemonTurnAuthority(
  target: ChatTurnApprovalTarget,
): Promise<ChatTurnApprovalAuthority> {
  const [{ withMainHostedChatReads }, { resolveChatTurnApprovalAuthority }] =
    await Promise.all([
      import('../lib/chat-tabs-reader'),
      import('../lib/chat-turn-approval-authority'),
    ]);
  return withMainHostedChatReads(target, () =>
    resolveChatTurnApprovalAuthority(
      { ...target, runsInCoreDaemon: true },
      { checkAdmission: false },
    ),
  );
}

interface SharedApprovals {
  readonly opened: Promise<() => void>;
  calls: number;
}

const approvalsByTurn = new Map<string, SharedApprovals>();

async function openApprovals(
  request: WorkerAgentAppToolRunRequest,
  broker: ApprovalBroker,
  readAuthority: AuthorityReader,
): Promise<() => void> {
  const { projectId, worktreeId, chatId, messageId } = request;
  const { approvalMode, sessionApprovalRules } = await readAuthority({
    projectId,
    worktreeId,
    chatId,
    userMessageId: messageId,
    approvalMode: request.approvalMode,
  });
  const session = broker.createApprovalSession({
    sessionKey: `daemon-app-tools:${chatId}:${messageId}`,
    projectId,
    worktreeId,
    chatId,
    chatTurn: true,
    provider: 'claude',
    workspaceRoot: request.cwd,
    mode: approvalMode,
    sessionRules: sessionApprovalRules,
    getTurnUserMessageId: () => messageId,
  });
  const narrowed = (): typeof session => {
    session.setMode(
      callerBoundingApprovalMode(projectId, worktreeId, chatId, approvalMode),
    );
    return session;
  };
  const unregister = registerApprovalSession(projectId, worktreeId, chatId, {
    check: (check, display) => narrowed().check(check, display),
    evaluate: async (check) => (await narrowed().evaluate?.(check)) ?? 'deny',
    reevaluatePendingApprovals: () => Promise.resolve(),
  });
  return () => {
    unregister();
    session.dispose();
  };
}

export async function joinDaemonTurnApprovals(
  request: WorkerAgentAppToolRunRequest,
  signal: AbortSignal,
  broker: ApprovalBroker,
  readAuthority: AuthorityReader,
): Promise<() => void> {
  signal.throwIfAborted();
  const { projectId, worktreeId, chatId, messageId, cwd } = request;
  const key = JSON.stringify([projectId, worktreeId, chatId, messageId, cwd]);
  const shared = approvalsByTurn.get(key) ?? {
    opened: openApprovals(request, broker, readAuthority),
    calls: 0,
  };
  approvalsByTurn.set(key, shared);
  shared.calls += 1;
  let left = false;
  const leave = (): void => {
    if (left) return;
    left = true;
    signal.removeEventListener('abort', leave);
    shared.calls -= 1;
    if (shared.calls > 0) return;
    approvalsByTurn.delete(key);
    void shared.opened.then(
      (close) => close(),
      () => undefined,
    );
  };
  signal.addEventListener('abort', leave, { once: true });
  try {
    await shared.opened;
    signal.throwIfAborted();
  } catch (error) {
    leave();
    throw error;
  }
  return leave;
}
