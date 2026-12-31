import {
  redactSecrets,
  SECRET_ASSIGNMENT_KEYS_SOURCE,
} from '@canopy/execution-engine/lib/redaction';
import type {
  ReachBackApprovalDecision,
  ReachBackApprovalRequest,
} from '@canopy/core-runtime/node/mcp-host-requests';
import {
  CLOUD_REACH_BACK_APPROVAL_PROJECT_ID,
  type ApprovalRule,
} from '@canopy/desktop-shared/types';
import type {
  ApprovalSessionContext,
  ApprovalSessionHandle,
} from '../../approvals/approval-service';
import type { SendableBrowserWindow } from '../../lib/window-send';

export const REACH_BACK_APPROVAL_TIMEOUT_MS = 120_000;
const SUMMARY_LIMIT = 300;
const SCOPE = CLOUD_REACH_BACK_APPROVAL_PROJECT_ID;

export interface ReachBackApprover {
  ask(request: ReachBackApprovalRequest): Promise<ReachBackApprovalDecision>;
  dispose(): void;
}

const SECRET_KEY = new RegExp(SECRET_ASSIGNMENT_KEYS_SOURCE, 'i');
const MASK_DEPTH_LIMIT = 32;

function maskSecretKeys(value: unknown, depth = 0): unknown {
  if (depth > MASK_DEPTH_LIMIT) return '<redacted>';
  if (Array.isArray(value))
    return value.map((item) => maskSecretKeys(item, depth + 1));
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        SECRET_KEY.test(key) ? '<redacted>' : maskSecretKeys(item, depth + 1),
      ]),
    );
  return value;
}

export function argumentSummary(value: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(maskSecretKeys(value)) ?? '';
  } catch {
    text = '';
  }
  const redacted = redactSecrets(text.replace(/\s+/g, ' '));
  return redacted.length <= SUMMARY_LIMIT
    ? redacted
    : `${redacted.slice(0, SUMMARY_LIMIT - 1)}…`;
}

function windowCanShow(window: SendableBrowserWindow | null): boolean {
  return (
    window !== null &&
    !window.isDestroyed() &&
    !window.webContents.isDestroyed()
  );
}

export function createReachBackApprover(deps: {
  readonly getWindow: () => SendableBrowserWindow | null;
  readonly createSession: (
    context: ApprovalSessionContext,
  ) => ApprovalSessionHandle;
  readonly timeoutMs?: number;
}): ReachBackApprover {
  const timeoutMs = deps.timeoutMs ?? REACH_BACK_APPROVAL_TIMEOUT_MS;
  const sessionRules: ApprovalRule[] = [];
  const session = deps.createSession({
    sessionKey: SCOPE,
    projectId: SCOPE,
    worktreeId: SCOPE,
    chatId: SCOPE,
    chatTurn: false,
    provider: 'claude',
    workspaceRoot: SCOPE,
    mode: 'ask',
    sessionRules,
    getWindow: deps.getWindow,
    promptTimeoutMs: timeoutMs,
    trackChatTurn: false,
  });

  return {
    async ask(request) {
      if (!windowCanShow(deps.getWindow())) return 'no_window';
      let timedOut = false;
      const timer = new AbortController();
      const handle = setTimeout(() => {
        timedOut = true;
        timer.abort();
      }, timeoutMs);
      const chat = request.chat?.title ?? 'A cloud chat';
      try {
        const outcome = await session.check(
          { kind: 'tool', toolName: `${SCOPE}:${request.requestId}` },
          {
            signal: AbortSignal.any([timer.signal, request.signal]),
            title:
              request.toolName === null
                ? `${chat} wants to start the ${request.serverName} server on this computer`
                : `${chat} wants to run ${request.toolName} on this computer`,
            description:
              request.toolName === null
                ? 'It runs here until the chat is done with it or stays idle for 10 minutes.'
                : `From the ${request.serverName} server. It runs here and its result goes to the cloud chat.`,
            details: {
              kind: 'tool',
              toolName: request.toolName ?? request.serverName,
              inputSummary: argumentSummary(request.arguments),
            },
          },
        );
        if (timedOut) return 'approval_timeout';
        if (outcome.decision === 'allow') return 'asked_allowed';
        return windowCanShow(deps.getWindow()) ? 'asked_denied' : 'no_window';
      } catch {
        return timedOut ? 'approval_timeout' : 'asked_denied';
      } finally {
        clearTimeout(handle);
        sessionRules.length = 0;
      }
    },
    dispose() {
      session.dispose();
    },
  };
}
