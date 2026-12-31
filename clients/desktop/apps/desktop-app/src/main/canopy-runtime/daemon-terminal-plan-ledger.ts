import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOutcomeUnknownError,
  isCanopyAnswer,
  isCanopyInvalidResult,
  isCanopyOutcomeUnknown,
} from '@canopy/core-client/outcome';
import {
  CORE_CHAT_TERMINAL_REVIEW_REVISION,
  type CoreChatInputDeliveryTerminalParams,
  type CoreChatInputDeliveryTerminalResult,
} from '@canopy/protocol/canopy-core';
import { canonicalDaemonChatScope } from '../lib/cowork-migration-map';
import { isElectronDaemonPreForwardRefusal } from './electron-daemon-connection';

const OPERATION = 'core.chat.inputDelivery.terminal';

export type TerminalPlanRequest = Pick<
  CoreChatInputDeliveryTerminalParams,
  'scope' | 'chatId' | 'inputId' | 'mutationId' | 'input'
> & { readonly mainProcessId: string };

export interface TerminalPlanSession {
  readonly signal: AbortSignal;
  readonly client: {
    readonly signal: AbortSignal;
    readonly manifest: {
      readonly schemaRevisions?: ReadonlyMap<string, number>;
    };
    instruction(
      name: typeof OPERATION,
      params: CoreChatInputDeliveryTerminalParams,
    ): Promise<CoreChatInputDeliveryTerminalResult>;
  };
  readonly lease: {
    readonly state: string;
    readonly lease: { readonly leaseId: string } | null;
  };
}

export interface TerminalPlanLedger {
  connect(): Promise<void>;
  schemaRevision(): number;
  leaseId(): string | undefined;
  send(
    request: TerminalPlanRequest,
  ): Promise<CoreChatInputDeliveryTerminalResult>;
}

function mayHaveRun(error: unknown, connection: AbortSignal): boolean {
  if (isElectronDaemonPreForwardRefusal(error)) return false;
  if (isCanopyAnswer(error)) return isCanopyOutcomeUnknown(error);
  return (
    connection.aborted ||
    isCanopyInvalidResult(error) ||
    (error instanceof CanopyClientError &&
      error.payload.retry.kind === 'same_idempotency_key')
  );
}

export function createTerminalPlanLedger(
  open: () => Promise<TerminalPlanSession>,
): TerminalPlanLedger {
  let session: TerminalPlanSession | undefined;
  let opening: Promise<TerminalPlanSession> | undefined;
  const connected = async (): Promise<TerminalPlanSession> => {
    if (session && !session.signal.aborted) return session;
    if (opening) return opening;
    try {
      opening = open();
      session = await opening;
      return session;
    } finally {
      opening = undefined;
    }
  };
  return {
    connect: async () => {
      await connected();
    },
    schemaRevision() {
      try {
        return session?.client.manifest.schemaRevisions?.get(OPERATION) ?? 0;
      } catch {
        return 0;
      }
    },
    leaseId() {
      const lease = session?.signal.aborted ? undefined : session?.lease;
      return lease?.state === 'active' ? lease.lease?.leaseId : undefined;
    },
    async send(request) {
      const { client } = await connected();
      if (
        request.input.action === 'retain' &&
        request.input.plan?.reviewRequestId !== undefined &&
        (client.manifest.schemaRevisions?.get(OPERATION) ?? 0) <
          CORE_CHAT_TERMINAL_REVIEW_REVISION
      )
        throw new Error('The service cannot retain a plan review.');
      try {
        return await client.instruction(OPERATION, {
          ...request,
          scope: canonicalDaemonChatScope(request.scope),
          _meta: { idempotencyKey: request.mutationId },
        });
      } catch (error) {
        if (mayHaveRun(error, client.signal))
          throw new CanopyOutcomeUnknownError();
        throw error;
      }
    },
  };
}
