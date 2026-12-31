import {
  createWindowsClosureWitness,
  type GitReadSelections,
  hostPlatformOperatingSystem,
} from '@canopy/core-platform';
import { CANOPY_DAEMON_REFUSAL_EXIT_CODES } from '@canopy/core-transport/node';
import type { DaemonExitRecord } from './exit-record';
import { deliverPendingSignals } from './stop-signals';

export const EXIT_CLOSURE_UNCONFIRMED = 70;
export const CLOSURE_RECEIPT = 'canopy-daemon-closure-v1 accepted\n';
export const GIT_RECEIPT_PREFIX = 'canopy-daemon-git-v1 ';
export const GIT_RECEIPT_LINE_LIMIT = 16 * 1024;
const UNCONFIRMED = 'Daemon closure is unconfirmed.';

export interface DaemonOutcome {
  readonly code: number;
  readonly message: string;
}

export interface DaemonLifetime {
  requestClosureReceipt(): void;
  requestGitReceipt(): void;
  recordSeal(sealed: boolean): void;
  recordGitSelections(selections: GitReadSelections): void;
}

export interface DaemonLifetimeHost {
  readonly windows: boolean;
  readonly exitRecord?: DaemonExitRecord | undefined;
  setDefaultExit(code: number): void;
  writeErr(text: string, done: () => void): void;
  writeOut(text: string, done: (error?: Error | null) => void): void;
  exit(code: number): void;
}

export function nodeDaemonLifetimeHost(
  exitRecord?: DaemonExitRecord,
): DaemonLifetimeHost {
  let windows = false;
  try {
    windows = hostPlatformOperatingSystem() === 'win32';
  } catch {}
  return {
    windows,
    exitRecord,
    setDefaultExit: (code): void => {
      process.exitCode = code;
    },
    writeErr: (text, done): void => {
      process.stderr.write(text, () => done());
    },
    writeOut: (text, done): void => {
      process.stdout.write(text, done);
    },
    exit: (code): void => process.exit(code),
  };
}

interface GitReceiptEntry {
  readonly path: string;
  readonly version: string | null;
}

function gitReceiptText(
  selections: readonly GitReceiptEntry[],
  overflow: boolean,
): string {
  return `${GIT_RECEIPT_PREFIX}${JSON.stringify({ selections, overflow })}\n`;
}

export function gitReceiptLine({
  selections,
  overflow,
}: GitReadSelections): string {
  const kept: GitReceiptEntry[] = [];
  let dropped = overflow;
  for (const { executable, version } of selections) {
    const entry = { path: executable, version };
    if (
      Buffer.byteLength(gitReceiptText([...kept, entry], false)) <=
      GIT_RECEIPT_LINE_LIMIT
    )
      kept.push(entry);
    else dropped = true;
  }
  return gitReceiptText(kept, dropped);
}

export async function runDaemonLifetime(
  host: DaemonLifetimeHost,
  work: (lifetime: DaemonLifetime) => Promise<DaemonOutcome>,
  mapFailure: (error: unknown) => DaemonOutcome,
  witness = createWindowsClosureWitness(),
): Promise<void> {
  let receipt = false;
  let gitReceipt = false;
  let sealed: boolean | undefined;
  let gitSelections: GitReadSelections | undefined;
  const lifetime: DaemonLifetime = {
    requestClosureReceipt: (): void => {
      if (!host.windows || receipt) return;
      receipt = true;
      host.setDefaultExit(EXIT_CLOSURE_UNCONFIRMED);
    },
    requestGitReceipt: (): void => {
      gitReceipt = true;
    },
    recordSeal: (ok): void => {
      sealed = sealed !== false && ok;
    },
    recordGitSelections: (selections): void => {
      gitSelections = selections;
    },
  };
  let outcome: DaemonOutcome;
  try {
    outcome = await witness.run(() => work(lifetime));
  } catch (error) {
    outcome = mapFailure(error);
  }
  const report = witness.finalize();
  const accepted = (): boolean => sealed === true && witness.accepts(report);
  const gitLine =
    gitReceipt && gitSelections ? gitReceiptLine(gitSelections) : '';
  const afterGitReceipt = (next: () => void): void =>
    gitLine === '' ? next() : host.writeOut(gitLine, () => next());
  const leave = ({ code, message }: DaemonOutcome): void => {
    const recorded = host.exitRecord?.record(
      code,
      CANOPY_DAEMON_REFUSAL_EXIT_CODES.includes(code),
    );
    host.writeErr(
      `${message === '' ? '' : `${message}\n`}${recorded?.failure ?? ''}`,
      () => host.exit(recorded?.code() ?? code),
    );
  };
  const end = (ended: DaemonOutcome): void =>
    afterGitReceipt(() => leave(ended));
  if (outcome.code !== 0) {
    if (host.exitRecord) await deliverPendingSignals();
    return end(outcome);
  }
  if (sealed === false)
    return end({ code: EXIT_CLOSURE_UNCONFIRMED, message: UNCONFIRMED });
  if (!receipt) return end(outcome);
  if (!accepted())
    return end({ code: EXIT_CLOSURE_UNCONFIRMED, message: UNCONFIRMED });
  afterGitReceipt(() =>
    host.writeOut(CLOSURE_RECEIPT, (error) => {
      const code = !error && accepted() ? 0 : EXIT_CLOSURE_UNCONFIRMED;
      if (host.exitRecord) leave({ code, message: '' });
      else host.exit(code);
    }),
  );
}
