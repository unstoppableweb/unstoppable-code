import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type {
  CrashDumpClassification,
  MainCrashCapturePolicy,
} from '@canopy/desktop-instrumentation/electron/main';
import type {
  CrashDumpSweepResult,
  CrashDumpSweepVerdict,
  sweepStartupCrashDumps,
} from './crash-dump-sweep';
import type { AppDiagnosticRecord } from './service';

export interface StartupCrashDumpSweepDeps {
  readonly getHostOperatingSystem: () => PlatformOperatingSystem | null;
  readonly getCrashDumpsDir: () => string;
  readonly getExePath: () => string;
  readonly readPolicy: () => MainCrashCapturePolicy;
  readonly receipts: {
    read(): Promise<ReadonlySet<string>>;
    save(receipts: ReadonlySet<string>): void;
  };
  readonly sweepStartupCrashDumps: typeof sweepStartupCrashDumps;
  readonly capturePreviousMainCrashes: (
    dumpPaths: readonly string[],
    policy: () => MainCrashCapturePolicy,
    onDelivered?: (dumpName: string) => void,
  ) => Promise<boolean>;
  readonly createForeignCrashDumpFilter: (options: {
    readonly getCrashDumpsDir: () => string;
    readonly getExePath: () => string;
    readonly platform: PlatformOperatingSystem;
    readonly onClassified?: (classification: CrashDumpClassification) => void;
  }) => (filePath: string) => Promise<CrashDumpSweepVerdict>;
  readonly recordCrashDumpClassification: (
    classification: CrashDumpClassification,
  ) => void;
  readonly recordDiagnostic: (diagnostic: AppDiagnosticRecord) => void;
  readonly now?: () => string;
}

export function buildCrashDumpSweepDiagnostic(
  counts: Omit<CrashDumpSweepResult, 'complete'>,
  timestamp?: string,
): AppDiagnosticRecord | null {
  // An empty, error-free sweep is the common launch; recording it adds noise.
  if (counts.listed === 0 && counts.errors === 0) return null;
  return {
    version: 1,
    timestamp: timestamp ?? new Date().toISOString(),
    kind: 'crash_dump_sweep',
    crashDumpSweep: counts,
  };
}

/**
 * Startup retention for the local Crashpad database (`uploadToServer: false`,
 * so nothing else prunes it). Foreign dumps are deleted where the filter
 * applies; on other hosts every dump is treated as Canopy's.
 */
export async function runStartupCrashDumpSweepWithDeps(
  deps: StartupCrashDumpSweepDeps,
): Promise<void> {
  const hostOs = deps.getHostOperatingSystem();
  const crashDumpsDir = deps.getCrashDumpsDir();
  const counts = await deps.sweepStartupCrashDumps({
    crashDumpsDir,
    policy: deps.readPolicy,
    receipts: deps.receipts,
    report: (dumpPaths, onDelivered): Promise<boolean> =>
      deps.capturePreviousMainCrashes(dumpPaths, deps.readPolicy, onDelivered),
    ...(hostOs && {
      classify: deps.createForeignCrashDumpFilter({
        getCrashDumpsDir: deps.getCrashDumpsDir,
        getExePath: deps.getExePath,
        platform: hostOs,
        onClassified: deps.recordCrashDumpClassification,
      }),
    }),
  });
  const diagnostic = buildCrashDumpSweepDiagnostic(counts, deps.now?.());
  if (!diagnostic) return;
  deps.recordDiagnostic(diagnostic);
}
