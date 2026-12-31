import { createHash } from 'node:crypto';
import type {
  CanopyErrorPayload,
  CanopyJsonValue,
  CanopyOperationCode,
  CanopyWorkspaceScope,
  OperationOrigin,
  OperationOwner,
  OperationRecord,
} from '@canopy/protocol/canopy-core';
import { isBoundedCanopyJsonValue } from '@canopy/protocol/canopy-core';
import { createErrorReferenceId } from '@canopy/protocol/app-errors';
import { stableStringify } from '@canopy/protocol/plans';
import {
  canopyCancelledError,
  CanopyOperationError,
} from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import { OperationLedgerRefusedError } from '../operations/ledger/errors';
import type {
  OperationAcceptResult,
  OperationReceiptInput,
} from '../operations/ledger/ledger';
import {
  OperationCancelRefusedError,
  type OperationServicePort,
} from '../operations/service';

export const CORE_CATALOG_DOMAIN = 'core.catalog';
export const CORE_CATALOG_MUTATION_KINDS = [
  'core.catalog.selection.update',
  'core.catalog.source.upsert',
  'core.catalog.source.delete',
  'core.catalog.source.refresh',
  'core.catalog.plugin.install',
  'core.catalog.entry.publish',
  'core.catalog.entry.unpublish',
  'core.catalog.entry.upsert',
  'core.catalog.entry.delete',
  'core.catalog.entry.import',
  'core.catalog.skill.install',
  'core.catalog.skill.update',
  'core.catalog.skill.remove',
  'core.catalog.skill.custom.save',
  'core.catalog.skill.updates.check',
] as const;
export type CoreCatalogMutationKind =
  (typeof CORE_CATALOG_MUTATION_KINDS)[number];

type KeyedParams = { _meta: { idempotencyKey: string } } & Record<
  string,
  unknown
>;

export interface CatalogMutationRequest<
  Result extends CanopyJsonValue,
  Kind extends string = CoreCatalogMutationKind,
> {
  kind: Kind;
  context: CanopyHandlerContext;
  params: KeyedParams;
  scope?: CanopyWorkspaceScope;
  codes: readonly string[];
  keyReused: () => CanopyOperationError;
  decode: (outcome: unknown) => Result | null;
  effect: (attempt?: { readonly reconcile: boolean }) => Promise<Result>;
  unsettled?: (error: unknown) => boolean;
}

type TerminalOutcome =
  | {
      status: 'completed';
      outcome: CanopyJsonValue;
      error?: undefined;
      errorReference?: undefined;
    }
  | {
      status: 'failed';
      error: CanopyErrorPayload;
      outcome?: undefined;
      errorReference?: string;
    };

function withReference(
  error: CanopyOperationError,
  errorReference: string | undefined,
): CanopyOperationError {
  return errorReference === undefined
    ? error
    : new CanopyOperationError(
        { ...error.payload, referenceId: errorReference },
        error.runtimeCause,
      );
}

const FINISH_RETRY_DELAYS_MS = [250, 1_000, 4_000, 15_000, 60_000] as const;

const FAILED_PAYLOAD: CanopyErrorPayload = {
  kind: 'internal',
  message: 'The catalog change failed.',
  retry: { kind: 'never' },
};

const OUTCOME_TOO_LARGE: CanopyErrorPayload = {
  kind: 'internal',
  message:
    'The catalog change finished, but its result was too large to record.',
  retry: { kind: 'never' },
};

function terminalOf(outcome: CanopyJsonValue): TerminalOutcome {
  return isBoundedCanopyJsonValue(outcome)
    ? { status: 'completed', outcome }
    : { status: 'failed', error: OUTCOME_TOO_LARGE };
}

const sha256Hex = (text: string): string =>
  createHash('sha256').update(text, 'utf8').digest('hex');

function receiptFingerprint(params: KeyedParams): string {
  return sha256Hex(
    stableStringify(
      Object.fromEntries(
        Object.entries(params).filter(([key]) => key !== '_meta'),
      ),
    ),
  );
}

function receiptOf(
  context: CanopyHandlerContext,
  params: KeyedParams,
): OperationReceiptInput {
  return {
    caller: `core.catalog:${context.caller.principalId}`,
    idempotencyKey: params._meta.idempotencyKey,
    fingerprint: receiptFingerprint(params),
  };
}

function finishedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message: 'This request already finished; refresh and send a new request.',
    retry: { kind: 'never' },
  });
}

function failure(error: unknown): {
  payload: CanopyErrorPayload;
  thrown: CanopyOperationError;
} {
  if (error instanceof CanopyOperationError)
    return { payload: error.payload, thrown: error };
  return {
    payload: FAILED_PAYLOAD,
    thrown: new CanopyOperationError(FAILED_PAYLOAD, error),
  };
}

export class CatalogMutationRuns<
  Kind extends string = CoreCatalogMutationKind,
> {
  private readonly operations: OperationServicePort;
  private readonly unrecorded = new Map<string, TerminalOutcome>();
  private readonly unsettled = new Map<string, Promise<unknown> | null>();

  constructor(options: {
    operations: OperationServicePort;
    ownerRegistered?: boolean;
  }) {
    this.operations = options.operations;
    if (options.ownerRegistered) return;
    this.operations.registerDomain({
      domain: CORE_CATALOG_DOMAIN,
      kinds: [...CORE_CATALOG_MUTATION_KINDS],
      restartClass: 'lost',
      cancel: () =>
        Promise.reject(
          new OperationCancelRefusedError(
            'Catalog changes run to completion; they cannot be stopped.',
          ),
        ),
    });
  }

  async run<Result extends CanopyJsonValue>(
    request: CatalogMutationRequest<Result, Kind>,
  ): Promise<Result> {
    const admitted = await this.admit(request, request.scope);
    const operationId = admitted.operation.operationId;
    if (admitted.status === 'accepted')
      return this.attempt(operationId, request, false);
    if (admitted.status === 'replay-expired') throw finishedError();
    if (admitted.status === 'replay')
      return replay(
        admitted.operation,
        request,
        await this.storedReference(operationId),
      );
    if (this.unsettled.has(operationId))
      return (await (this.unsettled.get(operationId) ??
        this.attempt(operationId, request, true))) as Result;
    const unrecorded = await this.settleUnrecorded(operationId);
    const settled =
      unrecorded ?? (await this.operations.waitForTerminal(operationId));
    return replay(
      settled,
      request,
      unrecorded?.errorReference ?? (await this.storedReference(operationId)),
    );
  }

  private attempt<Result extends CanopyJsonValue>(
    operationId: string,
    request: CatalogMutationRequest<Result, Kind>,
    reconcile: boolean,
  ): Promise<Result> {
    const running = (async (): Promise<Result> => {
      await Promise.resolve();
      let result: Result;
      try {
        result = await request.effect({ reconcile });
      } catch (error) {
        if (request.unsettled?.(error)) {
          this.unsettled.set(operationId, null);
          throw error;
        }
        this.unsettled.delete(operationId);
        const { payload, thrown } = failure(error);
        const errorReference = await this.finishQuietly(operationId, {
          status: 'failed',
          error: payload,
        });
        throw withReference(thrown, errorReference);
      }
      this.unsettled.delete(operationId);
      const terminal = terminalOf(result);
      const errorReference = await this.finishQuietly(operationId, terminal);
      if (terminal.status === 'failed')
        throw withReference(
          new CanopyOperationError(terminal.error),
          errorReference,
        );
      return result;
    })();
    if (request.unsettled) this.unsettled.set(operationId, running);
    return running;
  }

  async start<Ack extends CanopyJsonValue>(request: {
    kind: 'core.catalog.source.refresh';
    context: CanopyHandlerContext;
    params: KeyedParams;
    codes: readonly string[];
    keyReused: () => CanopyOperationError;
    acknowledgement: CanopyJsonValue;
    acknowledge: (operationId: string, recorded: unknown) => Ack;
    effect: (operationId: string) => Promise<CanopyJsonValue>;
  }): Promise<Ack> {
    const admitted = await this.admit(request, undefined, {
      acknowledgement: request.acknowledgement,
    });
    const operationId = admitted.operation.operationId;
    if (admitted.status !== 'accepted') {
      await this.settleUnrecorded(operationId);
      return request.acknowledge(
        operationId,
        admitted.operation.origin.context ?? null,
      );
    }
    void request.effect(operationId).then(
      (outcome) => this.finishQuietly(operationId, terminalOf(outcome)),
      (error: unknown) =>
        this.finishQuietly(operationId, {
          status: 'failed',
          error: failure(error).payload,
        }),
    );
    return request.acknowledge(operationId, request.acknowledgement);
  }

  async recordedOperationId(request: {
    kind: CoreCatalogMutationKind;
    context: CanopyHandlerContext;
    params: KeyedParams;
  }): Promise<string | null> {
    try {
      const lookup = await this.operations.lookupReceipt(
        request.kind,
        receiptOf(request.context, request.params),
      );
      return lookup.status === 'none' || lookup.status === 'key-reused'
        ? null
        : lookup.operation.operationId;
    } catch {
      return null;
    }
  }

  async receiptState(request: {
    kind: CoreCatalogMutationKind;
    context: CanopyHandlerContext;
    params: KeyedParams;
  }): Promise<'recorded' | 'key-reused' | 'none'> {
    try {
      const { status } = await this.operations.lookupReceipt(
        request.kind,
        receiptOf(request.context, request.params),
      );
      return status === 'none' || status === 'key-reused' ? status : 'recorded';
    } catch {
      return 'none';
    }
  }

  async lookupReceipt(request: {
    kind: CoreCatalogMutationKind;
    context: CanopyHandlerContext;
    params: KeyedParams;
  }): Promise<
    | { readonly status: 'none' }
    | { readonly status: 'key-reused' }
    | {
        readonly status: 'recorded';
        readonly operationId: string;
        readonly context: unknown;
      }
  > {
    const lookup = await this.operations.lookupReceipt(
      request.kind,
      receiptOf(request.context, request.params),
    );
    if (lookup.status === 'none' || lookup.status === 'key-reused')
      return { status: lookup.status };
    return {
      status: 'recorded',
      operationId: lookup.operation.operationId,
      context: lookup.operation.origin.context ?? null,
    };
  }

  private async admit(
    request: {
      kind: string;
      context: CanopyHandlerContext;
      params: KeyedParams;
      keyReused: () => CanopyOperationError;
    },
    scope: CanopyWorkspaceScope | undefined,
    detached?: { readonly acknowledgement: CanopyJsonValue },
  ): Promise<OperationAcceptResult> {
    if (detached && request.context.signal.aborted)
      throw canopyCancelledError();
    const { caller } = request.context;
    const origin: OperationOrigin = {
      kind: 'client',
      sourceId: caller.clientInstanceId,
      ...(detached ? { context: detached.acknowledgement } : {}),
    };
    const owner: OperationOwner = { kind: 'principal', id: caller.principalId };
    try {
      return await this.operations.admit(
        {
          kind: request.kind,
          status: 'running',
          receipt: receiptOf(request.context, request.params),
          origin,
          owner,
          scope: scope ?? {},
        },
        detached
          ? {
              beforeCommit: (): void => {
                if (request.context.signal.aborted)
                  throw canopyCancelledError();
                request.context.markDispatched?.();
              },
            }
          : {},
      );
    } catch (error) {
      if (
        error instanceof CanopyOperationError &&
        error.payload.kind === 'cancelled'
      )
        throw error;
      if (
        error instanceof OperationLedgerRefusedError &&
        error.refusal === 'key-reused'
      )
        throw request.keyReused();
      throw new CanopyOperationError(
        {
          kind: 'unavailable',
          message: 'Catalog changes cannot be recorded right now.',
          retry: { kind: 'same_idempotency_key' },
        },
        error,
      );
    }
  }

  private async finishQuietly(
    operationId: string,
    terminal: TerminalOutcome,
  ): Promise<string | undefined> {
    const pending: TerminalOutcome =
      terminal.status === 'failed' && terminal.errorReference === undefined
        ? { ...terminal, errorReference: createErrorReferenceId() }
        : terminal;
    const written = await this.tryFinish(operationId, pending);
    if (written.recorded) return written.errorReference;
    this.unrecorded.set(operationId, pending);
    this.scheduleRetry(operationId, 0);
    return pending.status === 'failed' ? pending.errorReference : undefined;
  }

  private async tryFinish(
    operationId: string,
    terminal: TerminalOutcome,
  ): Promise<
    { recorded: true; errorReference?: string } | { recorded: false }
  > {
    try {
      if (terminal.status === 'failed' && this.operations.finishFailed) {
        const { errorReference } = await this.operations.finishFailed(
          operationId,
          terminal.error,
          terminal.errorReference === undefined
            ? {}
            : { errorReference: terminal.errorReference },
        );
        return {
          recorded: true,
          ...(errorReference !== undefined && { errorReference }),
        };
      }
      await this.operations.finish(
        operationId,
        terminal.status === 'failed'
          ? { status: 'failed', error: terminal.error }
          : terminal,
      );
      return { recorded: true };
    } catch {
      return { recorded: false };
    }
  }

  private async storedReference(
    operationId: string,
  ): Promise<string | undefined> {
    try {
      return await this.operations.errorReferenceOf?.(operationId);
    } catch {
      return undefined;
    }
  }

  private async settleUnrecorded(
    operationId: string,
  ): Promise<TerminalOutcome | null> {
    const terminal = this.unrecorded.get(operationId);
    if (!terminal) return null;
    if ((await this.tryFinish(operationId, terminal)).recorded)
      this.unrecorded.delete(operationId);
    return terminal;
  }

  private scheduleRetry(operationId: string, attempt: number): void {
    const delay =
      FINISH_RETRY_DELAYS_MS[
        Math.min(attempt, FINISH_RETRY_DELAYS_MS.length - 1)
      ];
    const timer = setTimeout(() => {
      void (async (): Promise<void> => {
        const terminal = this.unrecorded.get(operationId);
        if (!terminal) return;
        if ((await this.tryFinish(operationId, terminal)).recorded)
          this.unrecorded.delete(operationId);
        else this.scheduleRetry(operationId, attempt + 1);
      })();
    }, delay);
    timer.unref?.();
  }
}

function isListedCode(
  code: string,
  codes: readonly string[],
): code is CanopyOperationCode {
  return codes.includes(code);
}

function replay<Result extends CanopyJsonValue>(
  record: {
    status: OperationRecord['status'];
    outcome?: OperationRecord['outcome'];
    error?: OperationRecord['error'];
  },
  request: Pick<CatalogMutationRequest<Result>, 'codes' | 'decode'>,
  errorReference?: string,
): Result {
  const failed = (payload: CanopyErrorPayload): CanopyOperationError =>
    new CanopyOperationError(
      errorReference === undefined
        ? payload
        : { ...payload, referenceId: errorReference },
    );
  switch (record.status) {
    case 'completed': {
      const decoded =
        record.outcome === null || record.outcome === undefined
          ? null
          : request.decode(record.outcome);
      if (decoded === null) throw finishedError();
      return decoded;
    }
    case 'failed': {
      if (record.error?.code === 'core.operation.interrupted')
        throw failed({
          kind: 'failed_precondition',
          message:
            'A restart interrupted this change. It was not run again; refresh and send a new request.',
          retry: { kind: 'never' },
        });
      if (!record.error) throw failed(FAILED_PAYLOAD);
      const { code, ...rest } = record.error;
      throw failed(
        code !== undefined && isListedCode(code, request.codes)
          ? { ...rest, code }
          : rest,
      );
    }
    case 'cancelled':
      throw new CanopyOperationError({
        kind: 'cancelled',
        message: 'This change was cancelled.',
        retry: { kind: 'never' },
      });
    default:
      throw finishedError();
  }
}
