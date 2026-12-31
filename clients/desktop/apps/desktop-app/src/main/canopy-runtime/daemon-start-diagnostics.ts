import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  rename,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { canopyLaunchDetails } from '@canopy/core-client/node';
import type {
  PlatformOwnedChild,
  PlatformOwnedChildServices,
} from '@canopy/core-runtime';
import type { CanopyErrorKind } from '@canopy/protocol/canopy-core';
import { redactSecrets } from '@canopy/protocol/secret-redaction';
import type { W5HandoffStage } from '../lib/w5-handoff-store';

type LaunchFacts = ReturnType<typeof canopyLaunchDetails>;
interface EndpointFacts {
  readonly endpointSelection: 'direct' | 'alias';
  readonly socketPathBytes: number;
  readonly bindSiblingBytes: number;
}
interface AttemptFacts extends LaunchFacts {
  readonly attemptId: string;
  readonly loadDiagnostic?: string;
  readonly stderrTail?: string;
  readonly stderrEnd?:
    | 'eof'
    | 'drain_deadline'
    | 'truncated'
    | 'unavailable'
    | 'migration_declined';
  readonly daemonPid?: number;
  /** A kept launch whose migration failed: its closed stage and reason (CAN-9055). */
  readonly migrationStage?: string;
  readonly migrationReason?: string;
}
/** How a kept launch's migration ended, closed codes only (CAN-9055). */
export interface DeclinedMigrationFacts {
  readonly stage: string;
  readonly reason?: string;
}
/**
 * How long a kept launch's stderr is still read after its migration ended:
 * the daemon logs why it declined as it closes the channel, so its line can
 * arrive just after the launcher sees the channel end.
 */
const MIGRATION_DECLINE_GRACE_MS = 1000;
export interface DaemonHandoffFacts extends LaunchFacts {
  readonly stage?: W5HandoffStage;
  readonly errorKind?: CanopyErrorKind;
  readonly refusal?: string;
}
interface Options {
  /** The hosts whose owned-child addon captures the daemon's stderr. */
  readonly os: 'darwin' | 'linux';
  readonly directory: string;
  readonly appVersion: string;
  readonly home: string;
  readonly warn: (facts: {
    readonly file: string;
    readonly kind: 'attempt' | 'handoff' | 'migration_probe' | 'write_failed';
  }) => void;
}
const FILE_LIMIT = 256 * 1024;
const RING_LIMIT = 8 * 1024;
const utf8Tail = (text: string, limit: number): string => {
  let bytes = Buffer.from(text);
  if (bytes.length <= limit) return text;
  bytes = bytes.subarray(bytes.length - limit);
  let start = 0;
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString('utf8');
};
const field = (value: unknown, name: string): unknown =>
  typeof value === 'object' && value !== null
    ? Object.getOwnPropertyDescriptor(value, name)?.value
    : undefined;
const sameNode = (a: Stats, b: Stats): boolean =>
  a.dev === b.dev && a.ino === b.ino;
const privateFile = (stats: Stats): boolean =>
  stats.isFile() && stats.uid === process.getuid?.() && stats.nlink === 1;

async function checkedFile(path: string): Promise<FileHandle> {
  const before = await lstat(path).catch((error: unknown) => {
    if (field(error, 'code') === 'ENOENT') return undefined;
    throw error;
  });
  if (before && !privateFile(before))
    throw new Error('Unsafe diagnostic file.');
  // Node opens file descriptors close-on-exec. EXCL protects an absent path.
  const flags =
    constants.O_WRONLY |
    constants.O_APPEND |
    constants.O_CREAT |
    constants.O_NOFOLLOW |
    (before ? 0 : constants.O_EXCL);
  const handle = await open(path, flags, 0o600);
  try {
    const opened = await handle.stat();
    if (
      !privateFile(opened) ||
      (before && !sameNode(before, opened)) ||
      !sameNode(opened, await lstat(path))
    )
      throw new Error('Diagnostic file identity changed.');
    await handle.chmod(0o600);
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/**
 * Whether the open log ends a line; true for an empty one. A partial append
 * that failed leaves a fragment, and the next record must not join it
 * (CAN-10397 R3).
 */
async function endsLine(path: string, log: FileHandle): Promise<boolean> {
  const opened = await log.stat();
  if (opened.size === 0) return true;
  const reader = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    if (!sameNode(await reader.stat(), opened))
      throw new Error('Diagnostic identity changed.');
    const last = Buffer.alloc(1);
    await reader.read(last, 0, 1, opened.size - 1);
    return last[0] === 0x0a;
  } finally {
    await reader.close();
  }
}

/** The app version the role-off migration probe last ran for (CAN-10397). */
const MIGRATION_PROBE_MARKER = 'migration-probe.json';
const MARKER_LIMIT = 1024;

/** The marker's app version: a private regular file's `appVersion`, else none. */
async function readProbeMarker(path: string): Promise<string | undefined> {
  // Non-blocking: a FIFO here opens at once and fails the regular-file check.
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stats = await handle.stat();
    if (!privateFile(stats) || stats.size > MARKER_LIMIT) return undefined;
    const text = await handle.readFile('utf8');
    const version: unknown = field(JSON.parse(text), 'appVersion');
    return typeof version === 'string' ? version : undefined;
  } finally {
    await handle.close();
  }
}

/** Replaces the marker whole: a fresh private file renamed over it. */
async function writeProbeMarker(
  path: string,
  appVersion: string,
): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const handle = await open(
    temporary,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  // Any failure after the open removes the temporary file (CAN-10397 R2).
  try {
    try {
      await handle.writeFile(JSON.stringify({ v: 1, appVersion }) + '\n');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

export function createDaemonStartDiagnostics(options: Options): {
  wrap(services: PlatformOwnedChildServices): PlatformOwnedChildServices;
  endpoint(facts: EndpointFacts): void;
  attempt(facts: AttemptFacts): Promise<void>;
  handoff(
    facts: DaemonHandoffFacts,
  ): DaemonHandoffFacts & Partial<EndpointFacts>;
  /**
   * CAN-9055: the latest spawn's launch is kept though its migration failed.
   * Its stderr tail, which names the daemon's side of the decline, is kept
   * briefly and recorded instead of being dropped at commit.
   */
  migrationDeclined(facts: DeclinedMigrationFacts): void;
  /**
   * CAN-10397: whether the role-off migration probe already ran for
   * `appVersion`. A missing, unsafe, unreadable or corrupt marker is false.
   * Never throws.
   */
  migrationProbed(appVersion: string): Promise<boolean>;
  /** Records the probe ran for `appVersion`. A failed write warns; never throws. */
  recordMigrationProbe(appVersion: string): Promise<void>;
  /**
   * CAN-10397: appends what the probe found to background-service.log.
   * Whether it was written; never throws.
   */
  migrationProbe(found: object): Promise<boolean>;
  dispose(): void;
  flush(): Promise<void>;
} {
  const file = join(options.directory, 'background-service.log');
  const probeMarker = join(options.directory, MIGRATION_PROBE_MARKER);
  let endpoint: EndpointFacts | undefined;
  let writes = Promise.resolve();
  let latestAttemptId: string | undefined;
  let disposed = false;
  const active = new Set<() => void>();
  const declines = new Map<string, (facts: DeclinedMigrationFacts) => void>();
  function sanitize(value: string, limit: number, tail = false): string {
    const assignments = value.replace(
      /\b[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\[\s\S]|[^"\\]|\\$)*(?:"|$)|'(?:\\[\s\S]|[^'\\]|\\$)*(?:'|$)|\\[^\r\n]|[^\s"'\\]|\\(?=\r|\n|$))*/g,
      (assignment) =>
        `${assignment.slice(0, assignment.indexOf('=') + 1)}[redacted]`,
    );
    const redacted = redactSecrets(assignments)
      .replace(/[a-fA-F0-9]{32,}/g, '[redacted]')
      .replace(/[A-Za-z0-9+/_-]{40,}={0,2}/g, '[redacted]')
      .split('<user-home>')
      .join('~')
      .split(options.home)
      .join('~');
    if (tail) return utf8Tail(redacted, limit);
    const bytes = Buffer.from(redacted);
    let end = Math.min(bytes.length, limit);
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
    return bytes.subarray(0, end).toString('utf8');
  }
  /** Appends one line; whether it was written. */
  async function write(
    kind: 'attempt' | 'handoff' | 'migration_probe',
    facts: object,
  ): Promise<boolean> {
    let written = false;
    const line =
      JSON.stringify({
        v: 1,
        kind,
        at: new Date().toISOString(),
        os: options.os,
        appVersion: options.appVersion,
        ...facts,
      }) + '\n';
    writes = writes
      .then(async (): Promise<void> => {
        await mkdir(options.directory, { recursive: true, mode: 0o700 });
        let handle = await checkedFile(file);
        try {
          if (
            (await handle.stat()).size + Buffer.byteLength(line) >
            FILE_LIMIT
          ) {
            const rotated = `${file}.1`;
            const target = await lstat(rotated).catch((error: unknown) => {
              if (field(error, 'code') === 'ENOENT') return undefined;
              throw error;
            });
            if (target) {
              const previous = await checkedFile(rotated);
              try {
                if (!sameNode(await previous.stat(), await lstat(rotated)))
                  throw new Error('Rotated diagnostic identity changed.');
                await unlink(rotated);
              } finally {
                await previous.close();
              }
            }
            if (!sameNode(await handle.stat(), await lstat(file)))
              throw new Error('Diagnostic identity changed before rotation.');
            await rename(file, rotated);
            await handle.close();
            handle = await checkedFile(file);
          }
          await handle.writeFile(
            (await endsLine(file, handle)) ? line : `\n${line}`,
          );
          options.warn({ file: 'background-service.log', kind });
        } finally {
          await handle.close();
        }
        // Only once close() reported no deferred write error (CAN-10397 R2).
        written = true;
      })
      .catch(() => {
        options.warn({ file: 'background-service.log', kind: 'write_failed' });
      });
    await writes;
    return written;
  }
  async function attempt(facts: AttemptFacts): Promise<void> {
    const { loadDiagnostic, stderrTail, ...closed } = facts;
    await write('attempt', {
      ...closed,
      ...(loadDiagnostic !== undefined && {
        loadDiagnostic: sanitize(loadDiagnostic, 1024),
      }),
      ...(stderrTail !== undefined && {
        stderrTail: sanitize(stderrTail, 4096, true),
      }),
    });
  }
  return {
    endpoint(facts): void {
      endpoint = facts;
    },
    attempt,
    migrationDeclined(facts): void {
      if (latestAttemptId) declines.get(latestAttemptId)?.(facts);
    },
    handoff(facts): DaemonHandoffFacts & Partial<EndpointFacts> {
      const result = { ...facts, ...endpoint };
      const { cause, ...rest } = result;
      void write('handoff', {
        ...rest,
        ...(cause && { claimCause: cause }),
        ...(latestAttemptId && { attemptId: latestAttemptId }),
      }).catch((): void => {});
      return result;
    },
    wrap(services): PlatformOwnedChildServices {
      return {
        async spawn(request) {
          const attemptId = randomUUID();
          latestAttemptId = attemptId;
          let child: PlatformOwnedChild;
          try {
            child = await services.spawn({
              ...request,
              captureStderr: !disposed,
            });
          } catch (error) {
            const diagnostic = field(error, 'loadDiagnostic');
            void attempt({
              attemptId,
              ...canopyLaunchDetails({
                errno: field(error, 'spawnErrno'),
                nativeStage: field(error, 'reason'),
              }),
              ...(typeof diagnostic === 'string' && {
                loadDiagnostic: diagnostic,
              }),
            }).catch(() => undefined);
            throw error;
          }
          const stream: Readable | undefined = child.stderr;
          let ring = Buffer.alloc(0);
          let ringStartsMidRecord = false;
          let discardedWord = false;
          let discardedName = false;
          let discardedAssignment = false;
          let discardedQuote: string | undefined;
          let discardedEscape = false;
          const discardedDecoder = new TextDecoder();
          function discardCharacter(character: string): void {
            ringStartsMidRecord = true;
            if (discardedAssignment) {
              if (discardedEscape) discardedEscape = false;
              else if (character === '\\') discardedEscape = true;
              else if (discardedQuote !== undefined) {
                if (character === discardedQuote) discardedQuote = undefined;
              } else if (character === '"' || character === "'")
                discardedQuote = character;
              else if (/\s/.test(character)) discardedAssignment = false;
              if (discardedAssignment) return;
            }
            if (/\w/.test(character)) {
              if (!discardedWord) discardedName = /[A-Za-z_]/.test(character);
              discardedWord = true;
            } else {
              discardedAssignment = character === '=' && discardedName;
              discardedWord = false;
              discardedName = false;
            }
            ringStartsMidRecord = character !== '\n';
          }
          function discard(bytes: Buffer): void {
            ringStartsMidRecord = true;
            for (const character of discardedDecoder.decode(bytes, {
              stream: true,
            }))
              discardCharacter(character);
          }
          let ended = stream?.readableEnded ?? false;
          let truncated = false;
          let finished = false;
          let drainDeadline: AbortSignal | undefined;
          let exit: Awaited<typeof child.exited> | undefined;
          let declined: DeclinedMigrationFacts | undefined;
          let declineGrace: ReturnType<typeof setTimeout> | undefined;
          function dispose(): void {
            if (finished) return;
            finished = true;
            drainDeadline?.removeEventListener('abort', deadlineReached);
            if (declineGrace) clearTimeout(declineGrace);
            stream?.destroy();
            ring = Buffer.alloc(0);
            active.delete(dispose);
            declines.delete(attemptId);
          }
          function finalize(
            stderrEnd: NonNullable<AttemptFacts['stderrEnd']>,
          ): void {
            if (finished || (!exit && stderrEnd !== 'migration_declined'))
              return;
            // Eviction may remove NAME= and the opening quote of a multiline value.
            let start = 0;
            while (ringStartsMidRecord && start < ring.length) {
              discard(ring.subarray(start, start + 1));
              start++;
            }
            const stderrTail = ring.subarray(start).toString('utf8');
            const facts = {
              attemptId,
              daemonPid: child.pid,
              ...(exit &&
                canopyLaunchDetails({
                  exitCode: exit.code,
                  signal: exit.signal,
                })),
              ...(declined && {
                migrationStage: declined.stage,
                ...(declined.reason !== undefined && {
                  migrationReason: declined.reason,
                }),
              }),
              ...(stream && { stderrTail }),
              stderrEnd,
            };
            dispose();
            void attempt(facts);
          }
          active.add(dispose);
          declines.set(attemptId, (facts): void => {
            if (finished || declined) return;
            declined = facts;
            declineGrace = setTimeout(
              () => finalize('migration_declined'),
              MIGRATION_DECLINE_GRACE_MS,
            );
          });
          if (disposed) dispose();
          stream?.on('data', (chunk: Buffer): void => {
            if (finished) return;
            const evicted = ring.length + chunk.length - RING_LIMIT;
            if (evicted > 0) {
              discard(ring.subarray(0, evicted));
              const evictedChunkBytes = Math.max(0, evicted - ring.length);
              if (evictedChunkBytes > 0)
                discard(chunk.subarray(0, evictedChunkBytes));
            }
            ring =
              chunk.length >= RING_LIMIT
                ? Buffer.from(chunk.subarray(-RING_LIMIT))
                : Buffer.concat([ring, chunk]).subarray(-RING_LIMIT);
          });
          function deadlineReached(): void {
            finalize('drain_deadline');
          }
          const end = (): void => {
            ended = true;
            finalize('eof');
          };
          const interrupted = (): void => {
            if (ended) return;
            truncated = true;
            finalize('truncated');
          };
          stream?.once('end', end);
          stream?.once('close', interrupted);
          stream?.once('error', interrupted);
          void child.exited.then((facts): void => {
            if (finished) return;
            exit = facts;
            if (!stream) finalize('unavailable');
            else if (ended) finalize('eof');
            else if (truncated) finalize('truncated');
            else {
              drainDeadline = AbortSignal.timeout(500);
              drainDeadline.addEventListener('abort', deadlineReached, {
                once: true,
              });
            }
          }, dispose);
          return {
            ...child,
            commit(signal): void {
              child.commit(signal);
              if (latestAttemptId === attemptId) latestAttemptId = undefined;
              // A declined migration's tail is recorded once its grace ends.
              if (!declined) dispose();
            },
            terminate(signal): Promise<void> {
              return child.terminate(signal);
            },
          };
        },
      };
    },
    async migrationProbed(appVersion): Promise<boolean> {
      try {
        return (await readProbeMarker(probeMarker)) === appVersion;
      } catch {
        return false;
      }
    },
    async migrationProbe(found): Promise<boolean> {
      try {
        return await write('migration_probe', found);
      } catch {
        return false;
      }
    },
    async recordMigrationProbe(appVersion): Promise<void> {
      try {
        await mkdir(options.directory, { recursive: true, mode: 0o700 });
        await writeProbeMarker(probeMarker, appVersion);
      } catch {
        options.warn({ file: MIGRATION_PROBE_MARKER, kind: 'write_failed' });
      }
    },
    dispose(): void {
      disposed = true;
      for (const close of active) close();
    },
    flush(): Promise<void> {
      return writes;
    },
  };
}
