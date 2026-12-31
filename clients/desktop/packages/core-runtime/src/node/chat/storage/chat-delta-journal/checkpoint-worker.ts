/**
 * Off-thread worker for delta-journal checkpoint serialization, hashing, and
 * atomic staging writes (CAN-9870 / T5).
 *
 * Runs as a dependency-free inline `node:worker_threads` script so it works
 * identically across Electron main, the packaged core daemon (SEA), desktop
 * CLI, and Jest without requiring extra bundler sidecar entries.
 *
 * One worker session is scoped to a single checkpoint's staging phase (writing
 * any newly rolled-over archived segments plus the three staged index files)
 * and terminated cleanly in `finally`, so worker V8 heap is returned to the OS
 * immediately after large migrations and no idle thread or handle ever leaks.
 *
 * Large arrays/maps are streamed to the worker in bounded chunks with
 * `setImmediate` yields between chunks so neither `JSON.stringify` nor
 * `postMessage` structured cloning blocks the main event loop.
 */
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Worker } from 'node:worker_threads';
import { isRecord } from '../../../type-guards';
import {
  estimateJsonBytes,
  liveIndexSegmentsDirectory,
  type LiveIndexSegmentDescriptor,
  type PlannedArchivedSegment,
} from './live-index-segments';

/** Target structured-clone payload per `postMessage` chunk (48 KiB). */
const STREAM_CHUNK_TARGET_BYTES = 48 * 1024;
/** Upper bound on a single worker job before failing closed. */
const WORKER_JOB_TIMEOUT_MS = 120_000;

const CHECKPOINT_WORKER_SOURCE = `
'use strict';
const { parentPort } = require('node:worker_threads');
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');

if (!parentPort) {
  throw new Error('Checkpoint worker requires a parentPort');
}

function defineProperty(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function writeBufferAtomic(tempPath, finalPath, buffer) {
  let fd;
  let renamed = false;
  try {
    fd = fs.openSync(
      tempPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      0o600,
    );
    let offset = 0;
    while (offset < buffer.byteLength) {
      const written = fs.writeSync(
        fd,
        buffer,
        offset,
        buffer.byteLength - offset,
      );
      if (written === 0) {
        throw new Error('Unable to make progress writing checkpoint file');
      }
      offset += written;
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tempPath, finalPath);
    renamed = true;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    if (!renamed) {
      try { fs.rmSync(tempPath, { force: true }); } catch {}
    }
  }
}

const segmentJobs = new Map();
const indexJobs = new Map();

function replyOk(jobId, payload) {
  parentPort.postMessage({ type: 'result', jobId, ok: true, ...payload });
}

function replyError(jobId, error) {
  const message = error instanceof Error ? error.message : String(error);
  const code = error && typeof error === 'object' && typeof error.code === 'string'
    ? error.code
    : undefined;
  parentPort.postMessage({ type: 'result', jobId, ok: false, message, code });
}

parentPort.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  const jobId = msg.jobId;
  try {
    switch (msg.type) {
      case 'segment-begin': {
        segmentJobs.set(jobId, {
          segmentsDir: msg.segmentsDir,
          sequence: msg.sequence,
          tempNonce: msg.tempNonce,
          tabs: [],
          runtimeByChatId: {},
          runtimeIds: [],
        });
        break;
      }
      case 'segment-chunk': {
        const job = segmentJobs.get(jobId);
        if (!job) throw new Error('Unknown segment checkpoint job');
        if (Array.isArray(msg.tabs)) {
          for (let i = 0; i < msg.tabs.length; i += 1) {
            job.tabs.push(msg.tabs[i]);
          }
        }
        if (Array.isArray(msg.runtimeEntries)) {
          for (let i = 0; i < msg.runtimeEntries.length; i += 1) {
            const pair = msg.runtimeEntries[i];
            defineProperty(job.runtimeByChatId, pair[0], pair[1]);
            job.runtimeIds.push(pair[0]);
          }
        }
        break;
      }
      case 'segment-commit': {
        const job = segmentJobs.get(jobId);
        segmentJobs.delete(jobId);
        if (!job) throw new Error('Unknown segment checkpoint job');
        const contentHash = crypto
          .createHash('sha256')
          .update(JSON.stringify({
            version: 1,
            tabs: job.tabs,
            runtimeByChatId: job.runtimeByChatId,
          }))
          .digest('hex');
        const padded = String(job.sequence).padStart(6, '0');
        const id = 'seg-' + padded + '-' + contentHash.slice(0, 16);
        const payload = {
          version: 1,
          id,
          tabs: job.tabs,
          runtimeByChatId: job.runtimeByChatId,
        };
        const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
        const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
        const finalPath = path.join(job.segmentsDir, id + '.json');
        const tempPath = finalPath + '.' + job.tempNonce + '.tmp';
        writeBufferAtomic(tempPath, finalPath, bytes);
        const tabIds = [];
        for (let i = 0; i < job.tabs.length; i += 1) {
          tabIds.push(job.tabs[i].id);
        }
        replyOk(jobId, {
          id,
          sha256,
          tabCount: job.tabs.length,
          byteLength: bytes.byteLength,
          tabIds,
          runtimeIds: job.runtimeIds,
          finalPath,
        });
        break;
      }
      case 'index-write-small': {
        const bytes = Buffer.from(JSON.stringify(msg.value), 'utf8');
        const tempPath = msg.stagedPath + '.' + msg.tempNonce + '.tmp';
        writeBufferAtomic(tempPath, msg.stagedPath, bytes);
        replyOk(jobId, {
          bytesWritten: bytes.byteLength,
          path: msg.stagedPath,
        });
        break;
      }
      case 'index-begin': {
        indexJobs.set(jobId, {
          stagedPath: msg.stagedPath,
          tempNonce: msg.tempNonce,
          keyOrder: msg.keyOrder,
          scalarFields: msg.scalarFields,
          hasTabs: Boolean(msg.hasTabs),
          hasArchived: Boolean(msg.hasArchived),
          hasRuntime: Boolean(msg.hasRuntime),
          tabs: [],
          archived: [],
          runtimeByChatId: {},
        });
        break;
      }
      case 'index-tabs-chunk': {
        const job = indexJobs.get(jobId);
        if (!job) throw new Error('Unknown index checkpoint job');
        for (let i = 0; i < msg.items.length; i += 1) {
          job.tabs.push(msg.items[i]);
        }
        break;
      }
      case 'index-archived-chunk': {
        const job = indexJobs.get(jobId);
        if (!job) throw new Error('Unknown index checkpoint job');
        for (let i = 0; i < msg.items.length; i += 1) {
          job.archived.push(msg.items[i]);
        }
        break;
      }
      case 'index-runtime-chunk': {
        const job = indexJobs.get(jobId);
        if (!job) throw new Error('Unknown index checkpoint job');
        for (let i = 0; i < msg.entries.length; i += 1) {
          const pair = msg.entries[i];
          defineProperty(job.runtimeByChatId, pair[0], pair[1]);
        }
        break;
      }
      case 'index-commit': {
        const job = indexJobs.get(jobId);
        indexJobs.delete(jobId);
        if (!job) throw new Error('Unknown index checkpoint job');
        const obj = {};
        for (let i = 0; i < job.keyOrder.length; i += 1) {
          const key = job.keyOrder[i];
          if (key === 'tabs' && job.hasTabs) {
            defineProperty(obj, key, job.tabs);
          } else if (key === 'archived' && job.hasArchived) {
            defineProperty(obj, key, job.archived);
          } else if (key === 'runtimeByChatId' && job.hasRuntime) {
            defineProperty(obj, key, job.runtimeByChatId);
          } else {
            defineProperty(obj, key, job.scalarFields[key]);
          }
        }
        const bytes = Buffer.from(JSON.stringify(obj), 'utf8');
        const tempPath = job.stagedPath + '.' + job.tempNonce + '.tmp';
        writeBufferAtomic(tempPath, job.stagedPath, bytes);
        replyOk(jobId, {
          bytesWritten: bytes.byteLength,
          path: job.stagedPath,
        });
        break;
      }
      case 'abort': {
        segmentJobs.delete(jobId);
        indexJobs.delete(jobId);
        break;
      }
      default:
        throw new Error('Unknown checkpoint worker message: ' + String(msg.type));
    }
  } catch (error) {
    segmentJobs.delete(jobId);
    indexJobs.delete(jobId);
    replyError(jobId, error);
  }
});
`;

interface PendingWorkerJob {
  readonly resolve: (payload: Record<string, unknown>) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === 'string')
  );
}

function defineProperty(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export interface OffThreadArchivedSegmentResult {
  descriptor: LiveIndexSegmentDescriptor;
  finalPath: string;
}

export interface OffThreadStagedIndexResult {
  bytesWritten: number;
  path: string;
}

/**
 * Per-checkpoint off-thread worker session. Call `close()` in a `finally`
 * block once all segments and staged index files for the checkpoint are done.
 */
export class CheckpointWorkerSession {
  private readonly worker: Worker;
  private nextJobId = 1;
  private closed = false;
  private failure?: Error;
  private readonly pending = new Map<number, PendingWorkerJob>();

  public constructor() {
    this.worker = new Worker(CHECKPOINT_WORKER_SOURCE, {
      eval: true,
      execArgv: [],
      name: 'chat-delta-journal-checkpoint',
    });
    // Deliberately ref'd: the checkpoint awaits this worker, so an unref'd
    // handle would let a headless host exit mid-checkpoint. `close()` always
    // terminates it.
    this.worker.on('message', (message: unknown): void => {
      if (!isRecord(message) || message.type !== 'result') return;
      if (typeof message.jobId !== 'number') return;
      const pending = this.pending.get(message.jobId);
      if (!pending) return;
      this.pending.delete(message.jobId);
      clearTimeout(pending.timer);
      if (message.ok === true) {
        pending.resolve(message);
      } else {
        const error = new Error(
          typeof message.message === 'string'
            ? message.message
            : 'Off-thread checkpoint write failed',
        );
        if (typeof message.code === 'string') {
          Object.assign(error, { code: message.code });
        }
        pending.reject(error);
      }
    });
    this.worker.on('error', (error: Error): void => {
      this.fail(error);
    });
    this.worker.on('exit', (code: number): void => {
      if (!this.closed) {
        this.fail(new Error(`Checkpoint worker exited unexpectedly (${code})`));
      }
    });
  }

  private fail(error: Error): void {
    this.failure ??= error;
    this.failPending(this.failure);
  }

  private failPending(error: Error): void {
    const jobs = Array.from(this.pending.values());
    this.pending.clear();
    for (const job of jobs) {
      clearTimeout(job.timer);
      job.reject(error);
    }
  }

  private startJob(): {
    jobId: number;
    result: Promise<Record<string, unknown>>;
    abort: () => void;
  } {
    if (this.closed) throw new Error('Checkpoint worker session is closed');
    if (this.failure) throw this.failure;
    const jobId = this.nextJobId;
    this.nextJobId += 1;
    let resolveJob: (payload: Record<string, unknown>) => void = () =>
      undefined;
    let rejectJob: (error: Error) => void = () => undefined;
    const result = new Promise<Record<string, unknown>>((resolve, reject) => {
      resolveJob = resolve;
      rejectJob = reject;
    });
    // A worker can reject while the producer yields between transfer chunks.
    // Observe it immediately; the caller still receives the original rejection.
    result.catch(() => undefined);
    const timer = setTimeout(() => {
      if (this.pending.has(jobId)) {
        this.fail(new Error('Off-thread checkpoint write timed out'));
      }
    }, WORKER_JOB_TIMEOUT_MS);
    timer.unref();
    this.pending.set(jobId, {
      resolve: resolveJob,
      reject: rejectJob,
      timer,
    });
    const abort = (): void => {
      const entry = this.pending.get(jobId);
      if (!entry) return;
      this.pending.delete(jobId);
      clearTimeout(entry.timer);
      try {
        this.worker.postMessage({ type: 'abort', jobId });
      } catch {
        // Worker already gone.
      }
    };
    return { jobId, result, abort };
  }

  /**
   * Stream a planned archived live-index segment to the worker in bounded
   * chunks so neither serialization nor `postMessage` stalls the main event
   * loop. The worker hashes, writes atomically to `.tmp`, calls `fsync`, and
   * renames into `live-index-segments/<id>.json`.
   */
  public async writeArchivedSegment(
    scopeDirectory: string,
    segment: PlannedArchivedSegment,
  ): Promise<OffThreadArchivedSegmentResult> {
    const segmentsDir = liveIndexSegmentsDirectory(scopeDirectory);
    await mkdir(segmentsDir, { recursive: true });
    const { jobId, result, abort } = this.startJob();
    try {
      this.worker.postMessage({
        type: 'segment-begin',
        jobId,
        segmentsDir,
        sequence: segment.sequence,
        tempNonce: randomUUID(),
      });
      const runtimeById = new Map(segment.runtimeEntries);
      const sentRuntime = new Set<string>();
      let batchTabs: unknown[] = [];
      let batchRuntime: Array<[string, unknown]> = [];
      let batchBytes = 0;

      const flushBatch = async (): Promise<void> => {
        if (batchTabs.length === 0 && batchRuntime.length === 0) return;
        this.worker.postMessage({
          type: 'segment-chunk',
          jobId,
          tabs: batchTabs,
          runtimeEntries: batchRuntime,
        });
        batchTabs = [];
        batchRuntime = [];
        batchBytes = 0;
        await yieldToEventLoop();
      };

      for (const tab of segment.tabs) {
        const runtime = runtimeById.get(tab.id);
        const entryBytes =
          estimateJsonBytes(tab) +
          (runtime !== undefined
            ? tab.id.length + 4 + estimateJsonBytes(runtime)
            : 0);
        if (
          batchTabs.length > 0 &&
          batchBytes + entryBytes > STREAM_CHUNK_TARGET_BYTES
        ) {
          await flushBatch();
        }
        batchTabs.push(tab);
        if (runtime !== undefined) {
          batchRuntime.push([tab.id, runtime]);
          sentRuntime.add(tab.id);
        }
        batchBytes += entryBytes;
      }

      for (const [key, runtime] of segment.runtimeEntries) {
        if (sentRuntime.has(key)) continue;
        const entryBytes = key.length + 4 + estimateJsonBytes(runtime);
        if (
          (batchTabs.length > 0 || batchRuntime.length > 0) &&
          batchBytes + entryBytes > STREAM_CHUNK_TARGET_BYTES
        ) {
          await flushBatch();
        }
        batchRuntime.push([key, runtime]);
        batchBytes += entryBytes;
      }
      await flushBatch();

      this.worker.postMessage({ type: 'segment-commit', jobId });
      const response = await result;
      if (
        typeof response.id !== 'string' ||
        typeof response.sha256 !== 'string' ||
        typeof response.tabCount !== 'number' ||
        typeof response.byteLength !== 'number' ||
        !isStringArray(response.tabIds) ||
        !isStringArray(response.runtimeIds) ||
        typeof response.finalPath !== 'string'
      ) {
        throw new Error('Malformed archived segment response from worker');
      }
      return {
        descriptor: {
          id: response.id,
          sha256: response.sha256,
          tabCount: response.tabCount,
          byteLength: response.byteLength,
          tabIds: response.tabIds,
          runtimeIds: response.runtimeIds,
        },
        finalPath: response.finalPath,
      };
    } catch (error) {
      abort();
      throw error;
    }
  }

  /**
   * Serialize and atomically write + `fsync` a staged checkpoint index file
   * (`live-index.json.checkpoint`, `archive-index.json.checkpoint`, or
   * `recovery-index.json.checkpoint`) in the worker thread.
   */
  public async writeStagedIndex(
    stagedPath: string,
    value: unknown,
  ): Promise<OffThreadStagedIndexResult> {
    await mkdir(dirname(stagedPath), { recursive: true });
    const { jobId, result, abort } = this.startJob();
    try {
      if (!isRecord(value)) {
        this.worker.postMessage({
          type: 'index-write-small',
          jobId,
          stagedPath,
          tempNonce: randomUUID(),
          value,
        });
      } else {
        const tabs = Array.isArray(value.tabs) ? value.tabs : undefined;
        const archived = Array.isArray(value.archived)
          ? value.archived
          : undefined;
        const runtime = isRecord(value.runtimeByChatId)
          ? value.runtimeByChatId
          : undefined;
        const smallCheck =
          (tabs ? tabs.length <= 16 : true) &&
          (archived ? archived.length <= 16 : true) &&
          (runtime ? Object.keys(runtime).length <= 16 : true) &&
          estimateJsonBytes(value) <= STREAM_CHUNK_TARGET_BYTES;
        if (smallCheck) {
          this.worker.postMessage({
            type: 'index-write-small',
            jobId,
            stagedPath,
            tempNonce: randomUUID(),
            value,
          });
        } else {
          const keyOrder: string[] = [];
          const scalarFields: Record<string, unknown> = {};
          for (const key of Object.keys(value)) {
            const entry = value[key];
            if (
              entry === undefined ||
              typeof entry === 'function' ||
              typeof entry === 'symbol'
            )
              continue;
            keyOrder.push(key);
            if (
              !(key === 'tabs' && tabs) &&
              !(key === 'archived' && archived) &&
              !(key === 'runtimeByChatId' && runtime)
            ) {
              defineProperty(scalarFields, key, entry);
            }
          }
          this.worker.postMessage({
            type: 'index-begin',
            jobId,
            stagedPath,
            tempNonce: randomUUID(),
            keyOrder,
            scalarFields,
            hasTabs: tabs !== undefined,
            hasArchived: archived !== undefined,
            hasRuntime: runtime !== undefined,
          });
          await yieldToEventLoop();

          if (tabs) {
            let chunk: unknown[] = [];
            let chunkBytes = 0;
            for (const item of tabs) {
              const bytes = estimateJsonBytes(item);
              if (
                chunk.length > 0 &&
                chunkBytes + bytes > STREAM_CHUNK_TARGET_BYTES
              ) {
                this.worker.postMessage({
                  type: 'index-tabs-chunk',
                  jobId,
                  items: chunk,
                });
                chunk = [];
                chunkBytes = 0;
                await yieldToEventLoop();
              }
              chunk.push(item);
              chunkBytes += bytes;
            }
            if (chunk.length > 0) {
              this.worker.postMessage({
                type: 'index-tabs-chunk',
                jobId,
                items: chunk,
              });
              await yieldToEventLoop();
            }
          }

          if (archived) {
            let chunk: unknown[] = [];
            let chunkBytes = 0;
            for (const item of archived) {
              const bytes = estimateJsonBytes(item);
              if (
                chunk.length > 0 &&
                chunkBytes + bytes > STREAM_CHUNK_TARGET_BYTES
              ) {
                this.worker.postMessage({
                  type: 'index-archived-chunk',
                  jobId,
                  items: chunk,
                });
                chunk = [];
                chunkBytes = 0;
                await yieldToEventLoop();
              }
              chunk.push(item);
              chunkBytes += bytes;
            }
            if (chunk.length > 0) {
              this.worker.postMessage({
                type: 'index-archived-chunk',
                jobId,
                items: chunk,
              });
              await yieldToEventLoop();
            }
          }

          if (runtime) {
            let chunk: Array<[string, unknown]> = [];
            let chunkBytes = 0;
            for (const key of Object.keys(runtime)) {
              const entry = runtime[key];
              if (
                entry === undefined ||
                typeof entry === 'function' ||
                typeof entry === 'symbol'
              )
                continue;
              const bytes = key.length + 4 + estimateJsonBytes(entry);
              if (
                chunk.length > 0 &&
                chunkBytes + bytes > STREAM_CHUNK_TARGET_BYTES
              ) {
                this.worker.postMessage({
                  type: 'index-runtime-chunk',
                  jobId,
                  entries: chunk,
                });
                chunk = [];
                chunkBytes = 0;
                await yieldToEventLoop();
              }
              chunk.push([key, entry]);
              chunkBytes += bytes;
            }
            if (chunk.length > 0) {
              this.worker.postMessage({
                type: 'index-runtime-chunk',
                jobId,
                entries: chunk,
              });
              await yieldToEventLoop();
            }
          }

          this.worker.postMessage({ type: 'index-commit', jobId });
        }
      }

      const response = await result;
      if (
        typeof response.bytesWritten !== 'number' ||
        typeof response.path !== 'string'
      ) {
        throw new Error('Malformed staged index response from worker');
      }
      return {
        bytesWritten: response.bytesWritten,
        path: response.path,
      };
    } catch (error) {
      abort();
      throw error;
    }
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.failPending(new Error('Checkpoint worker session closed'));
    await this.worker.terminate();
  }
}

export function openCheckpointWorkerSession(): CheckpointWorkerSession {
  return new CheckpointWorkerSession();
}
