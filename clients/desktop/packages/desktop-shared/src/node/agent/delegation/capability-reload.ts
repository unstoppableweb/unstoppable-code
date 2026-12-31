import { randomUUID } from 'node:crypto';
import {
  DEFERRED_TOOLS_RELOAD_CONTINUATION_TEMPLATE,
  type DeferredResourceSummary,
  type DeferredToolsReloadAdditions,
} from '@canopy/desktop-shared/types';
import { delegationCapabilityErrorOrCause } from './agent-capability-error';

export const DELEGATION_CAPABILITY_RELOADS_PER_RUN = 3;

export interface DelegationCapabilityReloadRequest {
  readonly toolCallId: string;
  readonly refs: readonly string[];
  readonly additions: DeferredToolsReloadAdditions;
  readonly enabledResources: readonly DeferredResourceSummary[];
}

export type DelegationCapabilityReloadRefusal =
  | 'reload_in_progress'
  | 'reload_limit';

export type DelegationCapabilityReloadAdmission =
  | { readonly accepted: true; readonly reloadId: string }
  | {
      readonly accepted: false;
      readonly code: DelegationCapabilityReloadRefusal;
      readonly message: string;
    };

export interface PendingDelegationCapabilityReload extends DelegationCapabilityReloadRequest {
  readonly reloadId: string;
  readonly ordinal: number;
}

export interface DelegationCapabilityReloadHost<P> {
  apply(
    reload: PendingDelegationCapabilityReload,
    signal: AbortSignal,
  ): Promise<P>;
  restore(
    reload: PendingDelegationCapabilityReload,
    signal: AbortSignal,
  ): Promise<P>;
  skipped?(reload: PendingDelegationCapabilityReload): readonly string[];
}

export type DelegationCapabilityReloadResult<P> =
  | {
      readonly status: 'loaded';
      readonly reload: PendingDelegationCapabilityReload;
      readonly prepared: P;
      readonly continuation: string;
      readonly skipped?: readonly string[];
    }
  | {
      readonly status: 'failed';
      readonly reload: PendingDelegationCapabilityReload;
      readonly prepared: P;
      readonly continuation: string;
      readonly message: string;
    };

export class DelegationCapabilityReloadFailure extends Error {
  constructor(readonly publicMessage: string) {
    super(publicMessage);
    this.name = 'DelegationCapabilityReloadFailure';
  }
}

const GENERIC_RELOAD_FAILURE =
  'The requested items could not be prepared for this delegated task.';

function publicReloadMessage(error: unknown): string {
  if (error instanceof DelegationCapabilityReloadFailure)
    return error.publicMessage;
  return (
    delegationCapabilityErrorOrCause(error)?.publicMessage ??
    GENERIC_RELOAD_FAILURE
  );
}

export function delegationCapabilityReloadFailedContinuation(
  message: string,
): string {
  const reason = message.replace(/[<>]/g, '').trim() || GENERIC_RELOAD_FAILURE;
  return `<system_instruction>The requested items could not be enabled: ${reason} Continue the interrupted request without them.</system_instruction>`;
}

const PARTIAL_RELOAD_PREFIX =
  '<system_instruction>Some requested items are now enabled. These could not be: ';
const RELOAD_WITHOUT_SUFFIX =
  ' Continue the interrupted request without them.</system_instruction>';

export function delegationCapabilityReloadPartialContinuation(
  reasons: readonly string[],
): string {
  const detail =
    reasons
      .map((reason) => reason.replace(/[<>]/g, '').trim())
      .filter(Boolean)
      .join(' ') || GENERIC_RELOAD_FAILURE;
  return `${PARTIAL_RELOAD_PREFIX}${detail}${RELOAD_WITHOUT_SUFFIX}`;
}

export class DelegationCapabilityReloadController {
  private current: PendingDelegationCapabilityReload | undefined;
  private deliveredReload = false;
  private accepted = 0;
  private closed = false;

  constructor(
    private readonly limit: number = DELEGATION_CAPABILITY_RELOADS_PER_RUN,
  ) {}

  get count(): number {
    return this.accepted;
  }

  get pending(): PendingDelegationCapabilityReload | undefined {
    return this.current;
  }

  get delivered(): boolean {
    return this.current !== undefined && this.deliveredReload;
  }

  request(
    request: DelegationCapabilityReloadRequest,
  ): DelegationCapabilityReloadAdmission {
    if (this.closed || this.current)
      return {
        accepted: false,
        code: 'reload_in_progress',
        message:
          'Another capability reload is already in progress for this delegated task.',
      };
    if (this.accepted >= this.limit)
      return {
        accepted: false,
        code: 'reload_limit',
        message: `This delegated task already loaded capabilities ${String(this.limit)} times in this run. Continue with the tools you have.`,
      };
    this.accepted += 1;
    const reload: PendingDelegationCapabilityReload = {
      toolCallId: request.toolCallId,
      refs: [...request.refs],
      additions: request.additions,
      enabledResources: [...request.enabledResources],
      reloadId: randomUUID(),
      ordinal: this.accepted,
    };
    this.current = reload;
    this.deliveredReload = false;
    return { accepted: true, reloadId: reload.reloadId };
  }

  markDelivered(
    toolCallId?: string,
  ): PendingDelegationCapabilityReload | undefined {
    const reload = this.current;
    if (!reload || this.closed) return undefined;
    if (toolCallId !== undefined && toolCallId !== reload.toolCallId)
      return undefined;
    this.deliveredReload = true;
    return reload;
  }

  async perform<P>(
    host: DelegationCapabilityReloadHost<P>,
    signal: AbortSignal,
  ): Promise<DelegationCapabilityReloadResult<P>> {
    const reload = this.current;
    if (!reload || !this.deliveredReload || this.closed)
      throw new Error('No delivered capability reload is pending');
    try {
      signal.throwIfAborted();
      const prepared = await host.apply(reload, signal);
      signal.throwIfAborted();
      const skipped = host.skipped?.(reload) ?? [];
      return {
        status: 'loaded',
        reload,
        prepared,
        continuation: skipped.length
          ? delegationCapabilityReloadPartialContinuation(skipped)
          : DEFERRED_TOOLS_RELOAD_CONTINUATION_TEMPLATE,
        ...(skipped.length ? { skipped } : {}),
      };
    } catch (error) {
      if (signal.aborted) throw error;
      const message = publicReloadMessage(error);
      const prepared = await host.restore(reload, signal);
      signal.throwIfAborted();
      return {
        status: 'failed',
        reload,
        prepared,
        continuation: delegationCapabilityReloadFailedContinuation(message),
        message,
      };
    } finally {
      if (this.current === reload) {
        this.current = undefined;
        this.deliveredReload = false;
      }
    }
  }

  discardUndelivered(): void {
    if (this.current && !this.deliveredReload) this.current = undefined;
  }

  cancel(): void {
    this.closed = true;
    this.current = undefined;
    this.deliveredReload = false;
  }
}
