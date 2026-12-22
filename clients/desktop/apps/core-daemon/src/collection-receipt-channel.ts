import { join } from 'node:path';
import { isSameWorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  readReceipts,
  RESOURCE_INSTALL_RECEIPTS_FILE_NAME,
} from '@canopy/core-runtime/node/resource-install-receipts-read';
import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type RuntimeModule,
  DESKTOP_DISPATCH_TAG_PRINCIPAL,
  type CanopyDispatcherStreamHandlerMap,
  type CanopyDispatcherInstructionHandlerMap,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import {
  CATALOG_COLLECTION_STORE_GRANT,
  CANOPY_DAEMON_LEASED_PRINCIPAL_ID,
  CANOPY_DAEMON_OWNER_PRINCIPAL_ID,
  CORE_CATALOG_COLLECTION_RECEIPT_STREAM_DEFINITIONS,
  CORE_CATALOG_COLLECTION_RECEIPT_INSTRUCTION_DEFINITIONS,
  type CanopyErrorKind,
  type CollectionReceiptBinding,
  type CollectionReceiptRequest,
  type SkillReceiptBinding,
} from '@canopy/protocol/canopy-core';

type Streams = CanopyDispatcherStreamHandlerMap<
  typeof CORE_CATALOG_COLLECTION_RECEIPT_STREAM_DEFINITIONS
>;
type Instructions = CanopyDispatcherInstructionHandlerMap<
  typeof CORE_CATALOG_COLLECTION_RECEIPT_INSTRUCTION_DEFINITIONS
>;
type Sink = Parameters<Streams['core.catalog.collection.receipt.requests']>[2];

function refusal(kind: CanopyErrorKind): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    message: 'Collection receipt unavailable',
    retry: { kind: 'never' },
  });
}

export function provenDesktop({ caller }: CanopyHandlerContext): boolean {
  return (
    caller.interfaceKind === 'desktop' &&
    caller.grants.includes(CATALOG_COLLECTION_STORE_GRANT) &&
    (caller.principalId === CANOPY_DAEMON_OWNER_PRINCIPAL_ID ||
      (caller.principalId === CANOPY_DAEMON_LEASED_PRINCIPAL_ID &&
        caller.dispatchTagPrincipal === DESKTOP_DISPATCH_TAG_PRINCIPAL))
  );
}

interface Peer {
  leaseId: string;
  client: string;
  sink: Sink;
  controller: AbortController;
}
export interface CollectionReservation {
  readonly signal: AbortSignal;
  settle(rollback?: boolean): Promise<void>;
}

// One outstanding reservation for the single receipt writer. A replacement
// stream cannot sweep an older reservation while its publication is draining.
export class CollectionReceiptChannel {
  constructor(private readonly dataRoot: string) {}
  private peer?: Peer;
  private tail: Promise<void> = Promise.resolve();
  private active?: string;
  private queued = 0;
  private waiting?: {
    requestId: string;
    deadline: number;
    finish(ok: boolean): void;
  };

  private matches(context: CanopyHandlerContext): boolean {
    return (
      !!this.peer &&
      this.peer.leaseId === context.lease?.leaseId &&
      this.peer.client === context.caller.clientInstanceId &&
      provenDesktop(context)
    );
  }

  private readonly streams: Streams = {
    'core.catalog.collection.receipt.requests': (_, context, sink) => {
      if (!context.lease || !provenDesktop(context))
        throw refusal('permission_denied');
      if (this.peer || this.active) throw refusal('failed_precondition');
      const peer = {
        leaseId: context.lease.leaseId,
        client: context.caller.clientInstanceId,
        sink,
        controller: new AbortController(),
      };
      this.peer = peer;
      return Promise.resolve((): void => {
        if (this.peer === peer) this.release();
      });
    },
  };
  private readonly instructions: Instructions = {
    'core.catalog.collection.receipt.respond': (params, context) => {
      if (!this.matches(context)) throw refusal('permission_denied');
      const waiting = this.waiting;
      if (
        !waiting ||
        params.requestId !== waiting.requestId ||
        params.revision !== this.active ||
        Date.now() >= waiting.deadline
      )
        throw refusal('failed_precondition');
      waiting.finish(params.ok);
      return {};
    },
  };
  module(): RuntimeModule {
    return defineRuntimeModule({
      name: 'core.catalog.collection.receipt',
      plane: 'core',
      definitions: {
        queries: {},
        instructions: CORE_CATALOG_COLLECTION_RECEIPT_INSTRUCTION_DEFINITIONS,
        streams: CORE_CATALOG_COLLECTION_RECEIPT_STREAM_DEFINITIONS,
      },
      handlers: {
        queries: {},
        instructions: this.instructions,
        streams: this.streams,
      },
    });
  }

  private release(): void {
    const peer = this.peer;
    this.peer = undefined;
    peer?.controller.abort();
    this.waiting?.finish(false);
  }
  leaseEnded(leaseId: string): void {
    if (this.peer?.leaseId === leaseId) this.close();
  }
  close(): void {
    const peer = this.peer;
    this.release();
    try {
      peer?.sink.end('error', refusal('unavailable').payload);
    } catch {
      // The transport can have closed before lease teardown.
    }
  }
  available(context: CanopyHandlerContext): boolean {
    return this.matches(context);
  }
  private ask(
    peer: Peer,
    revision: string,
    binding: CollectionReceiptBinding | null,
    skill?: CollectionReceiptRequest['skill'],
  ): Promise<boolean> {
    if (this.peer !== peer) return Promise.resolve(false);
    const requestId = randomUUID();
    const deadline = Date.now() + 15000;
    return new Promise<boolean>((resolve) => {
      const finish = (ok: boolean): void => {
        if (this.waiting?.requestId !== requestId) return;
        this.waiting = undefined;
        clearTimeout(timer);
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), 15000);
      timer.unref();
      this.waiting = { requestId, deadline, finish };
      try {
        if (
          peer.sink.emit({
            requestId,
            revision,
            deadlineAtMs: deadline,
            binding,
            ...(skill && { skill }),
          }) === null
        )
          finish(false);
      } catch {
        finish(false);
      }
    });
  }
  async reserve(
    context: CanopyHandlerContext,
    revision: string,
    binding: CollectionReceiptBinding | SkillReceiptBinding,
  ): Promise<CollectionReservation> {
    const peer = this.peer;
    if (!peer || !this.matches(context)) throw refusal('unavailable');
    // Collections acquire the receipt slot before the skill mutation queue.
    // A skill already holds that queue when it knows the dependency names.
    // Never wait behind a Collection that needs this very queue to drain.
    if ('folders' in binding && (this.active || this.queued))
      throw refusal('unavailable');
    this.queued++;
    const before = this.tail;
    let release = (): void => undefined;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await before;
    this.queued--;
    if (peer !== this.peer || context.signal.aborted) {
      release();
      throw refusal('unavailable');
    }
    this.active = revision;
    const settle = async (rollback = false): Promise<void> => {
      if (this.active !== revision) return;
      // The durable config revision is the commit point. Losing this reply
      // delays compaction only, and must never turn success into a retry.
      const compacted = await this.ask(
        peer,
        revision,
        null,
        rollback && 'folders' in binding ? { phase: 'rollback' } : undefined,
      );
      this.active = undefined;
      release();
      if (!compacted && peer === this.peer) this.close();
    };
    try {
      if ('folders' in binding) {
        const verify = async (publishing: boolean): Promise<void> => {
          const { pendingSkills: pending } = await readReceipts(
            join(this.dataRoot, RESOURCE_INSTALL_RECEIPTS_FILE_NAME),
            true,
            false,
          );
          if (
            this.peer !== peer ||
            context.signal.aborted ||
            !pending ||
            pending.revision !== revision ||
            pending.publishing !== publishing ||
            pending.accountId !== binding.accountId ||
            pending.receipt.remoteId !== binding.remoteId ||
            pending.receipt.hash !== binding.hash ||
            pending.receipt.shareScope !== binding.shareScope ||
            !isSameWorkspaceContext(
              pending.receipt.ownerContext,
              binding.ownerContext,
            ) ||
            binding.folders.some(
              ({ localId, hash, role }) =>
                !pending.receipt.localResourceIds?.includes(localId) ||
                pending.receipt.uninstalledLocalResourceIds?.includes(
                  localId,
                ) ||
                pending.receipt.localContentHashes?.[localId] !== hash ||
                pending.receipt.localResourceRoles?.[localId] !== role,
            )
          )
            throw refusal('unavailable');
        };
        if (
          !(await this.ask(peer, revision, null, {
            phase: 'bind',
            origin: binding,
          }))
        )
          throw refusal('unavailable');
        await verify(false);
        if (!(await this.ask(peer, revision, null, { phase: 'publish' })))
          throw refusal('unavailable');
        await verify(true);
        return { signal: peer.controller.signal, settle };
      }
      if (!(await this.ask(peer, revision, binding)))
        throw refusal('unavailable');
      // A stale responder or a success reply without a durable alias is
      // insufficient. Check every field before any member is materialized.
      const file = join(this.dataRoot, RESOURCE_INSTALL_RECEIPTS_FILE_NAME);
      const { pendingCollection: pending } = await readReceipts(
        file,
        true,
        false,
      );
      if (
        this.peer !== peer ||
        context.signal.aborted ||
        !pending ||
        pending.revision !== revision ||
        pending.localId !== binding.localId ||
        pending.accountId !== (binding.accountId ?? 'signed-out') ||
        pending.receipt.remoteId !== binding.remoteId ||
        pending.receipt.hash !== binding.hash ||
        pending.receipt.shareScope !== binding.shareScope ||
        (pending.receipt.sourceKind === 'public-share') !==
          binding.fromPublicShare ||
        !isSameWorkspaceContext(
          pending.receipt.ownerContext,
          binding.ownerContext,
        )
      )
        throw refusal('unavailable');
      return { signal: peer.controller.signal, settle };
    } catch {
      await settle(true);
      throw refusal('unavailable');
    }
  }
}
