// ---------------------------------------------------------------------------
// A cloud run's read-only job variants, each a child run in a sandbox of its
// own (CAN-6892 part 2b).
//
// A runner whose launch says `isolatedJobs: 'owner'` raises, for each variant
// of its own `isolation: read_only` jobs (part 2a):
//
// - `owner.isolatedJob.write` (side `request`): the variant's request, a
//   JSON document, in order, in chunks. Each chunk is one object in the
//   run's storage, under its incarnation's prefix
//   (`web-core-runs/<delegation>/<epoch>/isolated-jobs/<variant>/`), so the
//   retention sweep takes whatever a run leaves (CAN-6870).
// - `owner.isolatedJob.run`: starts the variant as a `job` child run
//   (`CloudRunService.startChild`), cut from the request's commit, waits for
//   its end, and answers with its outcome's digest. A place the variant
//   can't be cut from, or a start the run service refuses (a tree at its
//   cap, a start check), answers `unavailable`: the variant runs in the
//   parent's sandbox. A withdrawal (a cancel, `fail_fast`, a checkpoint,
//   a handoff) cancels the child, and the resumed parent sends the variant
//   again; a reattach's resend waits on the same child. A child that pauses is cancelled and fails the request: a
//   variant never pauses.
// - `owner.isolatedJob.read` (side `outcome`): the variant's outcome back.
//
// The child's runner (`isolatedJobs: 'variant'`) reads its request and
// writes its outcome under the prefix its start names. Neither side names
// another's prefix: the parent's is its own fence, the child's its start.
// The documents are transfers between two of the run's sandboxes, never a
// record anyone reads; the request is deleted once its child ended.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  WORKER_PIPELINE_ISOLATED_JOB_CHUNK_MAX_BYTES,
  isTerminalOperationStatus,
  type WorkerPipelineHostRequest,
  type WorkerPipelineHostResult,
  type WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import { loggerFor } from '@/lib/logger';
import type { CloudHostPerson } from './cloud-run-host-actions';
import type { CloudOwnerAnswers } from './cloud-run-plans';
import type { CloudRunLocation } from './cloud-run-location';
import {
  CLOUD_RUN_DELEGATED_CHILD_POLL_MS,
  CloudRunDelegatedChildRefusal,
  PRISMA_CLOUD_RUN_DELEGATED_CHILD_PORTS,
  type CloudRunDelegatedChildPorts,
  type CloudRunDelegatedChildRef,
} from './cloud-run-delegated-children';
import type { CloudRunStartParams } from './cloud-run-service';
import { CLOUD_HOST_REQUEST_WITHDRAWN } from './cloud-runner-host-requests';
import { WebCoreError } from './operations';
import type { WebCoreLeaseFence } from './run-records';

const log = loggerFor('web-core');

type Side = 'request' | 'outcome';
type Payload = { readonly sha256: string; readonly byteSize: number };

/** A variant's documents, kept for one run's sandboxes. */
export interface CloudRunIsolatedJobObjects {
  /** The objects under `prefix`, with their sizes. */
  list(
    prefix: string,
  ): Promise<readonly { readonly name: string; readonly sizeBytes: number }[]>;
  /** Writes the object unless one is there; false when one was. */
  putIfAbsent(objectKey: string, bytes: Uint8Array): Promise<boolean>;
  read(objectKey: string): Promise<Uint8Array>;
  delete(objectKey: string): Promise<void>;
}

/** A variant's child start, as the parent's request asked for it. */
export interface CloudRunIsolatedJobStart {
  readonly runExecutionId: string;
  readonly variantId: string;
  /** The variant's job in its parent's workflow. */
  readonly logicalJobId: string;
  /** Its parent's recorded start: the child starts as its parent did. */
  readonly parent: CloudRunStartParams;
  readonly location: CloudRunLocation;
  readonly isolatedJob: NonNullable<CloudRunStartParams['isolatedJob']>;
}

/** What the answers read and do; the run service, records and storage in production. */
export interface CloudRunIsolatedJobPorts extends Pick<
  CloudRunDelegatedChildPorts,
  'status' | 'cancel' | 'sleep' | 'now'
> {
  readonly objects: CloudRunIsolatedJobObjects;
  /**
   * The place a variant is cut from: the run's own at `commit`, as a run
   * sandbox of its own, or null when it can't be (no checkout, a commit the
   * provider doesn't hold, more than one repository).
   */
  place(
    person: CloudHostPerson,
    location: CloudRunLocation | undefined,
    commit: string,
  ): Promise<CloudRunLocation | null>;
  /** Starts the child as the run's person; a refusal throws its typed failure. */
  start(
    person: CloudHostPerson,
    start: CloudRunIsolatedJobStart,
  ): Promise<void>;
  /** Runs `then` after `ms`, unless the returned stop runs first. */
  schedule(ms: number, then: () => void): () => void;
  /**
   * Queues and admits a recorded child that never was: its first start died
   * between its record and its admission.
   */
  readmit(childExecutionId: string): Promise<void>;
}

/**
 * How long a variant's child waits for its run request to come again after
 * the request's stream ended (a relay reattach): a runner's lease TTL. A
 * request withdrawn while no stream carried it is never sent again, so its
 * child is cancelled then.
 */
export const CLOUD_RUN_ISOLATED_JOB_REATTACH_GRACE_MS = 300_000;

/**
 * How long a variant's request is kept after its last part when no run
 * request comes for it (the variant cancelled or out of time while it
 * uploaded): then it goes, with its slot. Twice the reattach grace, so a
 * run request a reconnect resends still finds it.
 */
export const CLOUD_RUN_ISOLATED_JOB_UPLOAD_IDLE_MS = 600_000;

/** How many times a variant's child status is read before it falls back. */
const STATUS_ATTEMPTS = 3;
const STATUS_RETRY_MS = 1_000;

/** Where a variant's fallback to its parent's sandbox is kept, for a resend. */
const UNAVAILABLE_DECISION = 'unavailable';

/** The run whose runner raises the requests, as its supervisor holds it. */
export interface CloudRunIsolatedJobRun {
  readonly executionId: string;
  /** Its incarnation's fence: the parent's documents live under it. */
  readonly fence: WebCoreLeaseFence;
  readonly start: CloudRunStartParams | null;
  /** The run's person, read when a variant starts; null when it can't be. */
  readonly person: () => Promise<CloudHostPerson | null>;
}

function failure(message: string): WorkerPipelineHostResult {
  return { status: 'failure', failureReason: null, message, outputs: {} };
}

function owner(value: WorkerPipelineOwnerResult): WorkerPipelineHostResult {
  return { status: 'owner', value };
}

/**
 * How a run's launch runs its read-only job variants (CAN-6892): a
 * variant's own run runs the request its parent keeps, and a run with a
 * checkout places its variants as child runs of their own. A global run's
 * variants have no commit to cut a sandbox from, so they stay in its own.
 */
export function cloudRunIsolatedJobsLaunch(
  start: Pick<CloudRunStartParams, 'child' | 'runScope' | 'isolatedJob'>,
): {
  readonly isolatedJobs?: 'owner' | 'variant';
  readonly isolatedVariantJob?: string;
} {
  if (start.child?.kind === 'job')
    return start.isolatedJob === undefined
      ? {}
      : {
          isolatedJobs: 'variant',
          isolatedVariantJob: start.isolatedJob.logicalJobId,
        };
  return start.runScope === 'global' ? {} : { isolatedJobs: 'owner' };
}

/**
 * How many variant requests one incarnation keeps at once: twice the live
 * delegated children a run's tree may hold, so a runner can't fill the
 * run's storage with requests it never runs. Each goes once its child ends.
 */
export const CLOUD_RUN_ISOLATED_JOB_REQUESTS_KEPT_MAX = 32;

/** Where a parent incarnation keeps its variants' documents. */
function cloudRunIsolatedJobsRoot(fence: WebCoreLeaseFence): string {
  return `web-core-runs/${fence.delegationId}/${String(fence.leaseEpoch)}/isolated-jobs/`;
}

/** Where a parent incarnation keeps one variant's documents. */
export function cloudRunIsolatedJobPrefix(
  fence: WebCoreLeaseFence,
  variantId: string,
): string {
  return `${cloudRunIsolatedJobsRoot(fence)}${variantId.toLowerCase()}/`;
}

const OFFSET_DIGITS = 12;
const PART = /^([0-9a-f]{64})-(\d+)\/(\d{12})$/;

function partKey(
  prefix: string,
  side: Side,
  payload: Payload,
  offset: number,
): string {
  return `${prefix}${side}/${payload.sha256}-${String(payload.byteSize)}/${String(offset).padStart(OFFSET_DIGITS, '0')}`;
}

interface Kept {
  readonly payload: Payload;
  /** Each part's size by its offset. */
  readonly parts: ReadonlyMap<number, number>;
  /** How much of the document is there from its start. */
  readonly received: number;
}

/** One side's document as it is kept, or null; a throw when two are. */
async function keptDocument(
  objects: CloudRunIsolatedJobObjects,
  prefix: string,
  side: Side,
): Promise<Kept | null> {
  const base = `${prefix}${side}/`;
  let payload: Payload | null = null;
  const parts = new Map<number, number>();
  for (const object of await objects.list(base)) {
    const match = PART.exec(object.name.slice(base.length));
    if (match === null) continue;
    const [, sha256 = '', byteSize = '', offset = ''] = match;
    if (
      payload !== null &&
      (payload.sha256 !== sha256 || payload.byteSize !== Number(byteSize))
    )
      throw new Error('Two documents are kept for one variant.');
    payload = { sha256, byteSize: Number(byteSize) };
    parts.set(Number(offset), object.sizeBytes);
  }
  if (payload === null) return null;
  let received = 0;
  for (;;) {
    const size = parts.get(received);
    if (size === undefined || size === 0) break;
    received += size;
  }
  return { payload, parts, received };
}

function samePayload(left: Payload, right: Payload): boolean {
  return left.sha256 === right.sha256 && left.byteSize === right.byteSize;
}

/** A typed refusal's message, as the delegated child start's are; null otherwise. */
function refusalOf(error: unknown): string | null {
  if (error instanceof CloudRunDelegatedChildRefusal)
    return error.message.slice(0, 1_024);
  if (error instanceof WebCoreError && error.payload.kind !== 'unavailable')
    return error.payload.message.slice(0, 1_024);
  return null;
}

const CANCEL_ATTEMPTS = 3;
const CANCEL_RETRY_MS = 500;

/** Whether the child's cancel was recorded. */
async function cancelChild(
  ports: CloudRunIsolatedJobPorts,
  child: CloudRunDelegatedChildRef,
): Promise<boolean> {
  for (let attempt = 1; attempt <= CANCEL_ATTEMPTS; attempt += 1) {
    try {
      await ports.cancel(child);
      return true;
    } catch (error) {
      if (attempt === CANCEL_ATTEMPTS)
        log.warn('A read-only job variant could not be cancelled', {
          childExecutionId: child.childExecutionId,
          error: error instanceof Error ? error.name : 'unknown',
        });
      else await ports.sleep(CANCEL_RETRY_MS * attempt, undefined);
    }
  }
  return false;
}

/** Deletes a document's parts; what stays goes with the run's retention. */
async function deleteDocument(
  objects: CloudRunIsolatedJobObjects,
  prefix: string,
  side: Side,
): Promise<void> {
  try {
    for (const object of await objects.list(`${prefix}${side}/`))
      await objects.delete(object.name);
  } catch {
    // The retention sweep takes it with the run (CAN-6870).
  }
}

/** The web core's answers to a run's `owner.isolatedJob.*` requests. */
export function cloudRunIsolatedJobAnswers(
  run: CloudRunIsolatedJobRun,
  ports: CloudRunIsolatedJobPorts,
): CloudOwnerAnswers {
  const variantStart = run.start?.isolatedJob;
  /** The prefix a side's request names, or null when this run may not use it. */
  const prefixOf = (
    request: WorkerPipelineHostRequest,
    side: Side,
    variantId: string | undefined,
    writes: boolean,
  ): string | null => {
    // Only the run's own steps raise these; a child workflow's jobs run in
    // its sandbox (part 2a).
    if (request.executionId.toLowerCase() !== run.executionId.toLowerCase())
      return null;
    // The parent writes requests and reads outcomes; a variant the reverse.
    const parentSide = writes ? 'request' : 'outcome';
    if (side === parentSide)
      return variantStart === undefined && variantId !== undefined
        ? cloudRunIsolatedJobPrefix(run.fence, variantId)
        : null;
    return variantStart !== undefined && variantId === undefined
      ? variantStart.prefix
      : null;
  };

  // The children whose run request's stream ended, until it comes again.
  const detached = new Map<string, () => void>();
  // Each variant's latest run handler: an older one that resumes after its
  // resend took over leaves the child to it.
  const generations = new Map<string, number>();
  // The variants whose request this incarnation holds a slot for, taken
  // before any await, so concurrent first parts can't pass the cap together.
  const slots = new Set<string>();
  // The requests whose upload no run request has claimed yet, each with its
  // expiry's stop.
  const uploads = new Map<string, () => void>();
  // Each variant's decision (find its child, or place, start or fall back)
  // runs one handler at a time: a resend's waits for an older one's, then
  // reads what it decided, so no cancel or fallback lands across a takeover.
  const deciding = new Map<string, Promise<void>>();
  const exclusively = async <T>(
    variantId: string,
    body: () => Promise<T>,
  ): Promise<T> => {
    const prior = deciding.get(variantId) ?? Promise.resolve();
    let release = (): void => undefined;
    const mine = new Promise<void>((done) => {
      release = done;
    });
    const tail = prior.then(() => mine);
    deciding.set(variantId, tail);
    await prior;
    try {
      return await body();
    } finally {
      release();
      if (deciding.get(variantId) === tail) deciding.delete(variantId);
    }
  };
  const overCap = (): WorkerPipelineHostResult => ({
    // The owner can't place it now: the variant runs in the parent's
    // sandbox, as with an owner that answers none of this.
    status: 'failure',
    failureReason: 'unsupported_action',
    message: 'This run keeps as many read-only job requests as it may at once.',
    outputs: {},
  });
  /** Its request goes, and with it its slot. */
  const dropRequest = async (
    variantId: string,
    prefix: string,
  ): Promise<void> => {
    await deleteDocument(ports.objects, prefix, 'request');
    slots.delete(variantId);
  };

  /** Keeps one part of a document, in order. */
  const writePart = async (
    action: Extract<
      WorkerPipelineHostRequest['request'],
      { action: 'owner.isolatedJob.write' }
    >,
    prefix: string,
  ): Promise<WorkerPipelineHostResult> => {
    const bytes = Buffer.from(action.chunk, 'base64');
    const end = action.offset + bytes.byteLength;
    if (
      bytes.byteLength === 0 ||
      bytes.byteLength > WORKER_PIPELINE_ISOLATED_JOB_CHUNK_MAX_BYTES ||
      end > action.payload.byteSize
    )
      return failure("This part doesn't fit the read-only job's files.");
    const kept = await keptDocument(ports.objects, prefix, action.side);
    if (kept !== null && !samePayload(kept.payload, action.payload))
      return failure('Other files are kept for this read-only job.');
    const received = kept?.received ?? 0;
    // A new request counts against what the incarnation keeps at once.
    if (kept === null && action.side === 'request') {
      const root = cloudRunIsolatedJobsRoot(run.fence);
      const requests = new Set(
        (await ports.objects.list(root)).flatMap((object) => {
          const [variant, side] = object.name.slice(root.length).split('/');
          return side === 'request' && variant !== undefined ? [variant] : [];
        }),
      );
      // Over the cap, the variant runs in the parent's sandbox: the
      // owner can't place it now, as an owner that doesn't answer these.
      // Others kept already, as by an earlier incarnation's answers.
      if (requests.size >= CLOUD_RUN_ISOLATED_JOB_REQUESTS_KEPT_MAX)
        return overCap();
    }
    if (action.offset === received) {
      const key = partKey(prefix, action.side, action.payload, action.offset);
      const written = await ports.objects.putIfAbsent(key, bytes);
      // One written meanwhile, as by a resend racing it, is this part
      // only when its bytes are.
      if (!written) {
        const stored = await ports.objects.read(key).catch(() => null);
        if (stored === null || !Buffer.from(stored).equals(bytes))
          return failure('This part of the read-only job is kept already.');
      }
    } else if (kept?.parts.get(action.offset) !== bytes.byteLength) {
      // Only a resent part comes again; any other offset is out of order.
      return failure("This part comes out of the read-only job's order.");
    }
    const now = action.offset === received ? end : received;
    return owner({
      kind: 'isolatedJob.write',
      received: now,
      complete: now === action.payload.byteSize,
    });
  };

  return {
    'owner.isolatedJob.write': async (request) => {
      const action = request.request;
      if (action.action !== 'owner.isolatedJob.write')
        return failure('Not a read-only job write.');
      const prefix = prefixOf(request, action.side, action.variantId, true);
      if (prefix === null) return failure('This run may not write here.');
      // A new request takes its slot before anything else.
      const variantId = action.variantId;
      let reserved = false;
      if (
        action.side === 'request' &&
        variantId !== undefined &&
        !slots.has(variantId)
      ) {
        if (slots.size >= CLOUD_RUN_ISOLATED_JOB_REQUESTS_KEPT_MAX)
          return overCap();
        slots.add(variantId);
        reserved = true;
      }
      // A request no run request claims goes once it has been idle a while,
      // so an abandoned upload doesn't hold its slot.
      const expireIdle = (id: string): void => {
        if (generations.has(id)) return;
        uploads.get(id)?.();
        uploads.set(
          id,
          ports.schedule(CLOUD_RUN_ISOLATED_JOB_UPLOAD_IDLE_MS, () => {
            uploads.delete(id);
            if (generations.has(id)) return;
            void dropRequest(id, prefix).catch(() => undefined);
          }),
        );
      };
      let result: WorkerPipelineHostResult;
      try {
        result = await writePart(action, prefix);
      } catch (error) {
        // A first part whose write failed may have kept some of it: its
        // request expires as an idle one does, which frees its slot.
        if (reserved && variantId !== undefined) expireIdle(variantId);
        throw error;
      }
      // A part that kept nothing gives a slot it just took back.
      if (reserved && result.status !== 'owner' && variantId !== undefined)
        slots.delete(variantId);
      if (
        result.status === 'owner' &&
        action.side === 'request' &&
        variantId !== undefined
      )
        expireIdle(variantId);
      return result;
    },
    'owner.isolatedJob.read': async (request) => {
      const action = request.request;
      if (action.action !== 'owner.isolatedJob.read')
        return failure('Not a read-only job read.');
      const prefix = prefixOf(request, action.side, action.variantId, false);
      if (prefix === null) return failure('This run may not read here.');
      const kept = await keptDocument(ports.objects, prefix, action.side);
      if (kept === null || kept.received !== kept.payload.byteSize)
        return failure("The read-only job's files aren't all here.");
      const size = kept.parts.get(action.offset);
      if (size === undefined)
        return failure("No part of the read-only job's files starts there.");
      const bytes = await ports.objects.read(
        partKey(prefix, action.side, kept.payload, action.offset),
      );
      return owner({
        kind: 'isolatedJob.read',
        payload: kept.payload,
        offset: action.offset,
        chunk: Buffer.from(bytes).toString('base64'),
        complete: action.offset + bytes.byteLength === kept.payload.byteSize,
      });
    },

    'owner.isolatedJob.run': async (request, signal) => {
      const action = request.request;
      if (action.action !== 'owner.isolatedJob.run')
        return failure('Not a read-only job run.');
      const prefix = prefixOf(request, 'request', action.variantId, true);
      if (prefix === null) return failure('This run may not run a variant.');
      // This handler is the variant's latest from its first step: a resend
      // takes over from any older one, which then changes nothing.
      const generation = (generations.get(action.variantId) ?? 0) + 1;
      generations.set(action.variantId, generation);
      const latest = (): boolean =>
        generations.get(action.variantId) === generation;
      detached.get(action.variantId)?.();
      detached.delete(action.variantId);
      uploads.get(action.variantId)?.();
      uploads.delete(action.variantId);
      const superseded = (): WorkerPipelineHostResult =>
        failure("The read-only job's request was sent again.");
      // A child whose cancel couldn't be recorded may still run: the job
      // fails rather than run again in the parent's sandbox, and its request
      // stays, so a resend whose answer was lost finds the child again.
      const uncancelled = (): WorkerPipelineHostResult =>
        failure(
          "The read-only job's sandbox couldn't be stopped, so the job doesn't run again here.",
        );
      const { start } = run;
      const person = await run.person().catch(() => null);
      if (!latest()) return superseded();
      if (person === null || start === null)
        return {
          status: 'failure',
          failureReason: 'owner_context_unavailable',
          message: "This workflow's owner can't be checked right now.",
          outputs: {},
        };
      const unavailableAnswer = (reason: string): WorkerPipelineHostResult =>
        owner({
          kind: 'isolatedJob.run',
          outcome: { kind: 'unavailable', reason: reason.slice(0, 1_024) },
        });
      const decisionKey = `${prefix}${UNAVAILABLE_DECISION}`;
      const unavailable = async (
        reason: string,
      ): Promise<WorkerPipelineHostResult> => {
        // The variant runs in its parent's sandbox. The decision is kept
        // first, so a resend whose answer was lost answers it again; then
        // its request goes. It runs only while this handler decides, so a
        // resend that took over meanwhile reads it and answers the same.
        await ports.objects.putIfAbsent(
          decisionKey,
          Buffer.from(reason.slice(0, 1_024), 'utf8'),
        );
        await dropRequest(action.variantId, prefix);
        return latest() ? unavailableAnswer(reason) : superseded();
      };
      const child: CloudRunDelegatedChildRef = {
        childExecutionId: action.variantId,
        parentExecutionId: run.executionId,
        runExecutionId: run.executionId,
      };
      const decision = await exclusively(
        action.variantId,
        async (): Promise<WorkerPipelineHostResult | null> => {
          // An older handler that waited behind its resend leaves it to it.
          if (!latest()) return superseded();
          // A fallback already decided for this variant answers again.
          const decided = (await ports.objects.list(decisionKey)).some(
            (object) => object.name === decisionKey,
          )
            ? Buffer.from(await ports.objects.read(decisionKey)).toString(
                'utf8',
              )
            : null;
          if (decided !== null) return unavailableAnswer(decided);
          // A resend after a reattach finds the child it started, and waits on
          // it, whether or not its request is still kept: it is never placed
          // again.
          // A status that can't be read is read again a few times.
          let recorded: Awaited<ReturnType<typeof ports.status>> | undefined;
          for (let attempt = 1; ; attempt += 1) {
            try {
              recorded = await ports.status(action.variantId);
              break;
            } catch {
              recorded = undefined;
              if (attempt === STATUS_ATTEMPTS) break;
              await ports.sleep(STATUS_RETRY_MS * attempt, signal);
            }
          }
          if (!latest()) return superseded();
          if (recorded === null) {
            const kept = await keptDocument(ports.objects, prefix, 'request');
            if (
              kept === null ||
              !samePayload(kept.payload, action.request) ||
              kept.received !== kept.payload.byteSize
            )
              return failure("The read-only job's request isn't all here.");
            let location: CloudRunLocation | null;
            try {
              location = await ports.place(
                person,
                start.location,
                action.commit,
              );
            } catch (error) {
              // A place refused (GitHub to reconnect, a project gone) or not
              // read now (GitHub or the database unreachable) runs the variant in
              // the parent's sandbox, as before this owner placed variants. A
              // resend that took over decides instead.
              if (!latest()) return superseded();
              return unavailable(
                refusalOf(error) ??
                  "This run's commit can't be checked out in a sandbox of its own right now.",
              );
            }
            if (!latest()) return superseded();
            if (location === null)
              return unavailable(
                "This run's commit can't be checked out in a sandbox of its own.",
              );
            try {
              await ports.start(person, {
                runExecutionId: run.executionId,
                variantId: action.variantId,
                logicalJobId: action.logicalJobId,
                parent: start,
                location,
                isolatedJob: {
                  prefix,
                  commit: action.commit,
                  request: action.request,
                  logicalJobId: action.logicalJobId,
                },
              });
            } catch (error) {
              // A start that failed after it admitted the child leaves none
              // running; its refusal runs the variant in the parent's sandbox.
              // A resend that took over before it is left to find the child.
              // One that takes over during the cancel waits for it, then reads
              // this fallback.
              if (!latest()) return superseded();
              if (!(await cancelChild(ports, child))) return uncancelled();
              return unavailable(
                refusalOf(error) ??
                  "The read-only job's sandbox can't be started right now.",
              );
            }
          } else if (recorded === 'queued') {
            // Recorded but perhaps never admitted, as when the first start died
            // between its writes: it is queued again from its own record.
            try {
              await ports.readmit(action.variantId);
            } catch {
              // A readmit that failed may still have admitted the child: as
              // after a failed start, it is ended before the variant runs
              // in the parent's sandbox.
              if (!(await cancelChild(ports, child))) return uncancelled();
              return unavailable(
                "The read-only job's sandbox can't be started right now.",
              );
            }
          } else if (recorded === undefined) {
            // Whether a child is recorded still can't be read: any child is
            // ended, and the variant runs in the parent's sandbox.
            if (!(await cancelChild(ports, child))) return uncancelled();
            return unavailable(
              "The read-only job's sandbox can't be read right now.",
            );
          }
          return null;
        },
      );
      if (decision !== null) return decision;
      const settle = async (
        result: WorkerPipelineHostResult,
      ): Promise<WorkerPipelineHostResult> => {
        await dropRequest(action.variantId, prefix);
        return result;
      };
      const deadline = Date.parse(request.deadlineAt);
      for (;;) {
        // A resend that took over waits on the child itself.
        if (!latest()) return superseded();
        if (signal?.aborted === true) {
          // A withdrawal (a cancel, fail_fast, a checkpoint, a handoff)
          // ends the variant: the resumed parent sends it again, to a child
          // of its own. A stream that ended (a reattach) leaves it running:
          // the same request comes again and waits on the same child.
          if (signal.reason !== CLOUD_HOST_REQUEST_WITHDRAWN) {
            // One withdrawn while no stream carried it never comes again:
            // its child ends once the grace passes without it.
            // An older handler whose resend took over leaves the child to it.
            const variantId = action.variantId;
            if (latest()) {
              detached.get(variantId)?.();
              detached.set(
                variantId,
                ports.schedule(CLOUD_RUN_ISOLATED_JOB_REATTACH_GRACE_MS, () => {
                  if (!latest()) return;
                  detached.delete(variantId);
                  // Its request goes with it, so it holds no slot.
                  void cancelChild(ports, child).then(() =>
                    dropRequest(variantId, prefix),
                  );
                }),
              );
            }
            return failure(
              "The read-only job's request ended with its stream.",
            );
          }
          await cancelChild(ports, child);
          return settle(failure("The read-only job's sandbox was cancelled."));
        }
        const status = await ports.status(action.variantId).catch(() => null);
        if (status === 'paused') {
          await cancelChild(ports, child);
          return settle(
            failure(
              "A read-only job's variant can't pause in its own sandbox.",
            ),
          );
        }
        if (status !== null && isTerminalOperationStatus(status)) {
          const outcome = await keptDocument(
            ports.objects,
            prefix,
            'outcome',
          ).catch(() => null);
          if (outcome !== null && outcome.received === outcome.payload.byteSize)
            return settle(
              owner({
                kind: 'isolatedJob.run',
                outcome: { kind: 'completed', payload: outcome.payload },
              }),
            );
          return settle(
            failure(
              status === 'cancelled'
                ? "The read-only job's sandbox was cancelled."
                : "The read-only job's sandbox ended before it finished.",
            ),
          );
        }
        if (ports.now() >= deadline) {
          await cancelChild(ports, child);
          return settle(
            failure("The read-only job's sandbox didn't end in time."),
          );
        }
        await ports.sleep(CLOUD_RUN_DELEGATED_CHILD_POLL_MS, signal);
      }
    },
  };
}

/** The session a run's person starts its variants with. */
async function personSession(person: CloudHostPerson, executionId: string) {
  const [
    { cloudRunWebCoreSession },
    { cloudHostAccount },
    { getDefaultBrand },
  ] = await Promise.all([
    import('./in-process'),
    import('./cloud-run-host-ports'),
    import('@/lib/brand'),
  ]);
  return cloudRunWebCoreSession({
    executionId,
    user: cloudHostAccount(person),
    brandId: getDefaultBrand().id,
  });
}

/**
 * Where a variant is cut from, in production: a folder run's project when
 * its one checkout is at the commit, or a worktree's project with its one
 * repository at the commit when the worktree's branch on GitHub is there.
 * A worktree's own sandbox is its chats', so a variant never runs in it.
 */
async function placeVariant(
  person: CloudHostPerson,
  location: CloudRunLocation | undefined,
  commit: string,
): Promise<CloudRunLocation | null> {
  if (location?.kind === 'project') {
    const [checkout, ...others] = location.checkouts;
    return checkout !== undefined &&
      others.length === 0 &&
      checkout.baseSha === commit
      ? location
      : null;
  }
  if (location?.kind !== 'worktree') return null;
  const [
    { PRISMA_CLOUD_RUN_LOCATION_SOURCE },
    { PRISMA_CLOUD_RUN_CHECKOUT_SOURCE },
    { prisma },
  ] = await Promise.all([
    import('./cloud-run-location-source'),
    import('./cloud-run-checkout'),
    import('@/lib/prisma'),
  ]);
  const project = await PRISMA_CLOUD_RUN_LOCATION_SOURCE.project(
    person.userId,
    location.projectId,
  );
  if (project === null || project.templateId === null) return null;
  const [checkout, ...others] =
    await PRISMA_CLOUD_RUN_LOCATION_SOURCE.checkouts(
      person.userId,
      location.projectId,
    );
  if (checkout === undefined || others.length > 0) return null;
  const repositories = await prisma.cloudWorktreeRepository.findMany({
    where: { cloudWorktree: { externalId: location.worktreeId.toLowerCase() } },
    select: { branchName: true },
    take: 2,
  });
  const [repository, ...rest] = repositories;
  const branch = location.head?.branch ?? repository?.branchName;
  if (branch === undefined || rest.length > 0) return null;
  const [repoOwner = '', repoName = ''] = checkout.repository.split('/');
  const head = await PRISMA_CLOUD_RUN_CHECKOUT_SOURCE.branchHead(
    person.userId,
    { owner: repoOwner, name: repoName },
    branch,
  ).catch(() => null);
  if (head !== commit) return null;
  return {
    kind: 'project',
    projectId: location.projectId,
    templateId: project.templateId,
    checkouts: [{ ...checkout, baseRef: branch, baseSha: commit }],
  };
}

/** The production ports: the private bucket, the run service and the run records. */
export const PRISMA_CLOUD_RUN_ISOLATED_JOB_PORTS: CloudRunIsolatedJobPorts = {
  objects: {
    list: async (prefix) => {
      const { listPrivateObjects } =
        await import('@/lib/uploads/private-object-storage');
      return listPrivateObjects(prefix);
    },
    putIfAbsent: async (objectKey, bytes) => {
      const { writePrivateObject } =
        await import('@/lib/uploads/private-object-storage');
      return writePrivateObject({
        filePath: objectKey,
        bytes,
        contentType: 'application/octet-stream',
        ifAbsent: true,
      });
    },
    read: async (objectKey) => {
      const { readPrivateObject } =
        await import('@/lib/uploads/private-object-storage');
      return readPrivateObject(objectKey);
    },
    delete: async (objectKey) => {
      const { deletePrivateObject } =
        await import('@/lib/uploads/private-object-storage');
      await deletePrivateObject(objectKey);
    },
  },
  place: placeVariant,
  async start(person, start) {
    const [{ getWebCoreOperation }, { webCoreCloudRunService }] =
      await Promise.all([
        import('./run-records'),
        import('./cloud-run-service'),
      ]);
    const parent = await getWebCoreOperation(start.runExecutionId);
    if (parent === null)
      throw new CloudRunDelegatedChildRefusal("The variant's run is gone.");
    const root =
      parent.record.rootOperationId === parent.record.operationId
        ? parent
        : await getWebCoreOperation(parent.record.rootOperationId);
    if (root === null)
      throw new CloudRunDelegatedChildRefusal("The variant's run is gone.");
    const session = await personSession(person, root.record.operationId);
    if (session === null)
      throw new CloudRunDelegatedChildRefusal(
        "This workflow's owner can't be checked right now.",
      );
    // The child starts as its parent started: its recorded workflow,
    // inputs, trigger and event, so its start checks are its parent's.
    const { parent: started } = start;
    await webCoreCloudRunService.startChild(session, {
      root,
      parentOperationId: parent.record.operationId,
      hostOperationId: start.runExecutionId,
      childExecutionId: start.variantId,
      pipelineId: started.pipelineId ?? started.definitionId,
      document: started.document,
      inputs: started.inputs,
      target: { scope: 'global' },
      kind: 'job',
      isolatedJob: {
        ...start.isolatedJob,
        location: start.location,
        eventName: started.eventName,
        ...(started.event === undefined ? {} : { event: started.event }),
      },
    });
  },
  status: (childExecutionId) =>
    PRISMA_CLOUD_RUN_DELEGATED_CHILD_PORTS.status(childExecutionId),
  cancel: (child) => PRISMA_CLOUD_RUN_DELEGATED_CHILD_PORTS.cancel(child),
  sleep: (ms, signal) =>
    PRISMA_CLOUD_RUN_DELEGATED_CHILD_PORTS.sleep(ms, signal),
  now: () => Date.now(),
  async readmit(childExecutionId) {
    const { webCoreCloudRunService } = await import('./cloud-run-service');
    await webCoreCloudRunService.readmitChild(childExecutionId);
  },
  schedule: (ms, then) => {
    const timer = setTimeout(then, ms);
    // A wait for a resend never holds the worker open.
    timer.unref();
    return () => clearTimeout(timer);
  },
};
