import { mkdir, readFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { writeFileAtomically } from '@canopy/execution-engine/node/lib/atomic-file';
import { isMissingFileError } from '../lib/fs-utils';
import type {
  CrashReportChoice,
  CrashReportDecideFailureReason,
  CrashReportDecideResult,
  PendingCrashReports,
} from '@canopy/desktop-shared/types';

export const CRASH_REPORT_DECISIONS_FILE = 'crash-report-decisions.json';
export const CRASH_REPORT_PROMPT_MAX_CRASHES = 5;
const MAX_REMEMBERED_DECISIONS = 500;

export type CrashReportDecision =
  | 'sent'
  | 'sending'
  | 'declined'
  | 'earlier'
  | 'too-large';

export interface MainCrashDump {
  readonly name: string;
  readonly modifiedAt: Date;
}

type CrashReportUnavailableReason = Exclude<
  CrashReportDecideFailureReason,
  'failed'
>;

const UNAVAILABLE_MESSAGES: Record<CrashReportUnavailableReason, string> = {
  'local-only-build': 'Crash reports are off in a local-only build.',
  'in-progress': 'A crash report is already being sent.',
  'not-found': 'This crash report is no longer available.',
  'not-attached': 'The crash report could not be attached.',
  'too-large': 'This crash dump is too large to send.',
};

class CrashReportUnavailableError extends Error {
  constructor(readonly reason: CrashReportUnavailableReason) {
    super(UNAVAILABLE_MESSAGES[reason]);
    this.name = 'CrashReportUnavailableError';
  }
}

function failure(error: unknown): CrashReportDecideResult {
  if (error instanceof CrashReportUnavailableError)
    return { ok: false, reason: error.reason, message: error.message };
  return {
    ok: false,
    reason: 'failed',
    message:
      error instanceof Error && error.message
        ? error.message
        : 'The crash report could not be sent.',
  };
}

export interface CrashReportSendResult {
  readonly attached: boolean;
  readonly sent: readonly string[];
  readonly tooLarge: readonly string[];
  readonly referenceId?: string;
}

export interface CrashReportPorts {
  readonly localOnly: () => boolean;
  readonly decisionsPath: () => string;
  readonly listMainCrashDumps: () => Promise<readonly MainCrashDump[]>;
  readonly send: (
    dumps: readonly MainCrashDump[],
  ) => Promise<CrashReportSendResult>;
  readonly warn?: (message: string, error: unknown) => void;
}

export type CrashReportPrimeOutcome = 'kept' | 'primed' | 'repaired';

export interface CrashReports {
  prime(): Promise<CrashReportPrimeOutcome>;
  pending(): Promise<PendingCrashReports>;
  decide(
    ids: readonly string[],
    choice: CrashReportChoice,
  ): Promise<CrashReportDecideResult>;
  recordSent(dumpNames: readonly string[]): Promise<void>;
}

const DECISIONS = new Set<string>([
  'sent',
  'sending',
  'declined',
  'earlier',
  'too-large',
]);
const DUMP_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.dmp$/;

function isDecision(value: unknown): value is CrashReportDecision {
  return typeof value === 'string' && DECISIONS.has(value);
}

export function crashReportId(dumpName: string): string {
  return basename(dumpName).toLowerCase();
}

type StoredDecisions =
  | Map<string, CrashReportDecision>
  | 'missing'
  | 'corrupt'
  | 'unreadable'
  | 'newer';

async function readDecisions(path: string): Promise<StoredDecisions> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error: unknown) {
    return isMissingFileError(error) ? 'missing' : 'unreadable';
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return 'corrupt';
  }
  if (
    typeof raw === 'object' &&
    raw !== null &&
    'v' in raw &&
    typeof raw.v === 'number' &&
    raw.v > 1
  )
    return 'newer';
  if (
    typeof raw !== 'object' ||
    raw === null ||
    !('v' in raw) ||
    raw.v !== 1 ||
    !('decided' in raw) ||
    typeof raw.decided !== 'object' ||
    raw.decided === null
  )
    return 'corrupt';
  const decided = new Map<string, CrashReportDecision>();
  for (const [id, decision] of Object.entries(raw.decided))
    if (DUMP_ID.test(id) && isDecision(decision)) decided.set(id, decision);
  return decided;
}

async function writeDecisions(
  path: string,
  decided: ReadonlyMap<string, CrashReportDecision>,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFileAtomically(
    path,
    JSON.stringify({
      v: 1,
      decided: Object.fromEntries(
        [...decided].sort(([a], [b]) => (a < b ? -1 : 1)),
      ),
    }),
    { mode: 0o600, durable: true },
  );
}

export function createCrashReports(ports: CrashReportPorts): CrashReports {
  let busy = false;
  let queue: Promise<void> = Promise.resolve();
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const undecided = async (): Promise<{
    decided: Map<string, CrashReportDecision>;
    dumps: readonly MainCrashDump[];
  }> => {
    const stored = await readDecisions(ports.decisionsPath());
    if (typeof stored === 'string') return { decided: new Map(), dumps: [] };
    const dumps = await ports.listMainCrashDumps();
    const present = new Set(dumps.map((dump) => crashReportId(dump.name)));
    const decided =
      stored.size > MAX_REMEMBERED_DECISIONS
        ? new Map([...stored].filter(([id]) => present.has(id)))
        : stored;
    return {
      decided,
      dumps: dumps
        .filter((dump) => !decided.has(crashReportId(dump.name)))
        .slice(0, CRASH_REPORT_PROMPT_MAX_CRASHES),
    };
  };

  return {
    async prime(): Promise<CrashReportPrimeOutcome> {
      if (ports.localOnly()) return 'kept';
      return await exclusive<CrashReportPrimeOutcome>(async () => {
        const path = ports.decisionsPath();
        const stored = await readDecisions(path);
        if (stored !== 'missing' && stored !== 'corrupt') return 'kept';
        const dumps = await ports.listMainCrashDumps();
        await writeDecisions(
          path,
          new Map(dumps.map((dump) => [crashReportId(dump.name), 'earlier'])),
        );
        return stored === 'corrupt' ? 'repaired' : 'primed';
      });
    },
    async pending(): Promise<PendingCrashReports> {
      if (ports.localOnly()) return { crashes: [] };
      const { dumps } = await undecided();
      return {
        crashes: dumps.map((dump) => ({
          id: crashReportId(dump.name),
          crashedAt: dump.modifiedAt.toISOString(),
        })),
      };
    },
    async decide(ids, choice): Promise<CrashReportDecideResult> {
      if (ports.localOnly())
        return failure(new CrashReportUnavailableError('local-only-build'));
      if (busy) return failure(new CrashReportUnavailableError('in-progress'));
      busy = true;
      try {
        return await exclusive<CrashReportDecideResult>(async () => {
          const requested = new Set(ids.map((id) => id.toLowerCase()));
          const { decided, dumps } = await undecided();
          const chosen = dumps.filter((dump) =>
            requested.has(crashReportId(dump.name)),
          );
          if (chosen.length === 0 || chosen.length !== requested.size)
            throw new CrashReportUnavailableError('not-found');
          if (choice === 'decline') {
            for (const dump of chosen)
              decided.set(crashReportId(dump.name), 'declined');
            await writeDecisions(ports.decisionsPath(), decided);
            return {
              ok: true,
              referenceId: null,
              sent: 0,
              tooLarge: 0,
              remaining: 0,
            };
          }
          const path = ports.decisionsPath();
          const sending = new Map(decided);
          for (const dump of chosen)
            sending.set(crashReportId(dump.name), 'sending');
          await writeDecisions(path, sending);
          const restore = (): Promise<void> =>
            writeDecisions(path, decided).catch((error: unknown) => {
              ports.warn?.(
                '[crash-reports] Could not restore crash report decisions after an upload that did not go out',
                error,
              );
            });
          let result: CrashReportSendResult;
          try {
            result = await ports.send(chosen);
          } catch (error: unknown) {
            await restore();
            throw error;
          }
          const sent = new Set(
            result.attached ? result.sent.map(crashReportId) : [],
          );
          const tooLarge = new Set(result.tooLarge.map(crashReportId));
          const outcome = new Map(decided);
          let sentCount = 0;
          let tooLargeCount = 0;
          for (const dump of chosen) {
            const id = crashReportId(dump.name);
            if (sent.has(id)) {
              outcome.set(id, 'sent');
              sentCount += 1;
            } else if (tooLarge.has(id)) {
              outcome.set(id, 'too-large');
              tooLargeCount += 1;
            }
          }
          if (sentCount === 0 && tooLargeCount < chosen.length) {
            await restore();
            throw new CrashReportUnavailableError('not-attached');
          }
          try {
            await writeDecisions(path, outcome);
          } catch (error: unknown) {
            if (sentCount === 0) {
              await restore();
              throw error;
            }
            ports.warn?.(
              '[crash-reports] Could not save crash report decisions after an upload',
              error,
            );
          }
          if (sentCount === 0)
            throw new CrashReportUnavailableError('too-large');
          return {
            ok: true,
            referenceId: result.referenceId ?? null,
            sent: sentCount,
            tooLarge: tooLargeCount,
            remaining: chosen.length - sentCount - tooLargeCount,
          };
        });
      } catch (error) {
        return failure(error);
      } finally {
        busy = false;
      }
    },
    async recordSent(dumpNames): Promise<void> {
      if (ports.localOnly() || dumpNames.length === 0) return;
      await exclusive(async () => {
        const path = ports.decisionsPath();
        const stored = await readDecisions(path);
        if (typeof stored === 'string') return;
        for (const name of dumpNames) stored.set(crashReportId(name), 'sent');
        await writeDecisions(path, stored);
      });
    },
  };
}
