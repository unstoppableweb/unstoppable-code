import type { BrowserWindow } from 'electron';
import { requestSecrets } from '../agent-secrets/request-secrets';
import type { AgentBrokerPort } from '../agents/agent-broker-port';
import { createApprovalSession } from '../approvals/approval-service';
import { guardUnreadSessionRules } from '../approvals/unread-session-rules';
import { requestAnswersFromRenderer } from '../canopy-tools/session-runtime';

export function windowAgentBrokerPort(
  getWindow: () => BrowserWindow | null,
): AgentBrokerPort {
  return {
    createApprovalSession: (input) =>
      guardUnreadSessionRules(
        input,
        createApprovalSession({ ...input, getWindow }),
      ),
    requestUserAnswers: (request) =>
      requestAnswersFromRenderer({ ...request, getWindow }),
    requestSecrets: (host, input, options) =>
      requestSecrets({ ...host, getWindow }, input, options),
  };
}
