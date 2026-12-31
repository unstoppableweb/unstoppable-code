import type { BrowserWindow } from 'electron';
import { requestSecrets } from '../agent-secrets/request-secrets';
import type { AgentBrokerPort } from '../agents/agent-broker-port';
import { createApprovalSession } from '../approvals/approval-service';
import { requestAnswersFromRenderer } from '../canopy-tools/session-runtime';

/*
 * Electron main's window-backed broker (CAN-9909, Lane 3 PR 2). CAN-6995 S4
 * backs the same port with core's approval and question brokers.
 */

/** The broker over Electron main's window accessor. */
export function windowAgentBrokerPort(
  getWindow: () => BrowserWindow | null,
): AgentBrokerPort {
  return {
    createApprovalSession: (input) =>
      createApprovalSession({ ...input, getWindow }),
    requestUserAnswers: (request) =>
      requestAnswersFromRenderer({ ...request, getWindow }),
    requestSecrets: (host, input, options) =>
      requestSecrets({ ...host, getWindow }, input, options),
  };
}
