import type {
  CoreChatTurnRunAuditAckResult,
  CoreChatTurnRunAuditFramesResult,
  CoreChatTurnRunAuditListResult,
} from '@canopy/protocol/canopy-core';
import type {
  DaemonChatTurnImport,
  EndedDaemonRun,
} from '../observability/daemon-chat-turn';
import type { ObservabilityService } from '../observability/service';

export interface DaemonChatTurnAuditCalls {
  list(): Promise<CoreChatTurnRunAuditListResult>;
  frames(
    turnRunId: string,
    after: number,
  ): Promise<CoreChatTurnRunAuditFramesResult>;
  ack(turnRunId: string): Promise<CoreChatTurnRunAuditAckResult>;
}

export interface DaemonChatTurnAuditImportOptions {
  readonly calls: DaemonChatTurnAuditCalls;
  readonly observability: () => Pick<
    ObservabilityService,
    'recordDaemonChatTurn'
  >;
  readonly worktreeExists: (run: EndedDaemonRun) => Promise<boolean>;
  readonly chatFacts: (
    run: EndedDaemonRun,
  ) => Promise<DaemonChatTurnImport['start']>;
  readonly now?: () => number;
  readonly onError?: (error: unknown) => void;
}

export interface DaemonChatTurnAuditImport {
  sync(): Promise<boolean>;
}
