import type { CoworkFolderMissing } from '@canopy/protocol/canopy-core';
import type { BrowserWindow } from 'electron';
import type {
  ChatCommandRequest,
  ChatCommandExecutionOptions,
  ChatCommandResult,
  ChatStateCommandPort,
  RemoteControlCommandEnvelope,
  RemoteControlEventEnvelope,
} from '@canopy/desktop-shared/types';
import type {
  ExternalAgentSender,
  RemoteControlWorktreeCreateRefusal,
  RemoteControlWorktreeCreateRefusalReason,
} from '@canopy/protocol/remote-control/shell';

export type RemoteControlAdapterFailureCode =
  | 'invalid_payload'
  | 'invalid_target'
  | 'not_found'
  | 'conflict'
  | 'permission_denied'
  | 'not_found_or_firing'
  | 'forbidden'
  | 'execution_failed'
  | 'github_not_connected'
  | 'unsupported_command'
  | RemoteControlWorktreeCreateRefusalReason;

export interface RemoteControlAdapterContext {
  sessionId?: string | null;
  origin?: ExternalAgentSender;
  canArchiveStandaloneChats?: () => boolean;
  confirmArchivePairing?: () => Promise<boolean>;
  canReadAssets?: () => boolean;
  canMutateResources?: () => boolean;
  chatStatePort?: ChatStateCommandPort;
  dispatchChatCommand?: (
    request: ChatCommandRequest,
    options?: ChatCommandExecutionOptions & {
      agentSent?: ExternalAgentSender;
    },
  ) => Promise<ChatCommandResult>;
  getWindow: () => BrowserWindow | null;

  enqueueEvent(event: RemoteControlEventEnvelope): void;

  complete<TResult = unknown>(
    command: RemoteControlCommandEnvelope,
    result?: TResult,
  ): void;

  fail(
    command: RemoteControlCommandEnvelope,
    code: string,
    message: string,
    retryable?: boolean,
    details?: {
      refusal?: RemoteControlWorktreeCreateRefusal;
      coworkFolderMissing?: CoworkFolderMissing;
      response?: { code: string; message: string };
    },
  ): void;
}
