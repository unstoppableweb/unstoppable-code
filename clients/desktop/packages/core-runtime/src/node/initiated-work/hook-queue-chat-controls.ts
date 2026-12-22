import {
  canopyJsonValueSchemaNestedWithin,
  CORE_INITIATED_WORK_QUEUED_HOOK_CHAT_KIND,
  isTerminalOperationStatus,
  type CanopyJsonValue,
  type CoreHookQueueChatInterfaceMode,
  type CoreHookQueueChatPayload,
  type OperationRecord,
} from '@canopy/protocol/canopy-core';
import { validateId } from '../identifiers';
import { OperationLedgerRefusedError } from '../operations/ledger/errors';
import type { OperationServicePort } from '../operations/service';
import type { HookQueue, HookQueueEntryRef } from './hook-queue';
import { savedHookQueuePayload } from './hook-queue-portable';
import type { HookQueuePayloadStore } from './hook-queue-store';

/*
 * CAN-9910: daemon-owned queued hook-chat control operations
 * (`core.initiatedWork.queue.chat.{cancel,force,setInterfaceMode}`).
 * core-daemon is the single owner of queued hook-chat state and payload files:
 * - cancel arbitrates through the daemon's operation ledger and asks the owner
 *   host to stop any local pre-exposure launch before committing `cancelled`.
 * - force verifies queued eligibility with in-memory per-queueId and
 *   per-worktree in-flight guards and asks the owner host to start the chat
 *   immediately (its own `markStarting` / `finish` transitions still commit
 *   through the daemon).
 * - setInterfaceMode mutates and persists the canonical payload file under the
 *   daemon's per-queueId lock and synchronizes the owner host's launch
 *   projection so main never writes the queue file directly.
 */

export interface HookQueueChatEditSync {
  readonly revision: number;
  readonly interfaceMode?: CoreHookQueueChatInterfaceMode;
}

export interface HookQueueChatControlHost {
  forceStart(
    ref: HookQueueEntryRef,
    signal?: AbortSignal,
  ): Promise<{ forced: boolean }>;
  syncChatEdit(
    ref: HookQueueEntryRef,
    update: HookQueueChatEditSync,
  ): Promise<{ applied: boolean }>;
}

export interface HookQueueChatControlsOptions {
  readonly operations: OperationServicePort;
  readonly payloads: HookQueuePayloadStore;
  readonly queue: Pick<HookQueue, 'lookup' | 'saveEdit' | 'runSerialized'>;
  readonly checkoutDir: (
    workspaceId: string,
    worktreeId: string,
  ) => Promise<string | null>;
  readonly host: HookQueueChatControlHost;
}

const ACTIVE_STATUSES = ['queued', 'running', 'paused'] as const;
const LIST_PAGE_LIMIT = 200;

const CHAT_PAYLOAD_JSON_SCHEMA = canopyJsonValueSchemaNestedWithin(64);

function toJsonValue(chat: CoreHookQueueChatPayload): CanopyJsonValue {
  const parsed: unknown = JSON.parse(JSON.stringify(chat));
  return CHAT_PAYLOAD_JSON_SCHEMA.parse(parsed);
}

function targetKeyOf(operation: OperationRecord): string | null {
  const { workspaceId, worktreeId } = operation.scope;
  if (!workspaceId || !worktreeId) return null;
  return `${workspaceId}/${worktreeId}`;
}

export class HookQueueChatControls {
  private readonly cancellingQueueIds = new Set<string>();
  private readonly forcingQueueIds = new Set<string>();
  private readonly forcingTargetKeys = new Set<string>();

  constructor(private readonly options: HookQueueChatControlsOptions) {}

  private async findActiveChatByQueueId(
    queueId: string,
  ): Promise<OperationRecord | null> {
    validateId(queueId, 'queueId');
    const saved = await this.options.payloads.read(queueId);
    if (saved.status === 'ok' && saved.entry.kind === 'chat') {
      const lookup = await this.options.queue.lookup(
        'chat',
        queueId,
        saved.entry.runOperationId,
        saved.entry.actionIndex,
      );
      if (lookup.status === 'ended') return null;
      if (lookup.status === 'waiting') {
        const op = await this.options.operations.get(lookup.operationId);
        return op && !isTerminalOperationStatus(op.status) ? op : null;
      }
    }
    let after: { createdAt: string; operationId: string } | undefined;
    for (;;) {
      const page = await this.options.operations.list({
        kinds: [CORE_INITIATED_WORK_QUEUED_HOOK_CHAT_KIND],
        statuses: ACTIVE_STATUSES,
        limit: LIST_PAGE_LIMIT,
        ...(after !== undefined ? { after } : {}),
      });
      const matched = page.items.find(
        (item) => item.receipt.idempotencyKey === queueId,
      );
      if (matched) return matched;
      if (!page.next) return null;
      after = page.next;
    }
  }

  private async findQueuedChatByScope(args: {
    workspaceId: string;
    worktreeId: string;
    chatId: string;
  }): Promise<OperationRecord | null> {
    validateId(args.workspaceId, 'workspaceId');
    validateId(args.worktreeId, 'worktreeId');
    validateId(args.chatId, 'chatId');
    let after: { createdAt: string; operationId: string } | undefined;
    for (;;) {
      const page = await this.options.operations.list({
        kinds: [CORE_INITIATED_WORK_QUEUED_HOOK_CHAT_KIND],
        statuses: ['queued'],
        scope: {
          workspaceId: args.workspaceId,
          worktreeId: args.worktreeId,
          chatId: args.chatId,
        },
        limit: LIST_PAGE_LIMIT,
        ...(after !== undefined ? { after } : {}),
      });
      const matched = page.items.find(
        (item) =>
          item.status === 'queued' &&
          typeof item.receipt.idempotencyKey === 'string' &&
          item.receipt.idempotencyKey.length > 0,
      );
      if (matched) return matched;
      if (!page.next) break;
      after = page.next;
    }
    // Compatibility for entries enqueued before `scope.chatId` was recorded on
    // the daemon operation record: scan queued chats for this worktree and match
    // by the saved payload's `chatId`.
    after = undefined;
    for (;;) {
      const page = await this.options.operations.list({
        kinds: [CORE_INITIATED_WORK_QUEUED_HOOK_CHAT_KIND],
        statuses: ['queued'],
        scope: {
          workspaceId: args.workspaceId,
          worktreeId: args.worktreeId,
        },
        limit: LIST_PAGE_LIMIT,
        ...(after !== undefined ? { after } : {}),
      });
      for (const item of page.items) {
        if (item.status !== 'queued' || item.scope.chatId !== undefined)
          continue;
        const queueId = item.receipt.idempotencyKey;
        if (!queueId) continue;
        const read = await this.options.payloads.read(queueId);
        if (
          read.status === 'ok' &&
          read.entry.kind === 'chat' &&
          read.entry.payload !== null &&
          typeof read.entry.payload === 'object' &&
          !Array.isArray(read.entry.payload) &&
          read.entry.payload.chatId === args.chatId
        )
          return item;
      }
      if (!page.next) return null;
      after = page.next;
    }
  }

  async cancel(
    queueId: string,
    requestedBy: string,
  ): Promise<{ cancelled: boolean }> {
    validateId(queueId, 'queueId');
    if (this.cancellingQueueIds.has(queueId)) return { cancelled: false };
    this.cancellingQueueIds.add(queueId);
    try {
      const operation = await this.findActiveChatByQueueId(queueId);
      if (!operation) return { cancelled: false };
      let cancelledResult: Awaited<ReturnType<OperationServicePort['cancel']>>;
      try {
        cancelledResult = await this.options.operations.cancel(
          operation.operationId,
          {
            requestedBy: requestedBy || 'desktop-owner',
            reason: 'Queued hook chat cancelled by user.',
          },
        );
      } catch (error) {
        if (
          error instanceof OperationLedgerRefusedError &&
          (error.refusal === 'invalid-state' || error.refusal === 'not-found')
        )
          return { cancelled: false };
        throw error;
      }
      if (
        cancelledResult.outcome === 'already-terminal' ||
        cancelledResult.operation.status !== 'cancelled'
      )
        return { cancelled: false };
      await this.options.payloads.remove(queueId);
      return { cancelled: true };
    } finally {
      this.cancellingQueueIds.delete(queueId);
    }
  }

  async force(
    queueId: string,
    signal?: AbortSignal,
  ): Promise<{ forced: boolean }> {
    validateId(queueId, 'queueId');
    if (
      this.cancellingQueueIds.has(queueId) ||
      this.forcingQueueIds.has(queueId)
    )
      return { forced: false };
    const operation = await this.findActiveChatByQueueId(queueId);
    if (!operation || operation.status !== 'queued') return { forced: false };
    const targetKey = targetKeyOf(operation);
    if (targetKey !== null && this.forcingTargetKeys.has(targetKey))
      return { forced: false };
    this.forcingQueueIds.add(queueId);
    if (targetKey !== null) this.forcingTargetKeys.add(targetKey);
    try {
      const current = await this.options.operations.get(operation.operationId);
      if (
        !current ||
        current.status !== 'queued' ||
        this.cancellingQueueIds.has(queueId)
      )
        return { forced: false };
      return await this.options.host.forceStart(
        {
          kind: 'chat',
          operationId: current.operationId,
          queueId,
          operation: current,
        },
        signal,
      );
    } finally {
      this.forcingQueueIds.delete(queueId);
      if (targetKey !== null) this.forcingTargetKeys.delete(targetKey);
    }
  }

  async setInterfaceMode(args: {
    workspaceId: string;
    worktreeId: string;
    chatId: string;
    interfaceMode: CoreHookQueueChatInterfaceMode;
  }): Promise<{ updated: boolean }> {
    const operation = await this.findQueuedChatByScope(args);
    const queueId = operation?.receipt.idempotencyKey;
    if (!operation || !queueId) return { updated: false };
    if (
      this.cancellingQueueIds.has(queueId) ||
      this.forcingQueueIds.has(queueId)
    )
      return { updated: false };
    return this.options.queue.runSerialized(queueId, async () => {
      const current = await this.options.operations.get(operation.operationId);
      if (
        !current ||
        current.status !== 'queued' ||
        this.cancellingQueueIds.has(queueId) ||
        this.forcingQueueIds.has(queueId)
      )
        return { updated: false };
      const read = await this.options.payloads.read(queueId);
      if (read.status !== 'ok' || read.entry.kind !== 'chat')
        return { updated: false };
      const portable = await savedHookQueuePayload(
        'chat',
        read.entry.payload,
        () =>
          current.scope.workspaceId && current.scope.worktreeId
            ? this.options.checkoutDir(
                current.scope.workspaceId,
                current.scope.worktreeId,
              )
            : Promise.resolve(null),
      );
      if (!portable || portable.kind !== 'chat') return { updated: false };
      if (portable.chat.providerType !== 'claude') return { updated: false };
      const nextInterfaceMode: CoreHookQueueChatInterfaceMode | undefined =
        args.interfaceMode === 'canopy' ? undefined : args.interfaceMode;
      const nextChat: CoreHookQueueChatPayload = { ...portable.chat };
      if (nextInterfaceMode === undefined) {
        delete nextChat.interfaceMode;
      } else {
        nextChat.interfaceMode = nextInterfaceMode;
      }
      const nextRevision = read.entry.revision + 1;
      await this.options.queue.saveEdit({
        ...read.entry,
        revision: nextRevision,
        savedAt: new Date().toISOString(),
        payload: toJsonValue(nextChat),
      });
      const sync = await this.options.host.syncChatEdit(
        {
          kind: 'chat',
          operationId: current.operationId,
          queueId,
          operation: current,
        },
        {
          revision: nextRevision,
          ...(nextInterfaceMode !== undefined
            ? { interfaceMode: nextInterfaceMode }
            : {}),
        },
      );
      return { updated: sync.applied };
    });
  }
}
