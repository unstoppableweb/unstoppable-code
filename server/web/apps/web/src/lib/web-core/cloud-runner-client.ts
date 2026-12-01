// ---------------------------------------------------------------------------
// The web core's client of one cloud runner (CAN-6170, plan CP-20).
//
// A web core pod holds one core leg to the pipeline relay per delegation it
// owns, for the lease epoch it accepts. The relay attaches a runner of that
// epoch with `pipeline.relay.attached`; the client checks the runner's
// credential against its record (`verifyRunnerAttachment`) and answers
// `pipeline.relay.accept`, after which the relay forwards, or
// `pipeline.relay.refuse`, after which it closes that runner and this leg
// waits for the next. A revoked, expired or superseded incarnation is never
// called.
// A `pipeline.relay.detached` ends that attachment's binding: open calls fail
// `unavailable` with their retry class, open streams end with that error,
// and the next call waits for the runner to attach again.
//
// Only the current lease epoch's runner is accepted: the core token names
// the epoch, the relay pairs only that epoch, and the attach check refuses a
// credential of any other.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  PIPELINE_RELAY_ACCEPT_METHOD,
  PIPELINE_RELAY_REFUSE_METHOD,
  PipelineRelayAttachedSchema,
  PipelineRelayDetachedSchema,
  type PipelineRelayAttached,
} from '@canopy/protocol/pipeline-relay';
import {
  WorkerPipelineCapabilitiesImportResultSchema,
  WorkerPipelineDataExportResultSchema,
  WorkerPipelineDataImportResultSchema,
  WorkerPipelineExecutionGetResultSchema,
  WorkerPipelineExecutionListResultSchema,
  WorkerPipelineExecutionResultSchema,
  WorkerPipelineExecutionTranscriptExportResultSchema,
  WorkerPipelineControlResultSchema,
  WorkerPipelineHostRequestRespondResultSchema,
  type CanopyStreamCursor,
  type WorkerPipelineCapabilitiesImportParams,
  type WorkerPipelineCapabilitiesImportResult,
  type WorkerPipelineControlResult,
  type WorkerPipelineExecutionResumeParams,
  type WorkerPipelineExecutionRetryParams,
  type WorkerPipelineMatrixJobRetryParams,
  type WorkerPipelineMatrixVariantCancelParams,
  type WorkerPipelineDataExportParams,
  type WorkerPipelineDataExportResult,
  type WorkerPipelineDataImportParams,
  type WorkerPipelineDataImportResult,
  type WorkerPipelineExecution,
  type WorkerPipelineExecutionListParams,
  type WorkerPipelineExecutionListResult,
  type WorkerPipelineExecutionStartParams,
  type WorkerPipelineExecutionTranscriptExportParams,
  type WorkerPipelineExecutionTranscriptExportResult,
  type WorkerPipelineExecutionView,
  type WorkerPipelineHostResult,
  type WorkerPipelineHostRespondResult,
} from '@canopy/protocol/canopy-core';
import {
  CloudRunnerBinding,
  CloudRunnerCallError,
  type CloudRunnerStreamHandle,
  type CloudRunnerStreamHandlers,
} from './cloud-runner-binding';
import {
  mintCoreRelayLeg,
  verifyRunnerAttachment,
  type PipelineRelayConfig,
  type RunnerAttachmentRefusal,
  type RunnerAttachmentVerdict,
} from './cloud-runner-credentials';
import {
  createCloudRunnerSession,
  deriveRunnerSessionKey,
  type CloudRunnerSession,
  type CloudRunnerSessionFailure,
} from './cloud-runner-session';
import type { WebCoreLeaseFence } from './run-records';

/** A recovery control the web core sends a runner, with its params. */
export type CloudRunnerControl =
  | {
      readonly operation: 'worker.pipeline.execution.resume';
      readonly params: WorkerPipelineExecutionResumeParams;
    }
  | {
      readonly operation: 'worker.pipeline.execution.retry';
      readonly params: WorkerPipelineExecutionRetryParams;
    }
  | {
      readonly operation: 'worker.pipeline.matrixJob.retry';
      readonly params: WorkerPipelineMatrixJobRetryParams;
    }
  | {
      readonly operation: 'worker.pipeline.matrixVariant.cancel';
      readonly params: WorkerPipelineMatrixVariantCancelParams;
    };

/** The web core's core leg to the relay, however it is carried. */
export interface CloudRunnerSocket {
  /** Sends one text frame; false once the leg is closed. */
  send(text: string): boolean;
  close(): void;
}

export interface CloudRunnerClientOptions {
  /** The delegation and the lease epoch this leg accepts. */
  readonly fence: WebCoreLeaseFence;
  readonly socket: CloudRunnerSocket;
  /** Checks an attached runner's credential; the run records by default. */
  readonly verify?: (attached: {
    readonly credentialId: string;
    readonly leaseEpoch: number;
  }) => Promise<RunnerAttachmentVerdict>;
  /**
   * The incarnation's end-to-end session key (ADR 31), by credential id:
   * derived from the web core's session secret, never stored.
   */
  readonly sessionKeyOf: (credentialId: string) => Uint8Array;
  /**
   * Told when a runner the relay attached is refused: its credential failed
   * its check, or its session failed (it does not hold the key, or broke a
   * frame).
   */
  readonly onRefused?: (reason: CloudRunnerRefusal) => void;
}

export type CloudRunnerRefusal =
  | RunnerAttachmentRefusal
  | `session_${CloudRunnerSessionFailure}`;

/** The runner incarnation an attachment is for. */
export interface CloudRunnerAttachment {
  readonly credentialId: string;
  readonly leaseEpoch: number;
}

interface Waiter {
  resolve(binding: CloudRunnerBinding): void;
  reject(error: CloudRunnerCallError): void;
}

function cancelledError(): CloudRunnerCallError {
  return new CloudRunnerCallError({
    kind: 'cancelled',
    message: 'The wait for the cloud runner was cancelled.',
    retry: { kind: 'never' },
  });
}

function closedError(): CloudRunnerCallError {
  return new CloudRunnerCallError({
    kind: 'unavailable',
    message: 'The connection to the cloud runner is closed.',
    retry: { kind: 'never' },
  });
}

/**
 * One delegation's runner, as the web core calls it. Feed it the core leg's
 * frames with `receive` and its end with `socketClosed`.
 */
export class CloudRunnerClient {
  readonly fence: WebCoreLeaseFence;
  private readonly socket: CloudRunnerSocket;
  private readonly verify: NonNullable<CloudRunnerClientOptions['verify']>;
  private readonly onRefused: CloudRunnerClientOptions['onRefused'];
  private readonly sessionKeyOf: CloudRunnerClientOptions['sessionKeyOf'];
  private session: CloudRunnerSession | null = null;
  private binding: CloudRunnerBinding | null = null;
  private attachment: CloudRunnerAttachment | null = null;
  /** Bumped on every attach and detach, so a stale check never binds. */
  private generation = 0;
  private readonly waiters: Waiter[] = [];
  private ended = false;

  constructor(options: CloudRunnerClientOptions) {
    this.fence = options.fence;
    this.socket = options.socket;
    this.verify =
      options.verify ??
      ((attached) =>
        verifyRunnerAttachment({ fence: options.fence, attached }));
    this.onRefused = options.onRefused;
    this.sessionKeyOf = options.sessionKeyOf;
  }

  /** The verified runner incarnation, while one is attached. */
  get attached(): CloudRunnerAttachment | null {
    return this.attachment;
  }

  get closed(): boolean {
    return this.ended;
  }

  /** One frame from the relay. */
  receive(text: string): void {
    if (this.ended) return;
    const control = this.control(text);
    if (control === 'attached' || control === 'detached') return;
    // Everything else is the session's: ciphertext only the runner can send.
    this.session?.receive(text);
  }

  /** The core leg ended. */
  socketClosed(): void {
    this.close();
  }

  /** Ends the client and its leg; waiting calls fail. */
  close(): void {
    if (this.ended) return;
    this.ended = true;
    this.detach();
    for (const waiter of this.waiters.splice(0)) waiter.reject(closedError());
    this.socket.close();
  }

  /** The current attachment's binding, once a verified runner is attached. */
  bound(signal?: AbortSignal): Promise<CloudRunnerBinding> {
    if (this.ended) return Promise.reject(closedError());
    if (signal?.aborted === true) return Promise.reject(cancelledError());
    if (this.binding !== null && !this.binding.closed)
      return Promise.resolve(this.binding);
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        const at = this.waiters.indexOf(waiter);
        if (at >= 0) this.waiters.splice(at, 1);
        reject(cancelledError());
      };
      const waiter: Waiter = {
        resolve: (binding) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(binding);
        },
        reject: (error) => {
          signal?.removeEventListener('abort', onAbort);
          reject(error);
        },
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  async start(
    params: WorkerPipelineExecutionStartParams,
    idempotencyKey: string,
  ): Promise<{ execution: WorkerPipelineExecution }> {
    const binding = await this.bound();
    return WorkerPipelineExecutionResultSchema.parse(
      await binding.instruction(
        'worker.pipeline.execution.start',
        params,
        idempotencyKey,
      ),
    );
  }

  async get(
    executionId: string,
    signal?: AbortSignal,
    options: { readonly detail?: true } = {},
  ): Promise<WorkerPipelineExecutionView> {
    const binding = await this.bound(signal);
    return WorkerPipelineExecutionGetResultSchema.parse(
      await binding.query(
        'worker.pipeline.execution.get',
        { executionId, ...options },
        signal,
      ),
    );
  }

  async list(
    params: WorkerPipelineExecutionListParams = {},
  ): Promise<WorkerPipelineExecutionListResult> {
    const binding = await this.bound();
    return WorkerPipelineExecutionListResultSchema.parse(
      await binding.query('worker.pipeline.execution.list', params),
    );
  }

  async cancel(
    executionId: string,
    idempotencyKey: string,
  ): Promise<{ execution: WorkerPipelineExecution }> {
    const binding = await this.bound();
    return WorkerPipelineExecutionResultSchema.parse(
      await binding.instruction(
        'worker.pipeline.execution.cancel',
        { executionId },
        idempotencyKey,
      ),
    );
  }

  /**
   * A recovery control (CAN-4141) on a run this runner holds, keyed by the
   * control's request id, so a resend never applies it twice.
   */
  async runControl(
    control: CloudRunnerControl,
  ): Promise<WorkerPipelineControlResult> {
    const binding = await this.bound();
    return WorkerPipelineControlResultSchema.parse(
      await binding.instruction(
        control.operation,
        control.params,
        control.params.requestId,
      ),
    );
  }

  /**
   * Checkpoints one run (CAN-6199): it starts no new step, its running steps
   * may finish for `drainMs`, and the rest pauses with `host_rollover`.
   */
  async checkpoint(
    executionId: string,
    drainMs: number,
    idempotencyKey: string,
  ): Promise<{ execution: WorkerPipelineExecution }> {
    const binding = await this.bound();
    return WorkerPipelineExecutionResultSchema.parse(
      await binding.instruction(
        'worker.pipeline.execution.checkpoint',
        { requestId: idempotencyKey, executionId, drainMs },
        idempotencyKey,
      ),
    );
  }

  /** Sends one chunk of a pipeline's data to restore (CAN-6317). */
  async importPipelineData(
    params: WorkerPipelineDataImportParams,
    idempotencyKey: string,
  ): Promise<WorkerPipelineDataImportResult> {
    const binding = await this.bound();
    return WorkerPipelineDataImportResultSchema.parse(
      await binding.instruction(
        'worker.pipeline.data.import',
        params,
        idempotencyKey,
      ),
    );
  }

  /** Reads one chunk of a pipeline's data to save (CAN-6317). */
  async exportPipelineData(
    params: WorkerPipelineDataExportParams,
    idempotencyKey: string,
  ): Promise<WorkerPipelineDataExportResult> {
    const binding = await this.bound();
    return WorkerPipelineDataExportResultSchema.parse(
      await binding.instruction(
        'worker.pipeline.data.export',
        params,
        idempotencyKey,
      ),
    );
  }

  /** Sends one chunk of a run's capability delivery (CAN-6439). */
  async importCapabilities(
    params: WorkerPipelineCapabilitiesImportParams,
    idempotencyKey: string,
  ): Promise<WorkerPipelineCapabilitiesImportResult> {
    const binding = await this.bound();
    return WorkerPipelineCapabilitiesImportResultSchema.parse(
      await binding.instruction(
        'worker.pipeline.capabilities.import',
        params,
        idempotencyKey,
      ),
    );
  }

  /** Reads one chunk of an agent step's transcript to keep (CAN-6421). */
  async exportTranscript(
    params: WorkerPipelineExecutionTranscriptExportParams,
    idempotencyKey: string,
  ): Promise<WorkerPipelineExecutionTranscriptExportResult> {
    const binding = await this.bound();
    return WorkerPipelineExecutionTranscriptExportResultSchema.parse(
      await binding.instruction(
        'worker.pipeline.execution.transcript.export',
        params,
        idempotencyKey,
      ),
    );
  }

  /** Follows a run's events, after `cursor` when given (CAN-6161). */
  async events(
    executionId: string,
    cursor: CanopyStreamCursor | undefined,
    handlers: CloudRunnerStreamHandlers,
    signal?: AbortSignal,
  ): Promise<CloudRunnerStreamHandle> {
    const binding = await this.bound(signal);
    return binding.openStream(
      'worker.pipeline.execution.events',
      { executionId, ...(cursor && { cursor }) },
      handlers,
      signal,
    );
  }

  /** Holds the owner subscription: every pending host request, then live ones. */
  async hostRequests(
    handlers: CloudRunnerStreamHandlers,
  ): Promise<CloudRunnerStreamHandle> {
    const binding = await this.bound();
    return binding.openStream('worker.pipeline.hostRequests', {}, handlers);
  }

  async respond(
    executionId: string,
    requestId: string,
    result: WorkerPipelineHostResult,
  ): Promise<WorkerPipelineHostRespondResult> {
    const binding = await this.bound();
    return WorkerPipelineHostRequestRespondResultSchema.parse(
      await binding.instruction('worker.pipeline.hostRequest.respond', {
        executionId,
        requestId,
        result,
      }),
    );
  }

  /** Handles a relay notice; null for a frame that is not one. */
  private control(text: string): 'attached' | 'detached' | null {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return null;
    }
    const attached = PipelineRelayAttachedSchema.safeParse(value);
    if (attached.success) {
      this.attach(attached.data);
      return 'attached';
    }
    if (PipelineRelayDetachedSchema.safeParse(value).success) {
      this.detach();
      return 'detached';
    }
    return null;
  }

  private attach(notice: PipelineRelayAttached): void {
    this.detach();
    const generation = this.generation;
    const { credentialId, leaseEpoch, attachmentId } = notice.params;
    const current = (): boolean =>
      !this.ended && generation === this.generation;
    const answer = (method: string): void => {
      this.socket.send(
        JSON.stringify({ jsonrpc: '2.0', method, params: { attachmentId } }),
      );
    };
    const refuse = (reason: CloudRunnerRefusal | null): void => {
      // The relay closes the refused runner; this leg waits for the next one.
      answer(PIPELINE_RELAY_REFUSE_METHOD);
      if (reason !== null) this.onRefused?.(reason);
    };
    void this.verify({ credentialId, leaseEpoch }).then(
      (verdict) => {
        if (!current()) return;
        if (!verdict.ok) {
          refuse(verdict.reason);
          return;
        }
        // Accepted first: the relay forwards nothing until it is. Then the
        // session proves the runner holds the incarnation's key.
        answer(PIPELINE_RELAY_ACCEPT_METHOD);
        const session = createCloudRunnerSession({
          role: 'core',
          sessionKey: this.sessionKeyOf(credentialId),
          send: (frame) => current() && this.socket.send(frame),
          onReady: () => {
            if (!current()) return;
            this.attachment = { credentialId, leaseEpoch };
            const binding = new CloudRunnerBinding({
              send: (frame) => current() && session.send(frame),
              // A runner that sends what the binding cannot accept is
              // refused, so a fresh attachment can serve the waiting calls.
              onFailed: () => {
                if (!current()) return;
                this.detach();
                refuse('session_bad_frame');
              },
            });
            this.binding = binding;
            for (const waiter of this.waiters.splice(0))
              waiter.resolve(binding);
          },
          onMessage: (envelope) => {
            if (current()) this.binding?.receive(envelope);
          },
          onFailed: (failure) => {
            if (!current()) return;
            this.detach();
            refuse(`session_${failure}`);
          },
        });
        this.session = session;
        session.start();
      },
      () => {
        // The check could not run: refuse rather than call an unchecked runner.
        if (!current()) return;
        refuse(null);
      },
    );
  }

  private detach(): void {
    this.generation += 1;
    this.attachment = null;
    this.session?.close();
    this.session = null;
    const binding = this.binding;
    this.binding = null;
    binding?.close();
  }
}

/**
 * Opens the web core's core leg to the pipeline relay for one delegation
 * and lease epoch, and the client over it. The caller (CP-19) reopens it
 * when the leg ends.
 */
export function openCloudRunnerClient(input: {
  readonly fence: WebCoreLeaseFence;
  readonly config: PipelineRelayConfig;
  readonly onRefused?: (reason: CloudRunnerRefusal) => void;
  readonly WebSocketImpl?: typeof WebSocket;
}): CloudRunnerClient {
  const WebSocketImpl = input.WebSocketImpl ?? WebSocket;
  const leg = mintCoreRelayLeg({ fence: input.fence, config: input.config });
  const socket = new WebSocketImpl(leg.url, leg.protocols);
  const client = new CloudRunnerClient({
    fence: input.fence,
    socket: {
      send: (text) => {
        if (socket.readyState !== WebSocketImpl.OPEN) return false;
        socket.send(text);
        return true;
      },
      close: () => socket.close(),
    },
    sessionKeyOf: (credentialId) =>
      deriveRunnerSessionKey(input.config.sessionSecret, credentialId),
    ...(input.onRefused && { onRefused: input.onRefused }),
  });
  socket.addEventListener('message', (event) => {
    if (typeof event.data === 'string') client.receive(event.data);
  });
  socket.addEventListener('close', () => client.socketClosed());
  socket.addEventListener('error', () => client.socketClosed());
  return client;
}
