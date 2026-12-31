import type { McpQuestionAnswer } from '@canopy/desktop-shared/types';
import type { requestSecrets } from '../agent-secrets/request-secrets';
import type {
  ApprovalSessionContext,
  ApprovalSessionHandle,
} from '../approvals/approval-service';
import type { requestAnswersFromRenderer } from '../canopy-tools/session-runtime';

export type BrokerApprovalSessionInput = Omit<
  ApprovalSessionContext,
  'getWindow'
>;
export type BrokerUserAnswersRequest = Omit<
  Parameters<typeof requestAnswersFromRenderer>[0],
  'getWindow'
>;
type RequestSecretsArgs = Parameters<typeof requestSecrets>;
export type BrokerSecretsHost = Omit<RequestSecretsArgs[0], 'getWindow'>;

/**
 * Approvals, questions and secret requests an agent session raises: the
 * decisions core brokers (ADR 22a rule 1), apart from presentation. Electron
 * main backs the broker with its window; CAN-6995 S4 backs it with core's
 * approval and question brokers.
 */
export interface AgentBrokerPort {
  readonly createApprovalSession: (
    input: BrokerApprovalSessionInput,
  ) => ApprovalSessionHandle;
  readonly requestUserAnswers: (
    request: BrokerUserAnswersRequest,
  ) => Promise<McpQuestionAnswer[]>;
  readonly requestSecrets: (
    host: BrokerSecretsHost,
    input: RequestSecretsArgs[1],
    options?: RequestSecretsArgs[2],
  ) => ReturnType<typeof requestSecrets>;
}
